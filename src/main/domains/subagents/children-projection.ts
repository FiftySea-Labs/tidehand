import type { Data, Item, ObjectRef, Run, Runs, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import type { SubagentExecutionRecord } from '../../../shared/subagents';
import { redactOutboundText } from '../../diagnostics/redact';
import { queryPendingAttentionRecords } from '../../storage/indexed-queries';
import type { AsyncBotTaskRecord } from '../bot-collab-tools';
import { listSubagentExecutionsForParentRun } from './store';

export interface ObjectCallRow extends Item {
  rootRunId: string;
  parentRunId: string;
  childRunId: string;
  executor: ObjectRef;
  target: ObjectRef;
  required: boolean;
  stepId?: string;
  status: string;
  createdAt: number;
}

function summarizeRunOutcome(childRun: Run | undefined, fallbackExcerpt?: string, fallbackError?: string) {
  const durationMs =
    childRun?.timing?.durationMs ??
    (childRun?.endedAt ? Math.max(0, childRun.endedAt - (childRun.startedAt ?? childRun.createdAt)) : undefined);
  const trimmedText = childRun?.text?.trim();
  const resultExcerpt = trimmedText
    ? redactOutboundText(trimmedText.replace(/\s+/g, ' ').slice(0, 480)).slice(0, 240)
    : fallbackExcerpt
      ? redactOutboundText(fallbackExcerpt.replace(/\s+/g, ' ').slice(0, 240))
      : undefined;
  const rawError = childRun?.error ?? fallbackError;
  const error = rawError ? redactOutboundText(rawError) : undefined;
  return { durationMs, resultExcerpt, error };
}

/**
 * Unified child-run projection for `runs.children`: merges synchronous
 * `object_calls`, asynchronous `async_bot_tasks` (delegations & side threads),
 * and ephemeral `subagent_executions`, deduplicated by `childRunId`.
 */
export function listUnifiedChildRuns(store: Store, runs: Runs, runId: string, objectCallsTable: string): Data[] {
  const seenChildRunIds = new Set<string>();
  const rows: Array<Data & { createdAt: number }> = [];
  const pendingAttentionByRunId = new Map<string, string>();
  for (const attn of queryPendingAttentionRecords(store)) {
    const rid = (attn as { runId?: string }).runId;
    if (rid && !pendingAttentionByRunId.has(rid)) pendingAttentionByRunId.set(rid, attn.id);
  }

  // 1. Ephemeral dynamic subagents (richest role/profile metadata takes precedence on dedup).
  for (const sub of listSubagentExecutionsForParentRun(store, runId)) {
    seenChildRunIds.add(sub.childRunId);
    const childRun = runs.get(sub.childRunId);
    const liveWaitingAttentionId = pendingAttentionByRunId.get(sub.childRunId) ?? sub.waitingAttentionId;
    const { durationMs, resultExcerpt, error } = summarizeRunOutcome(childRun, sub.resultExcerpt, sub.error);
    rows.push({
      id: sub.id,
      rootRunId: runId,
      parentRunId: runId,
      childRunId: sub.childRunId,
      executor: { kind: 'bot', id: sub.parentBotId },
      target: { kind: 'bot', id: sub.parentBotId },
      targetName: sub.role,
      required: sub.mode === 'sync',
      status: childRun?.status ?? sub.status,
      childKind: 'subagent',
      roleLabel: sub.role,
      toolProfile: sub.toolProfile,
      readOnly: sub.readOnly,
      ...(sub.preset ? { preset: sub.preset } : {}),
      ...(sub.harnessKind ? { harnessKind: sub.harnessKind } : {}),
      ...(sub.modelId ? { modelId: sub.modelId } : {}),
      ...(liveWaitingAttentionId ? { waitingAttentionId: liveWaitingAttentionId } : {}),
      ...(sub.deliveryCheck ? { deliveryCheck: sub.deliveryCheck } : {}),
      ...(sub.reworkAttempted ? { reworkAttempted: true } : {}),
      ...(sub.worktree ? { worktree: sub.worktree } : {}),
      ...(typeof sub.stepsCount === 'number' ? { stepsCount: sub.stepsCount } : {}),
      maxSteps: sub.maxSteps,
      createdAt: sub.createdAt,
      ...(durationMs !== undefined
        ? { durationMs }
        : sub.durationMs !== undefined
          ? { durationMs: sub.durationMs }
          : {}),
      ...(resultExcerpt ? { resultExcerpt } : {}),
      ...(error ? { error } : {}),
      ...(childRun?.errorDetail
        ? { errorDetail: childRun.errorDetail }
        : sub.errorDetail
          ? { errorDetail: sub.errorDetail }
          : {}),
      ...(childRun?.needsVerification ? { needsVerification: true } : {}),
    });
  }

  // 2. Synchronous object_calls (delegate_to_bot, invoke_bot, invoke_flow).
  for (const row of store.list<ObjectCallRow>(objectCallsTable)) {
    if (row.parentRunId !== runId || seenChildRunIds.has(row.childRunId)) continue;
    seenChildRunIds.add(row.childRunId);
    const childRun = runs.get(row.childRunId);
    const targetRecord = store.get<Item & { name?: string }>(
      row.target.kind === 'bot' ? STORE_TABLES.bots : STORE_TABLES.flows,
      row.target.id,
    );
    const targetName =
      typeof targetRecord?.name === 'string' && targetRecord.name.trim() ? targetRecord.name.trim() : undefined;
    const { durationMs, resultExcerpt, error } = summarizeRunOutcome(childRun);
    rows.push({
      ...row,
      status: childRun?.status ?? row.status,
      childKind: 'delegation',
      ...(targetName ? { targetName } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(resultExcerpt ? { resultExcerpt } : {}),
      ...(error ? { error } : {}),
      ...(childRun?.errorDetail ? { errorDetail: childRun.errorDetail } : {}),
      ...(childRun?.needsVerification ? { needsVerification: true } : {}),
    });
  }

  // 3. Asynchronous tasks (start_bot_task and start_side_task not already projected above).
  for (const task of store.list<AsyncBotTaskRecord>(STORE_TABLES.async_bot_tasks)) {
    if (task.parentRunId !== runId || seenChildRunIds.has(task.childRunId)) continue;
    seenChildRunIds.add(task.childRunId);
    const childRun = runs.get(task.childRunId);
    const { durationMs, resultExcerpt, error } = summarizeRunOutcome(childRun, task.resultExcerpt, task.error);
    const childKind = task.taskKind === 'subagent' ? 'subagent' : task.isSideTask === true ? 'side_task' : 'delegation';
    rows.push({
      id: task.id,
      rootRunId: runId,
      parentRunId: runId,
      childRunId: task.childRunId,
      executor: { kind: 'bot', id: task.parentBotId },
      target: { kind: 'bot', id: task.targetBotId },
      targetName: task.subagentRole || task.targetBotName,
      required: false,
      status: childRun?.status ?? task.status,
      childKind,
      ...(task.subagentRole ? { roleLabel: task.subagentRole } : {}),
      ...(task.toolProfile ? { toolProfile: task.toolProfile } : {}),
      ...(task.subagentPreset ? { preset: task.subagentPreset } : {}),
      ...(task.readOnly ? { readOnly: true } : {}),
      createdAt: task.createdAt,
      ...(durationMs !== undefined
        ? { durationMs }
        : task.durationMs !== undefined
          ? { durationMs: task.durationMs }
          : {}),
      ...(resultExcerpt ? { resultExcerpt } : {}),
      ...(error ? { error } : {}),
      ...(childRun?.errorDetail
        ? { errorDetail: childRun.errorDetail }
        : task.errorDetail
          ? { errorDetail: task.errorDetail }
          : {}),
      ...(childRun?.needsVerification || task.needsVerification ? { needsVerification: true } : {}),
    });
  }

  return rows.sort((a, b) => a.createdAt - b.createdAt);
}

export type { SubagentExecutionRecord };
