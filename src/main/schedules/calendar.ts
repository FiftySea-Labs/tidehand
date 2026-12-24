import { HostError } from '../../shared/host';

export type Frequency = 'once' | 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'interval' | 'cron';
export type Timing = {
  frequency: Frequency;
  date?: string;
  time: string;
  timeZone: string;
  weekday?: number;
  minute?: number;
  dayOfMonth?: number;
  intervalMinutes?: number;
  cronExpr?: string;
};
export type TimePoint = { at: number; scheduledForUtc?: number; nominalLocal: string };

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const MAX_FORMATTER_CACHE = 128;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string) {
  let result = formatters.get(zone);
  if (result) {
    formatters.delete(zone);
    formatters.set(zone, result);
    return result;
  }
  try {
    if (zone.length > 100 || /^[+-]/.test(zone)) throw new RangeError();
    result = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      calendar: 'gregory',
      numberingSystem: 'latn',
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    throw new HostError('INVALID_TIME_ZONE');
  }
  while (formatters.size >= MAX_FORMATTER_CACHE) {
    const oldest = formatters.keys().next().value;
    if (oldest === undefined) break;
    formatters.delete(oldest);
  }
  formatters.set(zone, result);
  return result;
}

/** Returns the current size of the timezone formatter LRU cache (for tests/diagnostics). */
export function getFormatterCacheSize(): number {
  return formatters.size;
}

function localFields(at: number, zone: string) {
  return Object.fromEntries(
    formatter(zone)
      .formatToParts(at)
      .map((part) => [part.type, Number(part.value)]),
  ) as {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
  };
}

function localTime(at: number, zone: string) {
  const fields = localFields(at, zone);
  return Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute, fields.second);
}

/**
 * Formats a UTC epoch millisecond timestamp as a nominal wall-clock string
 * (`YYYY-MM-DDTHH:mm`) in `zone`, falling back safely to UTC when `zone` is
 * missing or invalid.
 */
export function formatNominalLocal(at: number, zone?: string): string {
  const safeAt = Number.isFinite(at) ? at : Date.now();
  if (typeof zone === 'string' && zone.trim()) {
    try {
      return new Date(localTime(safeAt, zone.trim())).toISOString().slice(0, 16);
    } catch {
      // Fall back to UTC below when a stored rule carries an unrecognized timezone.
    }
  }
  return new Date(safeAt).toISOString().slice(0, 16);
}

function fromLocalDate(date: string) {
  const value = /^([2-9]\d{3})-(\d{2})-(\d{2})$/.exec(date);
  if (!value) throw new HostError('INVALID_DATE');
  const millis = Date.UTC(Number(value[1]), Number(value[2]) - 1, Number(value[3]));
  if (new Date(millis).toISOString().slice(0, 10) !== date) throw new HostError('INVALID_DATE');
  return millis;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

interface ParsedCron {
  minute: number[];
  hour: number[];
  dayOfMonth: number[];
  month: number[];
  dayOfWeek: number[];
  domRestricted: boolean;
  dowRestricted: boolean;
}

function parseCronField(token: string, min: number, max: number, allowSeven = false): number[] {
  const out = new Set<number>();
  const upper = allowSeven ? 7 : max;
  for (const part of token.split(',')) {
    if (!part) throw new HostError('INVALID_CRON');
    const stepParts = part.split('/');
    if (stepParts.length > 2) throw new HostError('INVALID_CRON');
    const [rangePart, stepStr] = stepParts;
    let step = 1;
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr)) throw new HostError('INVALID_CRON');
      step = Number(stepStr);
      if (!Number.isInteger(step) || step <= 0) throw new HostError('INVALID_CRON');
    }
    let lo: number;
    let hi: number;
    if (rangePart === '*') {
      lo = min;
      hi = max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) {
        throw new HostError('INVALID_CRON');
      }
      lo = Number(bounds[0]);
      hi = Number(bounds[1]);
      if (lo > hi) throw new HostError('INVALID_CRON');
    } else {
      if (!/^\d+$/.test(rangePart)) throw new HostError('INVALID_CRON');
      lo = Number(rangePart);
      hi = stepStr !== undefined ? upper : lo;
    }
    if (lo < min || hi > upper) throw new HostError('INVALID_CRON');
    for (let v = lo; v <= hi; v += step) {
      out.add(allowSeven && v === 7 ? 0 : v);
    }
  }
  if (!out.size) throw new HostError('INVALID_CRON');
  return [...out].sort((a, b) => a - b);
}

export function parseCron(expr: string): ParsedCron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new HostError('INVALID_CRON');
  const [mi, hr, dom, mo, dow] = parts;
  return {
    minute: parseCronField(mi, 0, 59),
    hour: parseCronField(hr, 0, 23),
    dayOfMonth: parseCronField(dom, 1, 31),
    month: parseCronField(mo, 1, 12),
    dayOfWeek: parseCronField(dow, 0, 6, true),
    domRestricted: dom !== '*',
    dowRestricted: dow !== '*',
  };
}

const VALID_FREQUENCIES = new Set<Frequency>([
  'once',
  'hourly',
  'daily',
  'weekdays',
  'weekly',
  'monthly',
  'interval',
  'cron',
]);

export function readTiming(input: Record<string, unknown>): Timing {
  const { frequency, date, time, timeZone, weekday, minute, dayOfMonth, intervalMinutes, cronExpr } = input;
  if (typeof frequency !== 'string' || !VALID_FREQUENCIES.has(frequency as Frequency)) {
    throw new HostError('INVALID_FREQUENCY');
  }
  const freq = frequency as Frequency;
  if (typeof timeZone !== 'string') throw new HostError('INVALID_TIME_ZONE');
  formatter(timeZone);

  const needsClockTime =
    freq === 'once' || freq === 'daily' || freq === 'weekdays' || freq === 'weekly' || freq === 'monthly';
  const normalizedTime = typeof time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time) ? time : undefined;
  if (needsClockTime && !normalizedTime) throw new HostError('INVALID_TIME');

  if (freq === 'once') {
    if (typeof date !== 'string') throw new HostError('INVALID_DATE');
    fromLocalDate(date);
  }
  if (freq === 'weekly' && (typeof weekday !== 'number' || !Number.isInteger(weekday) || weekday < 0 || weekday > 6)) {
    throw new HostError('INVALID_WEEKDAY');
  }
  if (freq === 'hourly') {
    const m = minute === undefined ? 0 : minute;
    if (typeof m !== 'number' || !Number.isInteger(m) || m < 0 || m > 59) throw new HostError('INVALID_TIME');
    return { frequency: freq, time: `00:${String(m).padStart(2, '0')}`, minute: m, timeZone };
  }
  if (freq === 'monthly') {
    if (typeof dayOfMonth !== 'number' || !Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) {
      throw new HostError('INVALID_DAY_OF_MONTH');
    }
    return { frequency: freq, time: normalizedTime!, dayOfMonth, timeZone };
  }
  if (freq === 'interval') {
    if (
      typeof intervalMinutes !== 'number' ||
      !Number.isInteger(intervalMinutes) ||
      intervalMinutes < 5 ||
      intervalMinutes > 43_200
    ) {
      throw new HostError('INVALID_INTERVAL');
    }
    return { frequency: freq, time: normalizedTime ?? '00:00', intervalMinutes, timeZone };
  }
  if (freq === 'cron') {
    if (typeof cronExpr !== 'string' || cronExpr.trim().length > 120) throw new HostError('INVALID_CRON');
    const trimmed = cronExpr.trim();
    parseCron(trimmed);
    return { frequency: freq, time: normalizedTime ?? '00:00', cronExpr: trimmed, timeZone };
  }

  return {
    frequency: freq,
    time: normalizedTime!,
    timeZone,
    date: freq === 'once' ? (date as string) : undefined,
    weekday: freq === 'weekly' ? (weekday as number) : undefined,
  };
}

/**
 * Maps a nominal wall-clock UTC-encoded timestamp into an actual UTC instant for `zone`.
 * F15 semantics:
 * - Ambiguous fall-back duplicate -> picks the earlier instant once.
 * - Non-existent spring DST gap -> omits `scheduledForUtc` so the scheduler records `skipped (DST_GAP)`.
 */
function mapWall(wall: number, zone: string): TimePoint {
  const offsets = new Set(
    [-DAY_MS, -DAY_MS / 2, 0, DAY_MS / 2, DAY_MS].map((delta) => localTime(wall + delta, zone) - (wall + delta)),
  );
  const guesses = [...offsets].map((offset) => wall - offset);
  const accepted = guesses.filter((guess) => localTime(guess, zone) === wall).sort((a, b) => a - b);
  const nominalLocal = new Date(wall).toISOString().slice(0, 16);
  return accepted.length
    ? { at: accepted[0], scheduledForUtc: accepted[0], nominalLocal }
    : { at: Math.max(...guesses), nominalLocal };
}

function nextCronPoint(expr: string, zone: string, after: number): TimePoint | undefined {
  const cron = parseCron(expr);
  // Step forward in nominal wall-clock minutes starting strictly after `after` in the target timezone.
  let wall = Math.floor(localTime(after, zone) / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  for (let guard = 0; guard < 10_000; guard++) {
    const d = new Date(wall);
    const y = d.getUTCFullYear();
    const mo = d.getUTCMonth() + 1;
    const dom = d.getUTCDate();
    const hr = d.getUTCHours();
    const mi = d.getUTCMinutes();
    const dow = d.getUTCDay();

    if (!cron.month.includes(mo)) {
      const nextMo = cron.month.find((m) => m > mo);
      wall = nextMo !== undefined ? Date.UTC(y, nextMo - 1, 1, 0, 0) : Date.UTC(y + 1, cron.month[0] - 1, 1, 0, 0);
      continue;
    }

    const domOk = cron.dayOfMonth.includes(dom);
    const dowOk = cron.dayOfWeek.includes(dow);
    const dayOk =
      cron.domRestricted && cron.dowRestricted
        ? domOk || dowOk
        : cron.domRestricted
          ? domOk
          : cron.dowRestricted
            ? dowOk
            : true;
    if (!dayOk) {
      wall = Date.UTC(y, mo - 1, dom + 1, 0, 0);
      continue;
    }

    if (!cron.hour.includes(hr)) {
      const nextHr = cron.hour.find((h) => h > hr);
      wall =
        nextHr !== undefined ? Date.UTC(y, mo - 1, dom, nextHr, cron.minute[0]) : Date.UTC(y, mo - 1, dom + 1, 0, 0);
      continue;
    }

    if (!cron.minute.includes(mi)) {
      const nextMi = cron.minute.find((m) => m > mi);
      wall = nextMi !== undefined ? Date.UTC(y, mo - 1, dom, hr, nextMi) : Date.UTC(y, mo - 1, dom, hr + 1, 0);
      continue;
    }

    const candidate = mapWall(wall, zone);
    if (candidate.at > after) return candidate;
    wall += MINUTE_MS;
  }
  return undefined;
}

export function nextPoint(timing: Timing, after: number): TimePoint | undefined {
  if (timing.frequency === 'interval') {
    const stepMs = (timing.intervalMinutes ?? 60) * MINUTE_MS;
    const nextUtc = Math.floor(after / stepMs) * stepMs + stepMs;
    const nominalLocal = new Date(localTime(nextUtc, timing.timeZone)).toISOString().slice(0, 16);
    return { at: nextUtc, scheduledForUtc: nextUtc, nominalLocal };
  }

  if (timing.frequency === 'hourly') {
    const targetMin = timing.minute ?? Number(timing.time.split(':')[1] ?? 0);
    const startWall = Math.floor(localTime(after, timing.timeZone) / (60 * MINUTE_MS)) * (60 * MINUTE_MS);
    for (let offset = 0; offset < 48; offset++) {
      const candidate = mapWall(startWall + offset * 60 * MINUTE_MS + targetMin * MINUTE_MS, timing.timeZone);
      if (candidate.at > after) return candidate;
    }
    return undefined;
  }

  if (timing.frequency === 'cron') {
    return timing.cronExpr ? nextCronPoint(timing.cronExpr, timing.timeZone, after) : undefined;
  }

  const [hour, minute] = timing.time.split(':').map(Number);
  const minuteOfDay = (hour * 60 + minute) * MINUTE_MS;

  if (timing.frequency === 'monthly') {
    const targetDay = timing.dayOfMonth ?? 1;
    const nowFields = localFields(after, timing.timeZone);
    for (let monthOffset = 0; monthOffset < 24; monthOffset++) {
      const totalMonths = nowFields.year * 12 + (nowFields.month - 1) + monthOffset;
      const year = Math.floor(totalMonths / 12);
      const month = (totalMonths % 12) + 1;
      const clampedDay = Math.min(targetDay, daysInMonth(year, month));
      const wall = Date.UTC(year, month - 1, clampedDay) + minuteOfDay;
      const candidate = mapWall(wall, timing.timeZone);
      if (candidate.at > after) return candidate;
    }
    return undefined;
  }

  const firstDay =
    timing.frequency === 'once'
      ? fromLocalDate(timing.date!)
      : Math.floor(localTime(after, timing.timeZone) / DAY_MS) * DAY_MS;
  const window = timing.frequency === 'once' ? 1 : 9;
  for (let index = 0; index < window; index++) {
    const date = firstDay + index * DAY_MS;
    const dow = new Date(date).getUTCDay();
    if (timing.frequency === 'weekly' && dow !== timing.weekday) continue;
    if (timing.frequency === 'weekdays' && (dow === 0 || dow === 6)) continue;
    const candidate = mapWall(date + minuteOfDay, timing.timeZone);
    if (candidate.at > after) return candidate;
  }
  return undefined;
}
