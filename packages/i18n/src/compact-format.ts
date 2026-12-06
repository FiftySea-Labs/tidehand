/**
 * Compact, zero-dependency cross-platform formatters for byte counts,
 * elapsed run durations, and token totals shared across Desktop and Mobile.
 */

export function formatCompactBytes(bytes: number, options?: { mbDecimals?: number }): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  const mbDecimals = options?.mbDecimals ?? 1;
  return `${(bytes / (1024 * 1024)).toFixed(mbDecimals)} MB`;
}

export function formatCompactDuration(
  startedAt?: number,
  endedAt?: number,
  options?: { now?: number; minSeconds?: number },
): string {
  if (!startedAt) return '';
  const now = options?.now ?? Date.now();
  const minSeconds = options?.minSeconds ?? 1;
  const seconds = Math.max(minSeconds, Math.round(((endedAt ?? now) - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function formatCompactTokens(
  count: number | null | undefined,
  options?: { millionDecimals?: number | 'auto'; thousandDecimals?: number; zeroFallback?: string },
): string {
  const value = typeof count === 'number' && Number.isFinite(count) ? count : 0;
  if (value <= 0) return options?.zeroFallback ?? '0';
  if (value >= 1_000_000) {
    const m = value / 1_000_000;
    const dec = options?.millionDecimals ?? 'auto';
    if (dec === 'auto') return `${m.toFixed(value % 1_000_000 === 0 ? 0 : 1)}M`;
    return `${m.toFixed(dec)}M`;
  }
  if (value >= 1_000) {
    const k = value / 1_000;
    const dec = options?.thousandDecimals ?? 0;
    return dec === 0 ? `${Math.round(k)}K` : `${k.toFixed(dec)}K`;
  }
  return String(Math.round(value));
}
