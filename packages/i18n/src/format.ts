/**
 * Unified locale-aware Intl formatting utilities with cache invalidation for
 * timezone/system-preference changes (e.g. mobile AppState resume).
 */

import { enFormat } from './catalogs/en/format';
import { zhCNFormat } from './catalogs/zh-CN/format';
import type { SupportedLocale } from './locale';
import { createTranslate } from './message';

export interface AppFormat {
  readonly locale: SupportedLocale;
  number: (value: number, options?: Intl.NumberFormatOptions) => string;
  compact: (value: number) => string;
  percent: (value: number, options?: Intl.NumberFormatOptions) => string;
  currencyUsd: (value: number, options?: Intl.NumberFormatOptions) => string;
  date: (value: Date | number, options?: Intl.DateTimeFormatOptions) => string;
  time: (value: Date | number, options?: Intl.DateTimeFormatOptions) => string;
  dateTime: (value: Date | number, options?: Intl.DateTimeFormatOptions) => string;
  relativeTime: (timestampMs: number, nowMs?: number) => string;
  duration: (ms: number) => string;
  fileSize: (bytes: number) => string;
  list: (items: readonly string[]) => string;
}

const numberFormats = new Map<string, Intl.NumberFormat>();
const dateFormats = new Map<string, Intl.DateTimeFormat>();
const relativeFormats = new Map<string, Intl.RelativeTimeFormat | null>();
const appFormats = new Map<SupportedLocale, AppFormat>();

export function clearFormatCaches(): void {
  numberFormats.clear();
  dateFormats.clear();
  relativeFormats.clear();
  appFormats.clear();
}

function getNumberFormat(locale: string, options?: Intl.NumberFormatOptions): Intl.NumberFormat {
  const key = `${locale}\u0000${JSON.stringify(options ?? {})}`;
  const cached = numberFormats.get(key);
  if (cached) return cached;
  const created = new Intl.NumberFormat(locale, options);
  numberFormats.set(key, created);
  return created;
}

function getDateFormat(locale: string, options?: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const tzOffset = new Date().getTimezoneOffset();
  const key = `${locale}\u0000${tzOffset}\u0000${JSON.stringify(options ?? {})}`;
  const cached = dateFormats.get(key);
  if (cached) return cached;
  const created = new Intl.DateTimeFormat(locale, options);
  dateFormats.set(key, created);
  return created;
}

function getRelativeFormat(locale: string): Intl.RelativeTimeFormat | null {
  if (relativeFormats.has(locale)) return relativeFormats.get(locale) ?? null;
  if (typeof Intl === 'undefined' || typeof Intl.RelativeTimeFormat !== 'function') {
    relativeFormats.set(locale, null);
    return null;
  }
  try {
    const created = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
    relativeFormats.set(locale, created);
    return created;
  } catch {
    relativeFormats.set(locale, null);
    return null;
  }
}

export function createFormat(locale: SupportedLocale): AppFormat {
  const cached = appFormats.get(locale);
  if (cached) return cached;

  const t = createTranslate({
    source: enFormat,
    translations: { 'zh-CN': zhCNFormat },
    locale,
  });

  const format: AppFormat = {
    locale,
    number: (value, options) => getNumberFormat(locale, options).format(value),
    compact: (value) => {
      try {
        return getNumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(value);
      } catch {
        return getNumberFormat(locale, { maximumFractionDigits: 0 }).format(value);
      }
    },
    percent: (value, options) => getNumberFormat(locale, { style: 'percent', ...options }).format(value),
    currencyUsd: (value, options) =>
      getNumberFormat(locale, { style: 'currency', currency: 'USD', ...options }).format(value),
    date: (value, options) =>
      getDateFormat(locale, options ?? { year: 'numeric', month: 'short', day: 'numeric' }).format(value),
    time: (value, options) => getDateFormat(locale, options ?? { hour: '2-digit', minute: '2-digit' }).format(value),
    dateTime: (value, options) =>
      getDateFormat(locale, options ?? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(
        value,
      ),
    relativeTime: (timestampMs, nowMs = Date.now()) => {
      const diffSec = Math.round((timestampMs - nowMs) / 1000);
      const absSec = Math.abs(diffSec);
      if (absSec < 45) return t('format.relative.justNow');
      const rtf = getRelativeFormat(locale);
      if (absSec < 3600) {
        const mins = Math.round(diffSec / 60);
        if (rtf) return rtf.format(mins, 'minute');
        return mins < 0
          ? t('format.relative.minutesAgo', { count: Math.abs(mins) })
          : t('format.relative.inMinutes', { count: mins });
      }
      if (absSec < 86400) {
        const hrs = Math.round(diffSec / 3600);
        if (rtf) return rtf.format(hrs, 'hour');
        return hrs < 0
          ? t('format.relative.hoursAgo', { count: Math.abs(hrs) })
          : t('format.relative.inHours', { count: hrs });
      }
      const days = Math.round(diffSec / 86400);
      if (Math.abs(days) < 30 && rtf) return rtf.format(days, 'day');
      return getDateFormat(locale, { month: 'short', day: 'numeric' }).format(timestampMs);
    },
    duration: (ms) => {
      if (!Number.isFinite(ms) || ms < 0) return '—';
      if (ms < 1000) return t('format.duration.ms', { value: Math.round(ms) });
      const totalSeconds = ms / 1000;
      if (totalSeconds < 60) {
        const rounded = totalSeconds < 10 ? Math.round(totalSeconds * 10) / 10 : Math.round(totalSeconds);
        return t('format.duration.seconds', { value: rounded });
      }
      const mins = Math.floor(totalSeconds / 60);
      const secs = Math.round(totalSeconds % 60);
      if (mins < 60) {
        return secs > 0
          ? t('format.duration.minutesSeconds', { minutes: mins, seconds: secs })
          : t('format.duration.minutes', { minutes: mins });
      }
      const hours = Math.floor(mins / 60);
      const remMins = mins % 60;
      return remMins > 0
        ? t('format.duration.hoursMinutes', { hours, minutes: remMins })
        : t('format.duration.hours', { hours });
    },
    fileSize: (bytes) => {
      if (!Number.isFinite(bytes) || bytes < 0) return '—';
      if (bytes < 1024) return t('format.fileSize.bytes', { size: Math.round(bytes) });
      const kb = bytes / 1024;
      if (kb < 1024) return t('format.fileSize.kilobytes', { size: kb < 10 ? kb.toFixed(1) : Math.round(kb) });
      const mb = kb / 1024;
      if (mb < 1024) return t('format.fileSize.megabytes', { size: mb.toFixed(1) });
      const gb = mb / 1024;
      return t('format.fileSize.gigabytes', { size: gb.toFixed(2) });
    },
    list: (items) => {
      if (items.length === 0) return '';
      if (items.length === 1) return items[0] ?? '';
      const IntlWithList = Intl as unknown as {
        ListFormat?: new (
          locale: string,
          options?: { style?: string; type?: string },
        ) => { format: (list: readonly string[]) => string };
      };
      if (typeof IntlWithList.ListFormat === 'function') {
        try {
          return new IntlWithList.ListFormat(locale, { style: 'long', type: 'conjunction' }).format(items);
        } catch {
          // Fall through to catalog formatting.
        }
      }
      if (items.length === 2) {
        return t('format.list.pair', { first: items[0] ?? '', second: items[1] ?? '' });
      }
      const head = items.slice(0, -1).join(t('format.list.separator'));
      return t('format.list.last', { items: head, last: items[items.length - 1] ?? '' });
    },
  };

  appFormats.set(locale, format);
  return format;
}

/** Use a stable local deadline so the card cannot overstate remaining time. */
export function formatAttentionDeadline(
  expiresAt: number | undefined,
  translate: (key: string, params?: Record<string, string | number>) => string,
): string {
  if (!expiresAt || !Number.isFinite(expiresAt)) return '';
  const date = new Date(expiresAt);
  const time = [date.getHours(), date.getMinutes()].map((value) => String(value).padStart(2, '0')).join(':');
  return translate('attention.ui.respondBy', { month: date.getMonth() + 1, day: date.getDate(), time });
}
