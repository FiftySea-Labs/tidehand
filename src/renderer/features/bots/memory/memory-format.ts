const OPAQUE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function filterVisibleMemorySourceRefs(refs?: readonly string[]): string[] {
  if (!refs?.length) return [];
  return refs.map((ref) => ref.trim()).filter((ref) => ref.length > 0 && !OPAQUE_UUID_RE.test(ref));
}

/**
 * Fallback heuristic kept for non-DOM callers/tests; MemoryListItem uses real
 * ResizeObserver overflow detection for accurate clamping across inspector widths.
 */
export function isCollapsibleMemoryText(text: string): boolean {
  return text.length > 130 || text.split('\n').length > 3;
}

export function formatKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function localTodayIso(now: Date = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/**
 * Omits the current calendar year for compact same-year expiry labels (`01-15`),
 * while preserving `YYYY-MM-DD` for cross-year dates.
 */
export function formatMemoryUntil(until: string, now: Date = new Date()): string {
  const match = ISO_DATE_RE.exec(until.trim());
  if (!match) return until;
  const [, year, month, day] = match;
  return Number(year) === now.getFullYear() ? `${month}-${day}` : until;
}

function sameLocalDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function formatHourMinute(date: Date, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(date);
  } catch {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  }
}

/**
 * Compact, tabular-nums friendly timestamp for right-inspector memory rows:
 * - Today:     `今天 16:35` / `Today 16:35`
 * - Yesterday: `昨天 09:20` / `Yesterday 09:20`
 * - Same year: `12月15日` / `Dec 15`
 * - Past year: `2025/12/15` / `Dec 15, 2025`
 */
export function formatMemoryTimestamp(
  value: number | undefined,
  locale: string,
  labels: { today: string; yesterday: string },
  now: Date = new Date(),
): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';

  if (sameLocalDay(date, now)) {
    return `${labels.today} ${formatHourMinute(date, locale)}`;
  }

  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (sameLocalDay(date, yesterday)) {
    return `${labels.yesterday} ${formatHourMinute(date, locale)}`;
  }

  if (date.getFullYear() === now.getFullYear()) {
    try {
      return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(date);
    } catch {
      return `${date.getMonth() + 1}/${date.getDate()}`;
    }
  }

  if (locale.toLowerCase().startsWith('zh')) {
    return `${date.getFullYear()}/${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')}`;
  }

  try {
    return new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' }).format(date);
  } catch {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  }
}

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '');
}
