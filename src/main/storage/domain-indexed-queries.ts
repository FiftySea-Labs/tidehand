/**
 * Domain-scoped indexed SQLite queries built on the single-path declarative
 * executor in `indexed-queries.ts`.
 *
 * Eliminates full-table `store.list()` JSON deserialization scans on high-volume
 * tables (`messages`, `group_messages`, `runs`, `memories`, `artifacts`, `attachments`)
 * while preserving exact SQLite-vs-in-memory semantic parity for unit tests.
 */

import type { Item, Run, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import {
  countIndexedRecords,
  executeIndexedQuery,
  hasAnyIndexedRecord,
  type QueryPredicate,
  queryActiveRuns,
  queryLatestRunForExecutor,
} from './indexed-queries';

const ACTIVE_RUN_STATUSES = [
  'queued',
  'preparing',
  'dispatching',
  'running',
  'waiting_approval',
  'waiting_input',
  'cancelling',
] as const;

/* ── Artifacts (idx_records_artifacts_run) ───────────────────────────────── */

export function queryArtifactsByRunId<T extends Item & { runId?: string }>(store: Store, runId: string): T[] {
  return executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.artifacts,
    where: [{ op: 'eq', path: 'runId', value: runId }],
  });
}

export function findArtifactByRunAndName<T extends Item & { runId?: string; name?: string }>(
  store: Store,
  runId: string,
  name: string,
): T | undefined {
  return executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.artifacts,
    where: [
      { op: 'eq', path: 'runId', value: runId },
      { op: 'eq', path: 'name', value: name },
    ],
    limit: 1,
  })[0];
}

/* ── Attachments (Migration 26 partial expression indexes) ───────────────── */

export function queryAttachmentsByRunId<T extends Item & { runId?: string }>(store: Store, runId: string): T[] {
  return executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.attachments,
    where: [{ op: 'eq', path: 'runId', value: runId }],
  });
}

export function queryAttachmentsBySession<T extends Item & { sessionId?: string }>(
  store: Store,
  sessionId: string,
): T[] {
  return executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.attachments,
    where: [{ op: 'eq', path: 'sessionId', value: sessionId }],
  });
}

export function queryAttachmentsByGroupSession<T extends Item & { groupChatId?: string; sessionId?: string }>(
  store: Store,
  groupChatId: string,
  groupSessionId: string,
): T[] {
  return executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.attachments,
    where: [
      { op: 'eq', path: 'groupChatId', value: groupChatId },
      { op: 'eq', path: 'sessionId', value: groupSessionId },
    ],
  });
}

export function queryAttachmentsByGroupChat<T extends Item & { groupChatId?: string }>(
  store: Store,
  groupChatId: string,
): T[] {
  return executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.attachments,
    where: [{ op: 'eq', path: 'groupChatId', value: groupChatId }],
  });
}

export function queryAttachmentsForBot<T extends Item & { botId?: string; owner?: { kind?: string; id?: string } }>(
  store: Store,
  botId: string,
): T[] {
  const byBotId = executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.attachments,
    where: [{ op: 'eq', path: 'botId', value: botId }],
  });
  const byOwner = executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.attachments,
    where: [
      { op: 'eq', path: 'owner.kind', value: 'bot', sqlLiteral: true },
      { op: 'eq', path: 'owner.id', value: botId },
    ],
  });
  if (byOwner.length === 0) return byBotId;
  const seen = new Set(byBotId.map((item) => item.id));
  const merged = [...byBotId];
  for (const item of byOwner) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}

export function queryUnscopedAttachmentsBySha256<T extends Item & { sha256?: string; sessionId?: string }>(
  store: Store,
  sha256: string,
): T[] {
  return executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.attachments,
    where: [
      { op: 'eq', path: 'sha256', value: sha256 },
      { op: 'is_null_or_empty', path: 'sessionId' },
    ],
  });
}

/* ── Runs (idx_records_runs_*) ───────────────────────────────────────────── */

export function hasActiveRunForBot(store: Store, botId: string): boolean {
  return queryActiveRuns(store).some((run) => run.request.executor.kind === 'bot' && run.request.executor.id === botId);
}

export function countActiveRunsForBot(store: Store, botId: string): number {
  let count = 0;
  for (const run of queryActiveRuns(store)) {
    if (run.request.executor.kind === 'bot' && run.request.executor.id === botId) {
      count += 1;
    }
  }
  return count;
}

export function hasActiveRunForSession(store: Store, sessionId: string, executorKind?: 'bot' | 'flow'): boolean {
  return queryActiveRuns(store).some(
    (run) =>
      run.request.target.sessionId === sessionId && (!executorKind || run.request.executor.kind === executorKind),
  );
}

export function queryRunsBySession(store: Store, sessionId: string, botId?: string): Run[] {
  const where: QueryPredicate[] = [{ op: 'eq', path: 'request.target.sessionId', value: sessionId }];
  if (botId) {
    where.push(
      { op: 'eq', path: 'request.executor.kind', value: 'bot', sqlLiteral: true },
      { op: 'eq', path: 'request.executor.id', value: botId },
    );
  }
  return executeIndexedQuery<Run>(store, {
    scope: STORE_TABLES.runs,
    where,
    orderBy: [{ path: 'createdAt', dir: 'DESC' }],
  });
}

export function queryActiveRunsForGroupChat(store: Store, groupChatId: string): Run[] {
  return queryActiveRuns(store).filter((r) => r.request.target.groupChatId === groupChatId);
}

export function countActiveRunsForGroupChat(store: Store, groupChatId: string): number {
  return queryActiveRunsForGroupChat(store, groupChatId).length;
}

export function queryActiveChildRuns(store: Store, parentRunId: string): Run[] {
  return executeIndexedQuery<Run>(store, {
    scope: STORE_TABLES.runs,
    where: [
      { op: 'eq', path: 'request.parentRunId', value: parentRunId },
      { op: 'in', path: 'status', values: ACTIVE_RUN_STATUSES, sqlLiterals: true },
    ],
  });
}

export function queryRunsForFlow(store: Store, flowId: string, limit?: number): Run[] {
  return executeIndexedQuery<Run>(store, {
    scope: STORE_TABLES.runs,
    where: [
      { op: 'eq', path: 'request.executor.kind', value: 'flow', sqlLiteral: true },
      { op: 'eq', path: 'request.executor.id', value: flowId },
    ],
    orderBy: [{ path: 'createdAt', dir: 'DESC' }],
    ...(typeof limit === 'number' ? { limit } : {}),
  });
}

export function hasAnyRunForFlow(store: Store, flowId: string): boolean {
  return hasAnyIndexedRecord(store, {
    scope: STORE_TABLES.runs,
    where: [
      { op: 'eq', path: 'request.executor.kind', value: 'flow', sqlLiteral: true },
      { op: 'eq', path: 'request.executor.id', value: flowId },
    ],
  });
}

export function queryLatestRunsForFlows(store: Store, flowIds: readonly string[]): Map<string, Run> {
  const result = new Map<string, Run>();
  for (const flowId of flowIds) {
    const latest = queryLatestRunForExecutor(store, 'flow', flowId);
    if (latest) result.set(flowId, latest);
  }
  return result;
}

export function queryRecentRunsBounded(store: Store, limit: number): Run[] {
  return executeIndexedQuery<Run>(store, {
    scope: STORE_TABLES.runs,
    where: [{ op: 'exists', path: 'createdAt' }],
    orderBy: [{ path: 'createdAt', dir: 'DESC' }],
    limit,
  });
}

export function queryRunsSince(store: Store, sinceMs: number, limit?: number): Run[] {
  return executeIndexedQuery<Run>(store, {
    scope: STORE_TABLES.runs,
    where: [{ op: 'gte', path: 'createdAt', value: sinceMs }],
    orderBy: [{ path: 'createdAt', dir: 'DESC' }],
    ...(typeof limit === 'number' ? { limit } : {}),
  });
}

export function findWaitingApprovalRunForFlow(store: Store, flowId: string): Run | undefined {
  return queryActiveRuns(store).find(
    (run) =>
      run.status === 'waiting_approval' && run.request.executor.kind === 'flow' && run.request.executor.id === flowId,
  );
}

/**
 * Queries recent failed/interrupted runs whose effective completion timestamp
 * (`endedAt ?? createdAt`) is >= `sinceMs`, scanning per-status indexes
 * (`idx_records_runs_status_created`) so long-running jobs created before `sinceMs`
 * that failed within the window are never missed.
 */
export function queryRecentFailedRunsSince(store: Store, sinceMs: number): Run[] {
  const out: Run[] = [];
  for (const status of ['failed', 'interrupted'] as const) {
    const rows = executeIndexedQuery<Run>(store, {
      scope: STORE_TABLES.runs,
      where: [{ op: 'eq', path: 'status', value: status, sqlLiteral: true }],
      orderBy: [{ path: 'createdAt', dir: 'DESC' }],
    });
    for (const run of rows) {
      if ((run.endedAt ?? run.createdAt) >= sinceMs) {
        out.push(run);
      }
    }
  }
  return out;
}

/* ── Messages & Group Messages (idx_records_[group_]messages_*) ──────────── */

export function queryMessagesForBot<T extends Item & { botId?: string }>(store: Store, botId: string): T[] {
  return executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.messages,
    where: [{ op: 'eq', path: 'botId', value: botId }],
  });
}

export function countMessagesForBot(store: Store, botId: string): number {
  return countIndexedRecords(store, {
    scope: STORE_TABLES.messages,
    where: [{ op: 'eq', path: 'botId', value: botId }],
  });
}

export function queryMessagesBySessionIds<T extends Item & { sessionId?: string }>(
  store: Store,
  sessionIds: readonly string[],
): T[] {
  const uniqueIds = [...new Set(sessionIds)];
  if (uniqueIds.length === 0) return [];
  // Per-session equality seeks with `ORDER BY seq ASC` guarantee SQLite hits
  // `idx_records_messages_session_only` without full-scope scans or TEMP B-TREE sorts.
  const out: T[] = [];
  for (const sessionId of uniqueIds) {
    out.push(
      ...executeIndexedQuery<T>(store, {
        scope: STORE_TABLES.messages,
        where: [{ op: 'eq', path: 'sessionId', value: sessionId }],
        orderBy: [{ path: 'seq', dir: 'ASC' }],
      }),
    );
  }
  return out;
}

export function queryGroupMessagesForGroupChat<T extends Item & { groupChatId?: string }>(
  store: Store,
  groupChatId: string,
): T[] {
  return executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.group_messages,
    where: [{ op: 'eq', path: 'groupChatId', value: groupChatId }],
  });
}

export function countGroupMessagesForGroupChat(store: Store, groupChatId: string): number {
  return countIndexedRecords(store, {
    scope: STORE_TABLES.group_messages,
    where: [{ op: 'eq', path: 'groupChatId', value: groupChatId }],
  });
}

export function queryGroupMessagesBySessionIds<T extends Item & { groupSessionId?: string }>(
  store: Store,
  groupSessionIds: readonly string[],
): T[] {
  const uniqueIds = [...new Set(groupSessionIds)];
  if (uniqueIds.length === 0) return [];
  const out: T[] = [];
  for (const groupSessionId of uniqueIds) {
    out.push(
      ...executeIndexedQuery<T>(store, {
        scope: STORE_TABLES.group_messages,
        where: [{ op: 'eq', path: 'groupSessionId', value: groupSessionId }],
        orderBy: [{ path: 'seq', dir: 'ASC' }],
      }),
    );
  }
  return out;
}

/* ── Memories (idx_records_memories_bot_status) ──────────────────────────── */

export function queryMemoriesForBot<T extends Item & { botId?: string }>(store: Store, botId: string): T[] {
  return executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.memories,
    where: [{ op: 'eq', path: 'botId', value: botId }],
  });
}
