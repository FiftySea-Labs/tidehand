import type { DatabaseSync } from 'node:sqlite';
import type { ControlActionRecord, Item, Run, Store, TurnChangeSetSummary } from '../../shared/host';

type StoreWithDb = Store & { readonly db?: DatabaseSync };

function getDb(store: Store): DatabaseSync | undefined {
  return (store as StoreWithDb).db;
}

/**
 * Queries a page of BOT conversation messages using the partial expression index
 * `idx_records_messages_session_seq` (O(log N + limit) instead of full-table scan).
 */
export function querySessionMessagesPage<T extends Item & { botId: string; sessionId: string; seq: number }>(
  store: Store,
  botId: string,
  sessionId: string,
  beforeSeq: number,
  limit: number,
): { items: T[]; nextBeforeSeq?: number } {
  const db = getDb(store);
  if (db) {
    const fetchCount = limit + 1;
    const rows = (
      Number.isFinite(beforeSeq)
        ? db
            .prepare(
              `SELECT body FROM records
             WHERE scope = 'messages'
               AND json_extract(body, '$.botId') = ?
               AND json_extract(body, '$.sessionId') = ?
               AND json_extract(body, '$.seq') < ?
             ORDER BY json_extract(body, '$.seq') DESC
             LIMIT ?`,
            )
            .all(botId, sessionId, beforeSeq, fetchCount)
        : db
            .prepare(
              `SELECT body FROM records
             WHERE scope = 'messages'
               AND json_extract(body, '$.botId') = ?
               AND json_extract(body, '$.sessionId') = ?
             ORDER BY json_extract(body, '$.seq') DESC
             LIMIT ?`,
            )
            .all(botId, sessionId, fetchCount)
    ) as Array<{ body: string }>;

    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const items = sliced.map((row) => JSON.parse(row.body) as T).reverse();
    return {
      items,
      nextBeforeSeq: hasMore ? items[0]?.seq : undefined,
    };
  }

  const matches = store
    .list<T>('messages')
    .filter(
      (m) => m.botId === botId && m.sessionId === sessionId && (Number.isFinite(beforeSeq) ? m.seq < beforeSeq : true),
    )
    .sort((a, b) => a.seq - b.seq);
  const items = matches.slice(-limit);
  return { items, nextBeforeSeq: matches.length > items.length ? items[0]?.seq : undefined };
}

/** Queries all messages for one BOT session ordered ascending by `seq`. */
export function queryAllSessionMessages<T extends Item & { botId: string; sessionId: string; seq: number }>(
  store: Store,
  botId: string,
  sessionId: string,
): T[] {
  const db = getDb(store);
  if (db) {
    const rows = db
      .prepare(
        `SELECT body FROM records
         WHERE scope = 'messages'
           AND json_extract(body, '$.botId') = ?
           AND json_extract(body, '$.sessionId') = ?
         ORDER BY json_extract(body, '$.seq') ASC`,
      )
      .all(botId, sessionId) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as T);
  }
  return store
    .list<T>('messages')
    .filter((m) => m.botId === botId && m.sessionId === sessionId)
    .sort((a, b) => a.seq - b.seq);
}

/** Queries sessions for one BOT ordered descending by `updatedAt`. */
export function queryBotSessions<T extends Item & { botId: string; archived?: boolean; updatedAt: number }>(
  store: Store,
  botId: string,
  includeArchived: boolean,
): T[] {
  const db = getDb(store);
  if (db) {
    const rows = db
      .prepare(
        `SELECT body FROM records
         WHERE scope = 'bot_sessions'
           AND json_extract(body, '$.botId') = ?
         ORDER BY json_extract(body, '$.updatedAt') DESC`,
      )
      .all(botId) as Array<{ body: string }>;
    const parsed = rows.map((row) => JSON.parse(row.body) as T);
    return includeArchived ? parsed : parsed.filter((row) => !row.archived);
  }
  return store
    .list<T>('bot_sessions')
    .filter((row) => row.botId === botId && (includeArchived || !row.archived))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Queries messages for one group session ordered ascending by `seq`. */
export function queryGroupSessionMessages<
  T extends Item & { groupChatId: string; groupSessionId: string; seq: number },
>(store: Store, groupChatId: string, groupSessionId: string): T[] {
  const db = getDb(store);
  if (db) {
    const rows = db
      .prepare(
        `SELECT body FROM records
         WHERE scope = 'group_messages'
           AND json_extract(body, '$.groupChatId') = ?
           AND json_extract(body, '$.groupSessionId') = ?
         ORDER BY json_extract(body, '$.seq') ASC`,
      )
      .all(groupChatId, groupSessionId) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as T);
  }
  return store
    .list<T>('group_messages')
    .filter((m) => m.groupChatId === groupChatId && m.groupSessionId === groupSessionId)
    .sort((a, b) => a.seq - b.seq);
}

/** Queries run history for a single Flow using `idx_records_runs_executor_created`. */
export function queryFlowHistory(store: Store, flowId: string, beforeRun: Run | undefined, limit: number): Run[] {
  const db = getDb(store);
  if (db) {
    const rows = (
      beforeRun
        ? db
            .prepare(
              `SELECT body FROM records
             WHERE scope = 'runs'
               AND json_extract(body, '$.request.executor.kind') = 'flow'
               AND json_extract(body, '$.request.executor.id') = ?
               AND COALESCE(json_extract(body, '$.request.trigger'), '') != 'flow_retrospective'
               AND (
                 json_extract(body, '$.createdAt') < ?
                 OR (json_extract(body, '$.createdAt') = ? AND id < ?)
               )
             ORDER BY json_extract(body, '$.createdAt') DESC, id DESC
             LIMIT ?`,
            )
            .all(flowId, beforeRun.createdAt, beforeRun.createdAt, beforeRun.id, limit)
        : db
            .prepare(
              `SELECT body FROM records
             WHERE scope = 'runs'
               AND json_extract(body, '$.request.executor.kind') = 'flow'
               AND json_extract(body, '$.request.executor.id') = ?
               AND COALESCE(json_extract(body, '$.request.trigger'), '') != 'flow_retrospective'
             ORDER BY json_extract(body, '$.createdAt') DESC, id DESC
             LIMIT ?`,
            )
            .all(flowId, limit)
    ) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as Run);
  }
  return store
    .list<Run>('runs')
    .filter(
      (run) =>
        run.request.executor.kind === 'flow' &&
        run.request.executor.id === flowId &&
        run.request.trigger !== 'flow_retrospective',
    )
    .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
    .filter(
      (run) =>
        !beforeRun ||
        run.createdAt < beforeRun.createdAt ||
        (run.createdAt === beforeRun.createdAt && run.id.localeCompare(beforeRun.id) < 0),
    )
    .slice(0, limit);
}

/** Queries only currently queued runs via `idx_records_runs_status_created`. */
export function queryQueuedRuns(store: Store): Run[] {
  const db = getDb(store);
  if (db) {
    const rows = db
      .prepare(
        `SELECT body FROM records
         WHERE scope = 'runs'
           AND json_extract(body, '$.status') = 'queued'
         ORDER BY json_extract(body, '$.createdAt') ASC`,
      )
      .all() as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as Run);
  }
  return store.list<Run>('runs').filter((row) => row.status === 'queued');
}

/** Counts runs matching any status in `statuses` without JSON parsing. */
export function countRunsByStatuses(store: Store, statuses: readonly string[]): number {
  if (statuses.length === 0) return 0;
  const db = getDb(store);
  if (db) {
    const placeholders = statuses.map(() => '?').join(',');
    const row = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM records
         WHERE scope = 'runs'
           AND json_extract(body, '$.status') IN (${placeholders})`,
      )
      .get(...statuses) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }
  const set = new Set(statuses);
  return store.list<{ id: string; status?: string }>('runs').filter((r) => r.status && set.has(r.status)).length;
}

/** Queries turn change sets for one BOT session ordered ascending by `createdAt`. */
export function queryTurnChangesForSession(store: Store, botId: string, sessionId: string): TurnChangeSetSummary[] {
  const db = getDb(store);
  if (db) {
    const rows = db
      .prepare(
        `SELECT body FROM records
         WHERE scope = 'turn_change_sets'
           AND json_extract(body, '$.botId') = ?
           AND json_extract(body, '$.sessionId') = ?
         ORDER BY json_extract(body, '$.createdAt') ASC`,
      )
      .all(botId, sessionId) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as TurnChangeSetSummary);
  }
  return store
    .list<TurnChangeSetSummary>('turn_change_sets')
    .filter((row) => row.botId === botId && row.sessionId === sessionId)
    .sort((a, b) => a.createdAt - b.createdAt);
}

/** Queries turn change sets for one Flow ordered descending by `createdAt`. */
export function queryTurnChangesForFlow(store: Store, flowId: string, runId?: string): TurnChangeSetSummary[] {
  const key = `flow:${flowId}`;
  const db = getDb(store);
  if (db) {
    const rows = (
      runId
        ? db
            .prepare(
              `SELECT body FROM records
             WHERE scope = 'turn_change_sets'
               AND json_extract(body, '$.botId') = ?
               AND json_extract(body, '$.runId') = ?
             ORDER BY json_extract(body, '$.createdAt') DESC`,
            )
            .all(key, runId)
        : db
            .prepare(
              `SELECT body FROM records
             WHERE scope = 'turn_change_sets'
               AND json_extract(body, '$.botId') = ?
             ORDER BY json_extract(body, '$.createdAt') DESC`,
            )
            .all(key)
    ) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as TurnChangeSetSummary);
  }
  return store
    .list<TurnChangeSetSummary>('turn_change_sets')
    .filter((row) => row.botId === key && (!runId || row.runId === runId))
    .sort((a, b) => b.createdAt - a.createdAt);
}

/** Queries control actions filtered by botId/sessionId/runId ordered ascending by `createdAt`. */
export function queryControlActions(
  store: Store,
  filter?: { botId?: string; sessionId?: string; runId?: string },
): ControlActionRecord[] {
  const db = getDb(store);
  if (db && (filter?.botId || filter?.sessionId || filter?.runId)) {
    const conds = ["scope = 'control_actions'"];
    const params: Array<string | number> = [];
    if (filter.botId) {
      conds.push("json_extract(body, '$.botId') = ?");
      params.push(filter.botId);
    }
    if (filter.sessionId) {
      conds.push("json_extract(body, '$.sessionId') = ?");
      params.push(filter.sessionId);
    }
    if (filter.runId) {
      conds.push("json_extract(body, '$.runId') = ?");
      params.push(filter.runId);
    }
    const rows = db
      .prepare(`SELECT body FROM records WHERE ${conds.join(' AND ')} ORDER BY json_extract(body, '$.createdAt') ASC`)
      .all(...params) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as ControlActionRecord);
  }
  return store
    .list<ControlActionRecord>('control_actions')
    .filter((row) => {
      if (filter?.botId && row.botId !== filter.botId) return false;
      if (filter?.sessionId && row.sessionId !== filter.sessionId) return false;
      if (filter?.runId && row.runId !== filter.runId) return false;
      return true;
    })
    .sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Queries attention records ordered descending by `createdAt`.
 * Guarantees that ALL `pending` items are always returned even when total history exceeds `limit`,
 * then fills remaining slots up to `limit` with the most recent non-pending history records.
 */
export function queryAttentionRecords<T extends Item & { status: string; createdAt: number }>(
  store: Store,
  limit = 200,
): T[] {
  const db = getDb(store);
  if (db) {
    const pendingRows = db
      .prepare(
        `SELECT body FROM records
         WHERE scope = 'attention_requests'
           AND json_extract(body, '$.status') = 'pending'
         ORDER BY json_extract(body, '$.createdAt') DESC`,
      )
      .all() as Array<{ body: string }>;
    const pending = pendingRows.map((row) => JSON.parse(row.body) as T);
    const remaining = Math.max(0, limit - pending.length);
    if (remaining === 0) return pending;

    const historyRows = db
      .prepare(
        `SELECT body FROM records
         WHERE scope = 'attention_requests'
           AND (json_extract(body, '$.status') IS NULL OR json_extract(body, '$.status') != 'pending')
         ORDER BY json_extract(body, '$.createdAt') DESC
         LIMIT ?`,
      )
      .all(remaining) as Array<{ body: string }>;
    const history = historyRows.map((row) => JSON.parse(row.body) as T);
    return [...pending, ...history].sort((a, b) => b.createdAt - a.createdAt);
  }
  const all = store.list<T>('attention_requests').sort((a, b) => b.createdAt - a.createdAt);
  const pending = all.filter((item) => item.status === 'pending');
  const remaining = Math.max(0, limit - pending.length);
  if (remaining === 0) return pending;
  const history = all.filter((item) => item.status !== 'pending').slice(0, remaining);
  return [...pending, ...history].sort((a, b) => b.createdAt - a.createdAt);
}

/** Queries pending attention records only using `idx_records_attention_status_created`. */
export function queryPendingAttentionRecords<T extends Item & { status: string; createdAt: number }>(
  store: Store,
): T[] {
  const db = getDb(store);
  if (db) {
    const rows = db
      .prepare(
        `SELECT body FROM records
         WHERE scope = 'attention_requests'
           AND json_extract(body, '$.status') = 'pending'
         ORDER BY json_extract(body, '$.createdAt') DESC`,
      )
      .all() as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as T);
  }
  return store.list<T>('attention_requests').filter((row) => row.status === 'pending');
}

/** Queries runs for a single BOT executor using `idx_records_runs_executor_created`. */
export function queryRunsForBot(store: Store, botId: string): Run[] {
  const db = getDb(store);
  if (db) {
    const rows = db
      .prepare(
        `SELECT body FROM records
         WHERE scope = 'runs'
           AND json_extract(body, '$.request.executor.kind') = 'bot'
           AND json_extract(body, '$.request.executor.id') = ?
         ORDER BY json_extract(body, '$.createdAt') DESC`,
      )
      .all(botId) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as Run);
  }
  return store
    .list<Run>('runs')
    .filter((run) => run.request.executor.kind === 'bot' && run.request.executor.id === botId)
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
}

/** Queries runs triggered by group messages for one group chat ordered descending by `createdAt`. */
export function queryRunsForGroupChat(store: Store, groupChatId: string): Run[] {
  const db = getDb(store);
  if (db) {
    const rows = db
      .prepare(
        `SELECT body FROM records
         WHERE scope = 'runs'
           AND json_extract(body, '$.request.trigger') = 'group_message'
           AND json_extract(body, '$.request.target.groupChatId') = ?
         ORDER BY json_extract(body, '$.createdAt') DESC`,
      )
      .all(groupChatId) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as Run);
  }
  return store
    .list<Run>('runs')
    .filter((run) => run.request.trigger === 'group_message' && run.request.target.groupChatId === groupChatId)
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
}

/** Queries pending memory candidates across all BOTs using `idx_records_memory_candidates_status`. */
export function queryPendingMemoryCandidates<T extends Item & { status: string; createdAt: number }>(
  store: Store,
  limit = 200,
): T[] {
  const db = getDb(store);
  if (db) {
    const rows = db
      .prepare(
        `SELECT body FROM records
         WHERE scope = 'memory_candidates'
           AND json_extract(body, '$.status') = 'pending'
         ORDER BY json_extract(body, '$.createdAt') DESC
         LIMIT ?`,
      )
      .all(limit) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as T);
  }
  return store
    .list<T>('memory_candidates')
    .filter((row) => row.status === 'pending')
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, limit);
}

/** Queries open follow-ups across all BOTs using `idx_records_follow_ups_status`. */
export function queryOpenFollowUps<T extends Item & { status: string; updatedAt: number }>(
  store: Store,
  limit = 200,
): T[] {
  const db = getDb(store);
  if (db) {
    const rows = db
      .prepare(
        `SELECT body FROM records
         WHERE scope = 'follow_ups'
           AND json_extract(body, '$.status') IN ('pending', 'queued', 'awaiting', 'failed')
         ORDER BY json_extract(body, '$.updatedAt') DESC
         LIMIT ?`,
      )
      .all(limit) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as T);
  }
  const open = new Set(['pending', 'queued', 'awaiting', 'failed']);
  return store
    .list<T>('follow_ups')
    .filter((row) => open.has(row.status))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit);
}

/** Queries persisted Unified Inbox triage receipts for one principal using `idx_records_inbox_triage_principal`. */
export function queryInboxTriageRecords<T extends Item & { principalId: string; updatedAt: number }>(
  store: Store,
  principalId: string,
): T[] {
  const db = getDb(store);
  if (db) {
    const rows = db
      .prepare(
        `SELECT body FROM records
         WHERE scope = 'inbox_triage'
           AND json_extract(body, '$.principalId') = ?
         ORDER BY json_extract(body, '$.updatedAt') DESC`,
      )
      .all(principalId) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as T);
  }
  return store
    .list<T>('inbox_triage')
    .filter((row) => row.principalId === principalId)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Queries Flow optimization suggestions using `idx_records_flow_opt_suggestions_flow_created`
 * or `idx_records_flow_opt_suggestions_status_created`.
 */
export function queryFlowOptimizationSuggestions<
  T extends Item & { flowId: string; status: string; createdAt: number },
>(store: Store, options: { flowId?: string; status?: string; limit?: number } = {}): T[] {
  const limit = Math.max(1, Math.min(200, options.limit ?? 100));
  const db = getDb(store);
  if (db) {
    if (options.flowId && options.status) {
      const rows = db
        .prepare(
          `SELECT body FROM records
           WHERE scope = 'flow_optimization_suggestions'
             AND json_extract(body, '$.flowId') = ?
             AND json_extract(body, '$.status') = ?
           ORDER BY json_extract(body, '$.createdAt') DESC
           LIMIT ?`,
        )
        .all(options.flowId, options.status, limit) as Array<{ body: string }>;
      return rows.map((row) => JSON.parse(row.body) as T);
    }
    if (options.flowId) {
      const rows = db
        .prepare(
          `SELECT body FROM records
           WHERE scope = 'flow_optimization_suggestions'
             AND json_extract(body, '$.flowId') = ?
           ORDER BY json_extract(body, '$.createdAt') DESC
           LIMIT ?`,
        )
        .all(options.flowId, limit) as Array<{ body: string }>;
      return rows.map((row) => JSON.parse(row.body) as T);
    }
    if (options.status) {
      const rows = db
        .prepare(
          `SELECT body FROM records
           WHERE scope = 'flow_optimization_suggestions'
             AND json_extract(body, '$.status') = ?
           ORDER BY json_extract(body, '$.createdAt') DESC
           LIMIT ?`,
        )
        .all(options.status, limit) as Array<{ body: string }>;
      return rows.map((row) => JSON.parse(row.body) as T);
    }
    const rows = db
      .prepare(
        `SELECT body FROM records
         WHERE scope = 'flow_optimization_suggestions'
         ORDER BY json_extract(body, '$.createdAt') DESC
         LIMIT ?`,
      )
      .all(limit) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as T);
  }
  return store
    .list<T>('flow_optimization_suggestions')
    .filter(
      (row) => (!options.flowId || row.flowId === options.flowId) && (!options.status || row.status === options.status),
    )
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, limit);
}

/**
 * Queries non-terminal runs matching a specific `request.trigger` (and optional executor ID)
 * using the partial expression index `idx_records_runs_status_created` to avoid full-table scans.
 */
export function queryActiveRunsByTrigger(store: Store, trigger: string, executorId?: string): Run[] {
  const activeStatuses = [
    'queued',
    'preparing',
    'dispatching',
    'running',
    'waiting_approval',
    'waiting_input',
    'cancelling',
  ] as const;
  const db = getDb(store);
  if (db) {
    const placeholders = activeStatuses.map(() => '?').join(',');
    const rows = (
      executorId
        ? db
            .prepare(
              `SELECT body FROM records
               WHERE scope = 'runs'
                 AND json_extract(body, '$.status') IN (${placeholders})
                 AND json_extract(body, '$.request.trigger') = ?
                 AND json_extract(body, '$.request.executor.id') = ?`,
            )
            .all(...activeStatuses, trigger, executorId)
        : db
            .prepare(
              `SELECT body FROM records
               WHERE scope = 'runs'
                 AND json_extract(body, '$.status') IN (${placeholders})
                 AND json_extract(body, '$.request.trigger') = ?`,
            )
            .all(...activeStatuses, trigger)
    ) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as Run);
  }
  const activeSet = new Set<string>(activeStatuses);
  return store
    .list<Run>('runs')
    .filter(
      (run) =>
        activeSet.has(run.status) &&
        run.request.trigger === trigger &&
        (!executorId || run.request.executor.id === executorId),
    );
}

/** Queries the most recent turn change sets for a session ordered descending by `createdAt`. */
export function queryRecentTurnChangesBySession(
  store: Store,
  sessionId: string,
  limit = 6,
): Array<TurnChangeSetSummary & { sessionId?: string; createdAt?: number }> {
  const capped = Math.max(1, Math.min(50, limit));
  const db = getDb(store);
  if (db) {
    const rows = db
      .prepare(
        `SELECT body FROM records
         WHERE scope = 'turn_change_sets'
           AND json_extract(body, '$.sessionId') = ?
         ORDER BY json_extract(body, '$.createdAt') DESC
         LIMIT ?`,
      )
      .all(sessionId, capped) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as TurnChangeSetSummary & { sessionId?: string; createdAt?: number });
  }
  return store
    .list<TurnChangeSetSummary & { sessionId?: string; createdAt?: number }>('turn_change_sets')
    .filter((row) => row.sessionId === sessionId)
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    .slice(0, capped);
}

/** Queries the most recent runs for a session using `idx_records_runs_session_created`. */
export function queryRecentRunsBySession(store: Store, sessionId: string, limit = 8): Run[] {
  const capped = Math.max(1, Math.min(50, limit));
  const db = getDb(store);
  if (db) {
    const rows = db
      .prepare(
        `SELECT body FROM records
         WHERE scope = 'runs'
           AND json_extract(body, '$.request.target.sessionId') = ?
         ORDER BY json_extract(body, '$.createdAt') DESC
         LIMIT ?`,
      )
      .all(sessionId, capped) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as Run);
  }
  return store
    .list<Run>('runs')
    .filter((run) => run.request?.target?.sessionId === sessionId)
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    .slice(0, capped);
}

/** Queries recent terminal tool receipts (`confirmed` | `failed`) belonging to a bounded set of run IDs. */
export function queryRecentToolReceiptsByRunIds<
  T extends Item & { runId?: string; toolName?: string; status?: string; error?: string; updatedAt?: number },
>(store: Store, runIds: readonly string[], limit = 16): T[] {
  if (runIds.length === 0) return [];
  const capped = Math.max(1, Math.min(100, limit));
  const db = getDb(store);
  if (db) {
    const placeholders = runIds.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT body FROM records
         WHERE scope = 'tool_receipts'
           AND json_extract(body, '$.runId') IN (${placeholders})
           AND json_extract(body, '$.status') IN ('confirmed', 'failed')
         ORDER BY json_extract(body, '$.updatedAt') DESC
         LIMIT ?`,
      )
      .all(...runIds, capped) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as T);
  }
  const runIdSet = new Set(runIds);
  return store
    .list<T>('tool_receipts')
    .filter(
      (row) =>
        typeof row.runId === 'string' &&
        runIdSet.has(row.runId) &&
        (row.status === 'confirmed' || row.status === 'failed'),
    )
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, capped);
}
