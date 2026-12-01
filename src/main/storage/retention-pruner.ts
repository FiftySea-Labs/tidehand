import type { DatabaseSync } from 'node:sqlite';

export interface RetentionPruneOptions {
  now?: number;
  retentionMs?: number;
  minRunsPerExecutor?: number;
  maxRunsPerPass?: number;
}

export interface RetentionPruneResult {
  prunedRuns: number;
  deletedEvents: number;
}

const DEFAULT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MIN_RUNS_PER_EXECUTOR = 50;
const DEFAULT_MAX_RUNS_PER_PASS = 200;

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

/**
 * Bounded retention pruner for `run_events`.
 * Never deletes user chat history (`records` messages) or active runs.
 * Preserves at least `minRunsPerExecutor` recent terminal runs per executor
 * and deletes `run_events` only for older terminal runs past `retentionMs`.
 */
export function pruneWorkspaceRetention(
  db: DatabaseSync,
  options: RetentionPruneOptions = {},
): RetentionPruneResult {
  const now = options.now ?? Date.now();
  const retentionMs = Math.max(0, options.retentionMs ?? DEFAULT_RETENTION_MS);
  const minRunsPerExecutor = Math.max(1, options.minRunsPerExecutor ?? DEFAULT_MIN_RUNS_PER_EXECUTOR);
  const maxRunsPerPass = Math.max(1, options.maxRunsPerPass ?? DEFAULT_MAX_RUNS_PER_PASS);
  const cutoff = now - retentionMs;

  const runsWithEvents = db.prepare(
    'SELECT DISTINCT run_id FROM run_events',
  ).all() as Array<{ run_id?: string }>;
  if (runsWithEvents.length === 0) {
    return { prunedRuns: 0, deletedEvents: 0 };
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
    const req = (parsed.request && typeof parsed.request === 'object')
      ? parsed.request as Record<string, unknown>
      : {};
    const exec = (req.executor && typeof req.executor === 'object')
      ? req.executor as Record<string, unknown>
      : {};
    const executorKey = `${String(exec.kind ?? 'unknown')}:${String(exec.id ?? 'unknown')}`;
    const settledAt = typeof parsed.endedAt === 'number'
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

  if (candidates.length === 0) {
    return { prunedRuns: 0, deletedEvents: 0 };
  }

  candidates.sort((a, b) => a.settledAt - b.settledAt);
  const batch = candidates.slice(0, maxRunsPerPass);
  const deleteEvents = db.prepare('DELETE FROM run_events WHERE run_id=?');
  let deletedEvents = 0;
  let prunedRuns = 0;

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

  return { prunedRuns, deletedEvents };
}
