import type { Item, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import type { UsagePreferences, UsageQueryFilter, UsageRange } from '../../shared/usage';
import { localDayKey } from './ledger';

export const DEFAULT_USAGE_PREFERENCES: UsagePreferences = {
  currency: 'USD',
  retentionDays: 0,
  dailyBudgetUsd: null,
  monthlyBudgetUsd: null,
};

export function readUsagePreferences(store: Store): UsagePreferences {
  const row = store.get<Item & Partial<UsagePreferences>>(STORE_TABLES.settings, 'usage_preferences_v1');
  if (!row) return { ...DEFAULT_USAGE_PREFERENCES };
  const currency = row.currency === 'CNY' ? 'CNY' : 'USD';
  const retentionDays =
    row.retentionDays === 30 || row.retentionDays === 90 || row.retentionDays === 365 ? row.retentionDays : 0;
  const dailyBudgetUsd =
    typeof row.dailyBudgetUsd === 'number' && Number.isFinite(row.dailyBudgetUsd) && row.dailyBudgetUsd > 0
      ? Math.round(row.dailyBudgetUsd * 10_000) / 10_000
      : null;
  const monthlyBudgetUsd =
    typeof row.monthlyBudgetUsd === 'number' && Number.isFinite(row.monthlyBudgetUsd) && row.monthlyBudgetUsd > 0
      ? Math.round(row.monthlyBudgetUsd * 10_000) / 10_000
      : null;
  return { currency, retentionDays, dailyBudgetUsd, monthlyBudgetUsd };
}

export function percentile(values: readonly number[], p: number, decimals = 0): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) {
    const scale = 10 ** decimals;
    return Math.round(sorted[0]! * scale) / scale;
  }
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const weight = idx - lo;
  const raw = sorted[lo]! * (1 - weight) + sorted[hi]! * weight;
  const scale = 10 ** decimals;
  return Math.round(raw * scale) / scale;
}

/**
 * Exact linear-interpolated percentile over a value -> frequency map produced by SQL GROUP BY.
 */
export function weightedPercentile(
  buckets: ReadonlyMap<number, number> | undefined,
  p: number,
  decimals = 0,
): number | null {
  if (!buckets || buckets.size === 0) return null;
  const pairs = [...buckets.entries()].sort((a, b) => a[0] - b[0]);
  let total = 0;
  for (const [, count] of pairs) total += count;
  if (total <= 0) return null;
  const scale = 10 ** decimals;
  if (total === 1) return Math.round(pairs[0]![0] * scale) / scale;

  const idx = (total - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const weight = idx - lo;

  const valueAt = (rank: number): number => {
    let seen = 0;
    for (const [val, count] of pairs) {
      seen += count;
      if (rank < seen) return val;
    }
    return pairs[pairs.length - 1]![0];
  };
  const raw = valueAt(lo) * (1 - weight) + valueAt(hi) * weight;
  return Math.round(raw * scale) / scale;
}

export function addWeighted(target: Map<number, number>, value: number, count: number): void {
  target.set(value, (target.get(value) ?? 0) + count);
}

export function evaluateBudgetState(spent: number, budget: number | null): 'ok' | 'warning' | 'exceeded' {
  if (!budget || budget <= 0) return 'ok';
  if (spent >= budget) return 'exceeded';
  if (spent >= budget * 0.8) return 'warning';
  return 'ok';
}

export function shiftDay(dayKey: string, deltaDays: number): string {
  const [y, m, d] = dayKey.split('-').map(Number);
  const date = new Date(y, (m ?? 1) - 1, (d ?? 1) + deltaDays);
  return localDayKey(date.getTime());
}

export function dayDiff(startDay: string, endDay: string): number {
  const a = Date.parse(`${startDay}T12:00:00Z`);
  const b = Date.parse(`${endDay}T12:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}

export function computeCacheHitRate(input: number, cacheRead: number, cacheWrite: number): number | null {
  const denom = input + cacheRead + cacheWrite;
  return denom > 0 ? cacheRead / denom : null;
}

export function computeStreak(activeDays: Set<string>, todayKey: string): { current: number; longest: number } {
  if (activeDays.size === 0) return { current: 0, longest: 0 };
  const sorted = [...activeDays].sort();
  let longest = 0;
  let run = 0;
  let prev: string | null = null;
  for (const day of sorted) {
    if (prev && dayDiff(prev, day) === 1) run++;
    else run = 1;
    if (run > longest) longest = run;
    prev = day;
  }
  let current = 0;
  let cursor = activeDays.has(todayKey) ? todayKey : shiftDay(todayKey, -1);
  while (activeDays.has(cursor)) {
    current++;
    cursor = shiftDay(cursor, -1);
  }
  return { current, longest };
}

export function rangeBounds(range: UsageRange, todayKey: string): { startDay?: string; endDay?: string } {
  if (range === 'all') return {};
  if (range === 'today') return { startDay: todayKey, endDay: todayKey };
  if (range.startsWith('day:')) {
    const day = range.slice(4);
    return { startDay: day, endDay: day };
  }
  const days = range === '7d' ? 7 : 30;
  return { startDay: shiftDay(todayKey, -(days - 1)), endDay: todayKey };
}

export function resolveCurrentExecutorNames(store: Store): Map<string, string> {
  const map = new Map<string, string>();
  for (const bot of store.list<Item & { name?: string }>(STORE_TABLES.bots)) {
    if (typeof bot.name === 'string' && bot.name.trim()) map.set(`bot:${bot.id}`, bot.name.trim());
  }
  for (const flow of store.list<Item & { name?: string }>(STORE_TABLES.flows)) {
    if (typeof flow.name === 'string' && flow.name.trim()) map.set(`flow:${flow.id}`, flow.name.trim());
  }
  return map;
}

export function weekStart(dayKey: string): string {
  const [y, m, d] = dayKey.split('-').map(Number);
  const date = new Date(y, (m ?? 1) - 1, d ?? 1);
  const dow = (date.getDay() + 6) % 7; // Monday = 0
  date.setDate(date.getDate() - dow);
  return localDayKey(date.getTime());
}

/**
 * Builds alias-qualified WHERE clauses for `usage_ledger` queries so JOIN queries
 * (such as `buildToolBreakdown`) qualify every column safely, including expressions like `COALESCE(...)`.
 */
export function buildUsageFilterClause(
  filter: UsageQueryFilter,
  opts: {
    alias?: string;
    includeHarness?: boolean;
    includeRange?: boolean;
    bounds?: { startDay?: string; endDay?: string };
  } = {},
): { conds: string[]; params: Array<string | number> } {
  const p = opts.alias ? `${opts.alias}.` : '';
  const conds: string[] = [];
  const params: Array<string | number> = [];
  if (filter.executorKind && filter.executorKind !== 'all') {
    conds.push(`${p}executor_kind = ?`);
    params.push(filter.executorKind);
  }
  if (filter.executorId) {
    conds.push(`${p}executor_id = ?`);
    params.push(filter.executorId);
  }
  if (filter.principalId) {
    conds.push(`${p}principal_id = ?`);
    params.push(filter.principalId);
  }
  if (opts.includeHarness !== false && filter.harness) {
    conds.push(`${p}harness = ?`);
    params.push(filter.harness);
  }
  if (filter.modelId) {
    conds.push(`${p}model_id = ?`);
    params.push(filter.modelId);
  }
  if (filter.providerKey) {
    conds.push(`COALESCE(${p}provider_key, ${p}harness, 'unknown') = ?`);
    params.push(filter.providerKey);
  }
  if (filter.trigger) {
    conds.push(`${p}trigger_kind = ?`);
    params.push(filter.trigger);
  }
  if (opts.includeRange && opts.bounds) {
    if (opts.bounds.startDay) {
      conds.push(`${p}local_day >= ?`);
      params.push(opts.bounds.startDay);
    }
    if (opts.bounds.endDay) {
      conds.push(`${p}local_day <= ?`);
      params.push(opts.bounds.endDay);
    }
  }
  return { conds, params };
}
