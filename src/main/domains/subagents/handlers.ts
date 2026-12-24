import { HostError, type Handlers, type Run, type Runs, type Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import type { SubagentConfigOrigin, SubagentExecutionRecord, SubagentWorktreeMeta } from '../../../shared/subagents';
import { redactOutboundText } from '../../diagnostics/redact';
import { resolveExecutorWorkspace } from '../../policy/workspace-scope';
import { queryPendingAttentionRecords } from '../../storage/indexed-queries';
import { text } from '../common';
import { runZeroTokenDeliveryCheck } from './delivery-check';
import { getSubagentExecutionByChildRunId, putSubagentExecution } from './store';
import type { AsyncWakeupCoalescer } from './wakeup-coalescer';
import {
  buildSubagentWorktreeStepFields,
  cleanupSubagentWorktree,
  finalizeSubagentWorktreeOnSettle,
  inspectSubagentWorktreeDiff,
  mergeSubagentWorktree,
  rePreflightSubagentWorktree,
} from './worktree-lifecycle';

const MAX_INSPECT_TEXT_CHARS = 32_000;

function resolvePrimaryWorkspaceForExecution(
  store: Store,
  runs: Runs,
  execution: SubagentExecutionRecord,
): string | undefined {
  const parentRun = runs.get(execution.parentRunId);
  if (parentRun) {
    const ws = resolveExecutorWorkspace(store, parentRun, undefined)?.workspacePath;
    if (ws) return ws;
  }
  const bot = store.get<{ id: string; workspacePath?: string }>(STORE_TABLES.bots, execution.parentBotId);
  return typeof bot?.workspacePath === 'string' && bot.workspacePath.trim() ? bot.workspacePath.trim() : undefined;
}

function syncParentRunWorktreeStep(
  store: Store,
  parentRunId: string,
  subagentId: string,
  worktree: SubagentWorktreeMeta,
): void {
  const parentRun = store.get<Run>(STORE_TABLES.runs, parentRunId);
  if (!parentRun || !Array.isArray(parentRun.steps) || parentRun.steps.length === 0) return;
  const stepId = `subagent:${subagentId}`;
  let changed = false;
  const nextSteps = parentRun.steps.map((step) => {
    if (step.id !== stepId || !step.subagent) return step;
    changed = true;
    const fields = buildSubagentWorktreeStepFields(worktree);
    return {
      ...step,
      subagent: {
        ...step.subagent,
        worktreeBranch: fields.worktreeBranch,
        worktreeState: fields.worktreeState,
        worktreeFilesChanged: fields.worktreeFilesChanged,
        worktreeInsertions: fields.worktreeInsertions,
        worktreeDeletions: fields.worktreeDeletions,
        worktreeCanCleanMerge: fields.worktreeCanCleanMerge,
        worktreeConflictCount: fields.worktreeConflictCount,
        worktreeConflictFiles: fields.worktreeConflictFiles,
      },
    };
  });
  if (changed) {
    store.put<Run>(STORE_TABLES.runs, {
      ...parentRun,
      steps: nextSteps,
    });
  }
}

function resolveExecutionByInput(store: Store, input: Record<string, unknown>): SubagentExecutionRecord {
  const rawSubagentId = typeof input.subagentId === 'string' && input.subagentId.trim() ? input.subagentId.trim() : '';
  if (rawSubagentId) {
    const byId = store.get<SubagentExecutionRecord>(STORE_TABLES.subagent_executions, rawSubagentId);
    if (byId) return byId;
  }
  const childRunId = text(input.childRunId ?? input.runId, 'childRunId', 200);
  const byRun = getSubagentExecutionByChildRunId(store, childRunId);
  if (!byRun) throw new HostError('RUN_NOT_FOUND', { childRunId });
  return byRun;
}

/**
 * Returns true when a settled async subagent run owns an active isolated worktree that
 * must be finalized (snapshot + conflict preflight) before waking the parent conversation.
 */
export function hasActiveAsyncSubagentWorktree(store: Store, childRunId: string): boolean {
  const subExec = getSubagentExecutionByChildRunId(store, childRunId);
  return Boolean(subExec?.worktree && subExec.worktree.state === 'active');
}

/**
 * Awaits worktree finalization for a settled async subagent, persisting the finalized
 * `SubagentWorktreeMeta` and syncing parent step metadata before parent wakeup dispatch.
 */
export async function finalizeAsyncSubagentWorktree(store: Store, run: Run, now: number): Promise<string> {
  const subExec = getSubagentExecutionByChildRunId(store, run.id);
  if (subExec?.worktree?.state !== 'active') return '';
  const bot = store.get<{ id: string; workspacePath?: string }>(STORE_TABLES.bots, subExec.parentBotId);
  const parentRun = store.get<Run>(STORE_TABLES.runs, subExec.parentRunId);
  const primaryWorkspacePath =
    (parentRun ? resolveExecutorWorkspace(store, parentRun, undefined)?.workspacePath : undefined) ??
    bot?.workspacePath;
  if (!primaryWorkspacePath) return '';

  let finalized: SubagentWorktreeMeta;
  try {
    finalized = await finalizeSubagentWorktreeOnSettle({
      primaryWorkspacePath,
      worktree: subExec.worktree,
      role: subExec.role,
      subagentId: subExec.id,
    });
  } catch {
    finalized = { ...subExec.worktree, state: 'failed' };
  }

  const latest = store.get<SubagentExecutionRecord>(STORE_TABLES.subagent_executions, subExec.id);
  if (latest) {
    putSubagentExecution(store, {
      ...latest,
      worktree: finalized,
      updatedAt: Math.max(now, Date.now()),
    });
    syncParentRunWorktreeStep(store, latest.parentRunId, latest.id, finalized);
  }
  if (finalized.state === 'cleaned_empty') return '';
  if (finalized.state === 'conflict') {
    const conflicts = finalized.conflictFiles?.length ? ` (${finalized.conflictFiles.join(', ')})` : '';
    return `\nIsolated branch \`${finalized.branch}\`: +${finalized.insertions} -${finalized.deletions}, merge conflict detected${conflicts}.`;
  }
  if (finalized.state === 'ready_to_merge') {
    return `\nIsolated branch \`${finalized.branch}\`: ${finalized.filesChanged} file(s), +${finalized.insertions} -${finalized.deletions}, ready to merge.`;
  }
  return `\nIsolated branch \`${finalized.branch}\`: state=${finalized.state}.`;
}

/**
 * Runs deterministic zero-token delivery verification for a settled async subagent run,
 * persisting the receipt onto `SubagentExecutionRecord` and returning an optional wakeup note.
 */
export function verifySettledAsyncSubagent(store: Store, run: Run, trimmedText: string, now: number): string {
  const subExec = getSubagentExecutionByChildRunId(store, run.id);
  if (!subExec) return '';
  const rawConfig = run.request.origin?.subagentConfig as Partial<SubagentConfigOrigin> | undefined;
  const expectedDeliverables = Array.isArray(rawConfig?.expectedDeliverables)
    ? rawConfig.expectedDeliverables.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    : undefined;
  const mountWorkspace = run.request.origin?.mountWorkspace !== false;
  const workspacePath = subExec.worktree?.path
    ? subExec.worktree.path
    : mountWorkspace
      ? resolveExecutorWorkspace(store, run, undefined)?.workspacePath
      : undefined;
  const check = runZeroTokenDeliveryCheck({
    run,
    rawOutput: trimmedText,
    toolProfile: subExec.toolProfile,
    preset: subExec.preset,
    readOnly: subExec.readOnly,
    workspacePath,
    expectedDeliverables,
    stepLimitReached: subExec.stepLimitReached === true || run.result?.subagentStepLimitReached === true,
    timedOut: subExec.timedOut === true || run.result?.subagentTimedOut === true,
    autoReworkAttempted: subExec.reworkAttempted === true,
  });
  putSubagentExecution(store, {
    ...subExec,
    deliveryCheck: check,
    updatedAt: now,
  });

  return check.passed ? '' : `\nDelivery verification note: ${check.summaryLine}`;
}

/**
 * Owner-only RPC handlers for in-conversation subagent drill-down inspection,
 * composer typing-signal deferral, and Phase 3 Git worktree diff / merge / cleanup.
 */
export function createSubagentRpcHandlers(store: Store, runs: Runs, coalescer: AsyncWakeupCoalescer): Handlers {
  return {
    'subagents.inspect': (input) => {
      const childRunId = text(input.childRunId ?? input.runId, 'childRunId', 200);
      const run = runs.get(childRunId);
      const execution = getSubagentExecutionByChildRunId(store, childRunId);
      if (!run && !execution) throw new HostError('RUN_NOT_FOUND', { childRunId });
      const pendingAttention = queryPendingAttentionRecords(store).find((row) => row.runId === childRunId);
      const redactedText = typeof run?.text === 'string' ? redactOutboundText(run.text) : undefined;
      const textTruncated = Boolean(redactedText && redactedText.length > MAX_INSPECT_TEXT_CHARS);
      const safeText = textTruncated ? `${redactedText!.slice(0, MAX_INSPECT_TEXT_CHARS)}…` : redactedText;
      return {
        childRunId,
        ...(execution ? { execution } : {}),
        ...(run
          ? {
              run: {
                id: run.id,
                status: run.status,
                text: safeText,
                ...(textTruncated ? { textTruncated: true } : {}),
                error: run.error ? redactOutboundText(run.error) : undefined,
                errorDetail: run.errorDetail,
                steps: run.steps ?? [],
                totalStepCount: run.totalStepCount,
                actualModel: run.actualModel,
                usage: run.usage,
                timing: run.timing,
                createdAt: run.createdAt,
                startedAt: run.startedAt,
                endedAt: run.endedAt,
              },
            }
          : {}),
        ...(pendingAttention ? { pendingAttention } : {}),
      };
    },
    'subagents.diff': async (input) => {
      const execution = resolveExecutionByInput(store, input);
      if (!execution.worktree) {
        throw new HostError('WORKTREE_NOT_FOUND', { subagentId: execution.id });
      }
      const primaryWorkspacePath = resolvePrimaryWorkspaceForExecution(store, runs, execution);
      if (!primaryWorkspacePath) {
        throw new HostError('WORKSPACE_NOT_CONFIGURED');
      }
      const maxChars =
        typeof input.maxChars === 'number' && Number.isFinite(input.maxChars) ? input.maxChars : undefined;
      const payload = await inspectSubagentWorktreeDiff({
        primaryWorkspacePath,
        worktree: execution.worktree,
        maxChars,
      });
      if (
        payload.worktree.state !== execution.worktree.state ||
        payload.worktree.canCleanMerge !== execution.worktree.canCleanMerge ||
        payload.worktree.filesChanged !== execution.worktree.filesChanged
      ) {
        putSubagentExecution(store, {
          ...execution,
          worktree: payload.worktree,
          updatedAt: Date.now(),
        });
        syncParentRunWorktreeStep(store, execution.parentRunId, execution.id, payload.worktree);
      }
      return {
        subagentId: execution.id,
        childRunId: execution.childRunId,
        role: execution.role,
        ...payload,
      };
    },
    'subagents.mergeWorktree': async (input) => {
      const execution = resolveExecutionByInput(store, input);
      if (!execution.worktree) {
        throw new HostError('WORKTREE_NOT_FOUND', { subagentId: execution.id });
      }
      const primaryWorkspacePath = resolvePrimaryWorkspaceForExecution(store, runs, execution);
      if (!primaryWorkspacePath) {
        throw new HostError('WORKSPACE_NOT_CONFIGURED');
      }
      const strategy = input.strategy === 'merge' ? 'merge' : 'squash';
      const merged = await mergeSubagentWorktree({
        primaryWorkspacePath,
        worktree: execution.worktree,
        resolveLatestWorktree: () =>
          store.get<SubagentExecutionRecord>(STORE_TABLES.subagent_executions, execution.id)?.worktree,
        strategy,
        role: execution.role,
        subagentId: execution.id,
      });
      const latestAfterMerge =
        store.get<SubagentExecutionRecord>(STORE_TABLES.subagent_executions, execution.id) ?? execution;
      putSubagentExecution(store, {
        ...latestAfterMerge,
        worktree: merged.worktree,
        updatedAt: Date.now(),
      });
      syncParentRunWorktreeStep(store, execution.parentRunId, execution.id, merged.worktree);

      // Re-preflight remaining sibling worktrees in the same batch so newly conflicting
      // siblings transition immediately to `conflict` with exact `conflictFiles`.
      const siblings = store
        .list<SubagentExecutionRecord>(STORE_TABLES.subagent_executions)
        .filter((row) => row.batchId === execution.batchId && row.id !== execution.id && row.worktree);
      const updatedSiblings: Array<{ subagentId: string; state: string; conflictFiles: string[] }> = [];
      for (const sibling of siblings) {
        if (!sibling.worktree) continue;
        const refreshed = rePreflightSubagentWorktree(primaryWorkspacePath, sibling.worktree);
        if (
          refreshed.state !== sibling.worktree.state ||
          refreshed.canCleanMerge !== sibling.worktree.canCleanMerge ||
          (refreshed.conflictFiles?.join('|') ?? '') !== (sibling.worktree.conflictFiles?.join('|') ?? '')
        ) {
          putSubagentExecution(store, {
            ...sibling,
            worktree: refreshed,
            updatedAt: Date.now(),
          });
          syncParentRunWorktreeStep(store, sibling.parentRunId, sibling.id, refreshed);
        }
        updatedSiblings.push({
          subagentId: sibling.id,
          state: refreshed.state,
          conflictFiles: refreshed.conflictFiles ?? [],
        });
      }

      return {
        subagentId: execution.id,
        childRunId: execution.childRunId,
        ...merged,
        siblings: updatedSiblings,
      };
    },
    'subagents.cleanupWorktree': async (input) => {
      const execution = resolveExecutionByInput(store, input);
      if (!execution.worktree) {
        throw new HostError('WORKTREE_NOT_FOUND', { subagentId: execution.id });
      }
      const primaryWorkspacePath = resolvePrimaryWorkspaceForExecution(store, runs, execution);
      if (!primaryWorkspacePath) {
        throw new HostError('WORKSPACE_NOT_CONFIGURED');
      }
      const mode = input.mode === 'discard' ? 'discard' : 'retain_branch';
      const force = input.force === true;
      const updated = await cleanupSubagentWorktree({
        primaryWorkspacePath,
        worktree: execution.worktree,
        resolveLatestWorktree: () =>
          store.get<SubagentExecutionRecord>(STORE_TABLES.subagent_executions, execution.id)?.worktree,
        mode,
        force,
      });
      const latestAfterCleanup =
        store.get<SubagentExecutionRecord>(STORE_TABLES.subagent_executions, execution.id) ?? execution;
      putSubagentExecution(store, {
        ...latestAfterCleanup,
        worktree: updated,
        updatedAt: Date.now(),
      });
      syncParentRunWorktreeStep(store, execution.parentRunId, execution.id, updated);
      return {
        subagentId: execution.id,
        childRunId: execution.childRunId,
        worktree: updated,
      };
    },
    'sessions.typingSignal': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const sessionId = text(input.sessionId, 'sessionId', 200);
      const active = input.active !== false;
      coalescer.recordTypingSignal(botId, sessionId, active);
      return { ok: true };
    },
  };
}
