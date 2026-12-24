import type { DatabaseSync } from 'node:sqlite';
import type { Item, Run, Store } from '../../shared/host';
import { STORE_TABLES, type StoreTableName } from '../../shared/store-tables';
import { prepareCached } from './statement-cache';

type StoreWithDb = Store & { readonly db?: DatabaseSync };

function getDb(store: Store): DatabaseSync | undefined {
  return (store as StoreWithDb).db;
}

const MAX_SQL_IN_PARAMS = 200;

/**
 * Queries non-archived `chat` BOT sessions using Migration 23 partial index
 * `idx_records_bot_sessions_chat_unread`, avoiding full-table scans over archived/internal sessions.
 */
export function queryActiveChatBotSessions<T extends Item & { botId: string; purpose?: string; archived?: boolean }>(
  store: Store,
  botIds?: ReadonlySet<string>,
): T[] {
  if (botIds && botIds.size === 0) return [];
  const db = getDb(store);
  if (db) {
    if (botIds && botIds.size === 1) {
      const [botId] = botIds;
      const rows = prepareCached(
        db,
        `SELECT body FROM records
         WHERE scope = 'bot_sessions'
           AND json_extract(body, '$.purpose') = 'chat'
           AND COALESCE(json_extract(body, '$.archived'), 0) != 1
           AND json_extract(body, '$.botId') = ?
         ORDER BY json_extract(body, '$.lastAssistantMessageAt') DESC`,
      ).all(botId!) as Array<{ body: string }>;
      return rows.map((row) => JSON.parse(row.body) as T);
    }
    if (botIds && botIds.size <= MAX_SQL_IN_PARAMS) {
      const ids = [...botIds];
      const placeholders = ids.map(() => '?').join(',');
      const rows = prepareCached(
        db,
        `SELECT body FROM records
         WHERE scope = 'bot_sessions'
           AND json_extract(body, '$.purpose') = 'chat'
           AND COALESCE(json_extract(body, '$.archived'), 0) != 1
           AND json_extract(body, '$.botId') IN (${placeholders})
         ORDER BY json_extract(body, '$.botId'), json_extract(body, '$.lastAssistantMessageAt') DESC`,
      ).all(...ids) as Array<{ body: string }>;
      return rows.map((row) => JSON.parse(row.body) as T);
    }
    const rows = prepareCached(
      db,
      `SELECT body FROM records
       WHERE scope = 'bot_sessions'
         AND json_extract(body, '$.purpose') = 'chat'
         AND COALESCE(json_extract(body, '$.archived'), 0) != 1
       ORDER BY json_extract(body, '$.botId'), json_extract(body, '$.lastAssistantMessageAt') DESC`,
    ).all() as Array<{ body: string }>;
    const parsed = rows.map((row) => JSON.parse(row.body) as T);
    return botIds ? parsed.filter((sess) => botIds.has(sess.botId)) : parsed;
  }
  return store
    .list<T>(STORE_TABLES.bot_sessions)
    .filter((sess) => !sess.archived && sess.purpose === 'chat' && (!botIds || botIds.has(sess.botId)));
}

/**
 * Queries non-archived group chat sessions using Migration 23 partial index
 * `idx_records_group_sessions_group_updated`.
 */
export function queryActiveGroupSessions<T extends Item & { groupChatId: string; archived?: boolean }>(
  store: Store,
  groupIds?: ReadonlySet<string>,
): T[] {
  if (groupIds && groupIds.size === 0) return [];
  const db = getDb(store);
  if (db) {
    if (groupIds && groupIds.size === 1) {
      const [groupChatId] = groupIds;
      const rows = prepareCached(
        db,
        `SELECT body FROM records
         WHERE scope = 'group_sessions'
           AND COALESCE(json_extract(body, '$.archived'), 0) != 1
           AND json_extract(body, '$.groupChatId') = ?
         ORDER BY json_extract(body, '$.updatedAt') DESC`,
      ).all(groupChatId!) as Array<{ body: string }>;
      return rows.map((row) => JSON.parse(row.body) as T);
    }
    if (groupIds && groupIds.size <= MAX_SQL_IN_PARAMS) {
      const ids = [...groupIds];
      const placeholders = ids.map(() => '?').join(',');
      const rows = prepareCached(
        db,
        `SELECT body FROM records
         WHERE scope = 'group_sessions'
           AND COALESCE(json_extract(body, '$.archived'), 0) != 1
           AND json_extract(body, '$.groupChatId') IN (${placeholders})
         ORDER BY json_extract(body, '$.groupChatId'), json_extract(body, '$.updatedAt') DESC`,
      ).all(...ids) as Array<{ body: string }>;
      return rows.map((row) => JSON.parse(row.body) as T);
    }
    const rows = prepareCached(
      db,
      `SELECT body FROM records
       WHERE scope = 'group_sessions'
         AND COALESCE(json_extract(body, '$.archived'), 0) != 1
       ORDER BY json_extract(body, '$.groupChatId'), json_extract(body, '$.updatedAt') DESC`,
    ).all() as Array<{ body: string }>;
    const parsed = rows.map((row) => JSON.parse(row.body) as T);
    return groupIds ? parsed.filter((sess) => groupIds.has(sess.groupChatId)) : parsed;
  }
  return store
    .list<T>(STORE_TABLES.group_sessions)
    .filter((sess) => !sess.archived && (!groupIds || groupIds.has(sess.groupChatId)));
}

function sortBatchByCreatedDesc<T extends { createdAt?: number; seq?: number }>(rows: T[]): T[] {
  if (rows.length <= 1) return rows;
  return [...rows].sort((a, b) => {
    const ca = typeof a.createdAt === 'number' ? a.createdAt : 0;
    const cb = typeof b.createdAt === 'number' ? b.createdAt : 0;
    if (cb !== ca) return cb - ca;
    const sa = typeof a.seq === 'number' ? a.seq : 0;
    const sb = typeof b.seq === 'number' ? b.seq : 0;
    return sb - sa;
  });
}

/**
 * Resolves the latest non-empty user/assistant preview message for each visible BOT session
 * using `idx_records_messages_session_seq` in O(log N) per session on SQLite, with a single-pass
 * in-memory fallback when `store.db` is unavailable.
 */
export function queryLatestPreviewMessagesForBotSessions<
  T extends Item & {
    botId?: string;
    sessionId?: string;
    role?: string;
    text?: string;
    createdAt?: number;
    seq?: number;
  },
>(
  store: Store,
  sessions: readonly { botId: string; sessionId: string }[],
  accept?: (msg: T) => boolean,
): Map<string, T> {
  const result = new Map<string, T>();
  if (sessions.length === 0) return result;
  const db = getDb(store);
  if (db) {
    const firstBatchStmt = prepareCached(
      db,
      `SELECT body FROM records
       WHERE scope = 'messages'
         AND json_extract(body, '$.botId') = ?
         AND json_extract(body, '$.sessionId') = ?
         AND json_extract(body, '$.role') IN ('assistant', 'user')
         AND length(trim(COALESCE(json_extract(body, '$.text'), ''), ' \t\n\r')) > 0
       ORDER BY json_extract(body, '$.seq') DESC
       LIMIT ?`,
    );
    const nextBatchStmt = prepareCached(
      db,
      `SELECT body FROM records
       WHERE scope = 'messages'
         AND json_extract(body, '$.botId') = ?
         AND json_extract(body, '$.sessionId') = ?
         AND json_extract(body, '$.seq') < ?
         AND json_extract(body, '$.role') IN ('assistant', 'user')
         AND length(trim(COALESCE(json_extract(body, '$.text'), ''), ' \t\n\r')) > 0
       ORDER BY json_extract(body, '$.seq') DESC
       LIMIT ?`,
    );
    const batchSize = 5;
    for (const { botId, sessionId } of sessions) {
      let beforeSeq: number | undefined;
      for (;;) {
        const rawRows = (
          beforeSeq === undefined
            ? firstBatchStmt.all(botId, sessionId, batchSize)
            : nextBatchStmt.all(botId, sessionId, beforeSeq, batchSize)
        ) as Array<{ body: string }>;
        if (rawRows.length === 0) break;
        const parsed = rawRows.map((row) => JSON.parse(row.body) as T);
        const ordered = sortBatchByCreatedDesc(parsed);
        let matched: T | undefined;
        for (const msg of ordered) {
          if (!accept || accept(msg)) {
            matched = msg;
            break;
          }
        }
        if (matched) {
          result.set(sessionId, matched);
          break;
        }
        if (rawRows.length < batchSize) break;
        const lastSeq = parsed[parsed.length - 1]?.seq;
        if (typeof lastSeq !== 'number' || !Number.isFinite(lastSeq)) break;
        beforeSeq = lastSeq;
      }
    }
    return result;
  }

  const allowedSessions = new Set(sessions.map((s) => s.sessionId));
  for (const msg of store.list<T>(STORE_TABLES.messages)) {
    if (!msg.sessionId || !allowedSessions.has(msg.sessionId)) continue;
    if (msg.role !== 'assistant' && msg.role !== 'user') continue;
    if (typeof msg.text !== 'string' || !msg.text.trim()) continue;
    const prev = result.get(msg.sessionId);
    const createdAt = typeof msg.createdAt === 'number' ? msg.createdAt : 0;
    const prevCreatedAt = typeof prev?.createdAt === 'number' ? prev.createdAt : 0;
    if (prev && createdAt < prevCreatedAt) continue;
    if (accept && !accept(msg)) continue;
    result.set(msg.sessionId, msg);
  }
  return result;
}

/**
 * Resolves the latest non-empty, non-hidden bot/user preview message for each visible group session
 * using `idx_records_group_messages_session_seq` in O(log N) per session on SQLite.
 * Paginates backwards via `seq < beforeSeq` when `accept` rejects entries (e.g. M18 non-owner
 * unauthorized-member-BOT filtering), guaranteeing 100% parity with full-table scans.
 */
export function queryLatestPreviewMessagesForGroupSessions<
  T extends Item & {
    groupChatId?: string;
    groupSessionId?: string;
    sender?: { kind?: string; botId?: string; displayName?: string };
    hiddenNoReply?: boolean;
    text?: string;
    createdAt?: number;
    seq?: number;
  },
>(
  store: Store,
  sessions: readonly { groupChatId: string; groupSessionId: string }[],
  accept?: (msg: T) => boolean,
  hasStrictFilter = false,
): Map<string, T> {
  const result = new Map<string, T>();
  if (sessions.length === 0) return result;
  const db = getDb(store);
  if (db) {
    const firstBatchStmt = prepareCached(
      db,
      `SELECT body FROM records
       WHERE scope = 'group_messages'
         AND json_extract(body, '$.groupChatId') = ?
         AND json_extract(body, '$.groupSessionId') = ?
         AND COALESCE(json_extract(body, '$.hiddenNoReply'), 0) != 1
         AND json_extract(body, '$.sender.kind') IN ('bot', 'user')
         AND length(trim(COALESCE(json_extract(body, '$.text'), ''), ' \t\n\r')) > 0
       ORDER BY json_extract(body, '$.seq') DESC
       LIMIT ?`,
    );
    const nextBatchStmt = prepareCached(
      db,
      `SELECT body FROM records
       WHERE scope = 'group_messages'
         AND json_extract(body, '$.groupChatId') = ?
         AND json_extract(body, '$.groupSessionId') = ?
         AND json_extract(body, '$.seq') < ?
         AND COALESCE(json_extract(body, '$.hiddenNoReply'), 0) != 1
         AND json_extract(body, '$.sender.kind') IN ('bot', 'user')
         AND length(trim(COALESCE(json_extract(body, '$.text'), ''), ' \t\n\r')) > 0
       ORDER BY json_extract(body, '$.seq') DESC
       LIMIT ?`,
    );
    const batchSize = hasStrictFilter ? 20 : 5;
    for (const { groupChatId, groupSessionId } of sessions) {
      let beforeSeq: number | undefined;
      for (;;) {
        const rawRows = (
          beforeSeq === undefined
            ? firstBatchStmt.all(groupChatId, groupSessionId, batchSize)
            : nextBatchStmt.all(groupChatId, groupSessionId, beforeSeq, batchSize)
        ) as Array<{ body: string }>;
        if (rawRows.length === 0) break;
        const parsed = rawRows.map((row) => JSON.parse(row.body) as T);
        const ordered = sortBatchByCreatedDesc(parsed);
        let matched: T | undefined;
        for (const msg of ordered) {
          if (!accept || accept(msg)) {
            matched = msg;
            break;
          }
        }
        if (matched) {
          result.set(groupSessionId, matched);
          break;
        }
        if (rawRows.length < batchSize) break;
        const lastSeq = parsed[parsed.length - 1]?.seq;
        if (typeof lastSeq !== 'number' || !Number.isFinite(lastSeq)) break;
        beforeSeq = lastSeq;
      }
    }
    return result;
  }

  const allowedSessions = new Set(sessions.map((s) => s.groupSessionId));
  for (const msg of store.list<T>(STORE_TABLES.group_messages)) {
    if (!msg.groupSessionId || msg.hiddenNoReply === true || !allowedSessions.has(msg.groupSessionId)) continue;
    if (msg.sender?.kind !== 'bot' && msg.sender?.kind !== 'user') continue;
    if (typeof msg.text !== 'string' || !msg.text.trim()) continue;
    const prev = result.get(msg.groupSessionId);
    const createdAt = typeof msg.createdAt === 'number' ? msg.createdAt : 0;
    const prevCreatedAt = typeof prev?.createdAt === 'number' ? prev.createdAt : 0;
    if (prev && createdAt < prevCreatedAt) continue;
    if (accept && !accept(msg)) continue;
    result.set(msg.groupSessionId, msg);
  }
  return result;
}

/**
 * Resolves the latest assistant message per unread BOT session via `idx_records_messages_session_seq`.
 */
export function queryLatestAssistantMessagesForBotSessions<
  T extends Item & {
    botId?: string;
    sessionId?: string;
    role?: string;
    text?: string;
    createdAt?: number;
    seq?: number;
  },
>(store: Store, sessions: readonly { botId: string; sessionId: string }[]): Map<string, T> {
  const result = new Map<string, T>();
  if (sessions.length === 0) return result;
  const db = getDb(store);
  if (db) {
    const stmt = prepareCached(
      db,
      `SELECT body FROM records
       WHERE scope = 'messages'
         AND json_extract(body, '$.botId') = ?
         AND json_extract(body, '$.sessionId') = ?
         AND json_extract(body, '$.role') = 'assistant'
       ORDER BY json_extract(body, '$.seq') DESC
       LIMIT 5`,
    );
    for (const { botId, sessionId } of sessions) {
      const rows = stmt.all(botId, sessionId) as Array<{ body: string }>;
      if (rows.length === 0) continue;
      const ordered = sortBatchByCreatedDesc(rows.map((row) => JSON.parse(row.body) as T));
      if (ordered[0]) result.set(sessionId, ordered[0]);
    }
    return result;
  }

  const sessionSet = new Set(sessions.map((s) => s.sessionId));
  for (const msg of store.list<T>(STORE_TABLES.messages)) {
    if (msg.role !== 'assistant' || !msg.sessionId || !sessionSet.has(msg.sessionId)) continue;
    const at = msg.createdAt ?? 0;
    const prev = result.get(msg.sessionId);
    if (!prev || at >= (prev.createdAt ?? 0)) {
      result.set(msg.sessionId, msg);
    }
  }
  return result;
}

/**
 * Resolves the latest visible BOT message per unread group session via `idx_records_group_messages_session_seq`.
 */
export function queryLatestBotMessagesForGroupSessions<
  T extends Item & {
    groupChatId?: string;
    groupSessionId?: string;
    sender?: { kind?: string };
    hiddenNoReply?: boolean;
    text?: string;
    createdAt?: number;
    seq?: number;
  },
>(store: Store, sessions: readonly { groupChatId: string; groupSessionId: string }[]): Map<string, T> {
  const result = new Map<string, T>();
  if (sessions.length === 0) return result;
  const db = getDb(store);
  if (db) {
    const stmt = prepareCached(
      db,
      `SELECT body FROM records
       WHERE scope = 'group_messages'
         AND json_extract(body, '$.groupChatId') = ?
         AND json_extract(body, '$.groupSessionId') = ?
         AND json_extract(body, '$.sender.kind') = 'bot'
         AND COALESCE(json_extract(body, '$.hiddenNoReply'), 0) != 1
       ORDER BY json_extract(body, '$.seq') DESC
       LIMIT 5`,
    );
    for (const { groupChatId, groupSessionId } of sessions) {
      const rows = stmt.all(groupChatId, groupSessionId) as Array<{ body: string }>;
      if (rows.length === 0) continue;
      const ordered = sortBatchByCreatedDesc(rows.map((row) => JSON.parse(row.body) as T));
      if (ordered[0]) result.set(groupSessionId, ordered[0]);
    }
    return result;
  }

  const sessionSet = new Set(sessions.map((s) => s.groupSessionId));
  for (const msg of store.list<T>(STORE_TABLES.group_messages)) {
    if (
      msg.sender?.kind !== 'bot' ||
      msg.hiddenNoReply === true ||
      !msg.groupSessionId ||
      !sessionSet.has(msg.groupSessionId)
    ) {
      continue;
    }
    const at = msg.createdAt ?? 0;
    const prev = result.get(msg.groupSessionId);
    if (!prev || at >= (prev.createdAt ?? 0)) {
      result.set(msg.groupSessionId, msg);
    }
  }
  return result;
}

/**
 * Queries recent messages carrying non-empty `uiBlocks` since `sinceMs` using Migration 23
 * partial index `idx_records_messages_uiblocks_created`.
 */
export function queryMessagesWithUiBlocksSince<T extends Item & { uiBlocks?: unknown[]; createdAt?: number }>(
  store: Store,
  sinceMs: number,
  limit = 120,
): T[] {
  const capped = Math.max(1, Math.min(500, limit));
  const db = getDb(store);
  if (db) {
    const rows = prepareCached(
      db,
      `SELECT body FROM records
       WHERE scope = 'messages'
         AND json_type(body, '$.uiBlocks') = 'array'
         AND json_extract(body, '$.createdAt') >= ?
         AND json_array_length(body, '$.uiBlocks') > 0
       ORDER BY json_extract(body, '$.createdAt') DESC
       LIMIT ?`,
    ).all(sinceMs, capped) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as T);
  }
  return store
    .list<T>(STORE_TABLES.messages)
    .filter((m) => Array.isArray(m.uiBlocks) && m.uiBlocks.length > 0 && (m.createdAt ?? 0) >= sinceMs)
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    .slice(0, capped);
}

/**
 * Resolves the latest run carrying `result.mcpAuthRequired` for each requested MCP server ID
 * using Migration 23 partial index `idx_records_runs_mcp_auth_server`.
 */
export function queryLatestRunsForMcpAuthServers(store: Store, serverIds: readonly string[]): Map<string, Run> {
  const latestByServer = new Map<string, Run>();
  if (serverIds.length === 0) return latestByServer;
  const db = getDb(store);
  if (db) {
    const stmt = prepareCached(
      db,
      `SELECT body FROM records
       WHERE scope = 'runs'
         AND json_extract(body, '$.result.mcpAuthRequired.serverId') IS NOT NULL
         AND json_extract(body, '$.result.mcpAuthRequired.serverId') = ?
       ORDER BY json_extract(body, '$.createdAt') DESC
       LIMIT 5`,
    );
    for (const serverId of serverIds) {
      const rows = stmt.all(serverId) as Array<{ body: string }>;
      let best: Run | undefined;
      for (const row of rows) {
        const run = JSON.parse(row.body) as Run;
        if (!best || run.createdAt > best.createdAt || (run.createdAt === best.createdAt && run.id > best.id)) {
          best = run;
        }
      }
      if (best) latestByServer.set(serverId, best);
    }
    return latestByServer;
  }

  const wanted = new Set(serverIds);
  for (const run of store.list<Run>(STORE_TABLES.runs)) {
    const raw = run.result?.mcpAuthRequired as { serverId?: unknown } | undefined;
    if (!raw || typeof raw !== 'object' || typeof raw.serverId !== 'string' || !wanted.has(raw.serverId)) continue;
    const prev = latestByServer.get(raw.serverId);
    if (!prev || run.createdAt > prev.createdAt || (run.createdAt === prev.createdAt && run.id > prev.id)) {
      latestByServer.set(raw.serverId, run);
    }
  }
  return latestByServer;
}

const NOTIFIABLE_TERMINAL_RUN_STATUSES = ['succeeded', 'failed', 'interrupted', 'partial'] as const;
const NON_NOTIFIABLE_INTERNAL_TRIGGERS = new Set([
  'memory_review',
  'memory_curation',
  'flow_retrospective',
  'flow_builder',
  'follow_up',
]);

/**
 * Queries recent notifiable terminal runs that do not yet have a `notification_deliveries` receipt,
 * ordered by `COALESCE(endedAt, createdAt) DESC` on Migration 23 partial index
 * `idx_records_runs_terminal_ended` plus a PK `NOT EXISTS` filter so long-running runs finishing
 * after many shorter runs are never truncated and internal triggers cannot crowd out user runs.
 */
export function queryRecentUndeliveredTerminalRuns(store: Store, limit = 200): Run[] {
  const capped = Math.max(1, Math.min(500, limit));
  const db = getDb(store);
  if (db) {
    const rows = prepareCached(
      db,
      `SELECT body FROM (
         SELECT id, body FROM records
         WHERE scope = 'runs'
           AND json_extract(body, '$.status') IN ('succeeded', 'failed', 'interrupted', 'partial')
           AND COALESCE(json_extract(body, '$.request.trigger'), '') NOT IN (
             'memory_review', 'memory_curation', 'flow_retrospective', 'flow_builder', 'follow_up'
           )
         ORDER BY COALESCE(json_extract(body, '$.endedAt'), json_extract(body, '$.createdAt')) DESC
         LIMIT ?
       ) recent
       WHERE NOT EXISTS (
         SELECT 1 FROM records d
         WHERE d.scope = 'notification_deliveries'
           AND d.id = 'run:' || recent.id
       )`,
    ).all(capped) as Array<{ body: string }>;
    const results = rows.map((row) => JSON.parse(row.body) as Run);
    results.sort((a, b) => (a.endedAt ?? a.createdAt ?? 0) - (b.endedAt ?? b.createdAt ?? 0));
    return results;
  }

  const allowed = new Set<string>(NOTIFIABLE_TERMINAL_RUN_STATUSES);
  const candidates = store
    .list<Run>(STORE_TABLES.runs)
    .filter((run) => allowed.has(run.status) && !NON_NOTIFIABLE_INTERNAL_TRIGGERS.has(run.request?.trigger ?? ''))
    .sort((a, b) => (b.endedAt ?? b.createdAt ?? 0) - (a.endedAt ?? a.createdAt ?? 0))
    .slice(0, capped);
  const results = candidates.filter((run) => !store.get(STORE_TABLES.notification_deliveries, `run:${run.id}`));
  results.sort((a, b) => (a.endedAt ?? a.createdAt ?? 0) - (b.endedAt ?? b.createdAt ?? 0));
  return results;
}

/**
 * Queries `project_file_index` records for a single project using `idx_records_project_file_index_project`.
 */
export function queryProjectFileIndexByProject<T extends Item & { projectId: string }>(
  store: Store,
  projectId: string,
): T[] {
  const db = getDb(store);
  if (db) {
    const rows = prepareCached(
      db,
      `SELECT body FROM records
       WHERE scope = 'project_file_index'
         AND json_extract(body, '$.projectId') = ?
       ORDER BY json_extract(body, '$.relPath')`,
    ).all(projectId) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as T);
  }
  return store.list<T>(STORE_TABLES.project_file_index).filter((rec) => rec.projectId === projectId);
}

/**
 * Queries `run_attempts` rows for one run using Migration 23 partial index `idx_records_run_attempts_run`.
 */
export function queryRunAttemptsByRunId<T extends Item & { runId: string }>(store: Store, runId: string): T[] {
  const db = getDb(store);
  if (db) {
    const rows = prepareCached(
      db,
      `SELECT body FROM records
       WHERE scope = 'run_attempts'
         AND json_extract(body, '$.runId') = ?`,
    ).all(runId) as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as T);
  }
  return store.list<T>(STORE_TABLES.run_attempts).filter((attempt) => attempt.runId === runId);
}

/**
 * Fetches a bounded set of records by primary key `(scope, id)` without scanning the full scope.
 */
export function queryRecordsByIds<T extends Item>(
  store: Store,
  scope: StoreTableName,
  ids: Iterable<string>,
): Map<string, T> {
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    uniqueIds.push(id);
  }
  const map = new Map<string, T>();
  if (uniqueIds.length === 0) return map;

  const db = getDb(store);
  if (db) {
    for (let offset = 0; offset < uniqueIds.length; offset += MAX_SQL_IN_PARAMS) {
      const chunk = uniqueIds.slice(offset, offset + MAX_SQL_IN_PARAMS);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = prepareCached(db, `SELECT id, body FROM records WHERE scope = ? AND id IN (${placeholders})`).all(
        scope,
        ...chunk,
      ) as Array<{ id: string; body: string }>;
      for (const row of rows) {
        map.set(row.id, JSON.parse(row.body) as T);
      }
    }
    return map;
  }

  for (const id of uniqueIds) {
    const item = store.get<T>(scope, id);
    if (item) map.set(id, item);
  }
  return map;
}

/**
 * Queries only messages/group_messages carrying a non-empty `attachments` array, avoiding JSON
 * deserialization of attachment-free chat history on SQLite.
 */
export function queryMessagesWithAttachments<T extends Item & { attachments?: unknown[] }>(
  store: Store,
  scope: typeof STORE_TABLES.messages | typeof STORE_TABLES.group_messages,
): T[] {
  const db = getDb(store);
  if (db) {
    const rows = prepareCached(
      db,
      `SELECT body FROM records
       WHERE scope = '${scope}'
         AND json_type(body, '$.attachments') = 'array'
         AND json_array_length(body, '$.attachments') > 0`,
    ).all() as Array<{ body: string }>;
    return rows.map((row) => JSON.parse(row.body) as T);
  }
  return store.list<T>(scope).filter((msg) => Array.isArray(msg.attachments) && msg.attachments.length > 0);
}
