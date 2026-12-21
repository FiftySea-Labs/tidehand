import type { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';

export const FTS_INDEXED_SCOPES: ReadonlySet<string> = new Set([
  'bot_sessions',
  'messages',
  'memories',
  'bots',
  'flows',
  'schedules',
  'group_chats',
  'group_messages',
  'projects',
]);

const DEFAULT_BATCH_ROWS = 64;

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * Extracts `owner_id` and searchable `content` from a JSON record body, matching the
 * exact semantics of the legacy synchronous FTS5 triggers.
 */
export function extractFtsFieldsFromRecord(
  scope: string,
  id: string,
  bodyJson: string,
): { ownerId: string; content: string } {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(bodyJson) as Record<string, unknown>;
  } catch {
    return { ownerId: id, content: '' };
  }
  const ownerId =
    scope === 'project_file_index'
      ? asString(parsed.projectId) || id
      : asString(parsed.botId) || asString(parsed.groupChatId) || id;

  const content = [
    asString(parsed.text),
    asString(parsed.title),
    asString(parsed.name),
    asString(parsed.role),
    asString(parsed.goal),
    asString(parsed.summary),
    asString(parsed.instructions),
    asString(parsed.relPath),
    asString(parsed.frontmatterTokens),
    asString(parsed.bodyText),
  ]
    .join(' ')
    .trim();

  return { ownerId, content };
}

/**
 * Processes one bounded batch from `records_fts_pending` into `records_fts` inside a
 * single `BEGIN IMMEDIATE` transaction. Aggregates concurrent mutations per `(scope, item_id)`
 * up to `max(seq)` and deletes only `seq <= maxSeq` so concurrent writes are never lost.
 */
export function drainFtsPendingBatch(
  db: DatabaseSync,
  maxRows = DEFAULT_BATCH_ROWS,
): { processed: number; remaining: boolean } {
  const rows = db
    .prepare('SELECT seq, scope, item_id, op FROM records_fts_pending ORDER BY seq ASC LIMIT ?')
    .all(maxRows) as Array<{ seq?: number; scope?: string; item_id?: string; op?: string }>;
  if (rows.length === 0) return { processed: 0, remaining: false };

  const latestByKey = new Map<string, { scope: string; itemId: string; op: string; maxSeq: number }>();
  for (const row of rows) {
    const seq = Number(row.seq ?? 0);
    const scope = typeof row.scope === 'string' ? row.scope : '';
    const itemId = typeof row.item_id === 'string' ? row.item_id : '';
    const op = typeof row.op === 'string' ? row.op : 'upsert';
    if (!scope || !itemId || seq <= 0) continue;
    const key = `${scope}\u0000${itemId}`;
    const prev = latestByKey.get(key);
    if (!prev || seq >= prev.maxSeq) {
      latestByKey.set(key, { scope, itemId, op, maxSeq: seq });
    }
  }

  const readRecord = db.prepare('SELECT body FROM records WHERE scope=? AND id=?');
  const deleteFts = db.prepare('DELETE FROM records_fts WHERE scope=? AND item_id=?');
  const insertFts = db.prepare('INSERT INTO records_fts (scope, item_id, owner_id, content) VALUES (?, ?, ?, ?)');
  const deletePending = db.prepare('DELETE FROM records_fts_pending WHERE scope=? AND item_id=? AND seq<=?');

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const item of latestByKey.values()) {
      deleteFts.run(item.scope, item.itemId);
      if (item.op !== 'delete' && FTS_INDEXED_SCOPES.has(item.scope)) {
        const rec = readRecord.get(item.scope, item.itemId) as { body?: string } | undefined;
        if (typeof rec?.body === 'string') {
          const { ownerId, content } = extractFtsFieldsFromRecord(item.scope, item.itemId, rec.body);
          insertFts.run(item.scope, item.itemId, ownerId, content);
        }
      }
      deletePending.run(item.scope, item.itemId, item.maxSeq);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  const more = db.prepare('SELECT 1 FROM records_fts_pending LIMIT 1').get();
  return { processed: rows.length, remaining: Boolean(more) };
}

/**
 * Synchronously drains all rows currently queued in `records_fts_pending`.
 * Used before `PRAGMA integrity_check`, on explicit flush, or as a fallback if the
 * background worker is unavailable.
 */
export function flushAllFtsPendingSync(db: DatabaseSync, maxIterations = 2_000): number {
  let total = 0;
  for (let i = 0; i < maxIterations; i += 1) {
    const res = drainFtsPendingBatch(db, DEFAULT_BATCH_ROWS);
    total += res.processed;
    if (!res.remaining || res.processed === 0) break;
  }
  return total;
}

const WORKER_SCRIPT = `
'use strict';
const { workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');

const { dbPath, controlBuffer, ackBuffer } = workerData;
const control = new Int32Array(controlBuffer);
const ack = new Int32Array(ackBuffer);
const STATE_IDLE = 0;
const STATE_WAKE = 1;
const STATE_STOP = 2;

const INDEXED_SCOPES = new Set([
  'bot_sessions',
  'messages',
  'memories',
  'bots',
  'flows',
  'schedules',
  'group_chats',
  'group_messages',
  'projects',
]);

function asStr(v) { return typeof v === 'string' ? v : ''; }

function extractFields(scope, id, bodyJson) {
  let p;
  try { p = JSON.parse(bodyJson); } catch { return { ownerId: id, content: '' }; }
  const ownerId = scope === 'project_file_index'
    ? (asStr(p.projectId) || id)
    : (asStr(p.botId) || asStr(p.groupChatId) || id);
  const content = [
    asStr(p.text), asStr(p.title), asStr(p.name), asStr(p.role),
    asStr(p.goal), asStr(p.summary), asStr(p.instructions),
    asStr(p.relPath), asStr(p.frontmatterTokens), asStr(p.bodyText),
  ].join(' ').trim();
  return { ownerId, content };
}

function isBusyError(err) {
  if (!err) return false;
  const code = err.errcode ?? err.code;
  if (code === 5 || code === 6 || code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') return true;
  const msg = String(err.message || '');
  return /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(msg);
}

let db;
try {
  db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;');

  const selectBatch = db.prepare('SELECT seq, scope, item_id, op FROM records_fts_pending ORDER BY seq ASC LIMIT 64');
  const readRecord = db.prepare('SELECT body FROM records WHERE scope=? AND id=?');
  const deleteFts = db.prepare('DELETE FROM records_fts WHERE scope=? AND item_id=?');
  const insertFts = db.prepare('INSERT INTO records_fts (scope, item_id, owner_id, content) VALUES (?, ?, ?, ?)');
  const deletePending = db.prepare('DELETE FROM records_fts_pending WHERE scope=? AND item_id=? AND seq<=?');

  // Initial check: exit immediately if stop was requested before worker finished booting.
  while (Atomics.load(control, 0) !== STATE_STOP) {
    const t0 = performance.now();
    let processed = 0;
    let busy = false;

    try {
      // Clear wake signal before reading so concurrent writes arriving during drain re-arm it.
      Atomics.compareExchange(control, 0, STATE_WAKE, STATE_IDLE);
      const rows = selectBatch.all();
      if (rows.length > 0) {
        const latest = new Map();
        for (const r of rows) {
          const seq = Number(r.seq || 0);
          if (!r.scope || !r.item_id || seq <= 0) continue;
          const key = r.scope + '\\u0000' + r.item_id;
          const prev = latest.get(key);
          if (!prev || seq >= prev.maxSeq) {
            latest.set(key, { scope: r.scope, itemId: r.item_id, op: r.op || 'upsert', maxSeq: seq });
          }
        }
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const item of latest.values()) {
            deleteFts.run(item.scope, item.itemId);
            if (item.op !== 'delete' && INDEXED_SCOPES.has(item.scope)) {
              const rec = readRecord.get(item.scope, item.itemId);
              if (rec && typeof rec.body === 'string') {
                const f = extractFields(item.scope, item.itemId, rec.body);
                insertFts.run(item.scope, item.itemId, f.ownerId, f.content);
              }
            }
            deletePending.run(item.scope, item.itemId, item.maxSeq);
          }
          db.exec('COMMIT');
          processed = rows.length;
        } catch (txErr) {
          try { db.exec('ROLLBACK'); } catch {}
          throw txErr;
        }
      }
    } catch (err) {
      if (isBusyError(err)) {
        busy = true;
      } else {
        // Transient/schema errors during shutdown: sleep briefly instead of crashing host.
        busy = true;
      }
    }

    if (Atomics.load(control, 0) === STATE_STOP) break;

    if (busy) {
      Atomics.wait(control, 0, Atomics.load(control, 0), 1000);
      continue;
    }

    if (processed >= 64) {
      const workMs = Math.max(1, Math.round(performance.now() - t0));
      const sleepMs = Math.min(250, Math.max(5, workMs * 2));
      Atomics.wait(control, 0, STATE_IDLE, sleepMs);
      continue;
    }

    // Idle wait until main thread notifies or periodic 2s sweep.
    Atomics.wait(control, 0, STATE_IDLE, 2000);
  }
} finally {
  if (db) {
    try { db.close(); } catch {}
  }
  Atomics.store(ack, 0, 1);
  Atomics.notify(ack, 0, 1);
}
`;

export interface AsyncFtsIndexerHandle {
  notifyWrite(): void;
  flushSync(db: DatabaseSync): number;
  stopSync(): void;
  stop(): Promise<void>;
  readonly workerActive: boolean;
}

const WORKER_START_DELAY_MS = 250;

/**
 * Starts the background `node:worker_threads` FTS5 indexer for a file-backed SQLite database.
 * Defers worker thread creation by 250ms so cold-start critical paths and short-lived handles
 * incur zero thread startup overhead, and synchronizes `stopSync()` with worker `db.close()`
 * so WAL/SHM files are fully released before callers remove temporary directories.
 */
export function startAsyncFtsIndexer(dbPath: string): AsyncFtsIndexerHandle {
  const controlBuffer = new SharedArrayBuffer(4);
  const ackBuffer = new SharedArrayBuffer(4);
  const control = new Int32Array(controlBuffer);
  const ack = new Int32Array(ackBuffer);
  let worker: Worker | null = null;
  let stopped = false;

  const spawnWorker = () => {
    if (stopped || worker) return;
    try {
      worker = new Worker(WORKER_SCRIPT, {
        eval: true,
        workerData: { dbPath, controlBuffer, ackBuffer },
      });
      worker.unref();
      worker.on('error', () => {
        Atomics.store(ack, 0, 1);
        Atomics.notify(ack, 0, 1);
        worker = null;
      });
      worker.on('exit', () => {
        Atomics.store(ack, 0, 1);
        Atomics.notify(ack, 0, 1);
        worker = null;
      });
    } catch {
      Atomics.store(ack, 0, 1);
      worker = null;
    }
  };

  let spawnTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
    spawnTimer = undefined;
    spawnWorker();
  }, WORKER_START_DELAY_MS);
  spawnTimer.unref?.();

  return {
    get workerActive() {
      return worker !== null && !stopped;
    },
    notifyWrite() {
      if (stopped) return;
      if (!worker) return;
      if (Atomics.compareExchange(control, 0, 0, 1) === 0) {
        Atomics.notify(control, 0, 1);
      }
    },
    flushSync(db: DatabaseSync) {
      return flushAllFtsPendingSync(db);
    },
    stopSync() {
      if (stopped) return;
      stopped = true;
      if (spawnTimer !== undefined) {
        clearTimeout(spawnTimer);
        spawnTimer = undefined;
      }
      Atomics.store(control, 0, 2);
      Atomics.notify(control, 0, 1);
      const w = worker;
      worker = null;
      if (w) {
        // Wait for the worker thread's `finally { db.close(); }` to finish
        // before returning so in-flight FTS commits and WAL/SHM handles release cleanly.
        if (Atomics.load(ack, 0) === 0) {
          Atomics.wait(ack, 0, 0, 2_500);
        }
        void w.terminate().catch(() => {
          // Best-effort worker termination during synchronous close.
        });
      }
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      if (spawnTimer !== undefined) {
        clearTimeout(spawnTimer);
        spawnTimer = undefined;
      }
      Atomics.store(control, 0, 2);
      Atomics.notify(control, 0, 1);
      const w = worker;
      worker = null;
      if (!w) return;
      await Promise.race([
        new Promise<void>((resolve) => {
          w.once('exit', () => resolve());
        }),
        new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            void w.terminate().finally(resolve);
          }, 5_000);
          timer.unref?.();
        }),
      ]);
    },
  };
}
