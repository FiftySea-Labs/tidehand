import {
  HostError,
  type Data,
  type Execution,
  type ModelSelection,
  type Run,
  type Runs,
  type RunStep,
  type Store,
} from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import type {
  RunStepSubagentMeta,
  SubagentConfigOrigin,
  SubagentExecutionRecord,
  SubagentRuntimePolicy,
} from '../../../shared/subagents';
import { redactOutboundText } from '../../diagnostics/redact';
import { resolveActiveProjectForRun } from '../../policy/workspace-scope';
import type { PrincipalAclPolicy } from '../../remote/acl';
import type { Attachments } from '../attachments';
import type { AsyncBotTaskRecord } from '../bot-collab-tools';
import { buildRunCurrentStepSummary } from '../bot-observability';
import type { Bots } from '../bots';
import { digest, id, terminal } from '../common';
import {
  appendRunReadFilePaths,
  mirrorChildDeliverablesToCaller,
  validateOutboundHandoffFiles,
  type DelegationArtifactSummary,
} from '../delegation-artifacts';
import { parseToolArguments } from '../tool-registry';
import {
  extractPreservedParentOrigin,
  isExternalGroupChannel,
  isNativeGroupChatRun,
  isNonOwnerRun,
  isUnattendedFailClosedRun,
  resolveDelegationScope,
} from '../trusted-policy';
import type { ReadGrantRow } from '../workspace/path-policy';
import { buildSanitizedParentSummary, fitSectionsToBudget } from './budget';
import { isReadOnlyToolProfile } from './presets';
import {
  MAX_SUBAGENT_BATCH_OUTPUT_CHARS,
  normalizeRunSubagentInput,
  RUN_SUBAGENT_SPEC,
  runSubagentSchema,
  type NormalizedSubagentTask,
} from './schema';
import {
  countActiveEphemeralChildren,
  markSubagentExecutionTimedOut,
  MAX_ACTIVE_EPHEMERAL_CHILDREN,
  putSubagentExecution,
  registerAsyncSubagentTimeout,
  resolveRunModelId,
} from './store';
import { buildSubagentRuntimePolicy } from './tool-filter';

const LIVE_MIRROR_POLL_MS = 500;

export interface ExecuteRunSubagentDeps {
  readonly store: Store;
  readonly runs: Runs;
  readonly bots: () => Bots;
  readonly attachments?: Attachments;
  readonly activeGrants?: readonly ReadGrantRow[];
  readonly dataRoot?: string;
  readonly execution: Execution;
  readonly key: string;
  readonly input: Data;
  readonly intent: () => void;
  readonly principalPolicy?: PrincipalAclPolicy;
  readonly consumeStepLimitFlag?: (runId: string) => boolean;
}

interface SingleChildOutcome {
  readonly task: NormalizedSubagentTask;
  readonly subagentId: string;
  readonly childRunId: string;
  readonly policy: SubagentRuntimePolicy;
  readonly status: 'succeeded' | 'partial' | 'failed' | 'cancelled';
  readonly rawOutput: string;
  readonly stepLimitReached: boolean;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly steps: number;
  readonly modelId?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly artifacts: DelegationArtifactSummary[];
  readonly error?: string;
  readonly errorDetail?: Run['errorDetail'];
}

function mapStepStatus(runStatus: string): RunStep['status'] {
  if (runStatus === 'succeeded' || runStatus === 'partial') return 'confirmed';
  if (runStatus === 'failed' || runStatus === 'cancelled' || runStatus === 'interrupted') return 'failed';
  return 'running';
}

function compactSummaryLine(raw: string | undefined, maxLen = 180): string | undefined {
  if (!raw) return undefined;
  const cleaned = redactOutboundText(raw.replace(/\s+/g, ' ').trim());
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function buildInheritedModelOverride(
  execution: Execution,
  effort: NormalizedSubagentTask['effort'],
): ModelSelection | undefined {
  const base = execution.run.request.modelOverride ?? execution.prepared.selection;
  if (!base) return undefined;
  return effort ? { ...base, effort } : base;
}

export function normalizeSubagentTerminalStatus(
  runStatus: string,
  stepLimitReached: boolean,
  timedOut: boolean,
  hasOutput: boolean,
): 'succeeded' | 'partial' | 'failed' | 'cancelled' {
  if (timedOut) return hasOutput ? 'partial' : 'failed';
  if (runStatus === 'succeeded') return stepLimitReached ? 'partial' : 'succeeded';
  if (runStatus === 'partial') return 'partial';
  if (runStatus === 'cancelled' || runStatus === 'interrupted') return 'cancelled';
  return 'failed';
}

export async function executeRunSubagentTool(deps: ExecuteRunSubagentDeps): Promise<Data> {
  const { store, runs, bots, attachments, activeGrants, dataRoot, execution, key, input, intent, principalPolicy } =
    deps;
  const run = execution.run;

  if (run.request.origin?.ephemeralSubagent === true || run.request.origin?.sideThread === true) {
    throw new HostError('SUBAGENT_NESTING_FORBIDDEN', {
      reason: 'Ephemeral subagents and side threads cannot spawn nested subagents.',
    });
  }
  if (run.request.executor.kind !== 'bot' || run.request.trigger !== 'bot_message') {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName: RUN_SUBAGENT_SPEC.name,
      reason: 'Interactive bot messages only.',
    });
  }
  if (run.request.origin?.readOnlyOnly === true) {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName: RUN_SUBAGENT_SPEC.name,
      reason: 'Read-only runs cannot spawn subagents.',
    });
  }
  const isGroupChannel = isExternalGroupChannel(run);
  const isNativeGroupChat = isNativeGroupChatRun(run);
  if (isNonOwnerRun(run, principalPolicy) || isGroupChannel || isNativeGroupChat) {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName: RUN_SUBAGENT_SPEC.name,
      reason: 'Owner 1:1 conversations only.',
    });
  }

  const parsed = parseToolArguments(RUN_SUBAGENT_SPEC.name, runSubagentSchema, input, RUN_SUBAGENT_SPEC.inputSchema);
  const normalized = normalizeRunSubagentInput(parsed);
  const callerBotId = run.request.executor.id;
  const callerSessionId =
    typeof run.request.target.sessionId === 'string' && run.request.target.sessionId.trim()
      ? run.request.target.sessionId.trim()
      : undefined;
  const callerScope = resolveDelegationScope(run);
  const parentOrigin = run.request.origin ?? {};
  const parentPlanMode = execution.prepared.metadata?.planMode === true;
  const parentReadOnly = parentOrigin.readOnlyOnly === true || parentPlanMode;

  if (parentPlanMode) {
    const writeReq = normalized.tasks.find((t) => !isReadOnlyToolProfile(t.toolProfile));
    if (writeReq) {
      throw new HostError('PLAN_MODE_READ_ONLY', {
        toolName: RUN_SUBAGENT_SPEC.name,
        hint: `Plan Mode is active. Subagent "${writeReq.role}" requested "${writeReq.toolProfile}"; use a read-only profile or preset while in Plan Mode.`,
      });
    }
  }

  const activeCount = countActiveEphemeralChildren(store, runs, callerBotId, callerSessionId);
  const availableSlots = MAX_ACTIVE_EPHEMERAL_CHILDREN - activeCount;
  if (
    (normalized.mode === 'sync' && availableSlots <= 0) ||
    (normalized.mode === 'async' && activeCount + normalized.tasks.length > MAX_ACTIVE_EPHEMERAL_CHILDREN)
  ) {
    throw new HostError('SUBAGENT_LIMIT_EXCEEDED', {
      limit: MAX_ACTIVE_EPHEMERAL_CHILDREN,
      active: activeCount,
      requested: normalized.tasks.length,
    });
  }

  // Validate all outbound attachment paths up front before launching any child run.
  const validatedReadPathsByIdx = new Map<number, { paths: string[]; names: string[] }>();
  for (const task of normalized.tasks) {
    if (!task.attachmentPaths?.length) continue;
    const validated = await validateOutboundHandoffFiles({
      store,
      execution,
      activeGrants: activeGrants ?? [],
      attachmentPaths: task.attachmentPaths,
      principalPolicy,
      dataRoot,
    });
    validatedReadPathsByIdx.set(task.index, {
      paths: validated.map((f) => f.realPath),
      names: validated.map((f) => f.name),
    });
  }

  const selfBot = bots().active(callerBotId);
  intent();

  const batchId = `subbatch_${digest([key, run.id]).slice(0, 12)}`;
  const batchStartedAt = Date.now();
  const preservedParentOrigin: Data = {
    ...extractPreservedParentOrigin(parentOrigin),
    ...(isUnattendedFailClosedRun(run) ? { unattended: true } : {}),
  };
  const rawWakeupDepth = parentOrigin.delegationWakeupDepth;
  const wakeupDepth =
    typeof rawWakeupDepth === 'number' && Number.isFinite(rawWakeupDepth) ? Math.max(0, Math.trunc(rawWakeupDepth)) : 0;

  // Build parent summary once if any task asks for `contextMode: 'parent_summary'`.
  const needsParentSummary = normalized.tasks.some((t) => t.contextMode === 'parent_summary');
  const sharedParentSummary = needsParentSummary
    ? buildSanitizedParentSummary(store, callerBotId, callerSessionId)
    : undefined;

  const launchChild = (task: NormalizedSubagentTask) => {
    const subagentId = `sub_${digest([key, String(task.index)]).slice(0, 12)}`;
    const policy = buildSubagentRuntimePolicy({
      toolProfile: task.toolProfile,
      parentReadOnly,
      allowedTools: task.allowedTools,
      disallowedTools: task.disallowedTools,
    });
    const config: SubagentConfigOrigin = {
      subagentId,
      batchId,
      role: task.role,
      ...(task.preset ? { preset: task.preset } : {}),
      ...(task.instructions ? { instructions: task.instructions } : {}),
      toolProfile: policy.toolProfile,
      contextMode: task.contextMode,
      includeWorkspaceDocs: task.includeWorkspaceDocs,
      modelTier: task.modelTier,
      ...(task.effort ? { effort: task.effort } : {}),
      maxSteps: task.maxSteps,
      maxOutputChars: task.maxOutputChars,
      timeoutSeconds: task.timeoutSeconds,
      mode: normalized.mode,
    };
    const handoff = validatedReadPathsByIdx.get(task.index);
    const inheritedOverride =
      task.modelTier === 'inherit' ? buildInheritedModelOverride(execution, task.effort) : undefined;
    const isAsync = normalized.mode === 'async';
    const startedAt = Date.now();

    const childRun = runs.start({
      requestId: `subagent:${digest([key, String(task.index)])}`,
      trigger: 'object_call',
      executor: { kind: 'bot', id: selfBot.id },
      target: {},
      input: {
        text: task.task,
        ...(task.contextMode === 'parent_summary' && sharedParentSummary ? { parentSummary: sharedParentSummary } : {}),
      },
      parentRunId: run.id,
      ...(isAsync ? { detachFromParent: true } : {}),
      ...(inheritedOverride ? { modelOverride: inheritedOverride } : {}),
      origin: {
        ...preservedParentOrigin,
        ...(policy.mountWorkspace
          ? (() => {
              const parentProject = resolveActiveProjectForRun(store, run);
              return parentProject ? { projectId: parentProject.id } : {};
            })()
          : {}),
        callId: `${key}:${task.index}`,
        ephemeralSubagent: true,
        subagentId,
        subagentBatchId: batchId,
        subagentRole: task.role,
        ...(task.preset ? { subagentPreset: task.preset } : {}),
        subagentConfig: config as unknown as Data,
        subagentPolicy: policy as unknown as Data,
        subagentModelTier: task.modelTier,
        ...(task.effort ? { subagentEffort: task.effort } : {}),
        subagentMaxSteps: task.maxSteps,
        ...(policy.hasCustomToolFilter ? { subagentHasCustomToolFilter: true } : {}),
        mountWorkspace: policy.mountWorkspace,
        ...(policy.readOnlyOnly ? { readOnlyOnly: true } : {}),
        ...(isAsync ? { asyncTask: true } : {}),
        ...(handoff?.paths.length
          ? { subagentReadFilePaths: handoff.paths, subagentReadFileNames: handoff.names }
          : {}),
        caller: run.request.executor,
        ...(callerSessionId ? { parentSessionId: callerSessionId } : {}),
      },
    });

    const execRecord: SubagentExecutionRecord = {
      id: subagentId,
      batchId,
      parentBotId: callerBotId,
      ...(callerSessionId ? { parentSessionId: callerSessionId } : {}),
      parentRunId: run.id,
      childRunId: childRun.id,
      role: task.role,
      ...(task.preset ? { preset: task.preset } : {}),
      toolProfile: policy.toolProfile,
      readOnly: policy.readOnlyOnly,
      mode: normalized.mode,
      modelTier: task.modelTier,
      ...(task.effort ? { effort: task.effort } : {}),
      maxSteps: task.maxSteps,
      stepsCount: 0,
      status: childRun.status,
      requestSummary: task.task.slice(0, 200),
      createdAt: startedAt,
      updatedAt: startedAt,
    };
    putSubagentExecution(store, execRecord);

    const baseMeta: RunStepSubagentMeta = {
      subagentId,
      batchId,
      childRunId: childRun.id,
      role: task.role,
      ...(task.preset ? { preset: task.preset } : {}),
      toolProfile: policy.toolProfile,
      mode: normalized.mode,
      readOnly: policy.readOnlyOnly,
      maxSteps: task.maxSteps,
      stepsCount: 0,
    };
    const asyncSummary = isAsync ? compactSummaryLine(task.task, 140) : undefined;
    execution.recordStep?.({
      id: `subagent:${childRun.id}`,
      kind: 'child_run',
      name: RUN_SUBAGENT_SPEC.name,
      label: task.role,
      status: isAsync ? 'confirmed' : 'running',
      startedAt,
      ...(isAsync ? { endedAt: startedAt } : {}),
      ...(asyncSummary ? { summary: asyncSummary } : {}),
      inputPreview: task.task.slice(0, 180),
      subagent: baseMeta,
    });

    return { subagentId, childRun, policy, config, startedAt, baseMeta };
  };

  // Async mode: launch all tasks immediately, attach timeout guard + async_bot_tasks records, return receipts.
  if (normalized.mode === 'async') {
    const launchedTasks: Data[] = [];
    for (const task of normalized.tasks) {
      const { subagentId, childRun, policy, startedAt } = launchChild(task);
      const asyncTaskId = `task_${id()}`;
      const record: AsyncBotTaskRecord = {
        id: asyncTaskId,
        parentBotId: callerBotId,
        ...(callerSessionId ? { parentSessionId: callerSessionId } : {}),
        parentRunId: run.id,
        ownerPrincipalId: callerScope.principalId,
        callerScopeKey: callerScope.scopeKey,
        targetBotId: selfBot.id,
        targetBotName: `${task.role} (Subagent)`,
        childRunId: childRun.id,
        requestSummary: task.task.slice(0, 200),
        status: childRun.status,
        createdAt: startedAt,
        updatedAt: startedAt,
        notifyOnComplete: normalized.notifyOnComplete,
        wakeupDepth,
        readOnly: policy.readOnlyOnly,
        maxOutputChars: task.maxOutputChars,
        taskKind: 'subagent',
        batchId,
        subagentRole: task.role,
        ...(task.preset ? { subagentPreset: task.preset } : {}),
        toolProfile: policy.toolProfile,
        ...(Object.keys(preservedParentOrigin).length ? { parentOrigin: preservedParentOrigin } : {}),
      };
      store.put<AsyncBotTaskRecord>(STORE_TABLES.async_bot_tasks, record);

      // Guard async subagents with a best-effort hard timeout that records timedOut and cancels stalled runs.
      registerAsyncSubagentTimeout(childRun.id, task.timeoutSeconds, () => {
        markSubagentExecutionTimedOut(store, childRun.id);
        const live = runs.get(childRun.id);
        if (live && !terminal.has(live.status)) {
          runs.cancel(childRun.id);
        }
      });

      launchedTasks.push({
        taskId: asyncTaskId,
        subagentId,
        childRunId: childRun.id,
        role: task.role,
        ...(task.preset ? { preset: task.preset } : {}),
        toolProfile: policy.toolProfile,
        readOnly: policy.readOnlyOnly,
        status: childRun.status,
      });
    }
    return {
      started: true,
      batchId,
      mode: 'async',
      notifyOnComplete: normalized.notifyOnComplete,
      tasks: launchedTasks,
    };
  }

  // Sync mode: execute batch with semaphore concurrency bounded by available slots (<= 4).
  const concurrency = Math.max(1, Math.min(availableSlots, normalized.tasks.length));
  const outcomes = new Array<SingleChildOutcome>(normalized.tasks.length);
  let cursor = 0;

  const runSingleSync = async (task: NormalizedSubagentTask): Promise<SingleChildOutcome> => {
    const { subagentId, childRun, policy, startedAt, baseMeta } = launchChild(task);
    const childAbort = new AbortController();
    let timedOut = false;

    const onParentAbort = () => {
      runs.cancel(childRun.id);
      childAbort.abort();
    };
    if (execution.signal.aborted) {
      onParentAbort();
    } else {
      execution.signal.addEventListener('abort', onParentAbort, { once: true });
    }

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      runs.cancel(childRun.id);
      childAbort.abort();
    }, task.timeoutSeconds * 1000);
    timeoutTimer.unref?.();

    let lastMirrorSig = '';
    const mirrorTimer = setInterval(() => {
      const live = runs.get(childRun.id);
      if (!live) return;
      const stepsCount = live.totalStepCount ?? live.steps?.length ?? 0;
      const stepSummaryObj = buildRunCurrentStepSummary(live);
      const latestActivity = stepSummaryObj?.label || stepSummaryObj?.name;
      const modelId = resolveRunModelId(live);
      const sig = `${live.status}|${stepsCount}|${latestActivity ?? ''}|${modelId ?? ''}`;
      if (sig === lastMirrorSig) return;
      lastMirrorSig = sig;
      execution.recordStep?.({
        id: `subagent:${childRun.id}`,
        kind: 'child_run',
        name: RUN_SUBAGENT_SPEC.name,
        label: task.role,
        status: mapStepStatus(live.status),
        startedAt,
        summary: latestActivity,
        subagent: {
          ...baseMeta,
          stepsCount,
          ...(latestActivity ? { latestActivity } : {}),
          ...(modelId ? { modelId } : {}),
        },
      });
    }, LIVE_MIRROR_POLL_MS);
    mirrorTimer.unref?.();

    let settled: Run | undefined;
    try {
      settled = await runs.wait(childRun.id, childAbort.signal);
    } catch {
      // Fall back to latest stored run snapshot when cancelled or timed out.
      settled = runs.get(childRun.id);
    } finally {
      clearTimeout(timeoutTimer);
      clearInterval(mirrorTimer);
      execution.signal.removeEventListener('abort', onParentAbort);
    }

    const finalRun = settled ?? runs.get(childRun.id) ?? childRun;
    const endedAt = finalRun.endedAt ?? Date.now();
    const durationMs = finalRun.timing?.durationMs ?? Math.max(0, endedAt - startedAt);
    const steps = finalRun.totalStepCount ?? finalRun.steps?.length ?? 0;
    const modelId = resolveRunModelId(finalRun);
    const stepLimitReached =
      deps.consumeStepLimitFlag?.(childRun.id) === true ||
      finalRun.result?.subagentStepLimitReached === true ||
      finalRun.error === 'SUBAGENT_STEP_LIMIT_EXCEEDED';
    const rawOutput = finalRun.text?.trim() ?? '';
    const status = normalizeSubagentTerminalStatus(finalRun.status, stepLimitReached, timedOut, rawOutput.length > 0);
    const error = timedOut
      ? 'SUBAGENT_TIMEOUT'
      : typeof finalRun.error === 'string' && finalRun.error.trim()
        ? finalRun.error.trim()
        : undefined;

    const mirrored =
      (status === 'succeeded' || status === 'partial') && attachments
        ? mirrorChildDeliverablesToCaller({
            store,
            attachments,
            childRunId: childRun.id,
            callerBotId,
            callerSessionId,
            principalId: callerScope.principalId,
            allowHostAttachmentPaths: !callerScope.isIsolatedFromOwner && !isGroupChannel,
          })
        : { artifacts: [] as DelegationArtifactSummary[], mirroredMetas: [] };
    if (mirrored.artifacts.length > 0) {
      appendRunReadFilePaths(execution, mirrored.artifacts);
    }

    const finalSummary = compactSummaryLine(rawOutput || error);
    execution.recordStep?.({
      id: `subagent:${childRun.id}`,
      kind: 'child_run',
      name: RUN_SUBAGENT_SPEC.name,
      label: task.role,
      status: status === 'succeeded' || status === 'partial' ? 'confirmed' : 'failed',
      startedAt,
      endedAt,
      ...(finalSummary ? { summary: finalSummary } : {}),
      ...(error && status !== 'succeeded' && status !== 'partial' ? { error } : {}),
      subagent: {
        ...baseMeta,
        stepsCount: steps,
        ...(modelId ? { modelId } : {}),
        ...(finalSummary ? { latestActivity: finalSummary } : {}),
        ...(stepLimitReached ? { stepLimitReached: true } : {}),
        ...(timedOut ? { timedOut: true } : {}),
      },
    });

    const existingExec = store.get<SubagentExecutionRecord>(STORE_TABLES.subagent_executions, subagentId);
    if (existingExec) {
      putSubagentExecution(store, {
        ...existingExec,
        status,
        stepsCount: steps,
        durationMs,
        endedAt,
        updatedAt: Date.now(),
        ...(modelId ? { modelId } : {}),
        ...(finalSummary ? { resultExcerpt: finalSummary } : {}),
        ...(typeof finalRun.usage?.inputTokens === 'number' ? { inputTokens: finalRun.usage.inputTokens } : {}),
        ...(typeof finalRun.usage?.outputTokens === 'number' ? { outputTokens: finalRun.usage.outputTokens } : {}),
        ...(stepLimitReached ? { stepLimitReached: true } : {}),
        ...(timedOut ? { timedOut: true } : {}),
        ...(error ? { error } : {}),
        ...(finalRun.errorDetail ? { errorDetail: finalRun.errorDetail } : {}),
      });
    }

    return {
      task,
      subagentId,
      childRunId: childRun.id,
      policy,
      status,
      rawOutput,
      stepLimitReached,
      timedOut,
      durationMs,
      steps,
      modelId,
      inputTokens: finalRun.usage?.inputTokens,
      outputTokens: finalRun.usage?.outputTokens,
      artifacts: mirrored.artifacts,
      error,
      errorDetail: finalRun.errorDetail,
    };
  };

  const workerLoop = async () => {
    while (true) {
      if (execution.signal.aborted) break;
      const idx = cursor;
      cursor += 1;
      if (idx >= normalized.tasks.length) break;
      outcomes[idx] = await runSingleSync(normalized.tasks[idx]!);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => workerLoop()));

  if (execution.signal.aborted) {
    throw new HostError('RUN_CANCELLED');
  }

  const settledOutcomes = outcomes.filter((item): item is SingleChildOutcome => Boolean(item));
  const budgeted = fitSectionsToBudget(
    settledOutcomes.map((item) => ({
      id: item.subagentId,
      text: item.rawOutput || (item.error ? `Error: ${item.error}` : '(completed with no text output)'),
      individualCap: item.task.maxOutputChars,
    })),
    MAX_SUBAGENT_BATCH_OUTPUT_CHARS,
  );
  const budgetById = new Map(budgeted.map((entry) => [entry.id, entry]));

  const summary = {
    total: settledOutcomes.length,
    succeeded: settledOutcomes.filter((o) => o.status === 'succeeded').length,
    partial: settledOutcomes.filter((o) => o.status === 'partial').length,
    failed: settledOutcomes.filter((o) => o.status === 'failed').length,
    cancelled: settledOutcomes.filter((o) => o.status === 'cancelled').length,
    totalDurationMs: Math.max(0, Date.now() - batchStartedAt),
  };

  return {
    batchId,
    mode: 'sync',
    summary,
    results: settledOutcomes.map((item) => {
      const fitted = budgetById.get(item.subagentId);
      return {
        subagentId: item.subagentId,
        childRunId: item.childRunId,
        role: item.task.role,
        ...(item.task.preset ? { preset: item.task.preset } : {}),
        toolProfile: item.policy.toolProfile,
        readOnly: item.policy.readOnlyOnly,
        status: item.status,
        output: fitted?.text ?? item.rawOutput,
        truncated: fitted?.truncated === true,
        ...(item.stepLimitReached ? { stepLimitReached: true } : {}),
        ...(item.timedOut ? { timedOut: true } : {}),
        ...(item.artifacts.length ? { artifacts: item.artifacts } : {}),
        stats: {
          durationMs: item.durationMs,
          steps: item.steps,
          maxSteps: item.task.maxSteps,
          ...(item.modelId ? { modelId: item.modelId } : {}),
          ...(typeof item.inputTokens === 'number' ? { inputTokens: item.inputTokens } : {}),
          ...(typeof item.outputTokens === 'number' ? { outputTokens: item.outputTokens } : {}),
        },
        ...(item.error ? { error: item.error } : {}),
        ...(item.errorDetail ? { errorDetail: item.errorDetail } : {}),
      };
    }),
  };
}
