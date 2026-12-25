import { randomUUID } from 'node:crypto';
import { HostError, type Item, type Run, type Store } from '../../shared/host';
import {
  SCHEDULE_MAX_RUNS_MAX,
  SCHEDULE_MAX_RUNS_MIN,
  type ScheduleArchivedReason,
  type ScheduleEndedReason,
  type ScheduleLifecycleFields,
  type ScheduleTerminalIssue,
} from '../../shared/schedule-lifecycle';
import { STORE_TABLES } from '../../shared/store-tables';
import {
  hasActiveScheduleRun,
  queryActiveRuns,
  queryMaxSessionMessageSeq,
  queryPendingAttentionRecords,
  queryScheduleOccurrencesByStatusSince,
} from '../storage/indexed-queries';
import { formatNominalLocal, nextPoint, type TimePoint, type Timing } from './calendar';
import type { ScheduleOccurrence } from './occurrence-history';

export type { ScheduleArchivedReason, ScheduleEndedReason, ScheduleTerminalIssue };
export { SCHEDULE_MAX_RUNS_MAX, SCHEDULE_MAX_RUNS_MIN };

export interface ScheduleLifecycleRuleLike extends Item, ScheduleLifecycleFields {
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
  autoPausedAt?: number;
  autoPausedReason?: string;
}

export const EXPIRED_SCHEDULE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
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
 *   `endAt`, convert a rule with `endAt` to `once`, or mutate/re-enable an ended/archived rule.
 */
export function resolveValidatedScheduleEndAt(params: {
  rawEndAt: unknown;
  frequency: string;
  previous?: Pick<ScheduleLifecycleRuleLike, 'endAt' | 'endedAt' | 'endedReason' | 'archived' | 'frequency'>;
  isAgentCaller: boolean;
  nowMs: number;
}): number | undefined {
  const { rawEndAt, frequency, previous, isAgentCaller, nowMs } = params;

  if (isAgentCaller && (previous?.endedAt !== undefined || previous?.archived === true)) {
    throw new HostError('SCHEDULE_ENDED_READONLY', {
      reason: 'Only human UI actions may re-enable or unarchive an ended schedule.',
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

/**
 * Validates optional `maxRuns` (1..1000) for recurring schedules with the same human-vs-agent ratchet:
 * - `once` schedules silently ignore `maxRuns`.
 * - Agents may set `maxRuns` or lower an existing `maxRuns`, but cannot increase or remove it.
 */
export function resolveValidatedScheduleMaxRuns(params: {
  rawMaxRuns: unknown;
  frequency: string;
  previous?: Pick<ScheduleLifecycleRuleLike, 'maxRuns' | 'endedAt' | 'archived' | 'frequency'>;
  isAgentCaller: boolean;
}): number | undefined {
  const { rawMaxRuns, frequency, previous, isAgentCaller } = params;

  if (isAgentCaller && (previous?.endedAt !== undefined || previous?.archived === true)) {
    throw new HostError('SCHEDULE_ENDED_READONLY', {
      reason: 'Only human UI actions may re-enable or unarchive an ended schedule.',
    });
  }

  if (frequency === 'once') {
    if (isAgentCaller && previous?.maxRuns !== undefined) {
      throw new HostError('FORBIDDEN', {
        field: 'frequency',
        reason: 'Agents cannot convert a schedule with maxRuns into frequency="once".',
      });
    }
    return undefined;
  }

  if (rawMaxRuns === null) {
    if (isAgentCaller && previous?.maxRuns !== undefined) {
      throw new HostError('FORBIDDEN', {
        field: 'maxRuns',
        reason: 'Agents cannot remove maxRuns from an existing schedule.',
      });
    }
    return undefined;
  }

  if (rawMaxRuns === undefined) {
    return previous?.maxRuns;
  }

  if (
    typeof rawMaxRuns !== 'number' ||
    !Number.isInteger(rawMaxRuns) ||
    rawMaxRuns < SCHEDULE_MAX_RUNS_MIN ||
    rawMaxRuns > SCHEDULE_MAX_RUNS_MAX
  ) {
    throw new HostError('INVALID_INPUT', { field: 'maxRuns' });
  }

  if (isAgentCaller && previous?.maxRuns !== undefined && rawMaxRuns > previous.maxRuns) {
    throw new HostError('FORBIDDEN', {
      field: 'maxRuns',
      reason: 'Agents may only lower maxRuns, not increase it.',
    });
  }

  return rawMaxRuns;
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

export function hasScheduleReachedMaxRuns(
  rule: Pick<ScheduleLifecycleRuleLike, 'maxRuns' | 'completedRuns' | 'frequency'> | undefined,
): boolean {
  if (!rule || rule.frequency === 'once') return false;
  return typeof rule.maxRuns === 'number' && rule.maxRuns > 0 && (rule.completedRuns ?? 0) >= rule.maxRuns;
}

/**
 * Checks whether any pending/waiting attention request (approval, ask_user, handoff)
 * belongs to an active run of this schedule rule.
 */
export function hasPendingScheduleAttention(store: Store, scheduleId: string, exemptRunId?: string): boolean {
  const pending = queryPendingAttentionRecords<Item & { runId?: string; status: string; createdAt: number }>(store);
  for (const att of pending) {
    if (typeof att.runId !== 'string' || !att.runId || att.runId === exemptRunId) continue;
    const run = store.get<Run>(STORE_TABLES.runs, att.runId);
    if (run?.request.origin?.scheduleId === scheduleId) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether any active run exists for `scheduleId`, optionally excluding `exemptRunId`
 * (the run currently settling inside `onRunSettled`).
 */
export function hasOtherActiveScheduleRun(store: Store, scheduleId: string, exemptRunId?: string): boolean {
  if (!exemptRunId) {
    return hasActiveScheduleRun(store, scheduleId);
  }
  for (const run of queryActiveRuns(store)) {
    if (run.id === exemptRunId) continue;
    if (run.request.origin?.scheduleId === scheduleId && ACTIVE_RUN_STATUSES.has(run.status)) {
      return true;
    }
  }
  return false;
}

/**
 * Unified auto-archive readiness gate:
 * Ensures all triggers on the rule are exhausted, zero in-flight runs / check scripts /
 * pending attention requests remain, and no unresolved terminal issue exists.
 */
export function canAutoArchiveScheduleRule(
  store: Store,
  rule: ScheduleLifecycleRuleLike,
  nowMs: number,
  options?: {
    inFlightCheckScripts?: ReadonlySet<string>;
    exemptRunId?: string;
    ignoreTerminalIssue?: boolean;
  },
): boolean {
  if (rule.deleted || rule.archived) return false;
  if (!options?.ignoreTerminalIssue && rule.terminalIssue) return false;
  if (options?.inFlightCheckScripts?.has(rule.id)) return false;
  if (hasOtherActiveScheduleRun(store, rule.id, options?.exemptRunId)) return false;
  if (hasPendingScheduleAttention(store, rule.id, options?.exemptRunId)) return false;

  const exhausted =
    rule.frequency === 'once'
      ? rule.point === undefined && rule.nextAt === undefined
      : hasScheduleReachedEnd(rule, nowMs) ||
        hasScheduleReachedMaxRuns(rule) ||
        (rule.endingPendingDrain === true && rule.point === undefined && rule.nextAt === undefined);

  return exhausted;
}

/**
 * Atomically transitions an exhausted schedule into `archived: true` once all in-flight runs
 * and pending approvals have drained. If an active run/check_script/attention is still open,
 * clears future trigger points and sets `endingPendingDrain: true` without interrupting the
 * active run.
 */
export function archiveOrDrainScheduleRule<T extends ScheduleLifecycleRuleLike>(
  store: Store,
  invalidateSchedule: (id: string, exemptRunId?: string) => void,
  rule: T,
  timestamp: number,
  reason: ScheduleEndedReason,
  options?: {
    inFlightCheckScripts?: ReadonlySet<string>;
    exemptRunId?: string;
    summary?: string;
  },
): { rule: T; archived: boolean; draining: boolean } {
  const inFlight =
    Boolean(options?.inFlightCheckScripts?.has(rule.id)) ||
    hasOtherActiveScheduleRun(store, rule.id, options?.exemptRunId) ||
    hasPendingScheduleAttention(store, rule.id, options?.exemptRunId);

  if (inFlight) {
    if (rule.point === undefined && rule.nextAt === undefined && rule.endingPendingDrain === true) {
      return { rule, archived: false, draining: true };
    }
    const drainingRule: T = {
      ...rule,
      point: undefined,
      nextAt: undefined,
      endingPendingDrain: true,
    };
    const saved = store.put<T>(STORE_TABLES.schedules, drainingRule);
    return { rule: saved, archived: false, draining: true };
  }

  const nextRule: T = {
    ...rule,
    enabled: false,
    archived: true,
    archivedAt: timestamp,
    archivedReason: reason,
    point: undefined,
    nextAt: undefined,
    endingPendingDrain: undefined,
    terminalIssue: undefined,
    endedAt: rule.endedAt ?? timestamp,
    endedReason: rule.endedReason ?? reason,
    version: rule.version + 1,
  };
  let saved!: T;
  store.transaction(() => {
    const posted =
      reason === 'completed_once' ? false : postScheduleEndNoticeIfNeeded(store, nextRule, timestamp, options?.summary);
    saved = store.put<T>(STORE_TABLES.schedules, {
      ...nextRule,
      ...(posted ? { endNoticePostedAt: timestamp } : {}),
    });
  });
  invalidateSchedule(saved.id, options?.exemptRunId);
  return { rule: saved, archived: true, draining: false };
}

export function deactivateExpiredScheduleRule<T extends ScheduleLifecycleRuleLike>(
  store: Store,
  invalidateSchedule: (id: string, exemptRunId?: string) => void,
  rule: T,
  timestamp: number,
  options?: {
    inFlightCheckScripts?: ReadonlySet<string>;
    exemptRunId?: string;
    reason?: ScheduleEndedReason;
  },
): T {
  return archiveOrDrainScheduleRule(
    store,
    invalidateSchedule,
    rule,
    timestamp,
    options?.reason ?? 'end_time_reached',
    options,
  ).rule;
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
 * a recurring schedule reaches `endAt`, reaches `maxRuns`, or is completed via `schedule_complete`.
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
      ? `Scheduled task "${rule.name}" was marked complete and archived.`
      : rule.endedReason === 'max_runs_reached'
        ? `Scheduled task "${rule.name}" completed all ${rule.maxRuns ?? rule.completedRuns ?? ''} runs and has been archived.`
        : `Scheduled task "${rule.name}" reached its end time and has been automatically archived.`);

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

/**
 * Idempotent startup migration classifying pre-existing ended rules and stale completed
 * one-shot schedules into explicit `archived` or `terminalIssue` states without data loss.
 */
export function migrateLegacySchedulesToArchive(
  store: Store,
  nowMs: number,
): { archivedCount: number; issueCount: number; drainingCount: number } {
  const rules = store.list<ScheduleLifecycleRuleLike>(STORE_TABLES.schedules);
  if (rules.length === 0) return { archivedCount: 0, issueCount: 0, drainingCount: 0 };

  const activeRunScheduleIds = new Set<string>();
  for (const run of queryActiveRuns(store)) {
    const sid = run.request.origin?.scheduleId;
    if (typeof sid === 'string' && ACTIVE_RUN_STATUSES.has(run.status)) {
      activeRunScheduleIds.add(sid);
    }
  }

  const occurrencesBySchedule = new Map<string, ScheduleOccurrence[]>();
  for (const occ of store.list<ScheduleOccurrence>(STORE_TABLES.schedule_occurrences)) {
    const bucket = occurrencesBySchedule.get(occ.scheduleId) ?? [];
    bucket.push(occ);
    occurrencesBySchedule.set(occ.scheduleId, bucket);
  }

  let archivedCount = 0;
  let issueCount = 0;
  let drainingCount = 0;

  store.transaction(() => {
    for (const rule of rules) {
      if (rule.deleted || rule.archived) continue;

      // Case A: Already ended recurring rule (from Wave 2B) -> archive in place.
      if (typeof rule.endedAt === 'number' && !rule.enabled) {
        const reason: ScheduleEndedReason = rule.endedReason ?? 'end_time_reached';
        store.put<ScheduleLifecycleRuleLike>(STORE_TABLES.schedules, {
          ...rule,
          archived: true,
          archivedAt: rule.endedAt,
          archivedReason: reason,
          endingPendingDrain: undefined,
          terminalIssue: undefined,
          version: rule.version + 1,
        });
        archivedCount += 1;
        continue;
      }

      // Case B: Legacy `once` schedule whose single fire slot already passed (`point === undefined`).
      if (rule.frequency === 'once' && rule.enabled && rule.point === undefined && rule.nextAt === undefined) {
        if (activeRunScheduleIds.has(rule.id) || hasPendingScheduleAttention(store, rule.id)) {
          if (!rule.endingPendingDrain) {
            store.put<ScheduleLifecycleRuleLike>(STORE_TABLES.schedules, {
              ...rule,
              endingPendingDrain: true,
            });
            drainingCount += 1;
          }
          continue;
        }

        const occs = (occurrencesBySchedule.get(rule.id) ?? []).sort(
          (a, b) => (b.actualStartedAt ?? b.scheduledForUtc ?? 0) - (a.actualStartedAt ?? a.scheduledForUtc ?? 0),
        );
        const latestOcc = occs[0];
        const latestRun = latestOcc?.runId ? store.get<Run>(STORE_TABLES.runs, latestOcc.runId) : undefined;
        const latestTs = latestRun?.endedAt ?? latestOcc?.actualStartedAt ?? latestOcc?.scheduledForUtc ?? nowMs;

        const isIssue =
          latestOcc?.status === 'missed' ||
          latestOcc?.status === 'blocked' ||
          latestRun?.status === 'failed' ||
          latestRun?.status === 'cancelled';

        if (isIssue) {
          const kind: ScheduleTerminalIssue['kind'] =
            latestOcc?.status === 'missed' ? 'missed' : latestOcc?.status === 'blocked' ? 'blocked' : 'failed';
          store.put<ScheduleLifecycleRuleLike>(STORE_TABLES.schedules, {
            ...rule,
            enabled: false,
            archived: false,
            endingPendingDrain: undefined,
            terminalIssue: {
              kind,
              occurredAt: latestTs,
              ...(latestOcc?.id ? { occurrenceId: latestOcc.id } : {}),
              ...(latestOcc?.runId ? { runId: latestOcc.runId } : {}),
              ...(latestRun?.error || latestOcc?.reason ? { reason: latestRun?.error ?? latestOcc?.reason } : {}),
            },
            version: rule.version + 1,
          });
          issueCount += 1;
        } else if (latestOcc) {
          store.put<ScheduleLifecycleRuleLike>(STORE_TABLES.schedules, {
            ...rule,
            enabled: false,
            archived: true,
            archivedAt: latestTs,
            archivedReason: 'completed_once',
            endedAt: latestTs,
            endedReason: 'completed_once',
            endingPendingDrain: undefined,
            terminalIssue: undefined,
            version: rule.version + 1,
          });
          archivedCount += 1;
        }
      }
    }
  });

  return { archivedCount, issueCount, drainingCount };
}

export interface ExpiredScheduleCleanupResult {
  deletedSchedules: number;
  deletedOrphanOccurrences: number;
  deletedOrphanDigests: number;
}

/**
 * Permanent-archive retention maintenance:
 * - Archived schedules and their occurrence history are preserved permanently (never auto-deleted).
 * - Sweeps only orphan `schedule_occurrences` and `schedule_digests` belonging to user-deleted
 *   or hard-deleted rules older than `retentionMs` (default 7 days).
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
  const cutoff = nowMs - retentionMs;

  // Retain all non-deleted rules (both active and archived).
  const retainedRuleIds = new Set(
    store
      .list<ScheduleLifecycleRuleLike>(STORE_TABLES.schedules)
      .filter((r) => !r.deleted)
      .map((r) => r.id),
  );

  const orphanOccIds: string[] = [];
  for (const occ of store.list<ScheduleOccurrence>(STORE_TABLES.schedule_occurrences)) {
    if (retainedRuleIds.has(occ.scheduleId)) continue;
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
    if (retainedRuleIds.has(sid)) continue;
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

  return { deletedSchedules: 0, deletedOrphanOccurrences, deletedOrphanDigests };
}
