import type { DatabaseSync } from 'node:sqlite';
import type { ControlActionRecord, Item, Run, Store, TurnChangeSetSummary } from '../../shared/host';
import { STORE_TABLES, type StoreTableName } from '../../shared/store-tables';
import { queryAllRunMeta, queryScheduleTrialRunMeta } from './run-meta';
import { prepareCached } from './statement-cache';

export {
  queryActiveChatBotSessions,
  queryActiveGroupSessions,
  queryLatestAssistantMessagesForBotSessions,
  queryLatestBotMessagesForGroupSessions,
  queryLatestPreviewMessagesForBotSessions,
  queryLatestPreviewMessagesForGroupSessions,
  queryLatestRunsForMcpAuthServers,
  queryMessagesWithAttachments,
  queryMessagesWithUiBlocksSince,
  queryProjectFileIndexByProject,
  queryRecentUndeliveredTerminalRuns,
  queryRecordsByIds,
  queryRunAttemptsByRunId,
} from './hotpath-queries';

type StoreWithDb = Store & { readonly db?: DatabaseSync };

function getDb(store: Store): DatabaseSync | undefined {
  return (store as StoreWithDb).db;
}

const SAFE_PATH_RE = /^[a-zA-Z0-9_.]+$/u;
const SAFE_LITERAL_RE = /^[a-zA-Z0-9_:-]+$/u;

export type QueryPredicate =
  | { op: 'eq'; path: string; value: string | number | boolean; sqlLiteral?: boolean }
  | { op: 'neq_or_null'; path: string; value: string }
  | { op: 'lt'; path: string; value: number }
  | { op: 'gt'; path: string; value: number }
  | { op: 'gte'; path: string; value: number }
  | { op: 'is_null_or_empty'; path: string }
  | { op: 'exists'; path: string }
  | { op: 'in'; path: string; values: readonly string[]; sqlLiterals?: boolean }
  | { op: 'before_created_id'; createdAt: number; id: string };

export interface QueryOrder {
  path: string;
  dir: 'ASC' | 'DESC';
}

export interface IndexedQuerySpec {
  scope: StoreTableName;
  where?: readonly QueryPredicate[];
  orderBy?: readonly QueryOrder[];
  limit?: number;
}

function readJsonPath(record: unknown, path: string): unknown {
  if (path === 'id' && record && typeof record === 'object') {
    return (record as Record<string, unknown>).id;
  }
  let cur: unknown = record;
  for (const part of path.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function sqlExprForPath(path: string): string {
  if (!SAFE_PATH_RE.test(path)) throw new Error(`Invalid indexed-query JSON path: ${path}`);
  return path === 'id' ? 'id' : `json_extract(body, '$.${path}')`;
}

function sqlStringLiteral(val: string): string {
  if (!SAFE_LITERAL_RE.test(val)) throw new Error(`Invalid indexed-query SQL literal: ${val}`);
  return `'${val}'`;
}

function compileWhere(spec: IndexedQuerySpec): { sql: string; params: Array<string | number> } {
  const conds: string[] = [`scope = ${sqlStringLiteral(spec.scope)}`];
  const params: Array<string | number> = [];
  for (const pred of spec.where ?? []) {
    if (pred.op === 'eq') {
      const expr = sqlExprForPath(pred.path);
      if (pred.sqlLiteral && typeof pred.value === 'string') {
        conds.push(`${expr} = ${sqlStringLiteral(pred.value)}`);
      } else {
        conds.push(`${expr} = ?`);
        params.push(typeof pred.value === 'boolean' ? (pred.value ? 1 : 0) : pred.value);
      }
    } else if (pred.op === 'neq_or_null') {
      const expr = sqlExprForPath(pred.path);
      conds.push(`COALESCE(${expr}, '') != ?`);
      params.push(pred.value);
    } else if (pred.op === 'lt') {
      conds.push(`${sqlExprForPath(pred.path)} < ?`);
      params.push(pred.value);
    } else if (pred.op === 'gt') {
      conds.push(`${sqlExprForPath(pred.path)} > ?`);
      params.push(pred.value);
    } else if (pred.op === 'gte') {
      conds.push(`${sqlExprForPath(pred.path)} >= ?`);
      params.push(pred.value);
    } else if (pred.op === 'is_null_or_empty') {
      const expr = sqlExprForPath(pred.path);
      conds.push(`(${expr} IS NULL OR ${expr} = '')`);
    } else if (pred.op === 'exists') {
      conds.push(`${sqlExprForPath(pred.path)} IS NOT NULL`);
    } else if (pred.op === 'in') {
      if (pred.values.length === 0) {
        conds.push('1 = 0');
      } else if (pred.sqlLiterals) {
        const list = pred.values.map(sqlStringLiteral).join(', ');
        conds.push(`${sqlExprForPath(pred.path)} IN (${list})`);
      } else {
        const placeholders = pred.values.map(() => '?').join(',');
        conds.push(`${sqlExprForPath(pred.path)} IN (${placeholders})`);
        params.push(...pred.values);
      }
    } else if (pred.op === 'before_created_id') {
      // Pairing the leading expression bound (`<= ?`) with the SQLite row-value comparison
      // `(createdAt, id) < (?, ?)` lets SQLite seek directly to the cursor in
      // `idx_records_runs_executor_created_id` without OR multi-index merges or TEMP B-TREE sorts.
      conds.push(`json_extract(body, '$.createdAt') <= ? AND (json_extract(body, '$.createdAt'), id) < (?, ?)`);
      params.push(pred.createdAt, pred.createdAt, pred.id);
    }
  }
  return { sql: conds.join(' AND '), params };
}

function matchesPredicates(record: unknown, predicates: readonly QueryPredicate[]): boolean {
  for (const pred of predicates) {
    if (pred.op === 'eq') {
      if (readJsonPath(record, pred.path) !== pred.value) return false;
    } else if (pred.op === 'neq_or_null') {
      const val = readJsonPath(record, pred.path);
      if (val === pred.value) return false;
    } else if (pred.op === 'lt') {
      const val = readJsonPath(record, pred.path);
      if (typeof val !== 'number' || !(val < pred.value)) return false;
    } else if (pred.op === 'gt') {
      const val = readJsonPath(record, pred.path);
      if (typeof val !== 'number' || !(val > pred.value)) return false;
    } else if (pred.op === 'gte') {
      const val = readJsonPath(record, pred.path);
      if (typeof val !== 'number' || !(val >= pred.value)) return false;
    } else if (pred.op === 'is_null_or_empty') {
      const val = readJsonPath(record, pred.path);
      if (val !== null && val !== undefined && val !== '') return false;
    } else if (pred.op === 'exists') {
      const val = readJsonPath(record, pred.path);
      if (val === null || val === undefined) return false;
    } else if (pred.op === 'in') {
      const val = readJsonPath(record, pred.path);
      if (typeof val !== 'string' || !pred.values.includes(val)) return false;
    } else if (pred.op === 'before_created_id') {
      const createdAt = readJsonPath(record, 'createdAt');
      const id = readJsonPath(record, 'id');
      if (typeof createdAt !== 'number' || typeof id !== 'string') return false;
      const before = createdAt < pred.createdAt || (createdAt === pred.createdAt && id < pred.id);
      if (!before) return false;
    }
  }
  return true;
}

function compareByOrders(a: unknown, b: unknown, orders: readonly QueryOrder[]): number {
  for (const order of orders) {
    const va = readJsonPath(a, order.path);
    const vb = readJsonPath(b, order.path);
    let diff = 0;
    if (typeof va === 'number' && typeof vb === 'number') {
      diff = va - vb;
    } else {
      const sa = va === null || va === undefined ? '' : String(va);
      const sb = vb === null || vb === undefined ? '' : String(vb);
      diff = sa < sb ? -1 : sa > sb ? 1 : 0;
    }
    if (diff !== 0) return order.dir === 'DESC' ? -diff : diff;
  }
  return 0;
}

/**
 * Single-path declarative query executor: compiles `spec` to indexed SQLite
 * queries when `store.db` is available (preserving partial expression index hits)
 * and evaluates the exact same `spec` in memory for lightweight test stores.
 */
export function executeIndexedQuery<T extends Item>(store: Store, spec: IndexedQuerySpec): T[] {
  const db = getDb(store);
  if (db) {
    const { sql: whereSql, params } = compileWhere(spec);
    const orderSql =
      spec.orderBy && spec.orderBy.length > 0
        ? ` ORDER BY ${spec.orderBy.map((o) => `${sqlExprForPath(o.path)} ${o.dir}`).join(', ')}`
        : '';
    const limitSql = typeof spec.limit === 'number' ? ' LIMIT ?' : '';
    const queryParams = typeof spec.limit === 'number' ? [...params, spec.limit] : params;
    const rows = prepareCached(db, `SELECT body FROM records WHERE ${whereSql}${orderSql}${limitSql}`).all(
      ...queryParams,
    ) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as T);
  }
  const predicates = spec.where ?? [];
  let matches = store.list<T>(spec.scope).filter((row) => matchesPredicates(row, predicates));
  if (spec.orderBy && spec.orderBy.length > 0) {
    const orders = spec.orderBy;
    matches = [...matches].sort((a, b) => compareByOrders(a, b, orders));
  }
  return typeof spec.limit === 'number' ? matches.slice(0, spec.limit) : matches;
}

export function countIndexedRecords(store: Store, spec: Pick<IndexedQuerySpec, 'scope' | 'where'>): number {
  const db = getDb(store);
  if (db) {
    const { sql: whereSql, params } = compileWhere(spec);
    const row = prepareCached(db, `SELECT COUNT(*) AS cnt FROM records WHERE ${whereSql}`).get(...params) as
      | { cnt?: number }
      | undefined;
    return Number(row?.cnt ?? 0);
  }
  const predicates = spec.where ?? [];
  return store.list<Item>(spec.scope).filter((row) => matchesPredicates(row, predicates)).length;
}

export function hasAnyIndexedRecord(store: Store, spec: Pick<IndexedQuerySpec, 'scope' | 'where'>): boolean {
  const db = getDb(store);
  if (db) {
    const { sql: whereSql, params } = compileWhere(spec);
    const row = prepareCached(db, `SELECT 1 AS found FROM records WHERE ${whereSql} LIMIT 1`).get(...params);
    return row !== undefined;
  }
  const predicates = spec.where ?? [];
  return store.list<Item>(spec.scope).some((row) => matchesPredicates(row, predicates));
}

/**
 * Queries persisted `schedule_occurrences` rows filtered by `scheduleId` in SQL
 * rather than scanning every schedule's history in memory.
 */
export function listScheduleOccurrencesByScheduleId<T extends Item>(store: Store, scheduleId: string): T[] {
  return executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.schedule_occurrences,
    where: [{ op: 'eq', path: 'scheduleId', value: scheduleId }],
  });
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
  const where: QueryPredicate[] = [
    { op: 'eq', path: 'botId', value: botId },
    { op: 'eq', path: 'sessionId', value: sessionId },
  ];
  if (Number.isFinite(beforeSeq)) {
    where.push({ op: 'lt', path: 'seq', value: beforeSeq });
  }
  const rows = executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.messages,
    where,
    orderBy: [{ path: 'seq', dir: 'DESC' }],
    limit: limit + 1,
  });
  const hasMore = rows.length > limit;
  const items = (hasMore ? rows.slice(0, limit) : rows).reverse();
  return {
    items,
    nextBeforeSeq: hasMore ? items[0]?.seq : undefined,
  };
}

/** Queries all messages for one BOT session ordered ascending by `seq`. */
export function queryAllSessionMessages<T extends Item & { botId: string; sessionId: string; seq: number }>(
  store: Store,
  botId: string,
  sessionId: string,
): T[] {
  return executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.messages,
    where: [
      { op: 'eq', path: 'botId', value: botId },
      { op: 'eq', path: 'sessionId', value: sessionId },
    ],
    orderBy: [{ path: 'seq', dir: 'ASC' }],
  });
}

/** Queries sessions for one BOT ordered descending by `updatedAt`. */
export function queryBotSessions<T extends Item & { botId: string; archived?: boolean; updatedAt: number }>(
  store: Store,
  botId: string,
  includeArchived: boolean,
): T[] {
  const rows = executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.bot_sessions,
    where: [{ op: 'eq', path: 'botId', value: botId }],
    orderBy: [{ path: 'updatedAt', dir: 'DESC' }],
  });
  return includeArchived ? rows : rows.filter((row) => !row.archived);
}

/** Queries messages for one group session ordered ascending by `seq`. */
export function queryGroupSessionMessages<
  T extends Item & { groupChatId: string; groupSessionId: string; seq: number },
>(store: Store, groupChatId: string, groupSessionId: string): T[] {
  return executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.group_messages,
    where: [
      { op: 'eq', path: 'groupChatId', value: groupChatId },
      { op: 'eq', path: 'groupSessionId', value: groupSessionId },
    ],
    orderBy: [{ path: 'seq', dir: 'ASC' }],
  });
}

const HAS_NON_OWNER_GROUP_SESSION_USER_MSG_SQL = `SELECT 1 AS found FROM records
  WHERE scope = 'group_messages'
    AND json_extract(body, '$.groupChatId') = ?
    AND json_extract(body, '$.groupSessionId') = ?
    AND json_extract(body, '$.sender.kind') = 'user'
    AND COALESCE(TRIM(json_extract(body, '$.sender.principalId')), '') NOT IN ('', 'owner')
  LIMIT 1`;

/**
 * Returns true if the given group session contains at least one user message
 * authored by a non-owner principal. Uses an indexed SQLite `LIMIT 1` query
 * without JSON-parsing message bodies on hot policy paths.
 */
export function hasNonOwnerGroupSessionUserMessage(store: Store, groupChatId: string, groupSessionId: string): boolean {
  const db = getDb(store);
  if (db) {
    const row = prepareCached(db, HAS_NON_OWNER_GROUP_SESSION_USER_MSG_SQL).get(groupChatId, groupSessionId);
    return row !== undefined;
  }
  return queryGroupSessionMessages<
    Item & {
      groupChatId: string;
      groupSessionId: string;
      seq: number;
      sender?: { kind?: string; principalId?: string };
    }
  >(store, groupChatId, groupSessionId).some(
    (message) =>
      message.sender?.kind === 'user' &&
      typeof message.sender.principalId === 'string' &&
      message.sender.principalId.trim() !== '' &&
      message.sender.principalId.trim() !== 'owner',
  );
}

/** Queries run history for a single Flow using `idx_records_runs_executor_created`. */
export function queryFlowHistory(store: Store, flowId: string, beforeRun: Run | undefined, limit: number): Run[] {
  const where: QueryPredicate[] = [
    { op: 'eq', path: 'request.executor.kind', value: 'flow', sqlLiteral: true },
    { op: 'eq', path: 'request.executor.id', value: flowId },
    { op: 'neq_or_null', path: 'request.trigger', value: 'flow_retrospective' },
    { op: 'neq_or_null', path: 'request.trigger', value: 'flow_builder' },
  ];
  if (beforeRun) {
    where.push({ op: 'before_created_id', createdAt: beforeRun.createdAt, id: beforeRun.id });
  }
  return executeIndexedQuery<Run>(store, {
    scope: STORE_TABLES.runs,
    where,
    orderBy: [
      { path: 'createdAt', dir: 'DESC' },
      { path: 'id', dir: 'DESC' },
    ],
    limit,
  });
}

/** Queries only currently queued runs via `idx_records_runs_status_created`. */
export function queryQueuedRuns(store: Store): Run[] {
  return executeIndexedQuery<Run>(store, {
    scope: STORE_TABLES.runs,
    where: [{ op: 'eq', path: 'status', value: 'queued', sqlLiteral: true }],
    orderBy: [{ path: 'createdAt', dir: 'ASC' }],
  });
}

// SQLite may otherwise scan every run body for multi-status IN predicates.
const missingStatusIndex = new WeakSet<DatabaseSync>();

function getRunStatusRow(db: DatabaseSync, sql: string, params: readonly string[]) {
  if (!missingStatusIndex.has(db)) {
    try {
      const indexedSql = sql.replace('FROM records', 'FROM records INDEXED BY idx_records_runs_status_created');
      return prepareCached(db, indexedSql).get(...params);
    } catch (error) {
      if (!(error instanceof Error && error.message.includes('no such index: idx_records_runs_status_created'))) {
        throw error;
      }
      missingStatusIndex.add(db);
      console.warn('Missing idx_records_runs_status_created, falling back to unindexed run status queries');
    }
  }
  return prepareCached(db, sql).get(...params);
}

/** Counts runs matching any status in `statuses` without JSON parsing. */
export function countRunsByStatuses(store: Store, statuses: readonly string[]): number {
  if (statuses.length === 0) return 0;
  const db = getDb(store);
  if (db) {
    const placeholders = statuses.map(() => '?').join(',');
    const row = getRunStatusRow(
      db,
      `SELECT COUNT(*) AS cnt FROM records WHERE scope = 'runs' AND json_extract(body, '$.status') IN (${placeholders})`,
      statuses,
    );
    return Number(row?.cnt ?? 0);
  }
  return countIndexedRecords(store, {
    scope: STORE_TABLES.runs,
    where: [{ op: 'in', path: 'status', values: statuses }],
  });
}

/** Queries turn change sets for one BOT session ordered ascending by `createdAt`. */
export function queryTurnChangesForSession(store: Store, botId: string, sessionId: string): TurnChangeSetSummary[] {
  return executeIndexedQuery<TurnChangeSetSummary>(store, {
    scope: STORE_TABLES.turn_change_sets,
    where: [
      { op: 'eq', path: 'botId', value: botId },
      { op: 'eq', path: 'sessionId', value: sessionId },
    ],
    orderBy: [{ path: 'createdAt', dir: 'ASC' }],
  });
}

/** Queries turn change sets for one Flow ordered descending by `createdAt`. */
export function queryTurnChangesForFlow(store: Store, flowId: string, runId?: string): TurnChangeSetSummary[] {
  const where: QueryPredicate[] = [{ op: 'eq', path: 'botId', value: `flow:${flowId}` }];
  if (runId) where.push({ op: 'eq', path: 'runId', value: runId });
  return executeIndexedQuery<TurnChangeSetSummary>(store, {
    scope: STORE_TABLES.turn_change_sets,
    where,
    orderBy: [{ path: 'createdAt', dir: 'DESC' }],
  });
}

/** Queries control actions filtered by botId/sessionId/runId ordered ascending by `createdAt`. */
export function queryControlActions(
  store: Store,
  filter?: { botId?: string; sessionId?: string; runId?: string },
): ControlActionRecord[] {
  const where: QueryPredicate[] = [];
  if (filter?.botId) where.push({ op: 'eq', path: 'botId', value: filter.botId });
  if (filter?.sessionId) where.push({ op: 'eq', path: 'sessionId', value: filter.sessionId });
  if (filter?.runId) where.push({ op: 'eq', path: 'runId', value: filter.runId });
  return executeIndexedQuery<ControlActionRecord>(store, {
    scope: STORE_TABLES.control_actions,
    where,
    orderBy: [{ path: 'createdAt', dir: 'ASC' }],
  });
}

/** Queries the latest settled assistant message's `runId` for a BOT session using the session message index. */
export function queryLatestAssistantRunIdForSession(
  store: Store,
  botId: string,
  sessionId: string,
): string | undefined {
  const rows = executeIndexedQuery<Item & { runId?: string; seq?: number }>(store, {
    scope: STORE_TABLES.messages,
    where: [
      { op: 'eq', path: 'botId', value: botId },
      { op: 'eq', path: 'sessionId', value: sessionId },
      { op: 'eq', path: 'role', value: 'assistant' },
    ],
    orderBy: [
      { path: 'seq', dir: 'DESC' },
      { path: 'createdAt', dir: 'DESC' },
    ],
    limit: 8,
  });
  for (const row of rows) {
    if (typeof row.runId === 'string' && row.runId.trim()) return row.runId.trim();
  }
  return undefined;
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
  const pending = executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.attention_requests,
    where: [{ op: 'eq', path: 'status', value: 'pending', sqlLiteral: true }],
    orderBy: [{ path: 'createdAt', dir: 'DESC' }],
  });
  const remaining = Math.max(0, limit - pending.length);
  if (remaining === 0) return pending;

  const history = executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.attention_requests,
    where: [{ op: 'neq_or_null', path: 'status', value: 'pending' }],
    orderBy: [{ path: 'createdAt', dir: 'DESC' }],
    limit: remaining,
  });
  return [...pending, ...history].sort((a, b) => b.createdAt - a.createdAt);
}

/** Queries pending attention records only using `idx_records_attention_status_created`. */
export function queryPendingAttentionRecords<T extends Item & { status: string; createdAt: number }>(
  store: Store,
): T[] {
  return executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.attention_requests,
    where: [{ op: 'eq', path: 'status', value: 'pending', sqlLiteral: true }],
    orderBy: [{ path: 'createdAt', dir: 'DESC' }],
  });
}

/** Queries runs for a single BOT executor using `idx_records_runs_executor_created`. */
export function queryRunsForBot(store: Store, botId: string): Run[] {
  return executeIndexedQuery<Run>(store, {
    scope: STORE_TABLES.runs,
    where: [
      { op: 'eq', path: 'request.executor.kind', value: 'bot', sqlLiteral: true },
      { op: 'eq', path: 'request.executor.id', value: botId },
    ],
    orderBy: [{ path: 'createdAt', dir: 'DESC' }],
  });
}

/** Queries the most recent runs for a single BOT executor with a bounded limit. */
export function queryRecentRunsForBot(store: Store, botId: string, limit = 6): Run[] {
  const capped = Math.max(1, Math.min(50, limit));
  return executeIndexedQuery<Run>(store, {
    scope: STORE_TABLES.runs,
    where: [
      { op: 'eq', path: 'request.executor.kind', value: 'bot', sqlLiteral: true },
      { op: 'eq', path: 'request.executor.id', value: botId },
    ],
    orderBy: [{ path: 'createdAt', dir: 'DESC' }],
    limit: capped,
  });
}

const ACTIVE_RUN_STATUSES = [
  'queued',
  'preparing',
  'dispatching',
  'running',
  'waiting_approval',
  'waiting_input',
  'cancelling',
] as const;

/**
 * Queries all currently non-terminal runs via per-status equality seeks on
 * `idx_records_runs_status_created` (avoiding SQLite `IN (...) ORDER BY` full-scope
 * scans and `TEMP B-TREE` sorts on large `runs` tables).
 */
export function queryActiveRuns(store: Store): Run[] {
  const results: Run[] = [];
  for (const status of ACTIVE_RUN_STATUSES) {
    const rows = executeIndexedQuery<Run>(store, {
      scope: STORE_TABLES.runs,
      where: [{ op: 'eq', path: 'status', value: status, sqlLiteral: true }],
      orderBy: [{ path: 'createdAt', dir: 'DESC' }],
    });
    if (rows.length > 0) results.push(...rows);
  }
  results.sort((a, b) => b.createdAt - a.createdAt);
  return results;
}

/** Queries mirrored attachments already staged for `(botId, runId)` with SQLite-side filtering. */
export function queryMirroredAttachmentsForRun<T extends Item>(store: Store, botId: string, runId: string): T[] {
  return executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.attachments,
    where: [
      { op: 'eq', path: 'botId', value: botId },
      { op: 'eq', path: 'runId', value: runId },
    ],
  });
}

/** Queries runs triggered by group messages for one group chat ordered descending by `createdAt`. */
export function queryRunsForGroupChat(store: Store, groupChatId: string): Run[] {
  return executeIndexedQuery<Run>(store, {
    scope: STORE_TABLES.runs,
    where: [
      { op: 'eq', path: 'request.trigger', value: 'group_message', sqlLiteral: true },
      { op: 'eq', path: 'request.target.groupChatId', value: groupChatId },
    ],
    orderBy: [{ path: 'createdAt', dir: 'DESC' }],
  });
}

/** Queries pending memory candidates across all BOTs using `idx_records_memory_candidates_status`. */
export function queryPendingMemoryCandidates<T extends Item & { status: string; createdAt: number }>(
  store: Store,
  limit = 200,
): T[] {
  return executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.memory_candidates,
    where: [{ op: 'eq', path: 'status', value: 'pending', sqlLiteral: true }],
    orderBy: [{ path: 'createdAt', dir: 'DESC' }],
    limit,
  });
}

/** Queries open follow-ups across all BOTs using `idx_records_follow_ups_status`. */
export function queryOpenFollowUps<T extends Item & { status: string; updatedAt: number }>(
  store: Store,
  limit = 200,
): T[] {
  return executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.follow_ups,
    where: [{ op: 'in', path: 'status', values: ['pending', 'queued', 'awaiting', 'failed'], sqlLiterals: true }],
    orderBy: [{ path: 'updatedAt', dir: 'DESC' }],
    limit,
  });
}

/** Queries persisted Unified Inbox triage receipts for one principal using `idx_records_inbox_triage_principal`. */
export function queryInboxTriageRecords<T extends Item & { principalId: string; updatedAt: number }>(
  store: Store,
  principalId: string,
): T[] {
  return executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.inbox_triage,
    where: [{ op: 'eq', path: 'principalId', value: principalId }],
    orderBy: [{ path: 'updatedAt', dir: 'DESC' }],
  });
}

/**
 * Queries Flow optimization suggestions using `idx_records_flow_opt_suggestions_flow_created`
 * or `idx_records_flow_opt_suggestions_status_created`.
 */
export function queryFlowOptimizationSuggestions<
  T extends Item & { flowId: string; status: string; createdAt: number },
>(store: Store, options: { flowId?: string; status?: string; limit?: number } = {}): T[] {
  const limit = Math.max(1, Math.min(200, options.limit ?? 100));
  const where: QueryPredicate[] = [];
  if (options.flowId) where.push({ op: 'eq', path: 'flowId', value: options.flowId });
  if (options.status) where.push({ op: 'eq', path: 'status', value: options.status });
  return executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.flow_optimization_suggestions,
    where,
    orderBy: [{ path: 'createdAt', dir: 'DESC' }],
    limit,
  });
}

/**
 * Queries non-terminal runs matching a specific `request.trigger` (and optional executor ID)
 * using per-status equality seeks on `idx_records_runs_status_created` via `queryActiveRuns`
 * so SQLite never falls back to a full-table scan on bound `IN (?, ...)` parameters.
 */
export function queryActiveRunsByTrigger(store: Store, trigger: string, executorId?: string): Run[] {
  return queryActiveRuns(store).filter(
    (run) => run.request.trigger === trigger && (!executorId || run.request.executor.id === executorId),
  );
}

/** Queries the most recent turn change sets for a session ordered descending by `createdAt`. */
export function queryRecentTurnChangesBySession(
  store: Store,
  sessionId: string,
  limit = 6,
): Array<TurnChangeSetSummary & { sessionId?: string; createdAt?: number }> {
  const capped = Math.max(1, Math.min(50, limit));
  return executeIndexedQuery<TurnChangeSetSummary & { sessionId?: string; createdAt?: number }>(store, {
    scope: STORE_TABLES.turn_change_sets,
    where: [{ op: 'eq', path: 'sessionId', value: sessionId }],
    orderBy: [{ path: 'createdAt', dir: 'DESC' }],
    limit: capped,
  });
}

/** Queries the most recent runs for a session using `idx_records_runs_session_created`. */
export function queryRecentRunsBySession(store: Store, sessionId: string, limit = 8): Run[] {
  const capped = Math.max(1, Math.min(50, limit));
  return executeIndexedQuery<Run>(store, {
    scope: STORE_TABLES.runs,
    where: [{ op: 'eq', path: 'request.target.sessionId', value: sessionId }],
    orderBy: [{ path: 'createdAt', dir: 'DESC' }],
    limit: capped,
  });
}

/** Queries recent terminal tool receipts (`confirmed` | `failed`) belonging to a bounded set of run IDs. */
export function queryRecentToolReceiptsByRunIds<
  T extends Item & { runId?: string; toolName?: string; status?: string; error?: string; updatedAt?: number },
>(store: Store, runIds: readonly string[], limit = 16): T[] {
  if (runIds.length === 0) return [];
  const capped = Math.max(1, Math.min(100, limit));
  return executeIndexedQuery<T>(store, {
    scope: STORE_TABLES.tool_receipts,
    where: [
      { op: 'in', path: 'runId', values: runIds },
      { op: 'in', path: 'status', values: ['confirmed', 'failed'], sqlLiterals: true },
    ],
    orderBy: [{ path: 'updatedAt', dir: 'DESC' }],
    limit: capped,
  });
}

/**
 * Lightweight projection of `runs` rows for Unified Inbox failure & switch-offer evaluation.
 * Uses a single multi-path `json_extract` pass per row so SQLite scans each JSON body once
 * and avoids deserializing large `reasoning`, `text`, `steps`, and `request.input` payloads.
 */
export function queryInboxRunProjections(store: Store): Run[] {
  const fastMeta = queryAllRunMeta(store);
  if (fastMeta !== undefined) return fastMeta;
  const db = (store as { db?: DatabaseSync }).db;
  if (!db) return store.list<Run>(STORE_TABLES.runs);
  const rows = prepareCached(
    db,
    `SELECT
        id,
        json_extract(
          body,
          '$.status',
          '$.createdAt',
          '$.endedAt',
          '$.error',
          '$.needsVerification',
          '$.errorDismissed',
          '$.request.trigger',
          '$.request.executor',
          '$.request.target',
          '$.request.origin',
          '$.switchOffer',
          '$.errorDetail',
          '$.result.browserAuthRequired',
          '$.result.unattendedBlocked'
        ) AS fields
      FROM records
      WHERE scope = 'runs'
      ORDER BY id`,
  ).all() as Array<{ id: unknown; fields: unknown }>;

  const projected: Run[] = [];
  for (const row of rows) {
    const id = typeof row.id === 'string' ? row.id : '';
    if (!id || typeof row.fields !== 'string') continue;
    let fields: unknown[];
    try {
      const parsed = JSON.parse(row.fields);
      if (!Array.isArray(parsed)) continue;
      fields = parsed;
    } catch {
      continue;
    }
    const status = typeof fields[0] === 'string' ? (fields[0] as Run['status']) : undefined;
    const createdAt = typeof fields[1] === 'number' ? fields[1] : 0;
    const endedAt = typeof fields[2] === 'number' ? fields[2] : undefined;
    const error = typeof fields[3] === 'string' ? fields[3] : undefined;
    const needsVerification = fields[4] === 1 || fields[4] === true;
    const errorDismissed = fields[5] === 1 || fields[5] === true;
    const trigger = typeof fields[6] === 'string' ? (fields[6] as Run['request']['trigger']) : undefined;
    const executor =
      fields[7] && typeof fields[7] === 'object' && !Array.isArray(fields[7])
        ? (fields[7] as Run['request']['executor'])
        : undefined;
    const target =
      fields[8] && typeof fields[8] === 'object' && !Array.isArray(fields[8])
        ? (fields[8] as Run['request']['target'])
        : undefined;
    if (!status || !trigger || !executor || !target) continue;
    const origin =
      fields[9] && typeof fields[9] === 'object' && !Array.isArray(fields[9])
        ? (fields[9] as Run['request']['origin'])
        : undefined;
    const switchOffer =
      fields[10] && typeof fields[10] === 'object' && !Array.isArray(fields[10])
        ? (fields[10] as Run['switchOffer'])
        : undefined;
    const errorDetail =
      fields[11] && typeof fields[11] === 'object' && !Array.isArray(fields[11])
        ? (fields[11] as Run['errorDetail'])
        : undefined;
    const browserAuthRequired =
      fields[12] && typeof fields[12] === 'object' && !Array.isArray(fields[12])
        ? (fields[12] as Record<string, unknown>)
        : undefined;
    const unattendedBlocked =
      fields[13] && typeof fields[13] === 'object' && !Array.isArray(fields[13])
        ? (fields[13] as Record<string, unknown>)
        : undefined;
    const result =
      browserAuthRequired || unattendedBlocked
        ? {
            ...(browserAuthRequired ? { browserAuthRequired } : {}),
            ...(unattendedBlocked ? { unattendedBlocked } : {}),
          }
        : undefined;
    projected.push({
      id,
      status,
      lastSeq: 0,
      createdAt,
      ...(endedAt !== undefined ? { endedAt } : {}),
      text: '',
      ...(error ? { error } : {}),
      ...(needsVerification ? { needsVerification: true } : {}),
      ...(errorDismissed ? { errorDismissed: true } : {}),
      ...(switchOffer ? { switchOffer } : {}),
      ...(errorDetail ? { errorDetail } : {}),
      ...(result ? { result } : {}),
      request: {
        requestId: id,
        trigger,
        executor,
        target,
        ...(origin ? { origin } : {}),
        input: {},
      },
    });
  }
  return projected;
}

/**
 * Lists `schedule_trial` runs via SQLite JSON filtering so schedule history
 * backfills avoid scanning and deserializing unrelated chat/flow runs.
 */
export function listScheduleTrialRuns(store: Store, scheduleId?: string): Run[] {
  const fastTrials = queryScheduleTrialRunMeta(store, scheduleId);
  if (fastTrials !== undefined) return fastTrials;
  const where: QueryPredicate[] = [{ op: 'eq', path: 'request.trigger', value: 'schedule_trial', sqlLiteral: true }];
  if (scheduleId) {
    where.push({ op: 'eq', path: 'request.origin.scheduleId', value: scheduleId });
  }
  return executeIndexedQuery<Run>(store, {
    scope: STORE_TABLES.runs,
    where,
    orderBy: [{ path: 'createdAt', dir: 'DESC' }],
  });
}

/**
 * Queries runs carrying a `switchOffer` payload via `idx_records_runs_switch_offer`
 * (O(log N + K) instead of full-table `store.list('runs')` JSON parsing).
 */
export function querySwitchOfferRuns(store: Store): Run[] {
  const db = getDb(store);
  if (db) {
    const rows = prepareCached(
      db,
      `SELECT body FROM records
         WHERE scope = 'runs' AND json_type(body, '$.switchOffer') = 'object'
         ORDER BY json_extract(body, '$.createdAt') DESC`,
    ).all() as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as Run);
  }
  return store
    .list<Run>(STORE_TABLES.runs)
    .filter((run) => Boolean(run.switchOffer && typeof run.switchOffer === 'object'))
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
}

function pickLatestRun(candidates: readonly Run[]): Run | undefined {
  let latest: Run | undefined;
  for (const candidate of candidates) {
    if (
      !latest ||
      (candidate.createdAt ?? 0) > (latest.createdAt ?? 0) ||
      ((candidate.createdAt ?? 0) === (latest.createdAt ?? 0) && candidate.id > latest.id)
    ) {
      latest = candidate;
    }
  }
  return latest;
}

/**
 * Queries the single latest run for an executor (`bot` or `flow`) using
 * `idx_records_runs_executor_created` with deterministic `(createdAt DESC, id DESC)` tie-breaking.
 * Keeping SQL `ORDER BY` strictly on `createdAt DESC` preserves SQLite index-order scan without
 * `TEMP B-TREE` fallback; same-millisecond ties are resolved in JS across the top 5 rows.
 */
export function queryLatestRunForExecutor(
  store: Store,
  executorKind: 'bot' | 'flow',
  executorId: string,
): Run | undefined {
  const rows = executeIndexedQuery<Run>(store, {
    scope: STORE_TABLES.runs,
    where: [
      { op: 'eq', path: 'request.executor.kind', value: executorKind, sqlLiteral: true },
      { op: 'eq', path: 'request.executor.id', value: executorId },
    ],
    orderBy: [{ path: 'createdAt', dir: 'DESC' }],
    limit: 5,
  });
  return pickLatestRun(rows);
}

/**
 * Resolves the latest run sharing the same execution scope as `run`
 * (`group:<groupChatId>:<groupSessionId>`, `flow:<flowId>`, or `bot:<botId>:<sessionId>`)
 * using indexed lookups so overlay switch-offer checks avoid full-table `runs` scans
 * and never let runs in one session supersede sessionless runs (or vice versa).
 */
export function queryLatestRunForScope(store: Store, run: Run): Run | undefined {
  const db = getDb(store);
  if (run.request?.trigger === 'group_message' && run.request?.target?.groupChatId) {
    const groupChatId = run.request.target.groupChatId;
    const groupSessionId = run.request.target.groupSessionId ?? '';
    if (db) {
      const rows = (
        groupSessionId
          ? prepareCached(
              db,
              `SELECT body FROM records
                 WHERE scope = 'runs'
                   AND json_extract(body, '$.request.trigger') = 'group_message'
                   AND json_extract(body, '$.request.target.groupChatId') = ?
                   AND json_extract(body, '$.request.target.groupSessionId') = ?
                 ORDER BY json_extract(body, '$.createdAt') DESC
                 LIMIT 5`,
            ).all(groupChatId, groupSessionId)
          : prepareCached(
              db,
              `SELECT body FROM records
                 WHERE scope = 'runs'
                   AND json_extract(body, '$.request.trigger') = 'group_message'
                   AND json_extract(body, '$.request.target.groupChatId') = ?
                   AND (json_extract(body, '$.request.target.groupSessionId') IS NULL
                        OR json_extract(body, '$.request.target.groupSessionId') = '')
                 ORDER BY json_extract(body, '$.createdAt') DESC
                 LIMIT 5`,
            ).all(groupChatId)
      ) as Array<{ body: string }>;
      return pickLatestRun(rows.map((row) => JSON.parse(row.body) as Run));
    }
    return pickLatestRun(
      store
        .list<Run>(STORE_TABLES.runs)
        .filter(
          (candidate) =>
            candidate.request?.trigger === 'group_message' &&
            candidate.request?.target?.groupChatId === groupChatId &&
            (candidate.request?.target?.groupSessionId ?? '') === groupSessionId,
        ),
    );
  }
  if (run.request?.executor?.kind === 'flow' && run.request.executor.id) {
    return queryLatestRunForExecutor(store, 'flow', run.request.executor.id);
  }
  if (run.request?.executor?.kind === 'bot' && run.request.executor.id) {
    const botId = run.request.executor.id;
    const sessionId = run.request.target?.sessionId ?? '';
    if (sessionId) {
      // Query strictly by `request.target.sessionId` so SQLite picks `idx_records_runs_session_created`
      // (scoped to this single session) rather than scanning all runs for the BOT.
      const sessionRows = executeIndexedQuery<Run>(store, {
        scope: STORE_TABLES.runs,
        where: [{ op: 'eq', path: 'request.target.sessionId', value: sessionId }],
        orderBy: [{ path: 'createdAt', dir: 'DESC' }],
        limit: 5,
      }).filter(
        (candidate) => candidate.request?.executor?.kind === 'bot' && candidate.request?.executor?.id === botId,
      );
      if (sessionRows.length > 0) return pickLatestRun(sessionRows);
      return pickLatestRun(
        executeIndexedQuery<Run>(store, {
          scope: STORE_TABLES.runs,
          where: [
            { op: 'eq', path: 'request.target.sessionId', value: sessionId },
            { op: 'eq', path: 'request.executor.kind', value: 'bot', sqlLiteral: true },
            { op: 'eq', path: 'request.executor.id', value: botId },
          ],
          orderBy: [{ path: 'createdAt', dir: 'DESC' }],
          limit: 5,
        }),
      );
    }
    // Sessionless BOT runs (`bot:<botId>:`) must only compare against other non-group sessionless runs of that BOT,
    // never letting a newer chat-session or group-chat run suppress an active sessionless switchOffer.
    if (db) {
      const rows = prepareCached(
        db,
        `SELECT body FROM records
           WHERE scope = 'runs'
             AND json_extract(body, '$.request.executor.kind') = 'bot'
             AND json_extract(body, '$.request.executor.id') = ?
             AND (json_extract(body, '$.request.target.sessionId') IS NULL
                  OR json_extract(body, '$.request.target.sessionId') = '')
             AND NOT (
               json_extract(body, '$.request.trigger') = 'group_message'
               AND json_extract(body, '$.request.target.groupChatId') IS NOT NULL
             )
           ORDER BY json_extract(body, '$.createdAt') DESC
           LIMIT 5`,
      ).all(botId) as Array<{ body: string }>;
      return pickLatestRun(rows.map((row) => JSON.parse(row.body) as Run));
    }
    return pickLatestRun(
      store
        .list<Run>(STORE_TABLES.runs)
        .filter(
          (candidate) =>
            candidate.request?.executor?.kind === 'bot' &&
            candidate.request?.executor?.id === botId &&
            !(candidate.request?.target?.sessionId ?? '') &&
            !(candidate.request?.trigger === 'group_message' && candidate.request?.target?.groupChatId),
        ),
    );
  }
  return run;
}

const ACTIVE_RUN_STATUS_LIST = [
  'queued',
  'preparing',
  'dispatching',
  'running',
  'waiting_input',
  'waiting_approval',
  'cancelling',
] as const;

/**
 * Returns recent `schedule_occurrences` rows matching `statuses` with `scheduledForUtc >= sinceUtc`
 * using `idx_records_schedule_occurrences_status_ts` instead of scanning the full table.
 */
export function queryRecentScheduleOccurrencesByStatus<T extends Item & { status?: string; scheduledForUtc?: number }>(
  store: Store,
  statuses: readonly string[],
  sinceUtc: number,
): T[] {
  if (statuses.length === 0) return [];
  const db = getDb(store);
  if (db) {
    const placeholders = statuses.map(() => '?').join(',');
    const rows = prepareCached(
      db,
      `SELECT body FROM records
         WHERE scope = 'schedule_occurrences'
           AND json_extract(body, '$.status') IN (${placeholders})
           AND json_extract(body, '$.scheduledForUtc') >= ?
         ORDER BY json_extract(body, '$.scheduledForUtc') DESC`,
    ).all(...statuses, sinceUtc) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as T);
  }
  return store
    .list<T>(STORE_TABLES.schedule_occurrences)
    .filter(
      (occ) =>
        typeof occ.status === 'string' && statuses.includes(occ.status) && (occ.scheduledForUtc ?? 0) >= sinceUtc,
    );
}

/**
 * Checks whether a schedule currently has any non-terminal scheduled Run using
 * `idx_records_runs_status_created` rather than scanning the entire `runs` table.
 */
export function hasActiveScheduleRun(store: Store, scheduleId: string): boolean {
  const db = getDb(store);
  if (db) {
    const statusList = ACTIVE_RUN_STATUS_LIST.map((s) => `'${s}'`).join(', ');
    const row = getRunStatusRow(
      db,
      `SELECT 1 FROM records
         WHERE scope = 'runs'
           AND json_extract(body, '$.status') IN (${statusList})
           AND json_extract(body, '$.request.trigger') = 'schedule'
           AND json_extract(body, '$.request.origin.scheduleId') = ?
         LIMIT 1`,
      [scheduleId],
    );
    return Boolean(row);
  }
  const activeSet = new Set<string>(ACTIVE_RUN_STATUS_LIST);
  return store
    .list<Run>(STORE_TABLES.runs)
    .some(
      (run) =>
        run.request.origin?.scheduleId === scheduleId &&
        run.request.trigger === 'schedule' &&
        activeSet.has(run.status),
    );
}

/**
 * Counts currently active runs belonging to a specific Outbound MCP grant using
 * `idx_records_runs_status_created` rather than scanning the full `runs` table.
 */
export function countActiveOutboundMcpRuns(store: Store, grantId: string): number {
  const db = getDb(store);
  if (db) {
    const statusList = ACTIVE_RUN_STATUS_LIST.map((s) => `'${s}'`).join(', ');
    const row = getRunStatusRow(
      db,
      `SELECT COUNT(*) AS cnt FROM records
         WHERE scope = 'runs'
           AND json_extract(body, '$.status') IN (${statusList})
           AND json_extract(body, '$.request.origin.kind') = 'outbound_mcp'
           AND json_extract(body, '$.request.origin.grantId') = ?`,
      [grantId],
    ) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }
  const activeSet = new Set<string>(ACTIVE_RUN_STATUS_LIST);
  return store
    .list<Run>(STORE_TABLES.runs)
    .filter(
      (r) =>
        r.request.origin?.kind === 'outbound_mcp' && r.request.origin?.grantId === grantId && activeSet.has(r.status),
    ).length;
}

/**
 * Returns the maximum message `seq` for a BOT session in O(log N) using
 * `idx_records_messages_session_seq` (avoiding full `messages` table scans).
 */
export function queryMaxSessionMessageSeq(store: Store, botId: string, sessionId: string): number {
  const db = getDb(store);
  if (db) {
    const row = prepareCached(
      db,
      `SELECT COALESCE(MAX(json_extract(body, '$.seq')), 0) AS max_seq
         FROM records
         WHERE scope = 'messages'
           AND json_extract(body, '$.botId') = ?
           AND json_extract(body, '$.sessionId') = ?`,
    ).get(botId, sessionId) as { max_seq?: number } | undefined;
    return Number(row?.max_seq ?? 0);
  }
  return store
    .list<Item & { botId?: string; sessionId?: string; seq?: number }>(STORE_TABLES.messages)
    .filter((m) => m.botId === botId && m.sessionId === sessionId)
    .reduce((max, m) => Math.max(max, typeof m.seq === 'number' ? m.seq : 0), 0);
}

/**
 * Queries recent `schedule_occurrences` rows matching `statuses` where
 * `COALESCE(actualStartedAt, scheduledForUtc) >= sinceUtc`, using
 * `idx_records_schedule_occurrences_status_ts` on SQLite.
 */
export function queryScheduleOccurrencesByStatusSince<
  T extends Item & { status?: string; scheduledForUtc?: number; actualStartedAt?: number },
>(store: Store, statuses: readonly string[], sinceUtc: number): T[] {
  if (statuses.length === 0) return [];
  const db = getDb(store);
  if (db) {
    const placeholders = statuses.map(() => '?').join(',');
    const rows = prepareCached(
      db,
      `SELECT body FROM records
         WHERE scope = 'schedule_occurrences'
           AND json_extract(body, '$.status') IN (${placeholders})
           AND (
             json_extract(body, '$.scheduledForUtc') >= ?
             OR json_extract(body, '$.actualStartedAt') >= ?
           )
         ORDER BY COALESCE(json_extract(body, '$.actualStartedAt'), json_extract(body, '$.scheduledForUtc'), 0) DESC`,
    ).all(...statuses, sinceUtc, sinceUtc) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as T);
  }
  return store.list<T>(STORE_TABLES.schedule_occurrences).filter((occ) => {
    if (typeof occ.status !== 'string' || !statuses.includes(occ.status)) return false;
    const ts = Math.max(occ.actualStartedAt ?? 0, occ.scheduledForUtc ?? 0);
    return ts >= sinceUtc;
  });
}
