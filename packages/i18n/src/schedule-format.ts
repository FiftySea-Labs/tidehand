/**
 * Unified human-readable formatter for TideHand schedules and standard 5-field
 * cron expressions, shared across Desktop, Main process, Remote protocol, and Mobile.
 */

import { enSchedule } from './catalogs/en/schedule';
import { zhCNSchedule } from './catalogs/zh-CN/schedule';
import type { SupportedLocale } from './locale';
import { createTranslate } from './message';

export type ScheduleFrequency = 'once' | 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'interval' | 'cron';

export interface ScheduleSummaryInput {
  frequency: ScheduleFrequency;
  date?: string;
  time?: string;
  weekday?: number;
  minute?: number;
  dayOfMonth?: number;
  intervalMinutes?: number;
  cronExpr?: string;
}

const WEEKDAY_KEYS = [
  'schedule.weekday.short.0',
  'schedule.weekday.short.1',
  'schedule.weekday.short.2',
  'schedule.weekday.short.3',
  'schedule.weekday.short.4',
  'schedule.weekday.short.5',
  'schedule.weekday.short.6',
] as const;

const scheduleTranslators = new Map<SupportedLocale, ReturnType<typeof createTranslate<typeof enSchedule>>>();

function scheduleTranslator(locale: SupportedLocale) {
  const cached = scheduleTranslators.get(locale);
  if (cached) return cached;
  const created = createTranslate({
    source: enSchedule,
    translations: { 'zh-CN': zhCNSchedule },
    locale,
  });
  scheduleTranslators.set(locale, created);
  return created;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatCronHuman(expr: string, locale: SupportedLocale): string {
  const t = scheduleTranslator(locale);
  const trimmed = expr.trim();
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return trimmed || '—';
  const [mi, hr, dom, mo, dow] = parts;

  if (mi.startsWith('*/') && hr === '*' && dom === '*' && mo === '*' && dow === '*') {
    const count = Number(mi.slice(2));
    if (Number.isFinite(count) && count > 0) {
      return t('schedule.human.cronMinutes', { count });
    }
  }
  if (/^\d+$/.test(mi) && hr.startsWith('*/') && dom === '*' && mo === '*' && dow === '*') {
    const count = Number(hr.slice(2));
    if (Number.isFinite(count) && count > 0) {
      return t('schedule.human.cronHoursAtMinute', { count, minute: pad2(Number(mi)) });
    }
  }
  if (/^\d+$/.test(mi) && hr === '*' && dom === '*' && mo === '*' && dow === '*') {
    return t('schedule.human.hourly', { minute: pad2(Number(mi)) });
  }
  if (/^\d+$/.test(mi) && /^\d+$/.test(hr) && mo === '*') {
    const time = `${pad2(Number(hr))}:${pad2(Number(mi))}`;
    if (dom === '*' && dow === '*') return t('schedule.human.daily', { time });
    if (dom === '*' && dow === '1-5') return t('schedule.human.cronWeekdays', { time });
    if (dom === '*' && /^[0-7]$/.test(dow)) {
      const idx = Number(dow) === 7 ? 0 : Number(dow);
      const weekday = t(WEEKDAY_KEYS[idx] ?? 'schedule.weekday.short.1');
      return t('schedule.human.weekly', { weekday, time });
    }
    if (/^\d+$/.test(dom) && dow === '*') {
      return t('schedule.human.monthly', { day: dom, time });
    }
  }
  return t('schedule.human.cronRaw', { expr: trimmed });
}

export function formatScheduleHuman(input: ScheduleSummaryInput | null | undefined, locale: SupportedLocale): string {
  if (!input || typeof input !== 'object') return '—';
  const t = scheduleTranslator(locale);
  const time = input.time ?? '09:00';

  switch (input.frequency) {
    case 'once':
      return t('schedule.human.once', { date: input.date ?? '', time });
    case 'hourly':
      return t('schedule.human.hourly', { minute: pad2(input.minute ?? 0) });
    case 'daily':
      return t('schedule.human.daily', { time });
    case 'weekdays':
      return t('schedule.human.weekdays', { time });
    case 'weekly': {
      const idx = Math.max(0, Math.min(6, input.weekday ?? 1));
      const weekday = t(WEEKDAY_KEYS[idx] ?? 'schedule.weekday.short.1');
      return t('schedule.human.weekly', { weekday, time });
    }
    case 'monthly':
      return t('schedule.human.monthly', { day: input.dayOfMonth ?? 1, time });
    case 'interval': {
      const mins = input.intervalMinutes ?? 60;
      if (mins % 60 === 0) {
        return t('schedule.human.intervalHours', { count: mins / 60 });
      }
      return t('schedule.human.intervalMinutes', { count: mins });
    }
    case 'cron':
      return formatCronHuman(input.cronExpr ?? '', locale);
    default:
      return t('schedule.human.fallback');
  }
}
