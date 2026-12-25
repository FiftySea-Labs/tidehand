import type { MobileBotSummary, MobileConversationItem } from '../bots/botChatStore';
import type { MobileFlowSummary, MobileScheduleOccurrence, MobileScheduleSummary } from '../flows/flowStore';
import { formatMobileStatus, tMobile, type MobileLanguage } from '../../i18n';

export type ScheduleModeFilter = 'all' | 'bot' | 'flow';

export interface ScheduleModeCounts {
  all: number;
  bot: number;
  flow: number;
  enabled: number;
}

export interface ScheduleTargetResolution {
  mode: 'bot' | 'flow';
  targetId: string;
  targetName: string;
  bot?: MobileBotSummary;
  flow?: MobileFlowSummary;
  missing: boolean;
  archived: boolean;
  flowPaused: boolean;
  deliveryMode: 'conversation' | 'background';
  sessionId?: string;
  dedicatedSessionId?: string;
  sessionTitle?: string;
}

export interface ScheduleIssueBadge {
  labelKey:
    | 'mobile.flows.scheduleLastFailed'
    | 'mobile.flows.scheduleLastBlocked'
    | 'mobile.flows.scheduleLastMissed'
    | 'mobile.flows.scheduleLastSkipped';
  tone: 'danger' | 'warning';
}

export function resolveScheduleMode(rule: Pick<MobileScheduleSummary, 'mode' | 'owner'>): 'bot' | 'flow' {
  if (rule.mode === 'bot' || rule.owner?.kind === 'bot') return 'bot';
  return 'flow';
}

export function resolveScheduleArchivedReasonKey(rule: Pick<MobileScheduleSummary, 'archivedReason' | 'endedReason'>) {
  switch (rule.archivedReason ?? rule.endedReason) {
    case 'completed_once':
      return 'mobile.flows.scheduleReasonCompletedOnce' as const;
    case 'end_time_reached':
      return 'mobile.flows.scheduleReasonEndTimeReached' as const;
    case 'max_runs_reached':
      return 'mobile.flows.scheduleReasonMaxRunsReached' as const;
    case 'completed_by_agent':
      return 'mobile.flows.scheduleReasonCompletedByAgent' as const;
    default:
      return 'mobile.flows.scheduleReasonManualArchive' as const;
  }
}

/**
 * Sorts schedules identically to Desktop `sortSchedulesForList`:
 * terminal issues first, then active enabled (ascending `nextAt`), then paused,
 * then archived (descending `archivedAt`), breaking ties alphabetically.
 */
export function sortMobileSchedules(rules: readonly MobileScheduleSummary[]): MobileScheduleSummary[] {
  return [...rules].sort((a, b) => {
    const aIssue = !a.archived && Boolean(a.terminalIssue) ? 1 : 0;
    const bIssue = !b.archived && Boolean(b.terminalIssue) ? 1 : 0;
    if (aIssue !== bIssue) return bIssue - aIssue;
    if (Boolean(a.archived) !== Boolean(b.archived)) return a.archived ? 1 : -1;
    if (a.archived && b.archived) {
      return (b.archivedAt ?? b.endedAt ?? 0) - (a.archivedAt ?? a.endedAt ?? 0);
    }
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    if (a.enabled && b.enabled) {
      const aNext = typeof a.nextAt === 'number' && Number.isFinite(a.nextAt) ? a.nextAt : Number.MAX_SAFE_INTEGER;
      const bNext = typeof b.nextAt === 'number' && Number.isFinite(b.nextAt) ? b.nextAt : Number.MAX_SAFE_INTEGER;
      if (aNext !== bNext) return aNext - bNext;
    }
    return a.name.localeCompare(b.name);
  });
}

export function countSchedulesByMode(rules: readonly MobileScheduleSummary[]): ScheduleModeCounts {
  let bot = 0;
  let flow = 0;
  let enabled = 0;
  for (const rule of rules) {
    if (resolveScheduleMode(rule) === 'bot') bot += 1;
    else flow += 1;
    if (rule.enabled) enabled += 1;
  }
  return { all: rules.length, bot, flow, enabled };
}

export function filterMobileSchedules(
  rules: readonly MobileScheduleSummary[],
  modeFilter: ScheduleModeFilter,
): MobileScheduleSummary[] {
  const matched = modeFilter === 'all' ? rules : rules.filter((rule) => resolveScheduleMode(rule) === modeFilter);
  return sortMobileSchedules(matched);
}

/**
 * Resolves the bound BOT or Flow entity, missing/archived state, and BOT delivery mode
 * using already-hydrated mobile store maps with zero extra network calls.
 */
export function resolveScheduleTargetMeta(
  rule: MobileScheduleSummary,
  botsById: ReadonlyMap<string, MobileBotSummary>,
  flowsById: ReadonlyMap<string, MobileFlowSummary>,
  sessionsByBot?: Readonly<Record<string, readonly MobileConversationItem[]>>,
): ScheduleTargetResolution {
  const mode = resolveScheduleMode(rule);
  const targetId = rule.targetId ?? rule.owner?.id ?? '';

  if (mode === 'bot') {
    const bot = targetId ? botsById.get(targetId) : undefined;
    const sessionId = rule.sessionId?.trim() || undefined;
    const botSessions = targetId && sessionsByBot ? sessionsByBot[targetId] : undefined;
    const sessionTitle = sessionId ? botSessions?.find((s) => s.id === sessionId)?.title : undefined;
    const dedicatedSessionId = !sessionId
      ? botSessions?.find((s) => !s.archived && s.purpose === 'schedule' && s.purposeRef === rule.id)?.id
      : undefined;
    return {
      mode: 'bot',
      targetId,
      targetName: bot?.name ?? targetId,
      bot,
      missing: !bot,
      archived: Boolean(bot?.archived),
      flowPaused: false,
      deliveryMode: sessionId ? 'conversation' : 'background',
      sessionId,
      ...(dedicatedSessionId ? { dedicatedSessionId } : {}),
      sessionTitle,
    };
  }

  const flow = targetId ? flowsById.get(targetId) : undefined;
  return {
    mode: 'flow',
    targetId,
    targetName: flow?.name ?? targetId,
    flow,
    missing: !flow,
    archived: Boolean(flow?.archived),
    flowPaused: Boolean(flow?.paused),
    deliveryMode: 'background',
  };
}

/**
 * Maps latest occurrence / outcome to a calm semantic badge (only surfaced on issues).
 */
export function resolveScheduleIssueBadge(rule: MobileScheduleSummary): ScheduleIssueBadge | null {
  if (rule.archived) return null;
  if (rule.terminalIssue) {
    if (rule.terminalIssue.kind === 'failed') {
      return { labelKey: 'mobile.flows.scheduleLastFailed', tone: 'danger' };
    }
    if (rule.terminalIssue.kind === 'missed') {
      return { labelKey: 'mobile.flows.scheduleLastMissed', tone: 'warning' };
    }
    return { labelKey: 'mobile.flows.scheduleLastBlocked', tone: 'danger' };
  }
  const occ = rule.lastOccurrence;
  if (occ) {
    if (occ.runStatus === 'failed') {
      return { labelKey: 'mobile.flows.scheduleLastFailed', tone: 'danger' };
    }
    if (occ.status === 'blocked') {
      return { labelKey: 'mobile.flows.scheduleLastBlocked', tone: 'warning' };
    }
    if (occ.status === 'missed') {
      return { labelKey: 'mobile.flows.scheduleLastMissed', tone: 'warning' };
    }
    if (occ.status === 'skipped') {
      return { labelKey: 'mobile.flows.scheduleLastSkipped', tone: 'warning' };
    }
  }

  const raw = rule.lastOutcome?.toLowerCase();
  if (raw === 'failed') return { labelKey: 'mobile.flows.scheduleLastFailed', tone: 'danger' };
  if (raw === 'blocked') return { labelKey: 'mobile.flows.scheduleLastBlocked', tone: 'warning' };
  if (raw === 'missed') return { labelKey: 'mobile.flows.scheduleLastMissed', tone: 'warning' };
  if (raw === 'skipped') return { labelKey: 'mobile.flows.scheduleLastSkipped', tone: 'warning' };
  return null;
}

export function formatScheduleNextTime(
  ts: number | undefined,
  language: MobileLanguage,
  nowMs: number = Date.now(),
): string | null {
  if (!ts || !Number.isFinite(ts)) return null;
  try {
    const target = new Date(ts);
    const now = new Date(nowMs);
    const sameDay =
      target.getFullYear() === now.getFullYear() &&
      target.getMonth() === now.getMonth() &&
      target.getDate() === now.getDate();
    const locale = tMobile(language, 'mobile.flows.enUs');
    if (sameDay) {
      return target.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false });
    }
    return target.toLocaleString(locale, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return null;
  }
}

/**
 * Formats the live right-aligned summary shown in Settings -> Current Host -> Schedules
 * and inside the Workspace tools menu (e.g. `3 active · Next 09:00`).
 */
export function formatSchedulesEntrySummary(
  rules: readonly MobileScheduleSummary[],
  language: MobileLanguage,
  nowMs: number = Date.now(),
): string {
  const active = rules.filter((r) => !r.archived);
  if (active.length === 0) {
    return tMobile(language, 'mobile.flows.scheduleSummaryNone');
  }
  const sorted = sortMobileSchedules(active);
  const enabledRules = sorted.filter((r) => r.enabled);
  if (enabledRules.length === 0) {
    return tMobile(language, 'mobile.flows.scheduleSummaryPausedOnly', { count: active.length });
  }
  const soonest = enabledRules.find((r) => typeof r.nextAt === 'number' && Number.isFinite(r.nextAt));
  const nextLabel = soonest ? formatScheduleNextTime(soonest.nextAt, language, nowMs) : null;
  if (nextLabel) {
    return tMobile(language, 'mobile.flows.scheduleSummaryActiveNext', {
      count: enabledRules.length,
      next: nextLabel,
    });
  }
  return tMobile(language, 'mobile.flows.scheduleSummaryActiveOnly', { count: enabledRules.length });
}

export type ScheduleOccurrenceVisualTone = 'success' | 'danger' | 'warning' | 'accent' | 'muted';

const ACTIVE_OCCURRENCE_RUN_STATUSES = new Set([
  'queued',
  'preparing',
  'dispatching',
  'running',
  'waiting_input',
  'waiting_approval',
  'cancelling',
]);

/**
 * Resolves the semantic dot tone for a schedule occurrence row across both
 * scheduled clock fires and manual (`schedule_trial`) runs.
 */
export function resolveScheduleOccurrenceTone(
  occ: Pick<MobileScheduleOccurrence, 'status' | 'runStatus'>,
): ScheduleOccurrenceVisualTone {
  if (occ.runStatus === 'failed') return 'danger';
  if (
    occ.runStatus === 'interrupted' ||
    occ.runStatus === 'cancelled' ||
    occ.status === 'blocked' ||
    occ.status === 'missed' ||
    occ.status === 'skipped'
  ) {
    return 'warning';
  }
  if (occ.runStatus && ACTIVE_OCCURRENCE_RUN_STATUSES.has(occ.runStatus)) {
    return 'accent';
  }
  if (
    occ.runStatus === 'completed' ||
    occ.runStatus === 'succeeded' ||
    occ.runStatus === 'partial' ||
    occ.status === 'claimed'
  ) {
    return 'success';
  }
  return 'muted';
}

/**
 * Formats the localized secondary line for a schedule occurrence row, surfacing
 * the trigger source (`Test run` vs `Scheduled`), localized status, and optional reason.
 */
export function formatScheduleOccurrenceSubtitle(
  occ: Pick<MobileScheduleOccurrence, 'status' | 'runStatus' | 'trigger' | 'reason'>,
  language: MobileLanguage,
): string {
  const triggerLabel = tMobile(
    language,
    occ.trigger === 'schedule_trial' ? 'common.trigger.scheduleTrial' : 'common.trigger.schedule',
  );
  const rawStatus = occ.runStatus || occ.status;
  const statusLabel = rawStatus ? formatMobileStatus(language, rawStatus) : '';
  return [triggerLabel, statusLabel, occ.reason].filter(Boolean).join(' · ');
}

/**
 * Builds the in-app navigation href for jumping from a schedule to its bound BOT or Flow.
 */
export function buildScheduleTargetHref(
  target: Pick<ScheduleTargetResolution, 'mode' | 'targetId' | 'sessionId' | 'missing'>,
): string | null {
  if (target.missing || !target.targetId) return null;
  const encoded = encodeURIComponent(target.targetId);
  if (target.mode === 'bot') {
    return target.sessionId ? `/bots/${encoded}?sessionId=${encodeURIComponent(target.sessionId)}` : `/bots/${encoded}`;
  }
  return `/flows/${encoded}`;
}
