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
  options?: {
    millionDecimals?: number | 'auto' | 'adaptive';
    thousandDecimals?: number | 'adaptive';
    zeroFallback?: string;
    nullFallback?: string;
    stripTrailingZeros?: boolean;
  },
): string {
  if (count === null || count === undefined || !Number.isFinite(count)) {
    return options?.nullFallback ?? options?.zeroFallback ?? '0';
  }
  const value = count;
  if (value <= 0) return options?.zeroFallback ?? '0';
  const trim = (raw: string) => (options?.stripTrailingZeros ? String(Number(raw)) : raw);
  if (value >= 1_000_000) {
    const m = value / 1_000_000;
    const dec = options?.millionDecimals ?? 'auto';
    if (dec === 'auto') return `${m.toFixed(value % 1_000_000 === 0 ? 0 : 1)}M`;
    if (dec === 'adaptive') return `${trim(m >= 100 ? m.toFixed(1) : m.toFixed(2))}M`;
    return `${trim(m.toFixed(dec))}M`;
  }
  if (value >= 1_000) {
    const k = value / 1_000;
    const dec = options?.thousandDecimals ?? 0;
    if (dec === 'adaptive') return `${trim(k >= 100 ? k.toFixed(0) : k.toFixed(1))}K`;
    return dec === 0 ? `${Math.round(k)}K` : `${trim(k.toFixed(dec))}K`;
  }
  return String(Math.round(value));
}

const CURRENCY_SYMBOLS: Readonly<Record<string, string>> = {
  CNY: '¥',
  RMB: '¥',
  USD: '$',
  EUR: '€',
  GBP: '£',
  JPY: '¥',
};

/**
 * Formats an account monetary balance using its native ISO currency code
 * (e.g. `¥42.50`, `$12.30`, `HKD 15.00`, `-¥1.25`).
 */
export function formatCurrencyBalance(amount: number | null | undefined, currency?: string): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return '—';
  const code = (currency ?? '').trim().toUpperCase();
  const prefix = CURRENCY_SYMBOLS[code] ?? (code ? `${code} ` : '');
  const abs = Math.abs(amount);
  let formatted: string;
  if (abs === 0) {
    formatted = '0.00';
  } else if (abs < 0.01) {
    formatted = abs.toFixed(4);
  } else {
    formatted = abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  const sign = amount < 0 && !/^0(?:\.0+)?$/u.test(formatted) ? '-' : '';
  return `${sign}${prefix}${formatted}`;
}

export interface QuotaBalanceLike {
  currency: string;
  amount: number;
  total?: number;
}

/**
 * Formats a structured monetary quota balance (e.g. `¥48.20`, `-¥1.25`, or `$14.60 / $20.00`)
 * consistently across Desktop and Mobile surfaces by delegating to `formatCurrencyBalance`.
 */
export function formatQuotaBalance(balance: QuotaBalanceLike): string {
  const amount = formatCurrencyBalance(balance.amount, balance.currency);
  if (typeof balance.total === 'number' && Number.isFinite(balance.total) && balance.total > 0) {
    return `${amount} / ${formatCurrencyBalance(balance.total, balance.currency)}`;
  }
  return amount;
}
