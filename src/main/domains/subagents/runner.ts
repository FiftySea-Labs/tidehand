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
  SubagentDeliveryCheckResult,
  SubagentExecutionRecord,
  SubagentRuntimePolicy,
  SubagentWorktreeMeta,
} from '../../../shared/subagents';
import { redactOutboundText } from '../../diagnostics/redact';
import { resolveActiveProjectForRun } from '../../policy/workspace-scope';
import type { PrincipalAclPolicy } from '../../remote/acl';
import { queryPendingAttentionRecords } from '../../storage/indexed-queries';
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
import { buildSilentReworkPrompt, runZeroTokenDeliveryCheck, shouldTriggerSilentRework } from './delivery-check';
import { extractParentVerbatimUserPrompt } from './dispatch-envelope';
import { resolveRunHarnessKind, resolveSubagentTargetSelection, type SubagentTargetResolution } from './model-resolver';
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
  countTotalEphemeralChildren,
  markSubagentExecutionTimedOut,
  MAX_ACTIVE_EPHEMERAL_CHILDREN,
  MAX_TOTAL_EPHEMERAL_CHILDREN,
  putSubagentExecution,
  registerAsyncSubagentTimeout,
  resolveRunModelId,
} from './store';
import { buildSubagentRuntimePolicy } from './tool-filter';
import {
  buildSubagentWorktreeStepFields,
  decideSubagentWorktreeIsolation,
  finalizeSubagentWorktreeOnSettle,
  provisionSubagentWorktree,
} from './worktree-lifecycle';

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
  readonly harnessKind?: string;
  readonly modelId?: string;
  readonly deliveryCheck?: SubagentDeliveryCheckResult;
  readonly reworkAttempted?: boolean;
  readonly worktree?: SubagentWorktreeMeta;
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
  const totalCount = countTotalEphemeralChildren(store, runs, callerBotId, callerSessionId);
  const availableSlots = MAX_ACTIVE_EPHEMERAL_CHILDREN - activeCount;
  const availableTotalSlots = MAX_TOTAL_EPHEMERAL_CHILDREN - totalCount;
  if (
    (normalized.mode === 'sync' && (availableSlots <= 0 || availableTotalSlots <= 0)) ||
    (normalized.mode === 'async' &&
      (activeCount + normalized.tasks.length > MAX_ACTIVE_EPHEMERAL_CHILDREN ||
        totalCount + normalized.tasks.length > MAX_TOTAL_EPHEMERAL_CHILDREN))
  ) {
    throw new HostError('SUBAGENT_LIMIT_EXCEEDED', {
      limit: MAX_ACTIVE_EPHEMERAL_CHILDREN,
      totalLimit: MAX_TOTAL_EPHEMERAL_CHILDREN,
      active: activeCount,
      total: totalCount,
      requested: normalized.tasks.length,
    });
  }

  // Validate explicit heterogeneous target selections (harness/model/routeId) up front
  // so unavailable or Reserve-Floor-blocked targets fail cleanly before spawning any child.
  const resolvedTargetsByIdx = new Map<number, SubagentTargetResolution>();
  for (const task of normalized.tasks) {
    if (!task.harness && !task.model && !task.routeId) continue;
    const resolved = resolveSubagentTargetSelection(store, {
      harness: task.harness,
      model: task.model,
      routeId: task.routeId,
      effort: task.effort,
      requiresTools: task.toolProfile !== 'none',
    });
    if (resolved) resolvedTargetsByIdx.set(task.index, resolved);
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
  const primaryWorkspacePath =
    typeof execution.prepared.metadata?.workspacePath === 'string' && execution.prepared.metadata.workspacePath.trim()
      ? execution.prepared.metadata.workspacePath.trim()
      : selfBot.workspacePath;

  // Evaluate worktree isolation decisions up front so explicit `isolation: 'worktree'` on a
  // non-Git workspace fails fast with `NOT_A_GIT_REPO` before spawning any sibling children.
  const writeTaskCount = normalized.tasks.filter(
    (t) => !parentReadOnly && !isReadOnlyToolProfile(t.toolProfile),
  ).length;
  const activeWriteChildrenCount = store
    .list<SubagentExecutionRecord>(STORE_TABLES.subagent_executions)
    .filter((rec) => {
      if (rec.parentBotId !== callerBotId) return false;
      if (callerSessionId && rec.parentSessionId && rec.parentSessionId !== callerSessionId) return false;
      if (rec.readOnly) return false;
      const live = runs.get(rec.childRunId);
      return Boolean(live && !terminal.has(live.status));
    }).length;
  const concurrentWriteCount = writeTaskCount + activeWriteChildrenCount;
  const shouldIsolateByIdx = new Map<number, boolean>();
  for (const task of normalized.tasks) {
    const taskReadOnly = parentReadOnly || isReadOnlyToolProfile(task.toolProfile);
    shouldIsolateByIdx.set(
      task.index,
      decideSubagentWorktreeIsolation({
        workspacePath: primaryWorkspacePath,
        isolation: task.isolation,
        readOnly: taskReadOnly,
        concurrentWriteCount,
      }),
    );
  }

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
  // Deterministically extract verbatim triggering user prompt once for all children in this batch.
  const verbatimUserPrompt = extractParentVerbatimUserPrompt(store, run);
  const hasParallelWriteSiblings = concurrentWriteCount >= 2;

  const launchChild = async (
    task: NormalizedSubagentTask,
    launchOpts?: {
      readonly overridePrompt?: string;
      readonly reworkAttempt?: number;
      readonly subagentId?: string;
      readonly reuseWorktree?: SubagentWorktreeMeta;
    },
  ) => {
    const subagentId = launchOpts?.subagentId ?? `sub_${digest([key, String(task.index)]).slice(0, 12)}`;
    const reworkAttempt = launchOpts?.reworkAttempt ?? 0;
    const policy = buildSubagentRuntimePolicy({
      toolProfile: task.toolProfile,
      parentReadOnly,
      allowedTools: task.allowedTools,
      disallowedTools: task.disallowedTools,
    });
    let worktree: SubagentWorktreeMeta | undefined = launchOpts?.reuseWorktree;
    if (!worktree && reworkAttempt === 0 && shouldIsolateByIdx.get(task.index) && primaryWorkspacePath) {
      worktree = await provisionSubagentWorktree({
        workspacePath: primaryWorkspacePath,
        subagentId,
        baseRef: task.baseRef,
      });
    }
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
      ...(task.harness ? { requestedHarness: task.harness } : {}),
      ...(task.model ? { requestedModel: task.model } : {}),
      ...(task.routeId ? { requestedRouteId: task.routeId } : {}),
      isolation: task.isolation,
      ...(task.baseRef ? { baseRef: task.baseRef } : {}),
      ...(task.expectedDeliverables?.length ? { expectedDeliverables: task.expectedDeliverables } : {}),
      ...(task.effort ? { effort: task.effort } : {}),
      maxSteps: task.maxSteps,
      maxOutputChars: task.maxOutputChars,
      timeoutSeconds: task.timeoutSeconds,
      mode: normalized.mode,
    };
    const handoff = validatedReadPathsByIdx.get(task.index);
    const explicitTarget = resolvedTargetsByIdx.get(task.index);
    const effectiveModelOverride =
      explicitTarget?.selection ??
      (task.modelTier === 'inherit' ? buildInheritedModelOverride(execution, task.effort) : undefined);
    const initialHarnessKind = explicitTarget?.harnessKind;
    const initialModelId = explicitTarget?.resolvedModelId;
    const isAsync = normalized.mode === 'async';
    const startedAt = Date.now();
    const requestId =
      reworkAttempt > 0
        ? `subagent:${digest([key, String(task.index), 'rework', String(reworkAttempt)])}`
        : `subagent:${digest([key, String(task.index)])}`;

    const childRun = runs.start({
      requestId,
      trigger: 'object_call',
      executor: { kind: 'bot', id: selfBot.id },
      target: {},
      input: {
        text: launchOpts?.overridePrompt ?? task.task,
        ...(task.contextMode === 'parent_summary' && sharedParentSummary ? { parentSummary: sharedParentSummary } : {}),
      },
      parentRunId: run.id,
      ...(isAsync ? { detachFromParent: true } : {}),
      ...(effectiveModelOverride ? { modelOverride: effectiveModelOverride } : {}),
      origin: {
        ...preservedParentOrigin,
        ...(policy.mountWorkspace
          ? (() => {
              const parentProject = resolveActiveProjectForRun(store, run);
              return parentProject ? { projectId: parentProject.id } : {};
            })()
          : {}),
        callId: reworkAttempt > 0 ? `${key}:${task.index}:r${reworkAttempt}` : `${key}:${task.index}`,
        ephemeralSubagent: true,
        subagentId,
        subagentBatchId: batchId,
        subagentRole: task.role,
        ...(task.preset ? { subagentPreset: task.preset } : {}),
        subagentConfig: config as unknown as Data,
        subagentPolicy: policy as unknown as Data,
        subagentModelTier: task.modelTier,
        ...(initialHarnessKind ? { subagentHarnessKind: initialHarnessKind } : {}),
        ...(task.effort ? { subagentEffort: task.effort } : {}),
        subagentMaxSteps: task.maxSteps,
        ...(verbatimUserPrompt ? { subagentVerbatimUserPrompt: verbatimUserPrompt } : {}),
        ...(hasParallelWriteSiblings ? { subagentHasParallelWriteSiblings: true } : {}),
        ...(worktree ? { subagentWorktreePath: worktree.path, subagentWorktreeBranch: worktree.branch } : {}),
        ...(reworkAttempt > 0 ? { subagentReworkAttempt: reworkAttempt, notificationTier: 'L0_silent' } : {}),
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

    if (reworkAttempt === 0) {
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
        ...(initialHarnessKind ? { harnessKind: initialHarnessKind } : {}),
        ...(task.harness ? { requestedHarness: task.harness } : {}),
        ...(task.model ? { requestedModel: task.model } : {}),
        ...(task.routeId ? { requestedRouteId: task.routeId } : {}),
        ...(initialModelId ? { modelId: initialModelId } : {}),
        ...(task.effort ? { effort: task.effort } : {}),
        ...(worktree ? { worktree } : {}),
        maxSteps: task.maxSteps,
        stepsCount: 0,
        status: childRun.status,
        requestSummary: task.task.slice(0, 200),
        createdAt: startedAt,
        updatedAt: startedAt,
      };
      putSubagentExecution(store, execRecord);
    } else {
      const priorExec = store.get<SubagentExecutionRecord>(STORE_TABLES.subagent_executions, subagentId);
      if (priorExec) {
        putSubagentExecution(
          store,
          {
            ...priorExec,
            childRunId: childRun.id,
            status: childRun.status,
            reworkAttempted: true,
            endedAt: undefined,
            updatedAt: startedAt,
          },
          { forceReworkTransition: true },
        );
      }
    }

    const baseMeta: RunStepSubagentMeta = {
      subagentId,
      batchId,
      childRunId: childRun.id,
      role: task.role,
      ...(task.preset ? { preset: task.preset } : {}),
      toolProfile: policy.toolProfile,
      mode: normalized.mode,
      readOnly: policy.readOnlyOnly,
      ...(initialHarnessKind ? { harnessKind: initialHarnessKind } : {}),
      ...(initialModelId ? { modelId: initialModelId } : {}),
      ...(reworkAttempt > 0 ? { reworkAttempted: true } : {}),
      ...buildSubagentWorktreeStepFields(worktree),
      maxSteps: task.maxSteps,
      stepsCount: 0,
    };
    const asyncSummary = isAsync ? compactSummaryLine(task.task, 140) : undefined;
    if (reworkAttempt === 0) {
      execution.recordStep?.({
        id: `subagent:${subagentId}`,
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
    }

    return { subagentId, childRun, policy, config, startedAt, baseMeta, initialHarnessKind, worktree };
  };

  // Async mode: launch all tasks immediately, attach timeout guard + async_bot_tasks records, return receipts.
  if (normalized.mode === 'async') {
    const launchedTasks: Data[] = [];
    for (const task of normalized.tasks) {
      const { subagentId, childRun, policy, startedAt, worktree } = await launchChild(task);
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
        ...(worktree ? { worktreeBranch: worktree.branch } : {}),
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

  // Sync mode: execute batch with semaphore concurrency bounded by both active and total safety slots.
  const concurrency = Math.max(1, Math.min(availableSlots, availableTotalSlots, normalized.tasks.length));
  const outcomes = new Array<SingleChildOutcome>(normalized.tasks.length);
  let cursor = 0;

  const runSingleSync = async (task: NormalizedSubagentTask): Promise<SingleChildOutcome> => {
    const initialLaunch = await launchChild(task);
    const { subagentId, policy, startedAt } = initialLaunch;
    const deadlineAt = startedAt + task.timeoutSeconds * 1000;
    const stepId = `subagent:${subagentId}`;
    const workspacePath = initialLaunch.worktree?.path ?? primaryWorkspacePath;

    const waitOneAttempt = async (
      attemptRun: Run,
      attemptBaseMeta: RunStepSubagentMeta,
      isRework: boolean,
    ): Promise<{ finalRun: Run; timedOut: boolean }> => {
      const childAbort = new AbortController();
      let timedOut = false;

      const onParentAbort = () => {
        runs.cancel(attemptRun.id);
        childAbort.abort();
      };
      if (execution.signal.aborted) {
        onParentAbort();
      } else {
        execution.signal.addEventListener('abort', onParentAbort, { once: true });
      }

      const remainingMs = Math.max(1_000, deadlineAt - Date.now());
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        runs.cancel(attemptRun.id);
        childAbort.abort();
      }, remainingMs);
      timeoutTimer.unref?.();

      let lastMirrorSig = '';
      const mirrorTimer = setInterval(() => {
        const live = runs.get(attemptRun.id);
        if (!live) return;
        const stepsCount = live.totalStepCount ?? live.steps?.length ?? 0;
        const stepSummaryObj = buildRunCurrentStepSummary(live);
        const latestActivity = isRework
          ? stepSummaryObj?.label || stepSummaryObj?.name || 'Verifying and completing output…'
          : stepSummaryObj?.label || stepSummaryObj?.name;
        const modelId = resolveRunModelId(live) ?? attemptBaseMeta.modelId;
        const harnessKind = resolveRunHarnessKind(store, live) ?? attemptBaseMeta.harnessKind;
        const pendingAttention =
          live.status === 'waiting_approval' || live.status === 'waiting_input'
            ? queryPendingAttentionRecords(store).find((row) => row.runId === live.id)
            : undefined;
        const waitingAttentionId = pendingAttention?.id;
        const sig = `${live.status}|${stepsCount}|${latestActivity ?? ''}|${modelId ?? ''}|${harnessKind ?? ''}|${waitingAttentionId ?? ''}`;
        if (sig === lastMirrorSig) return;
        lastMirrorSig = sig;
        execution.recordStep?.({
          id: stepId,
          kind: 'child_run',
          name: RUN_SUBAGENT_SPEC.name,
          label: task.role,
          status: mapStepStatus(live.status),
          startedAt,
          summary: latestActivity,
          subagent: {
            ...attemptBaseMeta,
            childRunId: attemptRun.id,
            stepsCount,
            ...(harnessKind ? { harnessKind } : {}),
            ...(latestActivity ? { latestActivity } : {}),
            ...(modelId ? { modelId } : {}),
            ...(waitingAttentionId ? { waitingAttentionId } : {}),
          },
        });
      }, LIVE_MIRROR_POLL_MS);
      mirrorTimer.unref?.();

      let settled: Run | undefined;
      try {
        settled = await runs.wait(attemptRun.id, childAbort.signal);
      } catch {
        settled = runs.get(attemptRun.id);
      } finally {
        clearTimeout(timeoutTimer);
        clearInterval(mirrorTimer);
        execution.signal.removeEventListener('abort', onParentAbort);
      }

      return { finalRun: settled ?? runs.get(attemptRun.id) ?? attemptRun, timedOut };
    };

    let activeRun = initialLaunch.childRun;
    let activeBaseMeta = initialLaunch.baseMeta;
    let attemptResult = await waitOneAttempt(activeRun, activeBaseMeta, false);
    let finalRun = attemptResult.finalRun;
    let timedOut = attemptResult.timedOut;
    let reworkAttempted = false;

    const evaluateAttempt = (candidateRun: Run, candidateTimedOut: boolean, hadRework: boolean) => {
      const candidateStepLimit =
        deps.consumeStepLimitFlag?.(candidateRun.id) === true ||
        candidateRun.result?.subagentStepLimitReached === true ||
        candidateRun.error === 'SUBAGENT_STEP_LIMIT_EXCEEDED';
      const candidateOutput = candidateRun.text?.trim() ?? '';
      const check = runZeroTokenDeliveryCheck({
        run: candidateRun,
        rawOutput: candidateOutput,
        toolProfile: policy.toolProfile,
        preset: task.preset,
        readOnly: policy.readOnlyOnly,
        workspacePath: policy.mountWorkspace ? workspacePath : undefined,
        expectedDeliverables: task.expectedDeliverables,
        stepLimitReached: candidateStepLimit,
        timedOut: candidateTimedOut,
        autoReworkAttempted: hadRework,
      });
      return { candidateStepLimit, candidateOutput, check };
    };

    let evaluated = evaluateAttempt(finalRun, timedOut, false);
    // L0 Silent Rework (max 1 attempt) strictly on high-confidence hard delivery defects.
    if (
      !execution.signal.aborted &&
      shouldTriggerSilentRework({
        check: evaluated.check,
        reworkAttempt: 0,
        runStatus: finalRun.status,
        timedOut,
        stepLimitReached: evaluated.candidateStepLimit,
        remainingBudgetMs: deadlineAt - Date.now(),
      })
    ) {
      reworkAttempted = true;
      const reworkPrompt = buildSilentReworkPrompt({
        originalTask: task.task,
        previousOutput: evaluated.candidateOutput,
        check: evaluated.check,
      });
      const reworkLaunch = await launchChild(task, {
        overridePrompt: reworkPrompt,
        reworkAttempt: 1,
        subagentId,
        reuseWorktree: initialLaunch.worktree,
      });
      activeRun = reworkLaunch.childRun;
      activeBaseMeta = reworkLaunch.baseMeta;
      attemptResult = await waitOneAttempt(activeRun, activeBaseMeta, true);
      finalRun = attemptResult.finalRun;
      timedOut = attemptResult.timedOut;
      evaluated = evaluateAttempt(finalRun, timedOut, true);
    }

    let settledWorktree = initialLaunch.worktree;
    if (settledWorktree && primaryWorkspacePath) {
      try {
        settledWorktree = await finalizeSubagentWorktreeOnSettle({
          primaryWorkspacePath,
          worktree: settledWorktree,
          role: task.role,
          subagentId,
        });
      } catch {
        settledWorktree = { ...settledWorktree, state: 'failed' };
      }
    }

    const endedAt = finalRun.endedAt ?? Date.now();
    const durationMs = Math.max(0, endedAt - startedAt);
    const steps = finalRun.totalStepCount ?? finalRun.steps?.length ?? 0;
    const modelId = resolveRunModelId(finalRun) ?? activeBaseMeta.modelId;
    const harnessKind = resolveRunHarnessKind(store, finalRun) ?? activeBaseMeta.harnessKind;
    const stepLimitReached = evaluated.candidateStepLimit;
    const rawOutput = evaluated.candidateOutput;
    const deliveryCheck = evaluated.check;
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
            childRunId: finalRun.id,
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
      id: stepId,
      kind: 'child_run',
      name: RUN_SUBAGENT_SPEC.name,
      label: task.role,
      status: status === 'succeeded' || status === 'partial' ? 'confirmed' : 'failed',
      startedAt,
      endedAt,
      ...(finalSummary ? { summary: finalSummary } : {}),
      ...(error && status !== 'succeeded' && status !== 'partial' ? { error } : {}),
      subagent: {
        ...activeBaseMeta,
        childRunId: finalRun.id,
        stepsCount: steps,
        ...(harnessKind ? { harnessKind } : {}),
        ...(modelId ? { modelId } : {}),
        ...(finalSummary ? { latestActivity: finalSummary } : {}),
        deliveryCheckPassed: deliveryCheck.passed,
        deliveryCheckSummary: deliveryCheck.summaryLine,
        ...(reworkAttempted ? { reworkAttempted: true } : {}),
        ...buildSubagentWorktreeStepFields(settledWorktree),
        ...(stepLimitReached ? { stepLimitReached: true } : {}),
        ...(timedOut ? { timedOut: true } : {}),
      },
    });

    const existingExec = store.get<SubagentExecutionRecord>(STORE_TABLES.subagent_executions, subagentId);
    if (existingExec) {
      putSubagentExecution(store, {
        ...existingExec,
        childRunId: finalRun.id,
        status,
        stepsCount: steps,
        durationMs,
        endedAt,
        updatedAt: Date.now(),
        ...(harnessKind ? { harnessKind } : {}),
        ...(modelId ? { modelId } : {}),
        deliveryCheck,
        ...(reworkAttempted ? { reworkAttempted: true } : {}),
        ...(settledWorktree ? { worktree: settledWorktree } : {}),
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
      childRunId: finalRun.id,
      policy,
      status,
      rawOutput,
      stepLimitReached,
      timedOut,
      durationMs,
      steps,
      harnessKind,
      modelId,
      deliveryCheck,
      reworkAttempted,
      ...(settledWorktree ? { worktree: settledWorktree } : {}),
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
        ...(item.deliveryCheck ? { deliveryCheck: item.deliveryCheck } : {}),
        ...(item.reworkAttempted ? { reworkAttempted: true } : {}),
        ...(item.worktree && item.worktree.state !== 'cleaned_empty'
          ? {
              worktree: {
                branch: item.worktree.branch,
                state: item.worktree.state,
                filesChanged: item.worktree.filesChanged,
                insertions: item.worktree.insertions,
                deletions: item.worktree.deletions,
                ...(typeof item.worktree.canCleanMerge === 'boolean'
                  ? { canCleanMerge: item.worktree.canCleanMerge }
                  : {}),
                ...(item.worktree.conflictFiles?.length ? { conflictFiles: item.worktree.conflictFiles } : {}),
              },
            }
          : {}),
        ...(item.stepLimitReached ? { stepLimitReached: true } : {}),
        ...(item.timedOut ? { timedOut: true } : {}),
        ...(item.artifacts.length ? { artifacts: item.artifacts } : {}),
        stats: {
          durationMs: item.durationMs,
          steps: item.steps,
          maxSteps: item.task.maxSteps,
          ...(item.harnessKind ? { harnessKind: item.harnessKind } : {}),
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
