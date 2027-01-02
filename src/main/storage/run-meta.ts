import type { DatabaseSync } from 'node:sqlite';
import type { Data, Item, Run, RunRequest, RunStatus, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { prepareCached } from './statement-cache';

/**
 * Migration 27: Strictly additive `WITHOUT ROWID` materialized summary table for `runs`.
 *
 * Keeps scalar filter/sort keys and compact non-transcript metadata (~0.5 KB/row) physically
 * isolated from 100 KB–900 KB `records.body` step/reasoning/text overflow pages, while remaining
 * 100% additive DDL so `classifyPendingMigrations` skips full-database pre-migration VACUUM backups.
 */
export const RUN_META_MIGRATION_SQL = `CREATE TABLE IF NOT EXISTS run_meta (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  trigger_kind TEXT NOT NULL,
  executor_kind TEXT NOT NULL,
  executor_id TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  group_chat_id TEXT NOT NULL DEFAULT '',
  group_session_id TEXT NOT NULL DEFAULT '',
  group_round_id TEXT NOT NULL DEFAULT '',
  parent_run_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  updated_at INTEGER,
  error TEXT,
  needs_verification INTEGER NOT NULL DEFAULT 0,
  error_dismissed INTEGER NOT NULL DEFAULT 0,
  steered_into_run_id TEXT NOT NULL DEFAULT '',
  proactive_input_mode TEXT NOT NULL DEFAULT '',
  has_switch_offer INTEGER NOT NULL DEFAULT 0,
  has_guardrail INTEGER NOT NULL DEFAULT 0,
  meta_json TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_run_meta_created
  ON run_meta(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_run_meta_executor_created
  ON run_meta(executor_kind, executor_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_run_meta_session_created
  ON run_meta(session_id, created_at DESC, id DESC)
  WHERE session_id != '';
CREATE INDEX IF NOT EXISTS idx_run_meta_group_created
  ON run_meta(group_chat_id, created_at DESC, id DESC)
  WHERE group_chat_id != '';
CREATE INDEX IF NOT EXISTS idx_run_meta_status_created
  ON run_meta(status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_run_meta_trigger_created
  ON run_meta(trigger_kind, created_at DESC, id DESC);`;

const MAX_SQL_IN_PARAMS = 200;
const MAX_INPUT_SCALAR_LENGTH = 256;
const MAX_RESULT_JSON_CHARS = 8_192;

interface CompactRunMetaJson {
  version?: number;
  lastSeq?: number;
  requestId?: string;
  executor?: RunRequest['executor'];
  target?: RunRequest['target'];
  origin?: RunRequest['origin'];
  modelOverride?: RunRequest['modelOverride'];
  inputRefs?: RunRequest['inputRefs'];
  detachFromParent?: boolean;
  inputLite?: Data;
  queueOrder?: number;
  editLockedAt?: number;
  restorePaused?: boolean;
  restorePauseReason?: Run['restorePauseReason'];
  userPaused?: boolean;
  userPausedAt?: number;
  totalStepCount?: number;
  modelRetryAt?: number;
  errorDetail?: Run['errorDetail'];
  switchOffer?: Run['switchOffer'];
  actualModel?: Data;
  usage?: Run['usage'];
  result?: Data;
}

interface RawRunMetaRow {
  id: string;
  status: string;
  trigger_kind: string;
  executor_kind: string;
  executor_id: string;
  session_id: string;
  group_chat_id: string;
  group_session_id: string;
  group_round_id: string;
  parent_run_id: string;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
  updated_at: number | null;
  error: string | null;
  needs_verification: number;
  error_dismissed: number;
  steered_into_run_id: string;
  proactive_input_mode: string;
  has_switch_offer: number;
  has_guardrail: number;
  meta_json: string;
}

const LIGHTWEIGHT_INPUT_KEYS = ['mode', 'messageId', 'sessionId', 'projectId', 'scheduleId'] as const;
const LIGHTWEIGHT_RESULT_KEYS = [
  'browserAuthRequired',
  'unattendedBlocked',
  'mcpAuthRequired',
  'followUpPublished',
  'usage',
  'outcome',
  'reason',
  'code',
  'sessionId',
  'messageId',
] as const;

function extractLightweightInput(input: unknown): Data | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const src = input as Record<string, unknown>;
  let out: Data | undefined;
  for (const key of LIGHTWEIGHT_INPUT_KEYS) {
    const val = src[key];
    if (typeof val === 'string' && val.length > 0 && val.length <= MAX_INPUT_SCALAR_LENGTH) {
      out ??= {};
      out[key] = val;
    } else if (typeof val === 'number' || typeof val === 'boolean') {
      out ??= {};
      out[key] = val;
    }
  }
  return out;
}

function extractLightweightResult(result: unknown): Data | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
  try {
    const serialized = JSON.stringify(result);
    if (serialized.length <= MAX_RESULT_JSON_CHARS) {
      return result as Data;
    }
  } catch {
    return undefined;
  }
  const src = result as Record<string, unknown>;
  let out: Data | undefined;
  for (const key of LIGHTWEIGHT_RESULT_KEYS) {
    if (src[key] !== undefined) {
      out ??= {};
      out[key] = src[key];
    }
  }
  return out;
}

type RunMetaTuple = [
  id: string,
  status: string,
  trigger: string,
  executorKind: string,
  executorId: string,
  sessionId: string,
  groupChatId: string,
  groupSessionId: string,
  groupRoundId: string,
  parentRunId: string,
  createdAt: number,
  startedAt: number | null,
  endedAt: number | null,
  updatedAt: number | null,
  error: string | null,
  needsVerification: number,
  errorDismissed: number,
  steeredIntoRunId: string,
  proactiveInputMode: string,
  hasSwitchOffer: number,
  hasGuardrail: number,
  metaJson: string,
];

export function serializeRunToMetaTuple(rawItem: unknown, fallbackId?: string): RunMetaTuple | undefined {
  const obj =
    rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem)
      ? (rawItem as Partial<Run> & { updatedAt?: unknown })
      : {};
  const id = typeof obj.id === 'string' && obj.id ? obj.id : (fallbackId ?? '');
  if (!id) return undefined;

  const rawReq =
    obj.request && typeof obj.request === 'object' && !Array.isArray(obj.request)
      ? (obj.request as Partial<RunRequest>)
      : {};
  const rawExec =
    rawReq.executor && typeof rawReq.executor === 'object' && !Array.isArray(rawReq.executor)
      ? rawReq.executor
      : ({ kind: 'bot', id: '' } as const);
  const rawTarget =
    rawReq.target && typeof rawReq.target === 'object' && !Array.isArray(rawReq.target)
      ? (rawReq.target as RunRequest['target'])
      : ({} as RunRequest['target']);

  const status = typeof obj.status === 'string' && obj.status ? obj.status : 'queued';
  const trigger = typeof rawReq.trigger === 'string' && rawReq.trigger ? rawReq.trigger : 'bot_message';
  const executorKind = typeof rawExec.kind === 'string' ? rawExec.kind : 'bot';
  const executorId = typeof rawExec.id === 'string' ? rawExec.id : '';
  const target = rawTarget as Record<string, unknown>;
  const sessionId = typeof target.sessionId === 'string' ? target.sessionId : '';
  const groupChatId = typeof target.groupChatId === 'string' ? target.groupChatId : '';
  const groupSessionId = typeof target.groupSessionId === 'string' ? target.groupSessionId : '';
  const groupRoundId = typeof target.groupRoundId === 'string' ? target.groupRoundId : '';
  const parentRunId = typeof rawReq.parentRunId === 'string' ? rawReq.parentRunId : '';

  const createdAt = typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) ? obj.createdAt : 0;
  const startedAt = typeof obj.startedAt === 'number' && Number.isFinite(obj.startedAt) ? obj.startedAt : null;
  const endedAt = typeof obj.endedAt === 'number' && Number.isFinite(obj.endedAt) ? obj.endedAt : null;
  const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : null;
  const error = typeof obj.error === 'string' ? obj.error : null;
  const needsVerification = obj.needsVerification === true ? 1 : 0;
  const errorDismissed = obj.errorDismissed === true ? 1 : 0;
  const steeredIntoRunId = typeof obj.steeredIntoRunId === 'string' ? obj.steeredIntoRunId : '';

  const inputObj =
    rawReq.input && typeof rawReq.input === 'object' && !Array.isArray(rawReq.input)
      ? (rawReq.input as Record<string, unknown>)
      : undefined;
  const proactiveInputMode = typeof inputObj?.mode === 'string' ? inputObj.mode : '';
  const hasSwitchOffer = obj.switchOffer && typeof obj.switchOffer === 'object' ? 1 : 0;
  const resObj =
    obj.result && typeof obj.result === 'object' && !Array.isArray(obj.result)
      ? (obj.result as Record<string, unknown>)
      : undefined;
  const hasGuardrail = resObj?.browserAuthRequired || resObj?.unattendedBlocked || resObj?.mcpAuthRequired ? 1 : 0;

  const inputLite = extractLightweightInput(rawReq.input);
  const resultLite = extractLightweightResult(obj.result);

  const meta: CompactRunMetaJson = {
    ...(typeof obj.version === 'number' ? { version: obj.version } : {}),
    ...(typeof obj.lastSeq === 'number' ? { lastSeq: obj.lastSeq } : {}),
    ...(typeof rawReq.requestId === 'string' && rawReq.requestId !== id ? { requestId: rawReq.requestId } : {}),
    executor: rawExec,
    target: rawTarget,
    ...(rawReq.origin ? { origin: rawReq.origin } : {}),
    ...(rawReq.modelOverride ? { modelOverride: rawReq.modelOverride } : {}),
    ...(Array.isArray(rawReq.inputRefs) && rawReq.inputRefs.length > 0 ? { inputRefs: rawReq.inputRefs } : {}),
    ...(rawReq.detachFromParent ? { detachFromParent: true } : {}),
    ...(inputLite ? { inputLite } : {}),
    ...(typeof obj.queueOrder === 'number' ? { queueOrder: obj.queueOrder } : {}),
    ...(typeof obj.editLockedAt === 'number' ? { editLockedAt: obj.editLockedAt } : {}),
    ...(obj.restorePaused ? { restorePaused: true } : {}),
    ...(obj.restorePauseReason !== undefined ? { restorePauseReason: obj.restorePauseReason } : {}),
    ...(obj.userPaused ? { userPaused: true } : {}),
    ...(typeof obj.userPausedAt === 'number' ? { userPausedAt: obj.userPausedAt } : {}),
    ...(typeof obj.totalStepCount === 'number' ? { totalStepCount: obj.totalStepCount } : {}),
    ...(typeof obj.modelRetryAt === 'number' ? { modelRetryAt: obj.modelRetryAt } : {}),
    ...(obj.errorDetail ? { errorDetail: obj.errorDetail } : {}),
    ...(obj.switchOffer ? { switchOffer: obj.switchOffer } : {}),
    ...(obj.actualModel ? { actualModel: obj.actualModel } : {}),
    ...(obj.usage ? { usage: obj.usage } : {}),
    ...(resultLite ? { result: resultLite } : {}),
  };

  return [
    id,
    status,
    trigger,
    executorKind,
    executorId,
    sessionId,
    groupChatId,
    groupSessionId,
    groupRoundId,
    parentRunId,
    createdAt,
    startedAt,
    endedAt,
    updatedAt,
    error,
    needsVerification,
    errorDismissed,
    steeredIntoRunId,
    proactiveInputMode,
    hasSwitchOffer,
    hasGuardrail,
    JSON.stringify(meta),
  ];
}

export function hydrateRunFromMetaRow(row: RawRunMetaRow): Run {
  let meta: CompactRunMetaJson = {};
  if (typeof row.meta_json === 'string' && row.meta_json) {
    try {
      const parsed = JSON.parse(row.meta_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        meta = parsed as CompactRunMetaJson;
      }
    } catch {
      meta = {};
    }
  }

  const executor: RunRequest['executor'] = meta.executor ?? {
    kind: (row.executor_kind === 'flow' ? 'flow' : 'bot') as 'bot' | 'flow',
    id: row.executor_id,
  };
  const target: RunRequest['target'] = meta.target ?? {
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    ...(row.group_chat_id ? { groupChatId: row.group_chat_id } : {}),
    ...(row.group_session_id ? { groupSessionId: row.group_session_id } : {}),
    ...(row.group_round_id ? { groupRoundId: row.group_round_id } : {}),
  };
  const input: Data = meta.inputLite
    ? { ...meta.inputLite }
    : row.proactive_input_mode
      ? { mode: row.proactive_input_mode }
      : {};

  const request: RunRequest = {
    requestId: meta.requestId ?? row.id,
    trigger: row.trigger_kind as RunRequest['trigger'],
    executor,
    target,
    input,
    ...(row.parent_run_id ? { parentRunId: row.parent_run_id } : {}),
    ...(meta.origin ? { origin: meta.origin } : {}),
    ...(meta.modelOverride ? { modelOverride: meta.modelOverride } : {}),
    ...(meta.inputRefs ? { inputRefs: meta.inputRefs } : {}),
    ...(meta.detachFromParent ? { detachFromParent: true } : {}),
  };

  return {
    id: row.id,
    ...(meta.version !== undefined ? { version: meta.version } : {}),
    request,
    status: row.status as RunStatus,
    lastSeq: meta.lastSeq ?? 0,
    createdAt: row.created_at,
    text: '',
    ...(row.started_at !== null && row.started_at !== undefined ? { startedAt: row.started_at } : {}),
    ...(row.ended_at !== null && row.ended_at !== undefined ? { endedAt: row.ended_at } : {}),
    ...(row.updated_at !== null && row.updated_at !== undefined ? { updatedAt: row.updated_at } : {}),
    ...(row.error !== null && row.error !== undefined ? { error: row.error } : {}),
    ...(row.needs_verification === 1 ? { needsVerification: true } : {}),
    ...(row.error_dismissed === 1 ? { errorDismissed: true } : {}),
    ...(row.steered_into_run_id ? { steeredIntoRunId: row.steered_into_run_id } : {}),
    ...(meta.queueOrder !== undefined ? { queueOrder: meta.queueOrder } : {}),
    ...(meta.editLockedAt !== undefined ? { editLockedAt: meta.editLockedAt } : {}),
    ...(meta.restorePaused ? { restorePaused: true } : {}),
    ...(meta.restorePauseReason !== undefined ? { restorePauseReason: meta.restorePauseReason } : {}),
    ...(meta.userPaused ? { userPaused: true } : {}),
    ...(meta.userPausedAt !== undefined ? { userPausedAt: meta.userPausedAt } : {}),
    ...(meta.totalStepCount !== undefined ? { totalStepCount: meta.totalStepCount } : {}),
    ...(meta.modelRetryAt !== undefined ? { modelRetryAt: meta.modelRetryAt } : {}),
    ...(meta.errorDetail ? { errorDetail: meta.errorDetail } : {}),
    ...(meta.switchOffer ? { switchOffer: meta.switchOffer } : {}),
    ...(meta.actualModel ? { actualModel: meta.actualModel } : {}),
    ...(meta.usage ? { usage: meta.usage } : {}),
    ...(meta.result ? { result: meta.result } : {}),
  };
}

const UPSERT_RUN_META_SQL = `INSERT INTO run_meta (
  id, status, trigger_kind, executor_kind, executor_id,
  session_id, group_chat_id, group_session_id, group_round_id, parent_run_id,
  created_at, started_at, ended_at, updated_at, error,
  needs_verification, error_dismissed, steered_into_run_id, proactive_input_mode,
  has_switch_offer, has_guardrail, meta_json
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  status = excluded.status,
  trigger_kind = excluded.trigger_kind,
  executor_kind = excluded.executor_kind,
  executor_id = excluded.executor_id,
  session_id = excluded.session_id,
  group_chat_id = excluded.group_chat_id,
  group_session_id = excluded.group_session_id,
  group_round_id = excluded.group_round_id,
  parent_run_id = excluded.parent_run_id,
  created_at = excluded.created_at,
  started_at = excluded.started_at,
  ended_at = excluded.ended_at,
  updated_at = excluded.updated_at,
  error = excluded.error,
  needs_verification = excluded.needs_verification,
  error_dismissed = excluded.error_dismissed,
  steered_into_run_id = excluded.steered_into_run_id,
  proactive_input_mode = excluded.proactive_input_mode,
  has_switch_offer = excluded.has_switch_offer,
  has_guardrail = excluded.has_guardrail,
  meta_json = excluded.meta_json`;

const runMetaAvailability = new WeakMap<DatabaseSync, boolean>();

export function hasRunMetaTable(db: DatabaseSync): boolean {
  const cached = runMetaAvailability.get(db);
  if (cached !== undefined) return cached;
  const row = db.prepare("SELECT 1 AS ok FROM sqlite_schema WHERE type = 'table' AND name = 'run_meta'").get() as
    | { ok?: number }
    | undefined;
  const present = row?.ok === 1;
  runMetaAvailability.set(db, present);
  return present;
}

export interface RunMetaSyncController {
  upsert(item: unknown): void;
  remove(id: string): void;
}

/**
 * Initializes transactional `run_meta` synchronization for an open SQLite workspace
 * and performs a one-time idempotent backfill if `run_meta` count differs from `records(scope='runs')`.
 */
export function createRunMetaSyncController(db: DatabaseSync): RunMetaSyncController {
  runMetaAvailability.set(db, true);
  // Install a temporary delete cascade trigger so any raw SQL deletion on `records(scope='runs')`
  // during this connection's lifetime also purges `run_meta` without requiring non-additive schema DDL.
  db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS temp_run_meta_cascade_delete
    AFTER DELETE ON main.records
    WHEN old.scope = 'runs'
    BEGIN
      DELETE FROM run_meta WHERE id = old.id;
    END;`);

  const upsertStmt = db.prepare(UPSERT_RUN_META_SQL);
  const removeStmt = db.prepare('DELETE FROM run_meta WHERE id = ?');

  const metaCount = Number(
    (db.prepare('SELECT COUNT(*) AS cnt FROM run_meta').get() as { cnt?: number } | undefined)?.cnt ?? 0,
  );
  // `idx_records_runs_status_created` is a partial index `WHERE scope = 'runs'`, so SQLite answers
  // this count in < 0.1 ms via covering index scan without reading `records.body` overflow pages.
  const recordsCount = Number(
    (db.prepare("SELECT COUNT(*) AS cnt FROM records WHERE scope = 'runs'").get() as { cnt?: number } | undefined)
      ?.cnt ?? 0,
  );

  if (metaCount !== recordsCount) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DELETE FROM run_meta');
      const rows = db.prepare("SELECT id, body FROM records WHERE scope = 'runs'").all() as Array<{
        id?: string;
        body?: string;
      }>;
      for (const row of rows) {
        let parsed: unknown = {};
        if (typeof row.body === 'string') {
          try {
            parsed = JSON.parse(row.body);
          } catch {
            parsed = {};
          }
        }
        const tuple = serializeRunToMetaTuple(parsed, row.id);
        if (tuple) upsertStmt.run(...tuple);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  return {
    upsert(item: unknown) {
      const tuple = serializeRunToMetaTuple(item);
      if (tuple) upsertStmt.run(...tuple);
    },
    remove(id: string) {
      removeStmt.run(id);
    },
  };
}

type StoreWithDb = Store & { readonly db?: DatabaseSync };

function getRunMetaDb(store: Store): DatabaseSync | undefined {
  const db = (store as StoreWithDb).db;
  return db && hasRunMetaTable(db) ? db : undefined;
}

const ACTIVE_STATUSES = [
  'queued',
  'preparing',
  'dispatching',
  'running',
  'waiting_approval',
  'waiting_input',
  'cancelling',
] as const;

/**
 * Fast inbox projection over `run_meta`: skips loading and `JSON.parse`-ing `meta_json`
 * for ordinary succeeded non-proactive runs without switch offers or guardrail blocks,
 * reconstructing `executor` and `target` directly from indexed scalar columns.
 */
export function queryAllRunMeta(store: Store): Run[] | undefined {
  const db = getRunMetaDb(store);
  if (!db) return undefined;
  const rows = prepareCached(
    db,
    `SELECT
       id, status, trigger_kind, executor_kind, executor_id,
       session_id, group_chat_id, group_session_id, group_round_id, parent_run_id,
       created_at, started_at, ended_at, updated_at, error,
       needs_verification, error_dismissed, steered_into_run_id, proactive_input_mode,
       has_switch_offer, has_guardrail,
       CASE
         WHEN status IN ('failed', 'interrupted', 'partial')
           OR has_switch_offer = 1
           OR has_guardrail = 1
           OR trigger_kind = 'proactive'
         THEN meta_json
         ELSE ''
       END AS meta_json
     FROM run_meta
     ORDER BY id`,
  ).all() as unknown as RawRunMetaRow[];
  return rows.map(hydrateRunFromMetaRow);
}

/** Batch lookup of lightweight `Run` summaries by ID in O(K log N) without reading `records.body`. */
export function queryRunMetaByIds(store: Store, ids: Iterable<string>): Map<string, Run> {
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    uniqueIds.push(id);
  }
  const out = new Map<string, Run>();
  if (uniqueIds.length === 0) return out;

  const db = getRunMetaDb(store);
  if (db) {
    for (let offset = 0; offset < uniqueIds.length; offset += MAX_SQL_IN_PARAMS) {
      const chunk = uniqueIds.slice(offset, offset + MAX_SQL_IN_PARAMS);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = prepareCached(db, `SELECT * FROM run_meta WHERE id IN (${placeholders})`).all(
        ...chunk,
      ) as unknown as RawRunMetaRow[];
      for (const row of rows) {
        out.set(row.id, hydrateRunFromMetaRow(row));
      }
    }
    return out;
  }

  for (const id of uniqueIds) {
    const full = store.get<Run>(STORE_TABLES.runs, id);
    if (full) out.set(id, full);
  }
  return out;
}

/** Queries non-terminal runs via per-status index seeks on `idx_run_meta_status_created`. */
export function queryActiveRunMeta(store: Store): Run[] | undefined {
  const db = getRunMetaDb(store);
  if (!db) return undefined;
  const stmt = prepareCached(db, 'SELECT * FROM run_meta WHERE status = ? ORDER BY created_at DESC, id DESC');
  const results: Run[] = [];
  for (const status of ACTIVE_STATUSES) {
    const rows = stmt.all(status) as unknown as RawRunMetaRow[];
    for (const row of rows) {
      results.push(hydrateRunFromMetaRow(row));
    }
  }
  if (results.length > 1) {
    results.sort((a, b) => b.createdAt - a.createdAt || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0));
  }
  return results;
}

/** Queries the `limit` most recent run summaries ordered by `(created_at DESC, id DESC)`. */
export function queryRecentRunMetaBounded(store: Store, limit: number): Run[] | undefined {
  const db = getRunMetaDb(store);
  if (!db) return undefined;
  const capped = Math.max(1, Math.floor(limit));
  const rows = prepareCached(db, 'SELECT * FROM run_meta ORDER BY created_at DESC, id DESC LIMIT ?').all(
    capped,
  ) as unknown as RawRunMetaRow[];
  return rows.map(hydrateRunFromMetaRow);
}

/** Queries run summaries for one BOT executor using `idx_run_meta_executor_created`. */
export function queryRunMetaForBot(store: Store, botId: string, limit?: number): Run[] | undefined {
  const db = getRunMetaDb(store);
  if (!db) return undefined;
  if (typeof limit === 'number') {
    const rows = prepareCached(
      db,
      "SELECT * FROM run_meta WHERE executor_kind = 'bot' AND executor_id = ? ORDER BY created_at DESC, id DESC LIMIT ?",
    ).all(botId, Math.max(1, Math.floor(limit))) as unknown as RawRunMetaRow[];
    return rows.map(hydrateRunFromMetaRow);
  }
  const rows = prepareCached(
    db,
    "SELECT * FROM run_meta WHERE executor_kind = 'bot' AND executor_id = ? ORDER BY created_at DESC, id DESC",
  ).all(botId) as unknown as RawRunMetaRow[];
  return rows.map(hydrateRunFromMetaRow);
}

/** Queries run summaries for a specific session using `idx_run_meta_session_created`. */
export function queryRunMetaForSession(
  store: Store,
  sessionId: string,
  options?: { botId?: string; status?: string; limit?: number },
): Run[] | undefined {
  const db = getRunMetaDb(store);
  if (!db) return undefined;
  if (!sessionId) return [];
  const conds = ["session_id != ''", 'session_id = ?'];
  const params: Array<string | number> = [sessionId];
  if (options?.botId) {
    conds.push("executor_kind = 'bot'", 'executor_id = ?');
    params.push(options.botId);
  }
  if (options?.status) {
    conds.push('status = ?');
    params.push(options.status);
  }
  const limitSql = typeof options?.limit === 'number' ? ' LIMIT ?' : '';
  if (typeof options?.limit === 'number') {
    params.push(Math.max(1, Math.floor(options.limit)));
  }
  const rows = prepareCached(
    db,
    `SELECT * FROM run_meta WHERE ${conds.join(' AND ')} ORDER BY created_at DESC, id DESC${limitSql}`,
  ).all(...params) as unknown as RawRunMetaRow[];
  return rows.map(hydrateRunFromMetaRow);
}

/** Queries group-message run summaries for a group chat (and optional group session) via `idx_run_meta_group_created`. */
export function queryRunMetaForGroupChat(
  store: Store,
  groupChatId: string,
  groupSessionId?: string,
): Run[] | undefined {
  const db = getRunMetaDb(store);
  if (!db) return undefined;
  if (!groupChatId) return [];
  if (groupSessionId) {
    const rows = prepareCached(
      db,
      "SELECT * FROM run_meta WHERE group_chat_id != '' AND group_chat_id = ? AND trigger_kind = 'group_message' AND (group_session_id = ? OR (group_session_id = '' AND session_id = ?)) ORDER BY created_at DESC, id DESC",
    ).all(groupChatId, groupSessionId, groupSessionId) as unknown as RawRunMetaRow[];
    return rows.map(hydrateRunFromMetaRow);
  }
  const rows = prepareCached(
    db,
    "SELECT * FROM run_meta WHERE group_chat_id != '' AND group_chat_id = ? AND trigger_kind = 'group_message' ORDER BY created_at DESC, id DESC",
  ).all(groupChatId) as unknown as RawRunMetaRow[];
  return rows.map(hydrateRunFromMetaRow);
}

/** Queries `schedule_trial` run summaries via `idx_run_meta_trigger_created` without scanning non-trial runs. */
export function queryScheduleTrialRunMeta(store: Store, scheduleId?: string): Run[] | undefined {
  const db = getRunMetaDb(store);
  if (!db) return undefined;
  const rows = prepareCached(
    db,
    "SELECT * FROM run_meta WHERE trigger_kind = 'schedule_trial' ORDER BY created_at DESC, id DESC",
  ).all() as unknown as RawRunMetaRow[];
  const hydrated = rows.map(hydrateRunFromMetaRow);
  return scheduleId ? hydrated.filter((run) => run.request.origin?.scheduleId === scheduleId) : hydrated;
}

export interface RunMetaListFilter {
  botId?: string;
  flowId?: string;
  sessionId?: string;
  groupChatId?: string;
  groupSessionId?: string;
  status?: string;
  limit: number;
}

/** Executes filtered chronological `runs.list` lookups directly against `run_meta` indexes. */
export function queryRunMetaFiltered(store: Store, filter: RunMetaListFilter): Run[] | undefined {
  const db = getRunMetaDb(store);
  if (!db) return undefined;
  const conds: string[] = [];
  const params: Array<string | number> = [];

  if (filter.sessionId) {
    // Anchor on `session_id != ''` so SQLite prefers the selective `idx_run_meta_session_created`.
    conds.push("session_id != ''", 'session_id = ?');
    params.push(filter.sessionId);
  }
  if (filter.groupChatId) {
    conds.push("group_chat_id != ''", 'group_chat_id = ?', "trigger_kind = 'group_message'");
    params.push(filter.groupChatId);
  }
  if (filter.groupSessionId) {
    conds.push('group_session_id = ?');
    params.push(filter.groupSessionId);
  }
  if (filter.botId) {
    conds.push("executor_kind = 'bot'", 'executor_id = ?');
    params.push(filter.botId);
  }
  if (filter.flowId) {
    conds.push("executor_kind = 'flow'", 'executor_id = ?');
    params.push(filter.flowId);
  }
  if (filter.status) {
    conds.push('status = ?');
    params.push(filter.status);
  }

  const whereSql = conds.length > 0 ? `WHERE ${conds.join(' AND ')} ` : '';
  params.push(Math.max(1, Math.floor(filter.limit)));
  const rows = prepareCached(db, `SELECT * FROM run_meta ${whereSql}ORDER BY created_at DESC, id DESC LIMIT ?`).all(
    ...params,
  ) as unknown as RawRunMetaRow[];
  return rows.map(hydrateRunFromMetaRow);
}

/**
 * Projects MCP server authentication metadata without deserializing multi-megabyte
 * cached `tools` JSON arrays during Unified Inbox refreshes.
 */
export function queryMcpServersAuthMeta<T extends Item>(store: Store): T[] {
  const db = (store as StoreWithDb).db;
  if (!db) return store.list<T>(STORE_TABLES.mcp_servers);
  const rows = prepareCached(
    db,
    `SELECT
       id,
       json_extract(
         body,
         '$.name',
         '$.transport',
         '$.authKind',
         '$.enabled',
         '$.status',
         '$.oauthStatus',
         '$.oauthLastError',
         '$.mcpAuthRequired',
         '$.updatedAt'
       ) AS fields
     FROM records
     WHERE scope = 'mcp_servers'
     ORDER BY id`,
  ).all() as Array<{ id?: unknown; fields?: unknown }>;

  const out: T[] = [];
  for (const row of rows) {
    const id = typeof row.id === 'string' ? row.id : '';
    if (!id || typeof row.fields !== 'string') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.fields);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    const item: Record<string, unknown> = { id };
    if (typeof parsed[0] === 'string') item.name = parsed[0];
    if (typeof parsed[1] === 'string') item.transport = parsed[1];
    if (typeof parsed[2] === 'string') item.authKind = parsed[2];
    if (parsed[3] === 0 || parsed[3] === false) item.enabled = false;
    else if (parsed[3] === 1 || parsed[3] === true) item.enabled = true;
    if (typeof parsed[4] === 'string') item.status = parsed[4];
    if (typeof parsed[5] === 'string') item.oauthStatus = parsed[5];
    if (typeof parsed[6] === 'string') item.oauthLastError = parsed[6];
    if (parsed[7] && typeof parsed[7] === 'object' && !Array.isArray(parsed[7])) {
      item.mcpAuthRequired = parsed[7];
    }
    if (typeof parsed[8] === 'number') item.updatedAt = parsed[8];
    out.push(item as T);
  }
  return out;
}
