import type { Item, Run, Runs, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import type { SubagentExecutionRecord } from '../../../shared/subagents';
import { redactOutboundText } from '../../diagnostics/redact';
import { terminal } from '../common';

export const SUBAGENT_EXECUTIONS_TABLE = STORE_TABLES.subagent_executions;
export const MAX_ACTIVE_EPHEMERAL_CHILDREN = 4;

const asyncSubagentTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function registerAsyncSubagentTimeout(childRunId: string, timeoutSeconds: number, onTimeout: () => void): void {
  clearAsyncSubagentTimeout(childRunId);
  const handle = setTimeout(() => {
    asyncSubagentTimers.delete(childRunId);
    onTimeout();
  }, timeoutSeconds * 1000);
  handle.unref?.();
  asyncSubagentTimers.set(childRunId, handle);
}

export function clearAsyncSubagentTimeout(childRunId: string): void {
  const existing = asyncSubagentTimers.get(childRunId);
  if (existing) {
    clearTimeout(existing);
    asyncSubagentTimers.delete(childRunId);
  }
}

export function markSubagentExecutionTimedOut(store: Store, childRunId: string): void {
  const existing = getSubagentExecutionByChildRunId(store, childRunId);
  if (!existing) return;
  putSubagentExecution(store, {
    ...existing,
    timedOut: true,
    error: existing.error ?? 'SUBAGENT_TIMEOUT',
    updatedAt: Date.now(),
  });
}

type AsyncTaskLike = Item & {
  parentBotId?: string;
  parentSessionId?: string;
  childRunId?: string;
  status?: string;
  isSideTask?: boolean;
  taskKind?: string;
};

/**
 * Counts currently active ephemeral subagents and side threads belonging to
 * `(parentBotId, parentSessionId)`, deduplicated by `childRunId`.
 */
export function countActiveEphemeralChildren(
  store: Store,
  runs: Runs,
  parentBotId: string,
  parentSessionId?: string,
): number {
  const activeRunIds = new Set<string>();

  for (const row of store.list<SubagentExecutionRecord>(SUBAGENT_EXECUTIONS_TABLE)) {
    if (row.parentBotId !== parentBotId) continue;
    if (parentSessionId && row.parentSessionId !== parentSessionId) continue;
    const status = runs.get(row.childRunId)?.status ?? row.status;
    if (!terminal.has(status)) activeRunIds.add(row.childRunId);
  }

  for (const row of store.list<AsyncTaskLike>(STORE_TABLES.async_bot_tasks)) {
    if (row.parentBotId !== parentBotId) continue;
    if (parentSessionId && row.parentSessionId !== parentSessionId) continue;
    if (row.isSideTask !== true && row.taskKind !== 'subagent') continue;
    if (!row.childRunId) continue;
    const status = runs.get(row.childRunId)?.status ?? row.status ?? 'running';
    if (!terminal.has(status)) activeRunIds.add(row.childRunId);
  }

  return activeRunIds.size;
}

export function putSubagentExecution(store: Store, record: SubagentExecutionRecord): SubagentExecutionRecord {
  return store.put<SubagentExecutionRecord>(SUBAGENT_EXECUTIONS_TABLE, record);
}

export function getSubagentExecutionByChildRunId(
  store: Store,
  childRunId: string,
): SubagentExecutionRecord | undefined {
  return store.list<SubagentExecutionRecord>(SUBAGENT_EXECUTIONS_TABLE).find((row) => row.childRunId === childRunId);
}

export function resolveRunModelId(run: Run | undefined): string | undefined {
  const actual = run?.actualModel;
  if (!actual || typeof actual !== 'object') return undefined;
  const modelId = (actual as Record<string, unknown>).modelId;
  return typeof modelId === 'string' && modelId.trim() ? modelId.trim() : undefined;
}

export function syncSubagentExecutionOnSettle(store: Store, run: Run): void {
  if (run.request.origin?.ephemeralSubagent !== true) return;
  clearAsyncSubagentTimeout(run.id);
  const existing = getSubagentExecutionByChildRunId(store, run.id);
  if (!existing) return;
  const now = Date.now();
  const endedAt = run.endedAt ?? now;
  const durationMs =
    run.timing?.durationMs ?? Math.max(0, endedAt - (run.startedAt ?? run.createdAt ?? existing.createdAt));
  const trimmedText = run.text?.trim() ?? '';
  const resultExcerpt = trimmedText
    ? redactOutboundText(trimmedText.replace(/\s+/g, ' ').slice(0, 600)).slice(0, 320)
    : existing.resultExcerpt;
  const modelId = resolveRunModelId(run) ?? existing.modelId;
  const stepLimitReached = run.result?.subagentStepLimitReached === true || existing.stepLimitReached === true;
  const timedOut = run.result?.subagentTimedOut === true || existing.timedOut === true;
  const effectiveStatus = timedOut
    ? trimmedText.length > 0
      ? 'partial'
      : 'failed'
    : stepLimitReached && run.status === 'succeeded'
      ? 'partial'
      : run.status;
  const error = timedOut
    ? 'SUBAGENT_TIMEOUT'
    : typeof run.error === 'string' && run.error.trim()
      ? redactOutboundText(run.error.trim())
      : undefined;

  putSubagentExecution(store, {
    ...existing,
    status: effectiveStatus,
    updatedAt: now,
    endedAt,
    durationMs,
    stepsCount: run.totalStepCount ?? run.steps?.length ?? existing.stepsCount,
    ...(resultExcerpt ? { resultExcerpt } : {}),
    ...(modelId ? { modelId } : {}),
    ...(typeof run.usage?.inputTokens === 'number' ? { inputTokens: run.usage.inputTokens } : {}),
    ...(typeof run.usage?.outputTokens === 'number' ? { outputTokens: run.usage.outputTokens } : {}),
    ...(stepLimitReached ? { stepLimitReached: true } : {}),
    ...(timedOut ? { timedOut: true } : {}),
    ...(error ? { error } : {}),
    ...(run.errorDetail ? { errorDetail: run.errorDetail } : {}),
  });
}

export function listSubagentExecutionsForParentRun(store: Store, parentRunId: string): SubagentExecutionRecord[] {
  return store
    .list<SubagentExecutionRecord>(SUBAGENT_EXECUTIONS_TABLE)
    .filter((row) => row.parentRunId === parentRunId)
    .sort((a, b) => a.createdAt - b.createdAt);
}
