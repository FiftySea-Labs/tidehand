import type { ScheduleFrequency } from './schedule-human';

export interface ScheduleIcsInput {
  id: string;
  name: string;
  instruction?: string;
  timeZone: string;
  frequency: ScheduleFrequency;
  date?: string;
  time: string;
  weekday?: number;
  minute?: number;
  dayOfMonth?: number;
  intervalMinutes?: number;
  cronExpr?: string;
  enabled: boolean;
  nextAt?: number;
}

export interface CalendarDayCell<T extends ScheduleIcsInput = ScheduleIcsInput> {
  isoDate: string;
  year: number;
  month: number;
  day: number;
  inMonth: boolean;
  isToday: boolean;
  rules: T[];
}

const ICS_WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

export function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

function formatUtcStamp(timestampMs: number): string {
  const date = new Date(timestampMs);
  return (
    String(date.getUTCFullYear()) +
    pad2(date.getUTCMonth() + 1) +
    pad2(date.getUTCDate()) +
    'T' +
    pad2(date.getUTCHours()) +
    pad2(date.getUTCMinutes()) +
    pad2(date.getUTCSeconds()) +
    'Z'
  );
}

function parseClock(time: string | undefined): { hour: number; minute: number } {
  const match = /^(\d{1,2}):(\d{2})$/.exec((time ?? '').trim());
  if (!match) return { hour: 9, minute: 0 };
  return {
    hour: Math.max(0, Math.min(23, Number(match[1]))),
    minute: Math.max(0, Math.min(59, Number(match[2]))),
  };
}

function buildRrule(rule: ScheduleIcsInput): string | undefined {
  switch (rule.frequency) {
    case 'once':
      return undefined;
    case 'hourly':
      return 'FREQ=HOURLY';
    case 'daily':
      return 'FREQ=DAILY';
    case 'weekdays':
      return 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR';
    case 'weekly': {
      const idx = Math.max(0, Math.min(6, rule.weekday ?? 1));
      return `FREQ=WEEKLY;BYDAY=${ICS_WEEKDAYS[idx]}`;
    }
    case 'monthly': {
      const day = Math.max(1, Math.min(31, rule.dayOfMonth ?? 1));
      return `FREQ=MONTHLY;BYMONTHDAY=${day}`;
    }
    case 'interval': {
      const interval = Math.max(1, Math.floor(rule.intervalMinutes ?? 60));
      return `FREQ=MINUTELY;INTERVAL=${interval}`;
    }
    case 'cron':
      return undefined;
  }
}

function resolveStartTimestamp(rule: ScheduleIcsInput, fallbackNow: number): number {
  if (typeof rule.nextAt === 'number' && Number.isFinite(rule.nextAt)) {
    return rule.nextAt;
  }
  if (rule.date && /^\d{4}-\d{2}-\d{2}$/.test(rule.date)) {
    const [y, m, d] = rule.date.split('-').map(Number);
    const clock = parseClock(rule.time);
    return Date.UTC(y, m - 1, d, clock.hour, clock.minute, 0);
  }
  return fallbackNow;
}

/**
 * Generates an RFC 5545 compliant iCalendar (.ics) document from TideHand schedule rules.
 */
export function buildSchedulesIcs(
  rules: readonly ScheduleIcsInput[],
  options: { now?: number; prodId?: string } = {},
): string {
  const now = options.now ?? Date.now();
  const dtStamp = formatUtcStamp(now);
  const prodId = options.prodId ?? '-//TideHand//Schedules//EN';
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${prodId}`,
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:TideHand Schedules',
  ];

  for (const rule of rules) {
    const startMs = resolveStartTimestamp(rule, now);
    const endMs = startMs + 15 * 60_000;
    const rrule = buildRrule(rule);
    const uidSafe = rule.id.replace(/[^a-zA-Z0-9._-]/g, '-');
    const descriptionParts: string[] = [];
    if (rule.instruction?.trim()) descriptionParts.push(rule.instruction.trim());
    if (rule.frequency === 'cron' && rule.cronExpr) descriptionParts.push(`Cron: ${rule.cronExpr}`);
    descriptionParts.push(`Time zone: ${rule.timeZone}`);

    lines.push('BEGIN:VEVENT');
    lines.push(`UID:tidehand-schedule-${uidSafe}@tidehand.local`);
    lines.push(`DTSTAMP:${dtStamp}`);
    lines.push(`DTSTART:${formatUtcStamp(startMs)}`);
    lines.push(`DTEND:${formatUtcStamp(endMs)}`);
    lines.push(`SUMMARY:${escapeIcsText(rule.name)}`);
    lines.push(`DESCRIPTION:${escapeIcsText(descriptionParts.join('\n'))}`);
    lines.push(`STATUS:${rule.enabled ? 'CONFIRMED' : 'TENTATIVE'}`);
    if (rrule) lines.push(`RRULE:${rrule}`);
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}

function isoDateOf(year: number, monthIndex: number, day: number): string {
  return `${year}-${pad2(monthIndex + 1)}-${pad2(day)}`;
}

function cronFieldMatches(field: string, value: number, isDow = false): boolean {
  const trimmed = field.trim();
  if (trimmed === '*') return true;
  if (trimmed.startsWith('*/')) {
    const step = Number(trimmed.slice(2));
    return Number.isInteger(step) && step > 0 && value % step === 0;
  }
  const segments = trimmed.split(',');
  for (const seg of segments) {
    if (seg.includes('-')) {
      const [startRaw, endRaw] = seg.split('-').map(Number);
      if (Number.isInteger(startRaw) && Number.isInteger(endRaw)) {
        const normalized = isDow && value === 0 && endRaw === 7 ? 7 : value;
        if (normalized >= startRaw && normalized <= endRaw) return true;
      }
      continue;
    }
    const parsed = Number(seg);
    if (Number.isInteger(parsed)) {
      if (isDow && parsed === 7 && value === 0) return true;
      if (parsed === value) return true;
    }
  }
  return false;
}

function ruleMatchesDay(
  rule: ScheduleIcsInput,
  year: number,
  monthIndex: number,
  day: number,
  dayOfWeek: number,
  daysInMonth: number,
): boolean {
  const iso = isoDateOf(year, monthIndex, day);
  switch (rule.frequency) {
    case 'once': {
      if (rule.date) return rule.date === iso;
      if (typeof rule.nextAt === 'number') {
        const d = new Date(rule.nextAt);
        return d.getFullYear() === year && d.getMonth() === monthIndex && d.getDate() === day;
      }
      return false;
    }
    case 'daily':
    case 'hourly':
    case 'interval':
      return true;
    case 'weekdays':
      return dayOfWeek >= 1 && dayOfWeek <= 5;
    case 'weekly':
      return dayOfWeek === (rule.weekday ?? 1);
    case 'monthly': {
      const targetDay = Math.min(Math.max(1, rule.dayOfMonth ?? 1), daysInMonth);
      return day === targetDay;
    }
    case 'cron': {
      const parts = (rule.cronExpr ?? '').trim().split(/\s+/);
      if (parts.length !== 5) {
        if (typeof rule.nextAt === 'number') {
          const d = new Date(rule.nextAt);
          return d.getFullYear() === year && d.getMonth() === monthIndex && d.getDate() === day;
        }
        return false;
      }
      const [, , dom, mo, dow] = parts;
      const monthMatches = cronFieldMatches(mo, monthIndex + 1);
      if (!monthMatches) return false;
      const domWild = dom === '*';
      const dowWild = dow === '*';
      if (domWild && dowWild) return true;
      if (domWild) return cronFieldMatches(dow, dayOfWeek, true);
      if (dowWild) return cronFieldMatches(dom, day);
      return cronFieldMatches(dom, day) || cronFieldMatches(dow, dayOfWeek, true);
    }
  }
}

/**
 * Builds a 6-row × 7-column (42-cell, Sun–Sat) month calendar grid populated with matching schedule rules.
 */
export function buildMonthCalendarGrid<T extends ScheduleIcsInput>(
  year: number,
  monthIndex: number,
  rules: readonly T[],
  today: Date = new Date(),
): CalendarDayCell<T>[] {
  const firstOfMonth = new Date(year, monthIndex, 1);
  const startDow = firstOfMonth.getDay();
  const todayIso = isoDateOf(today.getFullYear(), today.getMonth(), today.getDate());
  const cells: CalendarDayCell<T>[] = [];

  for (let i = 0; i < 42; i++) {
    const cellDate = new Date(year, monthIndex, 1 - startDow + i);
    const cy = cellDate.getFullYear();
    const cm = cellDate.getMonth();
    const cd = cellDate.getDate();
    const dow = cellDate.getDay();
    const daysInCellMonth = new Date(cy, cm + 1, 0).getDate();
    const isoDate = isoDateOf(cy, cm, cd);
    const matched = rules.filter((rule) => ruleMatchesDay(rule, cy, cm, cd, dow, daysInCellMonth));

    cells.push({
      isoDate,
      year: cy,
      month: cm,
      day: cd,
      inMonth: cy === year && cm === monthIndex,
      isToday: isoDate === todayIso,
      rules: matched,
    });
  }

  return cells;
}
