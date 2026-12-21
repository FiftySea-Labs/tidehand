import { randomUUID } from 'node:crypto';
import { HostError, type Item, type Run, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import {
  queryActiveRuns,
  queryLatestScheduleOccurrenceTs,
  queryMaxSessionMessageSeq,
  queryScheduleOccurrencesByStatusSince,
} from '../storage/indexed-queries';
import { formatNominalLocal, nextPoint, type TimePoint, type Timing } from './calendar';
import type { ScheduleOccurrence } from './occurrence-history';

export type ScheduleEndedReason = 'end_time_reached' | 'completed_by_agent';

export interface ScheduleLifecycleRuleLike extends Item {
  version: number;
  name: string;
  mode: 'bot' | 'flow';
  targetId: string;
  sessionId?: string;
  frequency: string;
  enabled: boolean;
  deleted?: boolean;
  nextAt?: number;
  point?: { at: number; scheduledForUtc?: number; nominalLocal: string };
  endAt?: number;
  endedAt?: number;
  endedReason?: ScheduleEndedReason;
  endNoticePostedAt?: number;
  autoPausedAt?: number;
}

export const EXPIRED_SCHEDULE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const CLEANUP_MAX_RULES_PER_PASS = 50;
const CLEANUP_MAX_ORPHAN_OCCURRENCES = 200;
const ACTIVE_RUN_STATUSES = new Set([
  'queued',
  'preparing',
  'dispatching',
  'running',
  'waiting_input',
  'waiting_approval',
  'cancelling',
]);

/**
 * Validates `endAt` on schedule creation/update and enforces the human-vs-agent ratchet:
 * - Past `endAt` is rejected with `SCHEDULE_END_TIME_PAST`.
 * - `once` schedules silently ignore `endAt`.
 * - Agent callers may set `endAt` or shorten an existing `endAt`, but may NOT extend/remove
 *   `endAt`, convert a rule with `endAt` to `once`, or re-enable an ended rule.
 */
export function resolveValidatedScheduleEndAt(params: {
  rawEndAt: unknown;
  frequency: string;
  previous?: Pick<ScheduleLifecycleRuleLike, 'endAt' | 'endedAt' | 'endedReason' | 'frequency'>;
  isAgentCaller: boolean;
  nowMs: number;
}): number | undefined {
  const { rawEndAt, frequency, previous, isAgentCaller, nowMs } = params;

  if (isAgentCaller && previous?.endedAt !== undefined) {
    throw new HostError('SCHEDULE_ENDED_READONLY', {
      reason: 'Only human UI actions may re-enable or extend an ended schedule.',
    });
  }

  if (frequency === 'once') {
    if (isAgentCaller && previous?.endAt !== undefined) {
      throw new HostError('FORBIDDEN', {
        field: 'frequency',
        reason: 'Agents cannot convert a schedule with endAt into frequency="once".',
      });
    }
    return undefined;
  }

  // Explicitly cleared (`null`)
  if (rawEndAt === null) {
    if (isAgentCaller && previous?.endAt !== undefined) {
      throw new HostError('FORBIDDEN', {
        field: 'endAt',
        reason: 'Agents cannot remove endAt from an existing schedule.',
      });
    }
    return undefined;
  }

  // Omitted -> preserve previous endAt
  if (rawEndAt === undefined) {
    return previous?.endAt;
  }

  if (typeof rawEndAt !== 'number' || !Number.isFinite(rawEndAt) || rawEndAt <= 0) {
    throw new HostError('INVALID_INPUT', { field: 'endAt' });
  }
  const normalized = Math.floor(rawEndAt);
  if (normalized <= nowMs) {
    throw new HostError('SCHEDULE_END_TIME_PAST', { endAt: normalized, nowMs });
  }

  if (isAgentCaller && previous?.endAt !== undefined && normalized > previous.endAt) {
    throw new HostError('FORBIDDEN', {
      field: 'endAt',
      reason: 'Agents may only shorten endAt, not extend it.',
    });
  }

  return normalized;
}

export function hasScheduleReachedEnd(
  rule: Pick<ScheduleLifecycleRuleLike, 'endAt' | 'endedAt' | 'frequency'> | undefined,
  nowMs: number,
): boolean {
  if (!rule) return false;
  if (typeof rule.endedAt === 'number') return true;
  if (rule.frequency === 'once') return false;
  return typeof rule.endAt === 'number' && nowMs >= rule.endAt;
}

export function deactivateExpiredScheduleRule<T extends ScheduleLifecycleRuleLike>(
  store: Store,
  invalidateSchedule: (id: string) => void,
  rule: T,
  timestamp: number,
): T {
  const nextRule: T = {
    ...rule,
    enabled: false,
    point: undefined,
    nextAt: undefined,
    endedAt: timestamp,
    endedReason: 'end_time_reached',
    version: rule.version + 1,
  };
  let saved!: T;
  store.transaction(() => {
    const posted = postScheduleEndNoticeIfNeeded(store, nextRule, timestamp);
    saved = store.put<T>(STORE_TABLES.schedules, {
      ...nextRule,
      ...(posted ? { endNoticePostedAt: timestamp } : {}),
    });
  });
  invalidateSchedule(saved.id);
  return saved;
}

const OFFLINE_TOLERANCE_MS = 90_000;
const OFFLINE_ONE_DAY_MS = 86_400_000;
export const STARTUP_MISFIRE_GRACE_MS = 5 * 60_000;

export function collapseOfflineMissedSlots(
  rule: Timing,
  firstPoint: TimePoint,
  timestamp: number,
  cold: boolean,
): { missedCount: number; lastMissedPoint: TimePoint; nextValidPoint: TimePoint | undefined } {
  const coldGraceWindow = Math.max(OFFLINE_TOLERANCE_MS, STARTUP_MISFIRE_GRACE_MS);
  const missBefore = cold ? timestamp - coldGraceWindow : timestamp - OFFLINE_TOLERANCE_MS;
  if (rule.frequency === 'interval') {
    const fixedStepMs = (rule.intervalMinutes ?? 60) * 60_000;
    if (missBefore > firstPoint.at) {
      const steps = Math.max(0, Math.floor((missBefore - 1 - firstPoint.at) / fixedStepMs));
      const missedCount = steps + 1;
      const lastMissedAt = firstPoint.at + steps * fixedStepMs;
      const lastMissedPoint: TimePoint =
        steps === 0
          ? firstPoint
          : {
              at: lastMissedAt,
              scheduledForUtc: lastMissedAt,
              nominalLocal: formatNominalLocal(lastMissedAt, rule.timeZone),
            };
      return { missedCount, lastMissedPoint, nextValidPoint: nextPoint(rule, lastMissedAt) };
    }
    return { missedCount: 1, lastMissedPoint: firstPoint, nextValidPoint: nextPoint(rule, firstPoint.at) };
  }
  let missedCount = 1;
  let lastMissedPoint = firstPoint;
  let cursor = nextPoint(rule, firstPoint.at);
  const MAX_COUNT_STEPS = 512;
  let walked = 0;
  while (cursor && cursor.at < missBefore && walked < MAX_COUNT_STEPS) {
    if (cursor.scheduledForUtc !== undefined) {
      lastMissedPoint = cursor;
      missedCount += 1;
    }
    walked += 1;
    cursor = nextPoint(rule, cursor.at);
  }
  if (cursor && cursor.at < missBefore) {
    const lookbackMs =
      rule.frequency === 'hourly'
        ? 3 * 60 * 60_000
        : rule.frequency === 'daily'
          ? 3 * OFFLINE_ONE_DAY_MS
          : rule.frequency === 'weekdays'
            ? 5 * OFFLINE_ONE_DAY_MS
            : rule.frequency === 'weekly'
              ? 10 * OFFLINE_ONE_DAY_MS
              : rule.frequency === 'monthly'
                ? 35 * OFFLINE_ONE_DAY_MS
                : 3 * OFFLINE_ONE_DAY_MS;
    let tailCursor = nextPoint(rule, Math.max(lastMissedPoint.at, missBefore - lookbackMs));
    let tailLastMissed = lastMissedPoint;
    let tailWalked = 0;
    while (tailCursor && tailCursor.at < missBefore && tailWalked < MAX_COUNT_STEPS) {
      if (tailCursor.scheduledForUtc !== undefined) tailLastMissed = tailCursor;
      tailWalked += 1;
      tailCursor = nextPoint(rule, tailCursor.at);
    }
    const nextValidPoint = tailCursor && tailCursor.at >= missBefore ? tailCursor : nextPoint(rule, missBefore - 1);
    return { missedCount, lastMissedPoint: tailLastMissed, nextValidPoint };
  }
  return { missedCount, lastMissedPoint, nextValidPoint: cursor };
}

/**
 * Posts an idempotent zero-LLM closure notice to the schedule's bound BOT session when
 * a temporary schedule reaches `endAt` or is completed via `schedule_complete`.
 */
export function postScheduleEndNoticeIfNeeded(
  store: Store,
  rule: ScheduleLifecycleRuleLike,
  nowMs: number,
  summary?: string,
): boolean {
  if (rule.endNoticePostedAt !== undefined) return false;
  if (rule.mode !== 'bot' || !rule.sessionId) return false;
  const session = store.get<Item & { botId?: string; archived?: boolean; deleted?: boolean; seq?: number }>(
    STORE_TABLES.bot_sessions,
    rule.sessionId,
  );
  if (!session || session.botId !== rule.targetId || session.archived || session.deleted) return false;

  const nextSeq = queryMaxSessionMessageSeq(store, rule.targetId, rule.sessionId) + 1;

  const text =
    summary?.trim() ||
    (rule.endedReason === 'completed_by_agent'
      ? `Scheduled task "${rule.name}" was marked complete and stopped.`
      : `Scheduled task "${rule.name}" reached its end time and has been automatically deactivated.`);

  store.put(STORE_TABLES.messages, {
    id: randomUUID(),
    botId: rule.targetId,
    sessionId: rule.sessionId,
    seq: nextSeq,
    role: 'assistant',
    text,
    createdAt: nowMs,
    trigger: {
      kind: 'schedule',
      label: rule.name,
      sourceId: rule.id,
      scheduledAt: rule.endAt ?? nowMs,
    },
  });
  return true;
}

/**
 * Collects recent 24h `missed`/`blocked` schedule occurrences whose schedule has NOT
 * subsequently recovered via a strictly newer healthy occurrence or successful `schedule_trial`.
 */
export function collectUnrecoveredBadScheduleOccurrences(
  store: Store,
  cutoffMs: number,
): Map<string, ScheduleOccurrence> {
  // Query only recent occurrences since `cutoffMs` using `idx_records_schedule_occurrences_status_ts`
  // instead of scanning the full `schedule_occurrences` table.
  const recentOccurrences = queryScheduleOccurrencesByStatusSince<ScheduleOccurrence>(
    store,
    ['missed', 'blocked', 'claimed', 'skipped'],
    cutoffMs,
  );
  const latestBad = new Map<string, ScheduleOccurrence>();
  const latestHealthyTs = new Map<string, number>();
  const runStatusCache = new Map<string, string>();

  const getRunStatus = (runId: string): string => {
    const cached = runStatusCache.get(runId);
    if (cached !== undefined) return cached;
    const run = store.get<Run>(STORE_TABLES.runs, runId);
    const status = run?.status ?? '';
    runStatusCache.set(runId, status);
    return status;
  };

  for (const occ of recentOccurrences) {
    const ts = occ.actualStartedAt ?? occ.scheduledForUtc ?? 0;
    if (ts <= 0) continue;

    // Healthy recovery signals: claimed run succeeded/partial (including manual schedule_trial!),
    // or clean pre-run guard skip (`PRE_GUARD_NO_CHANGE`), excluding contention skips.
    const isHealthyClaimed =
      occ.status === 'claimed' &&
      typeof occ.runId === 'string' &&
      (getRunStatus(occ.runId) === 'succeeded' || getRunStatus(occ.runId) === 'partial');
    const isHealthyGuardSkip = occ.status === 'skipped' && occ.reason === 'PRE_GUARD_NO_CHANGE';

    if (isHealthyClaimed || isHealthyGuardSkip) {
      const prevHealthy = latestHealthyTs.get(occ.scheduleId) ?? 0;
      if (ts > prevHealthy) latestHealthyTs.set(occ.scheduleId, ts);
      continue;
    }

    if (occ.trigger === 'schedule_trial') continue;
    if (occ.status !== 'missed' && occ.status !== 'blocked') continue;
    if ((occ.scheduledForUtc ?? ts) < cutoffMs) continue;

    const prev = latestBad.get(occ.scheduleId);
    const prevTs = prev ? (prev.scheduledForUtc ?? prev.actualStartedAt ?? 0) : 0;
    if (!prev || ts > prevTs) {
      latestBad.set(occ.scheduleId, occ);
    }
  }

  for (const [scheduleId, bad] of [...latestBad.entries()]) {
    const badTs = bad.scheduledForUtc ?? bad.actualStartedAt ?? 0;
    const healthyTs = latestHealthyTs.get(scheduleId) ?? 0;
    if (healthyTs > badTs) {
      latestBad.delete(scheduleId);
    }
  }

  return latestBad;
}

export interface ExpiredScheduleCleanupResult {
  deletedSchedules: number;
  deletedOrphanOccurrences: number;
  deletedOrphanDigests: number;
}

/**
 * Bounded 7-day cleanup for ended recurring schedules and completed `once` schedules.
 * - Never deletes bound conversations or messages.
 * - Skips rules with active runs, in-flight `check_script`s, or unrecovered 24h failure alerts.
 * - Sweeps orphan `schedule_occurrences` and `schedule_digests` even when no new rules qualify.
 */
export function cleanupExpiredSchedules(
  store: Store,
  options: {
    nowMs: number;
    retentionMs?: number;
    inFlightCheckScripts?: ReadonlySet<string>;
    maxRulesPerPass?: number;
  },
): ExpiredScheduleCleanupResult {
  const { nowMs } = options;
  const retentionMs = options.retentionMs ?? EXPIRED_SCHEDULE_RETENTION_MS;
  const maxRules = options.maxRulesPerPass ?? CLEANUP_MAX_RULES_PER_PASS;
  const cutoff = nowMs - retentionMs;

  const activeRunScheduleIds = new Set<string>();
  for (const run of queryActiveRuns(store)) {
    const sid = run.request.origin?.scheduleId;
    if (typeof sid === 'string' && ACTIVE_RUN_STATUSES.has(run.status)) {
      activeRunScheduleIds.add(sid);
    }
  }
  const unrecoveredAlerts = collectUnrecoveredBadScheduleOccurrences(store, nowMs - 24 * 60 * 60_000);

  const rules = store.list<ScheduleLifecycleRuleLike>(STORE_TABLES.schedules);
  const toDeleteRuleIds: string[] = [];

  for (const rule of rules) {
    if (rule.deleted || rule.enabled) continue;
    if (activeRunScheduleIds.has(rule.id)) continue;
    if (options.inFlightCheckScripts?.has(rule.id)) continue;
    if (unrecoveredAlerts.has(rule.id)) continue;

    let completedAt: number | undefined;
    if (typeof rule.endedAt === 'number') {
      completedAt = rule.endedAt;
    } else if (rule.frequency === 'once' && rule.nextAt === undefined && rule.point === undefined) {
      // Completed one-shot schedule: O(log N) lookup via idx_records_schedule_occurrences_sched_ts.
      const lastOcc = queryLatestScheduleOccurrenceTs(store, rule.id);
      if (lastOcc > 0) completedAt = lastOcc;
    }

    if (completedAt !== undefined && completedAt <= cutoff) {
      toDeleteRuleIds.push(rule.id);
      if (toDeleteRuleIds.length >= maxRules) break;
    }
  }

  let deletedSchedules = 0;
  if (toDeleteRuleIds.length > 0) {
    store.transaction(() => {
      for (const id of toDeleteRuleIds) {
        const latest = store.get<ScheduleLifecycleRuleLike>(STORE_TABLES.schedules, id);
        if (!latest || latest.enabled || latest.deleted) continue;
        store.put<ScheduleLifecycleRuleLike>(STORE_TABLES.schedules, {
          ...latest,
          deleted: true,
          enabled: false,
          point: undefined,
          nextAt: undefined,
          version: latest.version + 1,
        });
        deletedSchedules += 1;
      }
    });
  }

  // Sweep orphan schedule_occurrences & schedule_digests belonging to hard-deleted or soft-deleted rules >7d.
  const activeRuleIds = new Set(
    store
      .list<ScheduleLifecycleRuleLike>(STORE_TABLES.schedules)
      .filter((r) => !r.deleted)
      .map((r) => r.id),
  );
  const orphanOccIds: string[] = [];
  for (const occ of store.list<ScheduleOccurrence>(STORE_TABLES.schedule_occurrences)) {
    if (activeRuleIds.has(occ.scheduleId)) continue;
    const ts = occ.actualStartedAt ?? occ.scheduledForUtc ?? 0;
    if (ts > 0 && ts <= cutoff) {
      orphanOccIds.push(occ.id);
      if (orphanOccIds.length >= CLEANUP_MAX_ORPHAN_OCCURRENCES) break;
    }
  }

  let deletedOrphanOccurrences = 0;
  if (orphanOccIds.length > 0) {
    store.transaction(() => {
      for (const id of orphanOccIds) {
        store.remove(STORE_TABLES.schedule_occurrences, id);
        deletedOrphanOccurrences += 1;
      }
    });
  }

  const orphanDigestIds: string[] = [];
  for (const digestRow of store.list<Item & { scheduleId?: string; updatedAt?: number }>(
    STORE_TABLES.schedule_digests,
  )) {
    const sid = typeof digestRow.scheduleId === 'string' ? digestRow.scheduleId : digestRow.id;
    if (activeRuleIds.has(sid)) continue;
    const ts = typeof digestRow.updatedAt === 'number' ? digestRow.updatedAt : 0;
    if (ts === 0 || ts <= cutoff) {
      orphanDigestIds.push(digestRow.id);
      if (orphanDigestIds.length >= CLEANUP_MAX_ORPHAN_OCCURRENCES) break;
    }
  }
  let deletedOrphanDigests = 0;
  if (orphanDigestIds.length > 0) {
    store.transaction(() => {
      for (const id of orphanDigestIds) {
        store.remove(STORE_TABLES.schedule_digests, id);
        deletedOrphanDigests += 1;
      }
    });
  }

  return { deletedSchedules, deletedOrphanOccurrences, deletedOrphanDigests };
}
