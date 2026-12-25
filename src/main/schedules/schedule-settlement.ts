import { HostError, type Data, type Item, type ObjectRef, type Run, type Store } from '../../shared/host';
import {
  type ScheduleArchivedReason,
  type ScheduleEndedReason,
  type ScheduleTerminalIssue,
} from '../../shared/schedule-lifecycle';
import { STORE_TABLES } from '../../shared/store-tables';
import { nextPoint, type TimePoint, type Timing } from './calendar';
import {
  archiveOrDrainScheduleRule,
  hasOtherActiveScheduleRun,
  hasScheduleReachedEnd,
  hasScheduleReachedMaxRuns,
  type ScheduleLifecycleRuleLike,
} from './end-time-and-cleanup';

const UNATTENDED_BLOCK_AUTO_PAUSE_THRESHOLD = 2;

export type SchedulerRule = ScheduleLifecycleRuleLike &
  Timing & {
    owner: ObjectRef;
    createdBy?: ObjectRef;
    projectId?: string;
    instruction?: string;
    historyScope?: 'recent' | 'none';
    preRunGuard?: unknown;
    silentByDefault?: boolean;
    urgent?: boolean;
    channelDelivery?: unknown;
    input?: Data;
    catchUp?: boolean;
    modelOverride?: unknown;
    point?: TimePoint;
    consecutiveUnattendedBlocks?: number;
  };

export interface ScheduleAutoPausedEvent {
  scheduleId: string;
  scheduleName: string;
  executor: ObjectRef;
  sessionId?: string;
  reason: string;
  consecutiveBlocks: number;
  autoPausedAt: number;
}

export function detectUnattendedBlockReason(run: Run): string | undefined {
  const blocked = run.result?.unattendedBlocked;
  if (blocked && typeof blocked === 'object') {
    const rec = blocked as Record<string, unknown>;
    const reason = typeof rec.reason === 'string' && rec.reason.trim() ? rec.reason.trim() : 'UNATTENDED_BLOCKED';
    const toolName = typeof rec.toolName === 'string' && rec.toolName.trim() ? rec.toolName.trim() : undefined;
    return toolName ? `${reason} (${toolName})` : reason;
  }
  if (blocked === true) return 'UNATTENDED_BLOCKED';
  if (run.result?.mcpAuthRequired) return 'MCP_AUTH_REQUIRED';
  if (run.result?.browserAuthRequired) return 'BROWSER_AUTH_REQUIRED';
  if (
    run.status === 'failed' &&
    (run.error === 'MODEL_AUTH_REQUIRED' ||
      run.error === 'MODEL_AUTH_FAILED' ||
      run.error === 'UNATTENDED_APPROVAL_REQUIRED')
  ) {
    return run.error;
  }
  return undefined;
}

export function markScheduleRuleTerminalIssue<T extends SchedulerRule>(
  store: Store,
  rule: T,
  issue: ScheduleTerminalIssue,
): T {
  return store.put<T>(STORE_TABLES.schedules, {
    ...rule,
    enabled: false,
    archived: false,
    point: undefined,
    nextAt: undefined,
    endingPendingDrain: undefined,
    terminalIssue: issue,
    version: rule.version + 1,
  });
}

export function archiveScheduleRuleManual<T extends SchedulerRule>(params: {
  store: Store;
  rule: T;
  nowMs: number;
  invalidateSchedule: (id: string) => void;
  plan: () => void;
}): T {
  const { store, rule, nowMs, invalidateSchedule, plan } = params;
  if (rule.archived === true && !rule.enabled) return rule;
  const saved = store.put<T>(STORE_TABLES.schedules, {
    ...rule,
    enabled: false,
    archived: true,
    archivedAt: nowMs,
    archivedReason: 'manual' satisfies ScheduleArchivedReason,
    point: undefined,
    nextAt: undefined,
    endingPendingDrain: undefined,
    terminalIssue: undefined,
    version: rule.version + 1,
  });
  invalidateSchedule(rule.id);
  plan();
  return saved;
}

export function unarchiveScheduleRule<T extends SchedulerRule>(params: {
  store: Store;
  rule: T;
  shouldEnable: boolean;
  nowMs: number;
  invalidateSchedule: (id: string) => void;
  plan: () => void;
}): T {
  const { store, rule, shouldEnable, nowMs, invalidateSchedule, plan } = params;
  // Preserve `completedRuns` progress when restoring as paused; reset only when re-enabling an exhausted maxRuns rule.
  const nextCompletedRuns = shouldEnable && rule.archivedReason === 'max_runs_reached' ? 0 : rule.completedRuns;

  if (shouldEnable && typeof rule.endAt === 'number' && rule.endAt <= nowMs) {
    throw new HostError('SCHEDULE_END_TIME_PAST', { endAt: rule.endAt });
  }
  if (shouldEnable && hasScheduleReachedMaxRuns({ ...rule, completedRuns: nextCompletedRuns })) {
    throw new HostError('SCHEDULE_MAX_RUNS_REACHED', {
      maxRuns: rule.maxRuns,
      completedRuns: nextCompletedRuns ?? 0,
    });
  }
  const rawNext = shouldEnable ? nextPoint(rule, nowMs) : undefined;
  if (shouldEnable && rule.frequency === 'once' && !rawNext) {
    throw new HostError('SCHEDULE_DATE_PASSED');
  }
  const boundedNext = typeof rule.endAt === 'number' && rawNext && rawNext.at >= rule.endAt ? undefined : rawNext;

  const saved = store.put<T>(STORE_TABLES.schedules, {
    ...rule,
    enabled: shouldEnable,
    archived: undefined,
    archivedAt: undefined,
    archivedReason: undefined,
    endedAt: undefined,
    endedReason: undefined,
    endNoticePostedAt: undefined,
    endingPendingDrain: undefined,
    terminalIssue: undefined,
    consecutiveUnattendedBlocks: undefined,
    autoPausedAt: undefined,
    autoPausedReason: undefined,
    ...(nextCompletedRuns !== undefined ? { completedRuns: nextCompletedRuns } : {}),
    point: boundedNext,
    nextAt: boundedNext?.at,
    version: rule.version + 1,
  });
  invalidateSchedule(rule.id);
  plan();
  return saved;
}

/**
 * Pauses all active schedules targeting a newly archived Flow and notifies the
 * scheduler + UI subscribers so in-memory timers and pending attentions stay coherent.
 */
export function pauseFlowSchedulesOnArchive(
  store: Store,
  flowId: string,
  nowMs: number,
  onScheduleChanged?: (scheduleId: string) => void,
): string[] {
  const pausedIds: string[] = [];
  for (const sched of store.list<
    Item & {
      mode?: string;
      targetId?: string;
      enabled?: boolean;
      deleted?: boolean;
      archived?: boolean;
      version?: number;
    }
  >(STORE_TABLES.schedules)) {
    if (sched.deleted || sched.archived || !sched.enabled) continue;
    if (sched.mode !== 'flow' || sched.targetId !== flowId) continue;
    store.put(STORE_TABLES.schedules, {
      ...sched,
      enabled: false,
      point: undefined,
      nextAt: undefined,
      autoPausedAt: nowMs,
      autoPausedReason: 'FLOW_ARCHIVED',
      version: (sched.version ?? 1) + 1,
    });
    pausedIds.push(sched.id);
  }
  if (pausedIds.length > 0) {
    const notify = () => {
      for (const sid of pausedIds) {
        onScheduleChanged?.(sid);
      }
      store.emitScopeChange?.('schedules', false);
    };
    if (typeof store.afterCommit === 'function') {
      store.afterCommit(notify);
    } else {
      notify();
    }
  }
  return pausedIds;
}

export function settleScheduledRun(params: {
  store: Store;
  run: Run;
  nowMs: number;
  inFlightCheckScripts: ReadonlySet<string>;
  invalidateSchedule: (id: string, exemptRunId?: string) => void;
  plan: () => void;
  onScheduleAutoPaused?: (event: ScheduleAutoPausedEvent) => void;
}): void {
  const { store, run, nowMs, inFlightCheckScripts, invalidateSchedule, plan, onScheduleAutoPaused } = params;
  const isTrial = run.request.trigger === 'schedule_trial';
  if (run.request.trigger !== 'schedule' && !isTrial) return;
  const scheduleId =
    typeof run.request.origin?.scheduleId === 'string' && run.request.origin.scheduleId.trim()
      ? run.request.origin.scheduleId.trim()
      : undefined;
  if (!scheduleId) return;

  const blockReason = isTrial ? undefined : detectUnattendedBlockReason(run);
  let recovered = false;
  let archivedScheduleId: string | undefined;
  let markedTerminalIssue = false;
  let autoPausedEvent: ScheduleAutoPausedEvent | undefined;

  const archiveOrDrain = (rule: SchedulerRule, reason: ScheduleEndedReason) =>
    archiveOrDrainScheduleRule(store, invalidateSchedule, rule, nowMs, reason, {
      inFlightCheckScripts,
      exemptRunId: run.id,
    });

  store.transaction(() => {
    const rule = store.get<SchedulerRule>(STORE_TABLES.schedules, scheduleId);
    if (!rule || rule.deleted || rule.archived) return;

    if (isTrial) {
      if (!blockReason && (run.status === 'succeeded' || run.status === 'partial')) {
        recovered = true;
        if (rule.terminalIssue) {
          if (rule.frequency === 'once') {
            const res = archiveOrDrain(
              {
                ...rule,
                terminalIssue: undefined,
                consecutiveUnattendedBlocks: undefined,
                autoPausedAt: undefined,
                autoPausedReason: undefined,
              },
              'completed_once',
            );
            if (res.archived) archivedScheduleId = rule.id;
            return;
          }
          // For recurring rules recovering from a final-slot failure: count the recovered run toward maxRuns.
          const bumpedRuns = typeof rule.maxRuns === 'number' ? (rule.completedRuns ?? 0) + 1 : rule.completedRuns;
          const candidate: SchedulerRule = {
            ...rule,
            ...(bumpedRuns !== undefined ? { completedRuns: bumpedRuns } : {}),
            terminalIssue: undefined,
            consecutiveUnattendedBlocks: undefined,
            autoPausedAt: undefined,
            autoPausedReason: undefined,
          };
          if (hasScheduleReachedMaxRuns(candidate) || hasScheduleReachedEnd(candidate, nowMs)) {
            const savedCand = store.put<SchedulerRule>(STORE_TABLES.schedules, candidate);
            const endReason: ScheduleEndedReason = hasScheduleReachedMaxRuns(savedCand)
              ? 'max_runs_reached'
              : 'end_time_reached';
            const res = archiveOrDrain(savedCand, endReason);
            if (res.archived) archivedScheduleId = rule.id;
            return;
          }
          // Still has remaining slots: re-enable cleanly with next valid point so it never strands.
          const rawNext = nextPoint(candidate, nowMs);
          const boundedNext =
            typeof candidate.endAt === 'number' && rawNext && rawNext.at >= candidate.endAt ? undefined : rawNext;
          if (!boundedNext) {
            const savedCand = store.put<SchedulerRule>(STORE_TABLES.schedules, candidate);
            const res = archiveOrDrain(savedCand, 'end_time_reached');
            if (res.archived) archivedScheduleId = rule.id;
            return;
          }
          store.put<SchedulerRule>(STORE_TABLES.schedules, {
            ...candidate,
            enabled: true,
            point: boundedNext,
            nextAt: boundedNext.at,
            version: candidate.version + 1,
          });
          archivedScheduleId = rule.id; // trigger plan()
          return;
        }
        if (
          rule.consecutiveUnattendedBlocks !== undefined ||
          rule.autoPausedAt !== undefined ||
          rule.autoPausedReason !== undefined
        ) {
          store.put<SchedulerRule>(STORE_TABLES.schedules, {
            ...rule,
            consecutiveUnattendedBlocks: undefined,
            autoPausedAt: undefined,
            autoPausedReason: undefined,
          });
        }
      }
      return;
    }

    if (!rule.enabled && !rule.endingPendingDrain) return;

    const isTerminalSlot =
      rule.frequency === 'once' ||
      (rule.endingPendingDrain === true && rule.point === undefined && rule.nextAt === undefined) ||
      (rule.point === undefined && rule.nextAt === undefined && hasScheduleReachedEnd(rule, nowMs));

    if (!blockReason && (run.status === 'succeeded' || run.status === 'partial')) {
      recovered = true;
      const cleanedRule: SchedulerRule = {
        ...rule,
        consecutiveUnattendedBlocks: undefined,
        autoPausedAt: undefined,
        autoPausedReason: undefined,
        terminalIssue: undefined,
        ...(rule.frequency !== 'once' ? { completedRuns: (rule.completedRuns ?? 0) + 1 } : {}),
      };

      if (cleanedRule.frequency === 'once') {
        const savedOnce = store.put<SchedulerRule>(STORE_TABLES.schedules, cleanedRule);
        const res = archiveOrDrain(savedOnce, 'completed_once');
        if (res.archived) archivedScheduleId = rule.id;
        return;
      }

      const reachedMax = hasScheduleReachedMaxRuns(cleanedRule);
      const reachedEnd = hasScheduleReachedEnd(cleanedRule, nowMs);
      const shouldArchiveRecurring =
        reachedMax || reachedEnd || (cleanedRule.endingPendingDrain === true && cleanedRule.point === undefined);

      const savedRecurring = store.put<SchedulerRule>(STORE_TABLES.schedules, cleanedRule);
      if (shouldArchiveRecurring) {
        const endReason: ScheduleEndedReason = reachedMax ? 'max_runs_reached' : 'end_time_reached';
        const res = archiveOrDrain(savedRecurring, endReason);
        if (res.archived) archivedScheduleId = rule.id;
      }
      return;
    }

    // Failed / cancelled / unattended-blocked on a terminal slot:
    // Surface in active list with `terminalIssue` instead of archiving silently.
    if (isTerminalSlot && !hasOtherActiveScheduleRun(store, rule.id, run.id)) {
      markScheduleRuleTerminalIssue(store, rule, {
        kind: blockReason ? 'blocked' : 'failed',
        occurredAt: nowMs,
        runId: run.id,
        reason: blockReason ?? run.error ?? run.status,
      });
      markedTerminalIssue = true;
      return;
    }

    if (blockReason) {
      const nextCount = (rule.consecutiveUnattendedBlocks ?? 0) + 1;
      if (nextCount >= UNATTENDED_BLOCK_AUTO_PAUSE_THRESHOLD) {
        store.put<SchedulerRule>(STORE_TABLES.schedules, {
          ...rule,
          enabled: false,
          version: rule.version + 1,
          point: undefined,
          nextAt: undefined,
          consecutiveUnattendedBlocks: nextCount,
          autoPausedAt: nowMs,
          autoPausedReason: blockReason,
        });
        autoPausedEvent = {
          scheduleId: rule.id,
          scheduleName: rule.name,
          executor: { kind: rule.mode, id: rule.targetId },
          ...(rule.sessionId ? { sessionId: rule.sessionId } : {}),
          reason: blockReason,
          consecutiveBlocks: nextCount,
          autoPausedAt: nowMs,
        };
      } else {
        store.put<SchedulerRule>(STORE_TABLES.schedules, {
          ...rule,
          consecutiveUnattendedBlocks: nextCount,
        });
      }
    }
  });

  if (recovered || archivedScheduleId || markedTerminalIssue) {
    store.emitScopeChange?.('schedules', false);
    store.emitScopeChange?.('schedule_occurrences', false);
    if (archivedScheduleId) plan();
  }

  if (autoPausedEvent) {
    invalidateSchedule(autoPausedEvent.scheduleId);
    plan();
    onScheduleAutoPaused?.(autoPausedEvent);
  }
}
