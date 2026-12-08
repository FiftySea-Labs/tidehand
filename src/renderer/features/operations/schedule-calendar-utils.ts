import {
  type AvatarToneId,
  resolveBotAvatar,
  resolveDefaultBotAvatar,
  resolveDefaultFlowAvatar,
  resolveFlowAvatar,
} from '@tidehand/avatar-kit';
import type { SupportedLocale } from '@tidehand/i18n';
import { formatScheduleHuman } from '../../../shared/schedule-human';
import type { Bot } from '../bots/live-types';
import type { Flow } from '../flows/live-types';
import type { Occurrence, Schedule } from './live-types';

export type ScheduleEntityKey = `${Schedule['mode']}:${string}`;

export type ScheduleIssueKind = 'failed' | 'blocked' | 'missed' | 'skipped';

export interface ScheduleIssueSummary {
  kind: ScheduleIssueKind;
  tone: 'danger' | 'warning';
  reason?: string;
  runId?: string;
}

export interface CalendarEntityLegendItem {
  key: ScheduleEntityKey;
  mode: Schedule['mode'];
  targetId: string;
  name: string;
  tone: AvatarToneId;
  count: number;
  bot?: Bot;
  flow?: Flow;
}

export type CalendarTimeSpec =
  | { kind: 'clock'; text: string; sortMinutes: number }
  | { kind: 'cron_multi'; text: string; sortMinutes: number }
  | { kind: 'hourly'; sortMinutes: number }
  | { kind: 'interval_hours'; count: number; sortMinutes: number }
  | { kind: 'interval_minutes'; count: number; sortMinutes: number }
  | { kind: 'cron_frequent'; sortMinutes: number }
  | { kind: 'cron_fallback'; sortMinutes: number }
  | { kind: 'none'; sortMinutes: number };

const CLOCK_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export function scheduleEntityKey(rule: Pick<Schedule, 'mode' | 'targetId'>): ScheduleEntityKey {
  return `${rule.mode}:${rule.targetId}`;
}

/**
 * Resolves the authoritative 8-tone avatar palette ID for a schedule's target
 * BOT or Flow so calendar entries share the exact same color identity as sidebar
 * avatars across Light, Dark, and High Contrast themes.
 */
export function resolveScheduleEntityTone(
  rule: Pick<Schedule, 'mode' | 'targetId'>,
  botsById: ReadonlyMap<string, Bot>,
  flowsById: ReadonlyMap<string, Flow>,
): AvatarToneId {
  if (rule.mode === 'bot') {
    const bot = botsById.get(rule.targetId);
    return bot ? resolveBotAvatar(bot).tone : resolveDefaultBotAvatar(rule.targetId).tone;
  }
  const flow = flowsById.get(rule.targetId);
  return flow ? resolveFlowAvatar(flow).tone : resolveDefaultFlowAvatar(rule.targetId).tone;
}

export function resolveScheduleEntityName(
  rule: Pick<Schedule, 'mode' | 'targetId'>,
  botsById: ReadonlyMap<string, Bot>,
  flowsById: ReadonlyMap<string, Flow>,
): string {
  if (rule.mode === 'bot') {
    return botsById.get(rule.targetId)?.name ?? rule.targetId;
  }
  return flowsById.get(rule.targetId)?.name ?? rule.targetId;
}

function expandCronNumericField(field: string, min: number, max: number): number[] | undefined {
  const trimmed = field.trim();
  if (!trimmed) return undefined;
  const out = new Set<number>();
  for (const part of trimmed.split(',')) {
    if (!part) return undefined;
    const stepParts = part.split('/');
    if (stepParts.length > 2) return undefined;
    const [rangePart, stepStr] = stepParts;
    let step = 1;
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr)) return undefined;
      step = Number(stepStr);
      if (!Number.isInteger(step) || step <= 0) return undefined;
    }
    let lo: number;
    let hi: number;
    if (rangePart === '*') {
      lo = min;
      hi = max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) {
        return undefined;
      }
      lo = Number(bounds[0]);
      hi = Number(bounds[1]);
      if (lo > hi) return undefined;
    } else {
      if (!/^\d+$/.test(rangePart)) return undefined;
      lo = Number(rangePart);
      hi = stepStr !== undefined ? max : lo;
    }
    if (lo < min || hi > max) return undefined;
    for (let value = lo; value <= hi; value += step) {
      out.add(value);
    }
  }
  if (out.size === 0) return undefined;
  return [...out].sort((a, b) => a - b);
}

interface ParsedCronTimeSummary {
  kind: 'single' | 'multi' | 'hourly' | 'frequent';
  hour?: number;
  minute?: number;
  sortMinutes: number;
}

/**
 * Extracts a compact time summary from a 5-field cron expression so calendar
 * cells never display placeholder `00:00` values for multi-slot or recurring crons.
 */
export function parseCronTimeSummary(cronExpr: string | undefined): ParsedCronTimeSummary | undefined {
  const parts = (cronExpr ?? '').trim().split(/\s+/);
  if (parts.length !== 5) return undefined;
  const [minField, hrField] = parts;
  const minutes = expandCronNumericField(minField, 0, 59);
  const hours = expandCronNumericField(hrField, 0, 23);
  if (!minutes || !hours) return undefined;

  if (hours.length === 24 && minutes.length === 1) {
    return { kind: 'hourly', minute: minutes[0], sortMinutes: 1440 };
  }
  if (hours.length >= 8 || minutes.length > 4) {
    return { kind: 'frequent', sortMinutes: 1442 };
  }
  const firstHour = hours[0];
  const firstMinute = minutes[0];
  const sortMinutes = firstHour * 60 + firstMinute;
  if (hours.length === 1 && minutes.length === 1) {
    return { kind: 'single', hour: firstHour, minute: firstMinute, sortMinutes };
  }
  return { kind: 'multi', hour: firstHour, minute: firstMinute, sortMinutes };
}

function parseClockMinutes(time: string | undefined): { text: string; sortMinutes: number } | undefined {
  const match = CLOCK_RE.exec((time ?? '').trim());
  if (!match) return undefined;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return {
    text: `${pad2(hour)}:${pad2(minute)}`,
    sortMinutes: hour * 60 + minute,
  };
}

/**
 * Computes a language-agnostic compact time descriptor and chronological sort
 * key for rendering a schedule pill inside a calendar day cell.
 */
export function resolveCalendarTimeSpec(
  rule: Pick<Schedule, 'frequency' | 'time' | 'minute' | 'intervalMinutes' | 'cronExpr'>,
): CalendarTimeSpec {
  switch (rule.frequency) {
    case 'hourly':
      return { kind: 'hourly', sortMinutes: 1440 };
    case 'interval': {
      const rawMins = rule.intervalMinutes;
      const mins = typeof rawMins === 'number' && Number.isFinite(rawMins) ? Math.max(1, Math.floor(rawMins)) : 60;
      if (mins >= 60 && mins % 60 === 0) {
        return { kind: 'interval_hours', count: mins / 60, sortMinutes: 1441 };
      }
      return { kind: 'interval_minutes', count: mins, sortMinutes: 1441 };
    }
    case 'cron': {
      const parsed = parseCronTimeSummary(rule.cronExpr);
      if (parsed) {
        if (parsed.kind === 'single' && parsed.hour !== undefined && parsed.minute !== undefined) {
          return {
            kind: 'clock',
            text: `${pad2(parsed.hour)}:${pad2(parsed.minute)}`,
            sortMinutes: parsed.sortMinutes,
          };
        }
        if (parsed.kind === 'multi' && parsed.hour !== undefined && parsed.minute !== undefined) {
          return {
            kind: 'cron_multi',
            text: `${pad2(parsed.hour)}:${pad2(parsed.minute)}+`,
            sortMinutes: parsed.sortMinutes,
          };
        }
        if (parsed.kind === 'hourly') {
          return { kind: 'hourly', sortMinutes: parsed.sortMinutes };
        }
        return { kind: 'cron_frequent', sortMinutes: parsed.sortMinutes };
      }
      return { kind: 'cron_fallback', sortMinutes: 1442 };
    }
    case 'once':
    case 'daily':
    case 'weekdays':
    case 'weekly':
    case 'monthly': {
      const parsed = parseClockMinutes(rule.time);
      if (parsed) {
        return { kind: 'clock', text: parsed.text, sortMinutes: parsed.sortMinutes };
      }
      return { kind: 'none', sortMinutes: 1443 };
    }
  }
}

/**
 * Sorts schedules within a calendar day cell: enabled rules first, then
 * chronologically by first daily fire time (with all-day frequent jobs after
 * clock-pinned rules), paused rules at the bottom, tie-breaking by name.
 */
export function sortCalendarDayRules<T extends Schedule>(rules: readonly T[]): T[] {
  return [...rules].sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    const aTime = resolveCalendarTimeSpec(a).sortMinutes;
    const bTime = resolveCalendarTimeSpec(b).sortMinutes;
    if (aTime !== bTime) return aTime - bTime;
    return a.name.localeCompare(b.name);
  });
}

/**
 * Aggregates unique target BOTs and Flows represented in the current schedule
 * list for the calendar color legend and entity filter bar.
 */
export function buildCalendarEntityLegend(
  rules: readonly Schedule[],
  botsById: ReadonlyMap<string, Bot>,
  flowsById: ReadonlyMap<string, Flow>,
): CalendarEntityLegendItem[] {
  const byKey = new Map<ScheduleEntityKey, CalendarEntityLegendItem>();
  for (const rule of rules) {
    const key = scheduleEntityKey(rule);
    const existing = byKey.get(key);
    if (existing) {
      existing.count += 1;
      continue;
    }
    const bot = rule.mode === 'bot' ? botsById.get(rule.targetId) : undefined;
    const flow = rule.mode === 'flow' ? flowsById.get(rule.targetId) : undefined;
    byKey.set(key, {
      key,
      mode: rule.mode,
      targetId: rule.targetId,
      name: resolveScheduleEntityName(rule, botsById, flowsById),
      tone: resolveScheduleEntityTone(rule, botsById, flowsById),
      count: 1,
      bot,
      flow,
    });
  }
  return [...byKey.values()].sort((a, b) => {
    if (a.count !== b.count) return b.count - a.count;
    return a.name.localeCompare(b.name);
  });
}

export function resolveScheduleIssue(occ: Occurrence | undefined): ScheduleIssueSummary | undefined {
  if (!occ) return undefined;
  if (occ.runStatus === 'failed') {
    return { kind: 'failed', tone: 'danger', reason: occ.reason, runId: occ.runId };
  }
  if (occ.status === 'blocked' || occ.status === 'missed' || occ.status === 'skipped') {
    return { kind: occ.status, tone: 'warning', reason: occ.reason, runId: occ.runId };
  }
  return undefined;
}

export function buildCalendarRuleTooltip(params: {
  rule: Schedule;
  entityName: string;
  modeLabel: string;
  language: SupportedLocale;
  localTimeZone: string;
  pausedLabel: string;
  issueLabel?: string;
  issueReason?: string;
}): string {
  const parts: string[] = [
    params.rule.name,
    `${params.modeLabel} · ${params.entityName}`,
    formatScheduleHuman(params.rule, params.language),
  ];
  if (params.rule.timeZone && params.rule.timeZone !== params.localTimeZone) {
    parts.push(params.rule.timeZone);
  }
  if (!params.rule.enabled) {
    parts.push(params.pausedLabel);
  }
  if (params.issueLabel) {
    parts.push(params.issueReason ? `${params.issueLabel}: ${params.issueReason}` : params.issueLabel);
  }
  return parts.join(' · ');
}
