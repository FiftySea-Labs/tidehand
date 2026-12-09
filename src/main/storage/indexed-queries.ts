import type { DatabaseSync } from 'node:sqlite';
import type { ControlActionRecord, Item, Run, Store, TurnChangeSetSummary } from '../../shared/host';
import { STORE_TABLES, type StoreTableName } from '../../shared/store-tables';

type StoreWithDb = Store & { readonly db?: DatabaseSync };

function getDb(store: Store): DatabaseSync | undefined {
  return (store as StoreWithDb).db;
}

const SAFE_PATH_RE = /^[a-zA-Z0-9_.]+$/u;
const SAFE_LITERAL_RE = /^[a-zA-Z0-9_:-]+$/u;

type QueryPredicate =
  | { op: 'eq'; path: string; value: string | number | boolean; sqlLiteral?: boolean }
  | { op: 'neq_or_null'; path: string; value: string }
  | { op: 'lt'; path: string; value: number }
  | { op: 'in'; path: string; values: readonly string[]; sqlLiterals?: boolean }
  | { op: 'before_created_id'; createdAt: number; id: string };

interface QueryOrder {
  path: string;
  dir: 'ASC' | 'DESC';
}

interface IndexedQuerySpec {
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
      conds.push(`(json_extract(body, '$.createdAt') < ? OR (json_extract(body, '$.createdAt') = ? AND id < ?))`);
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
function executeIndexedQuery<T extends Item>(store: Store, spec: IndexedQuerySpec): T[] {
  const db = getDb(store);
  if (db) {
    const { sql: whereSql, params } = compileWhere(spec);
    const orderSql =
      spec.orderBy && spec.orderBy.length > 0
        ? ` ORDER BY ${spec.orderBy.map((o) => `${sqlExprForPath(o.path)} ${o.dir}`).join(', ')}`
        : '';
    const limitSql = typeof spec.limit === 'number' ? ' LIMIT ?' : '';
    const queryParams = typeof spec.limit === 'number' ? [...params, spec.limit] : params;
    const rows = db
      .prepare(`SELECT body FROM records WHERE ${whereSql}${orderSql}${limitSql}`)
      .all(...queryParams) as Array<{ body: string }>;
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

function countIndexedRecords(store: Store, spec: Pick<IndexedQuerySpec, 'scope' | 'where'>): number {
  const db = getDb(store);
  if (db) {
    const { sql: whereSql, params } = compileWhere(spec);
    const row = db.prepare(`SELECT COUNT(*) AS cnt FROM records WHERE ${whereSql}`).get(...params) as
      | { cnt?: number }
      | undefined;
    return Number(row?.cnt ?? 0);
  }
  const predicates = spec.where ?? [];
  return store.list<Item>(spec.scope).filter((row) => matchesPredicates(row, predicates)).length;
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

/** Queries run history for a single Flow using `idx_records_runs_executor_created`. */
export function queryFlowHistory(store: Store, flowId: string, beforeRun: Run | undefined, limit: number): Run[] {
  const where: QueryPredicate[] = [
    { op: 'eq', path: 'request.executor.kind', value: 'flow', sqlLiteral: true },
    { op: 'eq', path: 'request.executor.id', value: flowId },
    { op: 'neq_or_null', path: 'request.trigger', value: 'flow_retrospective' },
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

/** Counts runs matching any status in `statuses` without JSON parsing. */
export function countRunsByStatuses(store: Store, statuses: readonly string[]): number {
  if (statuses.length === 0) return 0;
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
  const where: QueryPredicate[] = [
    { op: 'in', path: 'status', values: activeStatuses },
    { op: 'eq', path: 'request.trigger', value: trigger },
  ];
  if (executorId) where.push({ op: 'eq', path: 'request.executor.id', value: executorId });
  return executeIndexedQuery<Run>(store, {
    scope: STORE_TABLES.runs,
    where,
  });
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

function parseOptionalJson<T>(raw: unknown): T | undefined {
  if (typeof raw !== 'string' || !raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

/**
 * Lightweight projection of `runs` rows for Unified Inbox failure & switch-offer evaluation.
 * Avoids deserializing large `reasoning`, `text`, `steps`, and `request.input` payloads on the main thread.
 */
export function queryInboxRunProjections(store: Store): Run[] {
  const db = (store as { db?: DatabaseSync }).db;
  if (!db) return store.list<Run>(STORE_TABLES.runs);
  const rows = db
    .prepare(
      `SELECT
        id,
        json_extract(body, '$.status') AS status,
        json_extract(body, '$.createdAt') AS created_at,
        json_extract(body, '$.endedAt') AS ended_at,
        json_extract(body, '$.error') AS error,
        json_extract(body, '$.needsVerification') AS needs_verification,
        json_extract(body, '$.errorDismissed') AS error_dismissed,
        json_extract(body, '$.request.trigger') AS trigger_kind,
        json_extract(body, '$.request.executor') AS executor_json,
        json_extract(body, '$.request.target') AS target_json,
        json_extract(body, '$.request.origin') AS origin_json,
        json_extract(body, '$.switchOffer') AS switch_offer_json,
        json_extract(body, '$.errorDetail') AS error_detail_json,
        json_extract(body, '$.result.browserAuthRequired') AS browser_auth_json,
        json_extract(body, '$.result.unattendedBlocked') AS unattended_blocked_json
      FROM records
      WHERE scope = 'runs'
      ORDER BY id`,
    )
    .all() as Array<Record<string, unknown>>;

  const projected: Run[] = [];
  for (const row of rows) {
    const id = typeof row.id === 'string' ? row.id : '';
    const status = typeof row.status === 'string' ? (row.status as Run['status']) : undefined;
    const trigger = typeof row.trigger_kind === 'string' ? (row.trigger_kind as Run['request']['trigger']) : undefined;
    const executor = parseOptionalJson<Run['request']['executor']>(row.executor_json);
    const target = parseOptionalJson<Run['request']['target']>(row.target_json);
    if (!id || !status || !trigger || !executor || !target) continue;
    const origin = parseOptionalJson<Run['request']['origin']>(row.origin_json);
    const switchOffer = parseOptionalJson<Run['switchOffer']>(row.switch_offer_json);
    const errorDetail = parseOptionalJson<Run['errorDetail']>(row.error_detail_json);
    const browserAuthRequired = parseOptionalJson<Record<string, unknown>>(row.browser_auth_json);
    const unattendedBlocked = parseOptionalJson<Record<string, unknown>>(row.unattended_blocked_json);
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
      createdAt: typeof row.created_at === 'number' ? row.created_at : 0,
      ...(typeof row.ended_at === 'number' ? { endedAt: row.ended_at } : {}),
      text: '',
      ...(typeof row.error === 'string' ? { error: row.error } : {}),
      ...(row.needs_verification === 1 || row.needs_verification === true ? { needsVerification: true } : {}),
      ...(row.error_dismissed === 1 || row.error_dismissed === true ? { errorDismissed: true } : {}),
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
