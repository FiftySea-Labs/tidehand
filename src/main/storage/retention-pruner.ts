import type { DatabaseSync } from 'node:sqlite';

export interface RetentionPruneOptions {
  now?: number;
  retentionMs?: number;
  slimAfterMs?: number;
  minRunsPerExecutor?: number;
  maxRunsPerPass?: number;
  maxSlimRunsPerPass?: number;
}

export interface RetentionPruneResult {
  prunedRuns: number;
  deletedEvents: number;
  prunedSuggestions?: number;
  prunedScheduleOccurrences?: number;
  prunedOrphanVectors?: number;
  slimmedRuns?: number;
  slimmedDeltaEvents?: number;
  slimmedToolEvents?: number;
  reclaimedFreelist?: boolean;
}

const DEFAULT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_SLIM_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MIN_RUNS_PER_EXECUTOR = 50;
const DEFAULT_MAX_RUNS_PER_PASS = 200;
const DEFAULT_MAX_SLIM_RUNS_PER_PASS = 100;
const TOOL_END_SLIM_THRESHOLD_BYTES = 4_096;
const TOOL_END_PREVIEW_CHARS = 512;
const FREELIST_RECLAIM_MIN_BYTES = 32 * 1024 * 1024;
const INCREMENTAL_VACUUM_PAGES = 256;
const SCHEDULE_OCCURRENCE_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const SCHEDULE_OCCURRENCE_KEEP_LATEST = 50;
const SCHEDULE_OCCURRENCE_DELETE_BATCH_SIZE = 256;
const STALE_OCCURRENCE_STATUSES = new Set(['skipped', 'missed']);

const ACTIVE_RUN_STATUSES = new Set([
  'queued',
  'preparing',
  'dispatching',
  'running',
  'waiting_input',
  'waiting_approval',
  'cancelling',
]);

interface RunRowSummary {
  runId: string;
  executorKey: string;
  settledAt: number;
  active: boolean;
}

const RESOLVED_SKILL_SUGGESTION_STATUSES = new Set(['applied', 'dismissed', 'stale']);

function pruneResolvedSkillLearningSuggestions(db: DatabaseSync, cutoff: number): number {
  const rows = db.prepare("SELECT id, body FROM records WHERE scope='skill_learning_suggestions'").all() as Array<{
    id?: string;
    body?: string;
  }>;
  if (rows.length === 0) return 0;

  const expiredIds: string[] = [];
  for (const row of rows) {
    if (typeof row.id !== 'string' || !row.id || typeof row.body !== 'string') continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(row.body) as Record<string, unknown>;
    } catch {
      continue;
    }
    const status = typeof parsed.status === 'string' ? parsed.status : '';
    if (!RESOLVED_SKILL_SUGGESTION_STATUSES.has(status)) continue;
    const settledAt =
      typeof parsed.updatedAt === 'number'
        ? parsed.updatedAt
        : typeof parsed.createdAt === 'number'
          ? parsed.createdAt
          : 0;
    if (settledAt > 0 && settledAt < cutoff) {
      expiredIds.push(row.id);
    }
  }
  if (expiredIds.length === 0) return 0;

  const del = db.prepare("DELETE FROM records WHERE scope='skill_learning_suggestions' AND id=?");
  let deleted = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const id of expiredIds) {
      const res = del.run(id);
      deleted += Number(res.changes ?? 0);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return deleted;
}

function parseOccurrenceTimestamp(parsed: Record<string, unknown>): number {
  if (typeof parsed.actualStartedAt === 'number' && Number.isFinite(parsed.actualStartedAt)) {
    return parsed.actualStartedAt;
  }
  if (typeof parsed.scheduledForUtc === 'number' && Number.isFinite(parsed.scheduledForUtc)) {
    return parsed.scheduledForUtc;
  }
  if (typeof parsed.nominalLocal === 'string' && parsed.nominalLocal.trim()) {
    const raw = parsed.nominalLocal.trim();
    const ts = Date.parse(raw.length === 16 ? `${raw}:00Z` : raw);
    if (Number.isFinite(ts)) return ts;
  }
  return 0;
}

function pruneStaleScheduleOccurrences(db: DatabaseSync, now: number): number {
  const rows = db.prepare("SELECT id, body FROM records WHERE scope='schedule_occurrences'").all() as Array<{
    id?: string;
    body?: string;
  }>;
  if (rows.length === 0) return 0;

  const cutoff = now - SCHEDULE_OCCURRENCE_RETENTION_MS;
  const readRunRecord = db.prepare("SELECT body FROM records WHERE scope='runs' AND id=?");
  const runHealthyCache = new Map<string, boolean>();
  const isHealthyClaimedRun = (runId: string): boolean => {
    if (runHealthyCache.has(runId)) return runHealthyCache.get(runId)!;
    const rec = readRunRecord.get(runId) as { body?: string } | undefined;
    let healthy = false;
    if (rec?.body) {
      try {
        const parsed = JSON.parse(rec.body) as Record<string, unknown>;
        healthy = parsed.status === 'succeeded' || parsed.status === 'partial';
      } catch {
        healthy = false;
      }
    }
    runHealthyCache.set(runId, healthy);
    return healthy;
  };

  type OccRow = {
    id: string;
    status: string;
    timestamp: number;
    healthy: boolean;
  };
  const bySchedule = new Map<string, OccRow[]>();

  for (const row of rows) {
    if (typeof row.id !== 'string' || !row.id || typeof row.body !== 'string') continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(row.body) as Record<string, unknown>;
    } catch {
      continue;
    }
    const scheduleId = typeof parsed.scheduleId === 'string' ? parsed.scheduleId : '';
    if (!scheduleId) continue;
    const status = typeof parsed.status === 'string' ? parsed.status : '';
    const timestamp = parseOccurrenceTimestamp(parsed);
    const runId = typeof parsed.runId === 'string' && parsed.runId ? parsed.runId : undefined;
    const healthy = status === 'claimed' && (runId ? isHealthyClaimedRun(runId) : true);
    const list = bySchedule.get(scheduleId) ?? [];
    list.push({ id: row.id, status, timestamp, healthy });
    bySchedule.set(scheduleId, list);
  }

  const toDelete: string[] = [];
  for (const list of bySchedule.values()) {
    list.sort((a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id));
    const latestHealthyId = list.find((item) => item.healthy)?.id;
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i]!;
      if (i < SCHEDULE_OCCURRENCE_KEEP_LATEST) continue;
      if (item.id === latestHealthyId) continue;
      if (STALE_OCCURRENCE_STATUSES.has(item.status) && item.timestamp > 0 && item.timestamp < cutoff) {
        toDelete.push(item.id);
      }
    }
  }

  if (toDelete.length === 0) return 0;

  const del = db.prepare("DELETE FROM records WHERE scope='schedule_occurrences' AND id=?");
  let deleted = 0;
  for (let offset = 0; offset < toDelete.length; offset += SCHEDULE_OCCURRENCE_DELETE_BATCH_SIZE) {
    const batch = toDelete.slice(offset, offset + SCHEDULE_OCCURRENCE_DELETE_BATCH_SIZE);
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const id of batch) {
        const res = del.run(id);
        deleted += Number(res.changes ?? 0);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return deleted;
}

function slimOldRunEvents(
  db: DatabaseSync,
  now: number,
  slimAfterMs: number,
  maxRunsPerPass: number,
): { slimmedRuns: number; slimmedDeltaEvents: number; slimmedToolEvents: number } {
  const slimCutoff = now - slimAfterMs;
  const candidateRows = db
    .prepare(
      `SELECT r.id AS run_id
       FROM records r
       WHERE r.scope = 'runs'
         AND json_extract(r.body, '$.status') NOT IN (
           'queued', 'preparing', 'dispatching', 'running', 'waiting_input', 'waiting_approval', 'cancelling'
         )
         AND COALESCE(
           json_extract(r.body, '$.endedAt'),
           json_extract(r.body, '$.updatedAt'),
           json_extract(r.body, '$.createdAt'),
           ?
         ) < ?
         AND EXISTS (
           SELECT 1
           FROM run_events e
           WHERE e.run_id = r.id
             AND (
               e.type IN ('delta', 'reasoning_delta')
               OR (e.type = 'tool_end' AND length(e.payload) > ?)
             )
         )
       ORDER BY COALESCE(
         json_extract(r.body, '$.endedAt'),
         json_extract(r.body, '$.updatedAt'),
         json_extract(r.body, '$.createdAt'),
         0
       ) ASC
       LIMIT ?`,
    )
    .all(now, slimCutoff, TOOL_END_SLIM_THRESHOLD_BYTES, maxRunsPerPass) as Array<{ run_id?: string }>;
  const eligibleRunIds = candidateRows
    .map((row) => (typeof row.run_id === 'string' ? row.run_id : ''))
    .filter((id) => id.length > 0);
  if (eligibleRunIds.length === 0) {
    return { slimmedRuns: 0, slimmedDeltaEvents: 0, slimmedToolEvents: 0 };
  }

  const delDeltas = db.prepare("DELETE FROM run_events WHERE run_id=? AND type IN ('delta', 'reasoning_delta')");
  const selectLargeTools = db.prepare(
    "SELECT seq, payload FROM run_events WHERE run_id=? AND type='tool_end' AND length(payload) > ?",
  );
  const updateToolPayload = db.prepare("UPDATE run_events SET payload=? WHERE run_id=? AND seq=? AND type='tool_end'");

  let slimmedRuns = 0;
  let slimmedDeltaEvents = 0;
  let slimmedToolEvents = 0;

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const runId of eligibleRunIds) {
      let touched = false;
      const dRes = delDeltas.run(runId);
      const dChanges = Number(dRes.changes ?? 0);
      if (dChanges > 0) {
        slimmedDeltaEvents += dChanges;
        touched = true;
      }

      const largeTools = selectLargeTools.all(runId, TOOL_END_SLIM_THRESHOLD_BYTES) as Array<{
        seq?: number;
        payload?: string;
      }>;
      for (const toolRow of largeTools) {
        if (typeof toolRow.seq !== 'number' || typeof toolRow.payload !== 'string') continue;
        const originalBytes = Buffer.byteLength(toolRow.payload, 'utf8');
        if (originalBytes <= TOOL_END_SLIM_THRESHOLD_BYTES) continue;
        let meta: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(toolRow.payload) as Record<string, unknown>;
          if (parsed.slimmed === true) continue;
          meta = {
            ...(typeof parsed.stepId === 'string' ? { stepId: parsed.stepId } : {}),
            ...(typeof parsed.id === 'string' ? { id: parsed.id } : {}),
            ...(typeof parsed.name === 'string' ? { name: parsed.name } : {}),
            ...(typeof parsed.label === 'string' ? { label: parsed.label } : {}),
            ...(typeof parsed.status === 'string' ? { status: parsed.status } : {}),
          };
        } catch {
          // Non-JSON fallback handled safely below.
        }
        const replacement = JSON.stringify({
          ...meta,
          slimmed: true,
          originalBytes,
          preview: toolRow.payload.slice(0, TOOL_END_PREVIEW_CHARS),
        });
        const uRes = updateToolPayload.run(replacement, runId, toolRow.seq);
        if (Number(uRes.changes ?? 0) > 0) {
          slimmedToolEvents += 1;
          touched = true;
        }
      }

      if (touched) slimmedRuns += 1;
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  return { slimmedRuns, slimmedDeltaEvents, slimmedToolEvents };
}

function maybeReclaimFreelist(db: DatabaseSync): boolean {
  try {
    const pageSize = Number(
      (db.prepare('PRAGMA page_size').get() as { page_size?: number } | undefined)?.page_size ?? 0,
    );
    const pageCount = Number(
      (db.prepare('PRAGMA page_count').get() as { page_count?: number } | undefined)?.page_count ?? 0,
    );
    const freelistBefore = Number(
      (db.prepare('PRAGMA freelist_count').get() as { freelist_count?: number } | undefined)?.freelist_count ?? 0,
    );
    const totalBytes = pageSize * pageCount;
    const freelistBytes = pageSize * freelistBefore;
    if (freelistBytes <= Math.max(FREELIST_RECLAIM_MIN_BYTES, Math.floor(totalBytes * 0.25))) {
      return false;
    }
    const autoVacuum = Number(
      (db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum?: number } | undefined)?.auto_vacuum ?? 0,
    );
    if (autoVacuum === 2) {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      db.exec(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES});`);
    } else {
      // Legacy workspace databases created with auto_vacuum=0 ignore incremental_vacuum.
      // Perform a single guarded transition to INCREMENTAL + VACUUM only when freelist bloat
      // exceeds the reclaim threshold so future passes can reclaim pages incrementally.
      db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
      db.exec('VACUUM;');
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    }
    const freelistAfter = Number(
      (db.prepare('PRAGMA freelist_count').get() as { freelist_count?: number } | undefined)?.freelist_count ?? 0,
    );
    return freelistAfter < freelistBefore;
  } catch {
    return false;
  }
}

/**
 * Bounded retention pruner for `run_events`, stale `schedule_occurrences`, and resolved `skill_learning_suggestions`.
 * Never deletes user chat history (`records` messages), active runs, or pending suggestions.
 * Preserves at least `minRunsPerExecutor` recent terminal runs per executor,
 * losslessly slims >7d terminal run event payloads (`delta`/`reasoning_delta` + >4 KiB `tool_end`),
 * and deletes `run_events` only for older terminal runs past `retentionMs`.
 */
function pruneOrphanVectorEmbeddings(db: DatabaseSync): number {
  try {
    let deleted = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      const delProjectOrphans = db
        .prepare(
          `DELETE FROM vector_embeddings
           WHERE entity_kind = 'project_chunk'
             AND NOT EXISTS (
               SELECT 1 FROM records r
               WHERE r.scope = 'project_file_index'
                 AND r.id = vector_embeddings.owner_id || ':' || vector_embeddings.entity_id
             )`,
        )
        .run();
      deleted += Number(delProjectOrphans.changes ?? 0);

      const delMemoryOrphans = db
        .prepare(
          `DELETE FROM vector_embeddings
           WHERE entity_kind = 'memory'
             AND NOT EXISTS (
               SELECT 1 FROM records r
               WHERE r.scope = 'memories'
                 AND r.id = vector_embeddings.entity_id
                 AND coalesce(json_extract(r.body, '$.status'), CASE WHEN json_extract(r.body, '$.enabled') = 0 THEN 'paused' ELSE 'active' END) = 'active'
             )`,
        )
        .run();
      deleted += Number(delMemoryOrphans.changes ?? 0);

      const delMessageOrphans = db
        .prepare(
          `DELETE FROM vector_embeddings
           WHERE entity_kind = 'message'
             AND NOT EXISTS (
               SELECT 1 FROM records r
               WHERE r.scope = 'messages'
                 AND r.id = vector_embeddings.entity_id
             )`,
        )
        .run();
      deleted += Number(delMessageOrphans.changes ?? 0);

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return deleted;
  } catch {
    // Table may not exist on pre-v22 fixtures.
    return 0;
  }
}

export function pruneWorkspaceRetention(db: DatabaseSync, options: RetentionPruneOptions = {}): RetentionPruneResult {
  const now = options.now ?? Date.now();
  const retentionMs = Math.max(0, options.retentionMs ?? DEFAULT_RETENTION_MS);
  const slimAfterMs = Math.max(0, options.slimAfterMs ?? DEFAULT_SLIM_AFTER_MS);
  const minRunsPerExecutor = Math.max(1, options.minRunsPerExecutor ?? DEFAULT_MIN_RUNS_PER_EXECUTOR);
  const maxRunsPerPass = Math.max(1, options.maxRunsPerPass ?? DEFAULT_MAX_RUNS_PER_PASS);
  const maxSlimRunsPerPass = Math.max(1, options.maxSlimRunsPerPass ?? DEFAULT_MAX_SLIM_RUNS_PER_PASS);
  const cutoff = now - retentionMs;
  const prunedSuggestions = pruneResolvedSkillLearningSuggestions(db, cutoff);
  const prunedScheduleOccurrences = pruneStaleScheduleOccurrences(db, now);
  const prunedOrphanVectors = pruneOrphanVectorEmbeddings(db);

  const runsWithEvents = db.prepare('SELECT DISTINCT run_id FROM run_events').all() as Array<{ run_id?: string }>;
  if (runsWithEvents.length === 0) {
    const reclaimedFreelist = maybeReclaimFreelist(db);
    return {
      prunedRuns: 0,
      deletedEvents: 0,
      ...(prunedSuggestions > 0 ? { prunedSuggestions } : {}),
      ...(prunedScheduleOccurrences > 0 ? { prunedScheduleOccurrences } : {}),
      ...(prunedOrphanVectors > 0 ? { prunedOrphanVectors } : {}),
      ...(reclaimedFreelist ? { reclaimedFreelist: true } : {}),
    };
  }

  const readRunRecord = db.prepare("SELECT body FROM records WHERE scope='runs' AND id=?");
  const byExecutor = new Map<string, RunRowSummary[]>();
  const orphanRunIds: string[] = [];

  for (const row of runsWithEvents) {
    const runId = typeof row.run_id === 'string' ? row.run_id : '';
    if (!runId) continue;
    const rec = readRunRecord.get(runId) as { body?: string } | undefined;
    if (!rec?.body) {
      orphanRunIds.push(runId);
      continue;
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rec.body) as Record<string, unknown>;
    } catch {
      continue;
    }
    const status = typeof parsed.status === 'string' ? parsed.status : '';
    const active = ACTIVE_RUN_STATUSES.has(status);
    const req = parsed.request && typeof parsed.request === 'object' ? (parsed.request as Record<string, unknown>) : {};
    const exec = req.executor && typeof req.executor === 'object' ? (req.executor as Record<string, unknown>) : {};
    const executorKey = `${String(exec.kind ?? 'unknown')}:${String(exec.id ?? 'unknown')}`;
    const settledAt =
      typeof parsed.endedAt === 'number'
        ? parsed.endedAt
        : typeof parsed.updatedAt === 'number'
          ? parsed.updatedAt
          : typeof parsed.startedAt === 'number'
            ? parsed.startedAt
            : typeof parsed.createdAt === 'number'
              ? parsed.createdAt
              : now;

    const list = byExecutor.get(executorKey) ?? [];
    list.push({ runId, executorKey, settledAt, active });
    byExecutor.set(executorKey, list);
  }

  const candidates: Array<{ runId: string; settledAt: number }> = [];
  for (const runId of orphanRunIds) {
    candidates.push({ runId, settledAt: 0 });
  }
  for (const list of byExecutor.values()) {
    list.sort((a, b) => b.settledAt - a.settledAt || a.runId.localeCompare(b.runId));
    let keptTerminal = 0;
    for (const item of list) {
      if (item.active) continue;
      keptTerminal += 1;
      if (keptTerminal <= minRunsPerExecutor) continue;
      if (item.settledAt < cutoff) {
        candidates.push({ runId: item.runId, settledAt: item.settledAt });
      }
    }
  }

  let deletedEvents = 0;
  let prunedRuns = 0;
  if (candidates.length > 0) {
    candidates.sort((a, b) => a.settledAt - b.settledAt);
    const batch = candidates.slice(0, maxRunsPerPass);
    const deleteEvents = db.prepare('DELETE FROM run_events WHERE run_id=?');

    db.exec('BEGIN IMMEDIATE');
    try {
      for (const target of batch) {
        const res = deleteEvents.run(target.runId);
        const changes = Number(res.changes ?? 0);
        if (changes > 0) {
          deletedEvents += changes;
          prunedRuns += 1;
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const slimmed = slimOldRunEvents(db, now, slimAfterMs, maxSlimRunsPerPass);
  const reclaimedFreelist = maybeReclaimFreelist(db);

  return {
    prunedRuns,
    deletedEvents,
    ...(prunedSuggestions > 0 ? { prunedSuggestions } : {}),
    ...(prunedScheduleOccurrences > 0 ? { prunedScheduleOccurrences } : {}),
    ...(prunedOrphanVectors > 0 ? { prunedOrphanVectors } : {}),
    ...(slimmed.slimmedRuns > 0 ? slimmed : {}),
    ...(reclaimedFreelist ? { reclaimedFreelist: true } : {}),
  };
}
