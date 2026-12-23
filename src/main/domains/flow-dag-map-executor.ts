/**
 * Bounded Map-Reduce batch step executor (`kind: 'map'`) for the host DAG Flow engine.
 */

import {
  FLOW_MAP_DEFAULT_CONCURRENCY,
  FLOW_MAP_DEFAULT_MAX_ITEMS,
  FLOW_MAP_MAX_CONCURRENCY,
  FLOW_MAP_MAX_ITEM_RETRIES,
  FLOW_MAP_MAX_ITEMS,
  FLOW_MAP_MIN_CONCURRENCY,
  extractLastJsonObject,
  formatFlowAnswerInstructions,
  parseFlowAnswerSpec,
  renderFlowTemplate,
  validateFlowAnswer,
  type FlowAnswerRecord,
  type FlowGraphStep,
  type FlowMapErrorPolicy,
  type FlowMapItemStatus,
  type FlowMapProgress,
  type FlowMapSource,
} from '../../shared/flow-graph';
import {
  HostError,
  type Execution,
  type PreparedRun,
  type PromptMessage,
  type RunUsage,
  type Store,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { renderSystemSegments } from '../context/segments';
import { isOwnerPolicy, resolveEffectiveRunPolicy, type RemoteAclStore } from '../remote/acl';
import {
  buildBoundedMapOutputJson,
  clipItemError,
  clipItemLabel,
  resolveMapProjectGlobFiles,
  resolveUpstreamArrayItems,
  type MapItemSettledOutput,
  type NormalizedMapItem,
} from './flow-dag-map-sources';
import {
  MAX_STEP_OUTPUT_CHARS,
  isCancellationCode,
  isCancellationError,
  type ModelStepExecutor,
  type StepExecutionOutcome,
  type StepRuntimeEntry,
} from './flow-dag-types';
import { extractUsageFromResult } from './flow-dag-usage';
import { isScheduledOrWebhookFlowRun } from './flows/schema';
import type { Flow } from './flows/types';

export {
  buildBoundedMapOutputJson,
  computeMapStepSourceDigest,
  createDagMidRunQuotaChecker,
  resolveMapProjectGlobFiles,
  type ResolvedMapGlobFile,
} from './flow-dag-map-sources';

const PROGRESS_THROTTLE_MS = 250;

function buildProgressSnapshot(
  items: readonly FlowMapItemStatus[],
  concurrency: number,
  errorPolicy: FlowMapErrorPolicy,
): FlowMapProgress {
  let succeeded = 0;
  let failed = 0;
  let skipped = 0;
  let running = 0;
  let completed = 0;
  for (const item of items) {
    if (item.status === 'succeeded') {
      succeeded += 1;
      completed += 1;
    } else if (item.status === 'failed') {
      failed += 1;
      completed += 1;
    } else if (item.status === 'skipped' || item.status === 'cancelled') {
      skipped += 1;
      completed += 1;
    } else if (item.status === 'running') {
      running += 1;
    }
  }
  return {
    total: items.length,
    completed,
    succeeded,
    failed,
    skipped,
    running,
    concurrency,
    errorPolicy,
    items: items.map((it) => ({ ...it })),
  };
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return;
  await new Promise<void>((resolvePromise) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolvePromise();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolvePromise();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function makeSilentItemExecution(
  parent: Execution,
  subPrepared: PreparedRun,
  signal: AbortSignal,
): Execution & { getCapturedText(): string } {
  let text = '';
  let lastText = '';
  return {
    ...parent,
    prepared: subPrepared,
    signal,
    delta: (chunk: string) => {
      text += chunk;
    },
    archiveInterimText: () => {
      if (text.trim()) {
        lastText = text;
        text = '';
      }
    },
    reasoningDelta: undefined,
    callTool: parent.callTool,
    ask: parent.ask,
    // Suppress nested RunSteps so a 50-item map never floods the 120-step ring buffer.
    recordStep: undefined,
    recordUiBlock: undefined,
    phase: parent.phase,
    trackWorkBranch: parent.trackWorkBranch,
    getCapturedText: () => (text.trim() ? text : lastText),
  } as Execution & { getCapturedText(): string };
}

/**
 * Executes a `kind: 'map'` DAG step across an upstream JSON array or authorized
 * workspace `project_glob`, updating progress in place on a single RunStep.
 */
export async function executeMapStepNode(params: {
  store: Store;
  step: FlowGraphStep;
  iteration: number;
  values: Readonly<Record<string, unknown>>;
  upstreamText: string;
  entries: ReadonlyMap<string, StepRuntimeEntry>;
  execution: Execution;
  executeModelStep: ModelStepExecutor;
  onDirectModelUsage: (usage: RunUsage | undefined) => void;
  onMapProgress: (progress: FlowMapProgress, force?: boolean) => void;
  aclStore?: RemoteAclStore;
  dataRoot?: string;
  checkMidRunBudget?: () => void;
}): Promise<StepExecutionOutcome> {
  const {
    store,
    step,
    iteration,
    values,
    upstreamText,
    entries,
    execution,
    executeModelStep,
    onDirectModelUsage,
    onMapProgress,
    aclStore,
    dataRoot,
    checkMidRunBudget,
  } = params;

  const source: FlowMapSource = step.mapSource ?? { kind: 'upstream_array' };
  const maxItems = Math.min(FLOW_MAP_MAX_ITEMS, Math.max(1, step.mapMaxItems ?? FLOW_MAP_DEFAULT_MAX_ITEMS));
  const configuredConcurrency = Math.min(
    FLOW_MAP_MAX_CONCURRENCY,
    Math.max(FLOW_MAP_MIN_CONCURRENCY, step.mapConcurrency ?? FLOW_MAP_DEFAULT_CONCURRENCY),
  );
  // Clamp non-owner principals with an active quota to serial execution (concurrency = 1)
  // so 4 parallel workers cannot race past a tight daily token or monthly USD budget simultaneously.
  const callerPolicy = aclStore ? resolveEffectiveRunPolicy(aclStore, execution.run) : undefined;
  const hasActiveNonOwnerQuota = Boolean(
    callerPolicy &&
      !isOwnerPolicy(callerPolicy) &&
      callerPolicy.quota &&
      (callerPolicy.quota.dailyTokenLimit !== undefined || callerPolicy.quota.monthlyUsdHardCap !== undefined),
  );
  const effectiveConfiguredConcurrency = hasActiveNonOwnerQuota ? 1 : configuredConcurrency;
  const errorPolicy: FlowMapErrorPolicy = step.mapErrorPolicy ?? 'continue_on_error';
  const maxRetries = Math.min(FLOW_MAP_MAX_ITEM_RETRIES, Math.max(0, step.mapItemRetries ?? 0));
  const outputKey = step.mapOutputKey?.trim() || `${step.id}_items`;
  const flowId =
    typeof execution.prepared.metadata?.flowId === 'string'
      ? execution.prepared.metadata.flowId
      : execution.run.request.executor.id;

  const answerSpec = parseFlowAnswerSpec(step.answerSpec);
  if (answerSpec.problems.length > 0) {
    return { status: 'failed', error: `INVALID_ANSWER_SPEC: ${answerSpec.problems[0]!.message}` };
  }

  let items: NormalizedMapItem[];
  if (source.kind === 'project_glob') {
    const files = resolveMapProjectGlobFiles({
      store,
      run: execution.run,
      source,
      maxItems,
      aclStore,
      dataRoot,
      enforceLimit: true,
    });
    items = files.map((file, index) => ({
      index,
      label: clipItemLabel(file.relPath),
      rawItem: file.relPath,
      itemPath: file.relPath,
      itemName: file.name,
      isGlobFile: true,
    }));
  } else {
    items = resolveUpstreamArrayItems({
      source,
      values,
      upstreamText,
      entries,
      maxItems,
    });
  }

  if (items.length === 0) {
    const emptyProgress: FlowMapProgress = {
      total: 0,
      completed: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      running: 0,
      concurrency: effectiveConfiguredConcurrency,
      errorPolicy,
      items: [],
    };
    onMapProgress(emptyProgress, true);
    const jsonOutput = buildBoundedMapOutputJson([]);
    return {
      status: 'succeeded',
      output: jsonOutput,
      typedAnswer: { [outputKey]: jsonOutput },
      mapProgress: emptyProgress,
    };
  }

  const concurrency = Math.min(effectiveConfiguredConcurrency, items.length);
  const itemStatuses: FlowMapItemStatus[] = items.map((item) => ({
    index: item.index,
    label: item.label,
    status: 'pending',
  }));
  const settledOutputs: Array<MapItemSettledOutput | undefined> = new Array(items.length).fill(undefined);

  let lastProgressFlushAt = 0;
  let trailingProgressTimer: ReturnType<typeof setTimeout> | undefined;
  const clearTrailingProgressTimer = () => {
    if (trailingProgressTimer) {
      clearTimeout(trailingProgressTimer);
      trailingProgressTimer = undefined;
    }
  };
  const emitProgress = (force = false) => {
    const nowMs = Date.now();
    const elapsed = nowMs - lastProgressFlushAt;
    if (!force && elapsed < PROGRESS_THROTTLE_MS) {
      if (!trailingProgressTimer) {
        trailingProgressTimer = setTimeout(() => {
          trailingProgressTimer = undefined;
          lastProgressFlushAt = Date.now();
          onMapProgress(buildProgressSnapshot(itemStatuses, concurrency, errorPolicy), false);
        }, PROGRESS_THROTTLE_MS - elapsed);
        trailingProgressTimer.unref?.();
      }
      return;
    }
    clearTrailingProgressTimer();
    lastProgressFlushAt = nowMs;
    onMapProgress(buildProgressSnapshot(itemStatuses, concurrency, errorPolicy), force);
  };
  emitProgress(true);

  const baseSystem = execution.prepared.systemSegments
    ? renderSystemSegments(execution.prepared.systemSegments)
    : execution.prepared.messages
        .filter((m) => m.role === 'system')
        .map((m) => m.content)
        .join('\n\n');

  const runInWorkBranch = <T>(fn: () => Promise<T>): Promise<T> =>
    execution.trackWorkBranch ? execution.trackWorkBranch(fn) : fn();

  const mapFailController = new AbortController();
  const combinedSignal = AbortSignal.any([execution.signal, mapFailController.signal]);

  let nextIdx = 0;
  let firstFailError: string | undefined;
  let quotaError: HostError | undefined;
  let pausedError: HostError | undefined;
  const isScheduledOrWebhook = isScheduledOrWebhookFlowRun(execution.run);

  const recordItemTerminal = (
    item: NormalizedMapItem,
    status: 'succeeded' | 'failed' | 'skipped' | 'cancelled',
    startedAt: number,
    attempt: number,
    details?: { output?: string; typedAnswer?: FlowAnswerRecord; error?: string },
  ) => {
    const durationMs = Math.max(0, Date.now() - startedAt);
    itemStatuses[item.index] = {
      index: item.index,
      label: item.label,
      status,
      durationMs,
      ...(attempt > 0 ? { retries: attempt } : {}),
      ...(details?.error ? { error: details.error } : {}),
    };
    settledOutputs[item.index] = {
      index: item.index,
      label: item.label,
      status,
      durationMs,
      ...(attempt > 0 ? { retries: attempt } : {}),
      ...(details?.output !== undefined ? { output: details.output } : {}),
      ...(details?.typedAnswer ? { typedAnswer: details.typedAnswer } : {}),
      ...(details?.error ? { error: details.error } : {}),
    };
    emitProgress(false);
  };

  const executeSingleItem = async (item: NormalizedMapItem): Promise<void> => {
    const itemStartedAt = Date.now();
    itemStatuses[item.index] = { index: item.index, label: item.label, status: 'running' };
    emitProgress(false);

    const itemValues: Record<string, unknown> = {
      ...values,
      item: item.rawItem,
      item_index: item.index + 1,
      item_total: items.length,
      item_path: item.itemPath,
      item_name: item.itemName,
    };
    const rendered = renderFlowTemplate(step.instruction, itemValues, { strict: true });
    if (rendered.missing.length > 0) {
      const errText = `FLOW_TEMPLATE_MISSING_FIELD: ${rendered.missing.join(', ')}`;
      recordItemTerminal(item, 'failed', itemStartedAt, 0, { error: clipItemError(errText) });
      if (!firstFailError) firstFailError = errText;
      if (errorPolicy === 'fail_fast') mapFailController.abort();
      return;
    }

    const itemContextLine = item.isGlobFile
      ? `Target file (${item.index + 1}/${items.length}): ${item.itemPath}`
      : `Target item (${item.index + 1}/${items.length}):\n${
          typeof item.rawItem === 'string' ? item.rawItem : JSON.stringify(item.rawItem, null, 2)
        }`;

    const promptLines = [
      `Execute Flow map step "${step.title || step.id}" for item ${item.index + 1} of ${items.length}.`,
      `Step instruction:\n${rendered.text}`,
      itemContextLine,
      ...(answerSpec.fields.length > 0
        ? [
            'REQUIRED STRUCTURED OUTPUT: End your response with a valid JSON object matching these exact fields:',
            formatFlowAnswerInstructions(answerSpec.fields),
          ]
        : []),
    ];
    const baseUserMessage: PromptMessage = { role: 'user', content: promptLines.join('\n\n') };

    let attempt = 0;
    let lastError = 'FLOW_MAP_ITEM_FAILED';

    while (attempt <= maxRetries) {
      if (execution.signal.aborted) {
        recordItemTerminal(item, 'cancelled', itemStartedAt, attempt);
        return;
      }
      if (mapFailController.signal.aborted) {
        recordItemTerminal(item, 'skipped', itemStartedAt, attempt);
        return;
      }

      if (attempt > 0) {
        try {
          checkMidRunBudget?.();
        } catch (err) {
          if (err instanceof HostError && err.code === 'QUOTA_EXCEEDED') {
            quotaError = err;
            mapFailController.abort(err);
            recordItemTerminal(item, 'failed', itemStartedAt, attempt, { error: 'QUOTA_EXCEEDED' });
            return;
          }
          throw err;
        }
      }

      try {
        const messages: PreparedRun['messages'] = [{ role: 'system', content: baseSystem }, baseUserMessage];
        let succeeded = false;
        let finalText = '';
        let finalTyped: FlowAnswerRecord | undefined;
        let attemptError = 'FLOW_MAP_ITEM_FAILED';

        const maxAnswerTries = answerSpec.fields.length > 0 ? 2 : 1;
        for (let ansTry = 0; ansTry < maxAnswerTries; ansTry++) {
          if (ansTry > 0 && checkMidRunBudget) checkMidRunBudget();
          const subPrepared: PreparedRun = {
            ...execution.prepared,
            messages: [...messages],
            metadata: {
              ...execution.prepared.metadata,
              hasImages: false,
              activeDagStepId: step.id,
              activeDagIteration: iteration,
              activeMapItemIndex: item.index,
              activeMapItemLabel: item.label,
            },
          };
          const subExec = makeSilentItemExecution(execution, subPrepared, combinedSignal);
          const res = await runInWorkBranch(() => executeModelStep(subExec));
          onDirectModelUsage(extractUsageFromResult(res.data));
          try {
            checkMidRunBudget?.();
          } catch (err) {
            if (err instanceof HostError && err.code === 'QUOTA_EXCEEDED') {
              quotaError = err;
              mapFailController.abort(err);
              recordItemTerminal(item, 'failed', itemStartedAt, attempt, { error: 'QUOTA_EXCEEDED' });
              return;
            }
            throw err;
          }

          if (execution.signal.aborted) {
            recordItemTerminal(item, 'cancelled', itemStartedAt, attempt);
            return;
          }
          if (mapFailController.signal.aborted) {
            recordItemTerminal(item, 'skipped', itemStartedAt, attempt);
            return;
          }

          if ((res.status && res.status !== 'succeeded') || isCancellationCode(res.error)) {
            attemptError = res.error ?? 'FLOW_MAP_ITEM_FAILED';
            break;
          }

          const outText = (res.text ?? subExec.getCapturedText() ?? '').trim();
          if (answerSpec.fields.length === 0) {
            finalText = outText;
            succeeded = true;
            break;
          }

          const jsonObj = extractLastJsonObject(outText);
          const checked = validateFlowAnswer(answerSpec, jsonObj);
          if (checked.ok) {
            finalText = outText;
            finalTyped = checked.value;
            succeeded = true;
            break;
          }

          attemptError = `FLOW_ANSWER_INVALID: ${checked.errors.join('; ')}`;
          if (ansTry + 1 < maxAnswerTries) {
            messages.push(
              { role: 'assistant', content: outText || '(empty response)' },
              {
                role: 'user',
                content: [
                  `Your previous output failed typed field validation: ${checked.errors.join('; ')}.`,
                  'Please return ONLY a corrected valid JSON object matching these exact fields:',
                  formatFlowAnswerInstructions(answerSpec.fields),
                ].join('\n\n'),
              },
            );
          }
        }

        if (succeeded) {
          recordItemTerminal(item, 'succeeded', itemStartedAt, attempt, {
            output: finalText,
            ...(finalTyped ? { typedAnswer: finalTyped } : {}),
          });
          return;
        }
        lastError = attemptError;
      } catch (err) {
        if (err instanceof HostError && err.code === 'QUOTA_EXCEEDED') {
          quotaError = err;
          mapFailController.abort(err);
          recordItemTerminal(item, 'failed', itemStartedAt, attempt, { error: 'QUOTA_EXCEEDED' });
          return;
        }
        if (err instanceof HostError && err.code === 'FLOW_PAUSED') {
          pausedError = err;
          mapFailController.abort(err);
          return;
        }
        if (isCancellationError(err, execution.signal)) {
          recordItemTerminal(item, 'cancelled', itemStartedAt, attempt);
          return;
        }
        if (mapFailController.signal.aborted) {
          recordItemTerminal(item, 'skipped', itemStartedAt, attempt);
          return;
        }
        lastError = err instanceof HostError ? err.code : err instanceof Error ? err.message : 'FLOW_MAP_ITEM_FAILED';
      }

      if (attempt < maxRetries && !combinedSignal.aborted) {
        attempt += 1;
        await sleepAbortable(120 * attempt, combinedSignal);
        continue;
      }

      const clippedErr = clipItemError(lastError);
      recordItemTerminal(item, 'failed', itemStartedAt, attempt, { error: clippedErr });
      if (!firstFailError) firstFailError = clippedErr;
      if (errorPolicy === 'fail_fast') mapFailController.abort();
      return;
    }
  };

  const worker = async () => {
    while (true) {
      if (execution.signal.aborted || mapFailController.signal.aborted) return;

      if (isScheduledOrWebhook) {
        const latestFlow = store.get<Flow>(STORE_TABLES.flows, flowId);
        if (latestFlow?.paused === true) {
          pausedError = new HostError('FLOW_PAUSED', { flowId });
          mapFailController.abort(pausedError);
          return;
        }
      }

      try {
        checkMidRunBudget?.();
      } catch (err) {
        if (err instanceof HostError && err.code === 'QUOTA_EXCEEDED') {
          quotaError = err;
          mapFailController.abort(err);
          return;
        }
        throw err;
      }

      const idx = nextIdx;
      if (idx >= items.length) return;
      nextIdx += 1;
      await executeSingleItem(items[idx]!);
    }
  };

  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } finally {
    clearTrailingProgressTimer();
  }

  if (pausedError) {
    for (let i = 0; i < itemStatuses.length; i++) {
      if (itemStatuses[i]!.status === 'pending' || itemStatuses[i]!.status === 'running') {
        itemStatuses[i] = { ...itemStatuses[i]!, status: 'cancelled' };
      }
    }
    emitProgress(true);
    throw pausedError;
  }

  const parentCancelled = execution.signal.aborted;
  for (let i = 0; i < itemStatuses.length; i++) {
    const cur = itemStatuses[i]!;
    if (cur.status === 'pending' || cur.status === 'running') {
      const terminalStatus = parentCancelled ? 'cancelled' : 'skipped';
      itemStatuses[i] = { ...cur, status: terminalStatus };
      settledOutputs[i] = settledOutputs[i] ?? {
        index: cur.index,
        label: cur.label,
        status: terminalStatus,
      };
    } else if (!settledOutputs[i]) {
      settledOutputs[i] = {
        index: cur.index,
        label: cur.label,
        status: cur.status === 'succeeded' ? 'succeeded' : cur.status === 'failed' ? 'failed' : cur.status,
        ...(cur.error ? { error: cur.error } : {}),
        ...(cur.durationMs !== undefined ? { durationMs: cur.durationMs } : {}),
      };
    }
  }

  const finalProgress = buildProgressSnapshot(itemStatuses, concurrency, errorPolicy);
  onMapProgress(finalProgress, true);

  if (parentCancelled) {
    return { status: 'cancelled', mapProgress: finalProgress };
  }

  const finalResults = settledOutputs.map(
    (entry, idx): MapItemSettledOutput => entry ?? { index: idx, label: items[idx]!.label, status: 'skipped' },
  );
  const jsonOutput = buildBoundedMapOutputJson(finalResults, MAX_STEP_OUTPUT_CHARS);

  if (quotaError) {
    return {
      status: 'failed',
      error: 'QUOTA_EXCEEDED',
      output: jsonOutput,
      typedAnswer: { [outputKey]: jsonOutput },
      mapProgress: finalProgress,
    };
  }

  if (errorPolicy === 'fail_fast' && finalProgress.failed > 0) {
    return {
      status: 'failed',
      error: firstFailError ?? 'FLOW_MAP_ITEM_FAILED',
      output: jsonOutput,
      typedAnswer: { [outputKey]: jsonOutput },
      mapProgress: finalProgress,
    };
  }

  return {
    status: 'succeeded',
    output: jsonOutput,
    typedAnswer: { [outputKey]: jsonOutput },
    mapProgress: finalProgress,
  };
}
