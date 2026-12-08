export const strategies = ['expiring', 'order', 'cheapest', 'rotate', 'weighted', 'headroom', 'drain'] as const;
export type RouteStrategy = (typeof strategies)[number];

export function routeStrategy(value: unknown): RouteStrategy | undefined {
  if (value === 'ordered' || value === 'order') return 'order';
  if (value === 'auto' || value === 'expiring' || value === 'least' || value === 'usage') return 'expiring';
  if (value === 'round') return 'rotate';
  if (value === 'weight') return 'weighted';
  return strategies.find((strategy) => strategy === value);
}

export type RateWindow = { remaining: number; resetsAt?: number; minutes?: number; label?: string };
export type RouteQuota = {
  windows: RateWindow[];
  credits: boolean;
  blocked?: boolean;
  /** Account-level hard block (e.g. spend control or depleted credits) that window resets cannot clear. */
  accountBlocked?: boolean;
  observedAt: number;
};
export type PriceCurrency = 'USD' | 'CNY';
export type ModelPrice = {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  currency?: PriceCurrency;
};

export type RouteWindow = { start: number; end: number; days: number[]; routeId: string };

/**
 * Returns the remaining time share (0..100) for a rate-limit window so UI quota
 * bars can draw a subtle pace mark comparing remaining quota vs. remaining time.
 */
export function computeQuotaPaceRemainingPercent(
  resetsAt: number | undefined,
  windowMinutes: number | undefined,
  now = Date.now(),
): number | undefined {
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt)) return undefined;
  if (typeof windowMinutes !== 'number' || !Number.isFinite(windowMinutes) || windowMinutes <= 0) return undefined;
  const totalMs = windowMinutes * 60_000;
  const remainingMs = resetsAt - now;
  if (remainingMs <= 0) return 0;
  if (remainingMs >= totalMs) return 100;
  return Math.round((remainingMs / totalMs) * 1000) / 10;
}
