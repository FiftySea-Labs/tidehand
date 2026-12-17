import type { DatabaseSync } from 'node:sqlite';
import type { Item, Store } from '../../shared/host';
import type {
  BillingKind,
  CostKind,
  PricingSource,
  UsageBreakdownDimension,
  UsageBreakdownRow,
  UsageBudgetStatus,
  UsageDashboardDto,
  UsageGroupBy,
  UsageHeatmapDay,
  UsageMetric,
  UsagePreferences,
  UsagePricingStatus,
  UsageQueryFilter,
  UsageRange,
  UsageRunRow,
  UsageSeriesLegendItem,
  UsageSeriesPoint,
  UsageTotalsView,
} from '../../shared/usage';
import type { Connection } from '../models/types';
import { readPricingCatalogMeta } from './catalog-sync';
import { localDayKey } from './ledger';
import { CNY_PER_USD, countUserPriceOverrides, loadCachedPricingCatalog, resolveModelTariff } from './pricing';
import { computeQuotaPaceRemaining, queryUsageQuotas } from './quotas';

export { computeQuotaPaceRemaining, queryUsageQuotas };

export const DEFAULT_USAGE_PREFERENCES: UsagePreferences = {
  currency: 'USD',
  retentionDays: 0,
  dailyBudgetUsd: null,
  monthlyBudgetUsd: null,
};

export function readUsagePreferences(store: Store): UsagePreferences {
  const row = store.get<Item & Partial<UsagePreferences>>('settings', 'usage_preferences_v1');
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

function percentile(values: readonly number[], p: number, decimals = 0): number | null {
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
function weightedPercentile(buckets: ReadonlyMap<number, number> | undefined, p: number, decimals = 0): number | null {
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

function addWeighted(target: Map<number, number>, value: number, count: number): void {
  target.set(value, (target.get(value) ?? 0) + count);
}

function evaluateBudgetState(spent: number, budget: number | null): 'ok' | 'warning' | 'exceeded' {
  if (!budget || budget <= 0) return 'ok';
  if (spent >= budget) return 'exceeded';
  if (spent >= budget * 0.8) return 'warning';
  return 'ok';
}

type LedgerRow = {
  run_id: string;
  occurred_at: number;
  local_day: string;
  executor_kind: 'bot' | 'flow';
  executor_id: string;
  executor_name: string;
  session_id: string | null;
  trigger_kind: string;
  status: string;
  error_code: string | null;
  connection_id: string | null;
  connection_name: string | null;
  provider_key: string | null;
  harness: string | null;
  model_id: string | null;
  route_id: string | null;
  route_name: string | null;
  dispatch_decision: string | null;
  billing_kind: BillingKind;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  reasoning_tokens: number | null;
  total_tokens: number;
  incomplete_usage: number;
  cost_kind: CostKind;
  cost_usd: number | null;
  pricing_source: PricingSource;
  ttft_ms: number | null;
  duration_ms: number | null;
  generation_ms: number | null;
  tool_calls: number;
  tool_errors: number;
  child_runs: number;
  backfilled: number;
};

const MAX_SERIES_KEYS = 6;
const OTHER_SERIES_KEY = '__other__';

function shiftDay(dayKey: string, deltaDays: number): string {
  const [y, m, d] = dayKey.split('-').map(Number);
  const date = new Date(y, (m ?? 1) - 1, (d ?? 1) + deltaDays);
  return localDayKey(date.getTime());
}

function dayDiff(startDay: string, endDay: string): number {
  const a = Date.parse(`${startDay}T12:00:00Z`);
  const b = Date.parse(`${endDay}T12:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}

function computeCacheHitRate(input: number, cacheRead: number, cacheWrite: number): number | null {
  const denom = input + cacheRead + cacheWrite;
  return denom > 0 ? cacheRead / denom : null;
}

function computeStreak(activeDays: Set<string>, todayKey: string): { current: number; longest: number } {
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

function rangeBounds(range: UsageRange, todayKey: string): { startDay?: string; endDay?: string } {
  if (range === 'all') return {};
  if (range === 'today') return { startDay: todayKey, endDay: todayKey };
  if (range.startsWith('day:')) {
    const day = range.slice(4);
    return { startDay: day, endDay: day };
  }
  const days = range === '7d' ? 7 : 30;
  return { startDay: shiftDay(todayKey, -(days - 1)), endDay: todayKey };
}

function resolveCurrentExecutorNames(store: Store): Map<string, string> {
  const map = new Map<string, string>();
  for (const bot of store.list<Item & { name?: string }>('bots')) {
    if (typeof bot.name === 'string' && bot.name.trim()) map.set(`bot:${bot.id}`, bot.name.trim());
  }
  for (const flow of store.list<Item & { name?: string }>('flows')) {
    if (typeof flow.name === 'string' && flow.name.trim()) map.set(`flow:${flow.id}`, flow.name.trim());
  }
  return map;
}

function weekStart(dayKey: string): string {
  const [y, m, d] = dayKey.split('-').map(Number);
  const date = new Date(y, (m ?? 1) - 1, d ?? 1);
  const dow = (date.getDay() + 6) % 7; // Monday = 0
  date.setDate(date.getDate() - dow);
  return localDayKey(date.getTime());
}

export function queryUsageDashboard(
  db: DatabaseSync,
  store: Store,
  filter: UsageQueryFilter,
  options: {
    now?: number;
    root?: string;
    reportsQuotaFor?: (connection: Connection) => boolean;
  } = {},
): UsageDashboardDto {
  const now = options.now ?? Date.now();
  const todayKey = localDayKey(now);
  const range: UsageRange = filter.range ?? '30d';
  const metric: UsageMetric = filter.metric ?? 'tokens';
  const groupBy: UsageGroupBy = filter.groupBy ?? 'model';
  const limit = Math.max(1, Math.min(filter.limit ?? 25, 200));
  const offset = Math.max(0, filter.offset ?? 0);

  // Build entity/harness/trigger WHERE clause (applied consistently to heatmap, chart, tables & runs).
  const scopeConds: string[] = [];
  const scopeParams: Array<string | number> = [];
  if (filter.executorKind && filter.executorKind !== 'all') {
    scopeConds.push('executor_kind = ?');
    scopeParams.push(filter.executorKind);
  }
  if (filter.executorId) {
    scopeConds.push('executor_id = ?');
    scopeParams.push(filter.executorId);
  }
  if (filter.principalId) {
    scopeConds.push('principal_id = ?');
    scopeParams.push(filter.principalId);
  }
  if (filter.harness) {
    scopeConds.push('harness = ?');
    scopeParams.push(filter.harness);
  }
  if (filter.modelId) {
    scopeConds.push('model_id = ?');
    scopeParams.push(filter.modelId);
  }
  if (filter.providerKey) {
    scopeConds.push("COALESCE(provider_key, harness, 'unknown') = ?");
    scopeParams.push(filter.providerKey);
  }
  if (filter.trigger) {
    scopeConds.push('trigger_kind = ?');
    scopeParams.push(filter.trigger);
  }
  const scopeWhere = scopeConds.length ? `WHERE ${scopeConds.join(' AND ')}` : '';
  const scopeAnd = scopeConds.length ? `WHERE ${scopeConds.join(' AND ')} AND` : 'WHERE';

  const executorNames = resolveCurrentExecutorNames(store);
  const resolveExecName = (kind: string, id: string, fallback: string) =>
    executorNames.get(`${kind}:${id}`) ?? fallback;

  // Query 1: Daily rollup for heatmap, streak, earliestDay, today & month KPIs.
  const dailyRows = db
    .prepare(
      `SELECT local_day,
              COALESCE(SUM(total_tokens), 0) AS tokens,
              COALESCE(SUM(CASE WHEN cost_kind = 'actual_estimate' AND cost_usd IS NOT NULL THEN cost_usd ELSE 0 END), 0) AS api_cost_usd,
              COUNT(*) AS runs,
              MAX(CASE WHEN total_tokens > 0 OR status = 'succeeded' THEN 1 ELSE 0 END) AS is_active
       FROM usage_ledger ${scopeWhere}
       GROUP BY local_day
       ORDER BY local_day ASC`,
    )
    .all(...scopeParams) as Array<{
    local_day: string;
    tokens: number;
    api_cost_usd: number;
    runs: number;
    is_active: number;
  }>;

  const heatmapByDay = new Map<string, UsageHeatmapDay>();
  const activeDays = new Set<string>();
  const earliestDay: string | null = dailyRows.length > 0 ? dailyRows[0]!.local_day : null;
  let todayTokens = 0;
  let todayApiCostUsd = 0;
  let monthApiCostUsd = 0;
  const monthPrefix = todayKey.slice(0, 7);

  for (const row of dailyRows) {
    const tokens = Number(row.tokens ?? 0);
    const apiCost = Number(row.api_cost_usd ?? 0);
    const runs = Number(row.runs ?? 0);
    heatmapByDay.set(row.local_day, { day: row.local_day, tokens, apiCostUsd: apiCost, runs });
    if (Number(row.is_active) > 0) activeDays.add(row.local_day);
    if (row.local_day === todayKey) {
      todayTokens = tokens;
      todayApiCostUsd = apiCost;
    }
    if (row.local_day.startsWith(monthPrefix)) {
      monthApiCostUsd += apiCost;
    }
  }

  const historySpanDays = earliestDay ? dayDiff(earliestDay, todayKey) : 0;
  const heatmapMode: 'short' | 'year' = historySpanDays >= 180 ? 'year' : 'short';
  const heatmapWindowDays = heatmapMode === 'year' ? 364 : 211;
  const heatmapStart = shiftDay(todayKey, -heatmapWindowDays);
  const heatmapDays: UsageHeatmapDay[] = [];
  for (let i = 0; i <= heatmapWindowDays; i++) {
    const day = shiftDay(heatmapStart, i);
    heatmapDays.push(heatmapByDay.get(day) ?? { day, tokens: 0, apiCostUsd: 0, runs: 0 });
  }

  const groupKeySql =
    groupBy === 'provider'
      ? "COALESCE(provider_key, harness, 'unknown')"
      : groupBy === 'harness'
        ? "COALESCE(harness, 'unknown')"
        : groupBy === 'trigger'
          ? 'trigger_kind'
          : "COALESCE(harness, 'unknown') || ':' || COALESCE(model_id, 'unknown')";
  const groupLabelSql =
    groupBy === 'provider'
      ? "COALESCE(MAX(connection_name), COALESCE(provider_key, harness, 'unknown'))"
      : groupBy === 'harness'
        ? "COALESCE(harness, 'unknown')"
        : groupBy === 'trigger'
          ? 'trigger_kind'
          : "COALESCE(model_id, 'unknown')";

  // Query 2: Global series group totals + available filter facets in a single SQL rollup.
  const facetGroupRows = db
    .prepare(
      `SELECT ${groupKeySql} AS g_key,
              ${groupLabelSql} AS g_label,
              harness,
              trigger_kind,
              COALESCE(SUM(total_tokens), 0) AS tokens,
              COALESCE(SUM(CASE WHEN cost_kind = 'actual_estimate' AND cost_usd IS NOT NULL THEN cost_usd ELSE 0 END), 0) AS cost_usd
       FROM usage_ledger ${scopeWhere}
       GROUP BY g_key, harness, trigger_kind`,
    )
    .all(...scopeParams) as Array<{
    g_key: string;
    g_label: string;
    harness: string | null;
    trigger_kind: string;
    tokens: number;
    cost_usd: number;
  }>;

  const harnessSet = new Set<string>();
  const triggerSet = new Set<string>();
  const globalGroupMap = new Map<string, { key: string; label: string; tokens: number; costUsd: number }>();
  for (const row of facetGroupRows) {
    if (row.harness) harnessSet.add(row.harness);
    if (row.trigger_kind) triggerSet.add(row.trigger_kind);
    const existing = globalGroupMap.get(row.g_key) ?? { key: row.g_key, label: row.g_label, tokens: 0, costUsd: 0 };
    existing.tokens += Number(row.tokens ?? 0);
    existing.costUsd += Number(row.cost_usd ?? 0);
    globalGroupMap.set(row.g_key, existing);
  }
  const availableHarnesses = [...harnessSet].sort();
  const availableTriggers = [...triggerSet].sort();

  const sortedGroups = [...globalGroupMap.values()].sort((a, b) =>
    metric === 'cost' ? b.costUsd - a.costUsd || b.tokens - a.tokens : b.tokens - a.tokens || b.costUsd - a.costUsd,
  );
  const topGroups = sortedGroups.slice(0, MAX_SERIES_KEYS);
  const topKeySet = new Set(topGroups.map((g) => g.key));
  const hasOther = sortedGroups.length > MAX_SERIES_KEYS;

  // Build active range WHERE clause pushed down to SQL.
  const bounds = rangeBounds(range, todayKey);
  const rangeConds = [...scopeConds];
  const rangeParams: Array<string | number> = [...scopeParams];
  if (bounds.startDay) {
    rangeConds.push('local_day >= ?');
    rangeParams.push(bounds.startDay);
  }
  if (bounds.endDay) {
    rangeConds.push('local_day <= ?');
    rangeParams.push(bounds.endDay);
  }
  const rangeWhere = rangeConds.length ? `WHERE ${rangeConds.join(' AND ')}` : '';
  const rangeAnd = rangeConds.length ? `WHERE ${rangeConds.join(' AND ')} AND` : 'WHERE';

  // Query 3: Single composite SQL GROUP BY serving Totals AND all 6 breakdowns in one scan.
  type CompositeRow = {
    harness: string | null;
    model_id: string | null;
    provider_key: string | null;
    connection_name: string | null;
    executor_kind: 'bot' | 'flow';
    executor_id: string;
    executor_name: string;
    trigger_kind: string;
    route_name: string | null;
    dispatch_decision: string | null;
    runs: number;
    today_tokens: number;
    total_tokens: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    reasoning_tokens: number;
    api_cost_usd: number;
    subscription_value_usd: number;
    unpriced_runs: number;
    incomplete_count: number;
    backfilled_count: number;
    ok_count: number;
    fail_count: number;
    cancelled_count: number;
    ttft_sum: number;
    ttft_count: number;
    dur_sum: number;
    dur_count: number;
    tps_sum: number;
    tps_count: number;
    tool_calls: number;
    tool_errors: number;
    child_runs: number;
    routed_runs: number;
    fallback_runs: number;
    fallback_count: number;
  };

  const compositeRows = db
    .prepare(
      `SELECT harness,
              model_id,
              provider_key,
              MAX(connection_name) AS connection_name,
              executor_kind,
              executor_id,
              MAX(executor_name) AS executor_name,
              trigger_kind,
              route_name,
              dispatch_decision,
              COUNT(*) AS runs,
              COALESCE(SUM(CASE WHEN local_day = ? THEN total_tokens ELSE 0 END), 0) AS today_tokens,
              COALESCE(SUM(total_tokens), 0) AS total_tokens,
              COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens,
              COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS output_tokens,
              COALESCE(SUM(COALESCE(cache_read_tokens, 0)), 0) AS cache_read_tokens,
              COALESCE(SUM(COALESCE(cache_write_tokens, 0)), 0) AS cache_write_tokens,
              COALESCE(SUM(COALESCE(reasoning_tokens, 0)), 0) AS reasoning_tokens,
              COALESCE(SUM(CASE WHEN cost_kind = 'actual_estimate' AND cost_usd IS NOT NULL THEN cost_usd ELSE 0 END), 0) AS api_cost_usd,
              COALESCE(SUM(CASE WHEN cost_kind = 'subscription_value' AND cost_usd IS NOT NULL THEN cost_usd ELSE 0 END), 0) AS subscription_value_usd,
              COALESCE(SUM(CASE WHEN cost_kind = 'unpriced' AND total_tokens > 0 THEN 1 ELSE 0 END), 0) AS unpriced_runs,
              COALESCE(SUM(CASE WHEN incomplete_usage != 0 THEN 1 ELSE 0 END), 0) AS incomplete_count,
              COALESCE(SUM(CASE WHEN backfilled != 0 THEN 1 ELSE 0 END), 0) AS backfilled_count,
              COALESCE(SUM(CASE WHEN status IN ('succeeded', 'partial') THEN 1 ELSE 0 END), 0) AS ok_count,
              COALESCE(SUM(CASE WHEN status IN ('failed', 'interrupted') THEN 1 ELSE 0 END), 0) AS fail_count,
              COALESCE(SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END), 0) AS cancelled_count,
              COALESCE(SUM(CASE WHEN ttft_ms IS NOT NULL AND ttft_ms >= 0 THEN ttft_ms ELSE 0 END), 0) AS ttft_sum,
              COALESCE(SUM(CASE WHEN ttft_ms IS NOT NULL AND ttft_ms >= 0 THEN 1 ELSE 0 END), 0) AS ttft_count,
              COALESCE(SUM(CASE WHEN duration_ms IS NOT NULL AND duration_ms >= 0 THEN duration_ms ELSE 0 END), 0) AS dur_sum,
              COALESCE(SUM(CASE WHEN duration_ms IS NOT NULL AND duration_ms >= 0 THEN 1 ELSE 0 END), 0) AS dur_count,
              COALESCE(SUM(CASE WHEN generation_ms IS NOT NULL AND generation_ms >= 100 AND (COALESCE(output_tokens, 0) + COALESCE(reasoning_tokens, 0)) > 0
                                THEN ((COALESCE(output_tokens, 0) + COALESCE(reasoning_tokens, 0)) * 1000.0) / generation_ms ELSE 0 END), 0) AS tps_sum,
              COALESCE(SUM(CASE WHEN generation_ms IS NOT NULL AND generation_ms >= 100 AND (COALESCE(output_tokens, 0) + COALESCE(reasoning_tokens, 0)) > 0
                                THEN 1 ELSE 0 END), 0) AS tps_count,
              COALESCE(SUM(tool_calls), 0) AS tool_calls,
              COALESCE(SUM(tool_errors), 0) AS tool_errors,
              COALESCE(SUM(child_runs), 0) AS child_runs,
              COALESCE(SUM(CASE WHEN route_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS routed_runs,
              COALESCE(SUM(CASE WHEN route_id IS NOT NULL AND dispatch_decision = 'fallback' THEN 1 ELSE 0 END), 0) AS fallback_runs,
              COALESCE(SUM(CASE WHEN dispatch_decision = 'fallback' THEN 1 ELSE 0 END), 0) AS fallback_count
       FROM usage_ledger ${rangeWhere}
       GROUP BY harness, model_id, provider_key, executor_kind, executor_id, trigger_kind, route_name, dispatch_decision`,
    )
    .all(todayKey, ...rangeParams) as unknown as CompositeRow[];

  let runCount = 0;
  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let apiCostUsd = 0;
  let subscriptionValueUsd = 0;
  let unpricedCount = 0;
  let incompleteCount = 0;
  let backfilledCount = 0;
  let succeededCount = 0;
  let failedCount = 0;
  let cancelledCount = 0;
  let ttftSum = 0;
  let ttftCount = 0;
  let durSum = 0;
  let durCount = 0;
  let tpsSum = 0;
  let tpsCount = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  let childRuns = 0;
  let routedRuns = 0;
  let fallbackRuns = 0;
  const distinctModels = new Set<string>();

  const cachedPricingCatalog = loadCachedPricingCatalog(options.root);
  const tariffCache = new Map<string, { inputUsd: number; cacheReadUsd: number } | null>();
  const resolveSavingsRates = (providerKey: string | null, harnessName: string | null, modelId: string | null) => {
    if (!modelId) return null;
    const key = `${providerKey ?? ''}:${harnessName ?? ''}:${modelId}`;
    if (tariffCache.has(key)) return tariffCache.get(key) ?? null;
    const tariff = resolveModelTariff({
      store,
      modelId,
      cachedCatalog: cachedPricingCatalog,
    });
    if (!tariff || tariff.input <= 0) {
      tariffCache.set(key, null);
      return null;
    }
    const factor = tariff.currency === 'CNY' ? 1 / CNY_PER_USD : 1;
    const inputUsd = tariff.input * factor;
    const cacheReadUsd = (tariff.cacheRead ?? tariff.input * 0.1) * factor;
    const resolved = { inputUsd, cacheReadUsd };
    tariffCache.set(key, resolved);
    return resolved;
  };

  let cacheSavingsUsdTotal = 0;
  let hasCacheSavingsEstimate = false;

  for (const r of compositeRows) {
    runCount += Number(r.runs ?? 0);
    totalTokens += Number(r.total_tokens ?? 0);
    inputTokens += Number(r.input_tokens ?? 0);
    outputTokens += Number(r.output_tokens ?? 0);
    const rowCacheRead = Number(r.cache_read_tokens ?? 0);
    cacheReadTokens += rowCacheRead;
    cacheWriteTokens += Number(r.cache_write_tokens ?? 0);
    reasoningTokens += Number(r.reasoning_tokens ?? 0);
    apiCostUsd += Number(r.api_cost_usd ?? 0);
    subscriptionValueUsd += Number(r.subscription_value_usd ?? 0);
    if (rowCacheRead > 0) {
      const rates = resolveSavingsRates(r.provider_key, r.harness, r.model_id);
      if (rates && rates.inputUsd > rates.cacheReadUsd) {
        cacheSavingsUsdTotal += (rowCacheRead / 1_000_000) * (rates.inputUsd - rates.cacheReadUsd);
        hasCacheSavingsEstimate = true;
      }
    }
    unpricedCount += Number(r.unpriced_runs ?? 0);
    incompleteCount += Number(r.incomplete_count ?? 0);
    backfilledCount += Number(r.backfilled_count ?? 0);
    succeededCount += Number(r.ok_count ?? 0);
    failedCount += Number(r.fail_count ?? 0);
    cancelledCount += Number(r.cancelled_count ?? 0);
    ttftSum += Number(r.ttft_sum ?? 0);
    ttftCount += Number(r.ttft_count ?? 0);
    durSum += Number(r.dur_sum ?? 0);
    durCount += Number(r.dur_count ?? 0);
    tpsSum += Number(r.tps_sum ?? 0);
    tpsCount += Number(r.tps_count ?? 0);
    toolCalls += Number(r.tool_calls ?? 0);
    toolErrors += Number(r.tool_errors ?? 0);
    childRuns += Number(r.child_runs ?? 0);
    routedRuns += Number(r.routed_runs ?? 0);
    fallbackRuns += Number(r.fallback_runs ?? 0);
    if (r.model_id) distinctModels.add(`${r.harness ?? ''}:${r.model_id}`);
  }

  // Queries 4 & 5: Weighted histograms for exact TTFT and TPS percentiles across totals and all 6 breakdowns.
  type DimKeys = {
    harness: string | null;
    model_id: string | null;
    provider_key: string | null;
    executor_kind: string;
    executor_id: string;
    trigger_kind: string;
    route_name: string | null;
    dispatch_decision: string | null;
  };
  const dimKeyOf = (dim: Exclude<UsageBreakdownDimension, 'tools'>, row: DimKeys): string => {
    if (dim === 'model') return `${row.harness ?? 'unknown'}:${row.model_id ?? 'unknown'}`;
    if (dim === 'provider') return `${row.provider_key ?? row.harness ?? 'unknown'}:${row.harness ?? 'unknown'}`;
    if (dim === 'harness') return `harness:${row.harness ?? 'unknown'}`;
    if (dim === 'executor') return `${row.executor_kind}:${row.executor_id}`;
    if (dim === 'routing') {
      const decision = row.dispatch_decision ?? 'direct';
      const routeLabel = row.route_name ?? (decision === 'direct' ? 'Direct selection' : decision);
      return `route:${routeLabel}:${decision}`;
    }
    return row.trigger_kind;
  };

  const DIMS: ReadonlyArray<Exclude<UsageBreakdownDimension, 'tools'>> = [
    'model',
    'provider',
    'harness',
    'executor',
    'trigger',
    'routing',
  ];
  const totalTtftHist = new Map<number, number>();
  const totalTpsHist = new Map<number, number>();
  const dimTtftHist = new Map<string, Map<string, Map<number, number>>>();
  const dimTpsHist = new Map<string, Map<string, Map<number, number>>>();
  for (const dim of DIMS) {
    dimTtftHist.set(dim, new Map());
    dimTpsHist.set(dim, new Map());
  }

  const recordHistRow = (
    totalMap: Map<number, number>,
    dimMaps: Map<string, Map<string, Map<number, number>>>,
    row: DimKeys & { v: number; c: number },
  ) => {
    const val = Number(row.v);
    const cnt = Number(row.c);
    if (!Number.isFinite(val) || cnt <= 0) return;
    addWeighted(totalMap, val, cnt);
    for (const dim of DIMS) {
      const byKey = dimMaps.get(dim)!;
      const k = dimKeyOf(dim, row);
      let bucket = byKey.get(k);
      if (!bucket) {
        bucket = new Map();
        byKey.set(k, bucket);
      }
      addWeighted(bucket, val, cnt);
    }
  };

  if (ttftCount > 0) {
    const ttftRows = db
      .prepare(
        `SELECT harness, model_id, provider_key, executor_kind, executor_id, trigger_kind, route_name, dispatch_decision,
                ttft_ms AS v, COUNT(*) AS c
         FROM usage_ledger ${rangeAnd} ttft_ms IS NOT NULL AND ttft_ms >= 0
         GROUP BY harness, model_id, provider_key, executor_kind, executor_id, trigger_kind, route_name, dispatch_decision, ttft_ms`,
      )
      .all(...rangeParams) as Array<DimKeys & { v: number; c: number }>;
    for (const r of ttftRows) recordHistRow(totalTtftHist, dimTtftHist, r);
  }

  if (tpsCount > 0) {
    const tpsRows = db
      .prepare(
        `SELECT harness, model_id, provider_key, executor_kind, executor_id, trigger_kind, route_name, dispatch_decision,
                ROUND(((COALESCE(output_tokens, 0) + COALESCE(reasoning_tokens, 0)) * 1000.0) / generation_ms, 2) AS v,
                COUNT(*) AS c
         FROM usage_ledger ${rangeAnd} generation_ms IS NOT NULL AND generation_ms >= 100 AND (COALESCE(output_tokens, 0) + COALESCE(reasoning_tokens, 0)) > 0
         GROUP BY harness, model_id, provider_key, executor_kind, executor_id, trigger_kind, route_name, dispatch_decision, v`,
      )
      .all(...rangeParams) as Array<DimKeys & { v: number; c: number }>;
    for (const r of tpsRows) recordHistRow(totalTpsHist, dimTpsHist, r);
  }

  const reliabilityDenom = succeededCount + failedCount;
  const totals: UsageTotalsView = {
    todayTokens,
    totalTokens,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    cacheHitRate: computeCacheHitRate(inputTokens, cacheReadTokens, cacheWriteTokens),
    cacheSavingsUsd: hasCacheSavingsEstimate ? Math.round(cacheSavingsUsdTotal * 10_000) / 10_000 : null,
    apiCostUsd,
    todayApiCostUsd,
    subscriptionValueUsd,
    runCount,
    succeededCount,
    failedCount,
    cancelledCount,
    successRate: reliabilityDenom > 0 ? succeededCount / reliabilityDenom : null,
    avgTtftMs: ttftCount > 0 ? Math.round(ttftSum / ttftCount) : null,
    p50TtftMs: weightedPercentile(totalTtftHist, 0.5, 0),
    p95TtftMs: weightedPercentile(totalTtftHist, 0.95, 0),
    avgDurationMs: durCount > 0 ? Math.round(durSum / durCount) : null,
    avgTokensPerSec: tpsCount > 0 ? Math.round((tpsSum / tpsCount) * 10) / 10 : null,
    p50TokensPerSec: weightedPercentile(totalTpsHist, 0.5, 1),
    p95TokensPerSec: weightedPercentile(totalTpsHist, 0.95, 1),
    modelCount: distinctModels.size,
    streak: computeStreak(activeDays, todayKey),
    toolCalls,
    toolErrors,
    childRuns,
    routedRuns,
    fallbackRuns,
    fallbackRate: routedRuns > 0 ? fallbackRuns / routedRuns : null,
  };

  // Query 6: Build trend chart series aligned strictly to the active range
  // (`today` / `day:*` -> 24 hourly buckets; `7d` -> 7 days; `30d` -> 30 days; `all` -> adaptive day/week/month).
  const singleDayKey = range === 'today' ? todayKey : range.startsWith('day:') ? range.slice(4) : null;
  const chartStart = singleDayKey
    ? singleDayKey
    : range === '7d'
      ? shiftDay(todayKey, -6)
      : range === 'all' && earliestDay && dayDiff(earliestDay, todayKey) > 29
        ? earliestDay
        : shiftDay(todayKey, -29);
  const chartEnd = singleDayKey ?? todayKey;
  const chartSpan = Math.max(0, dayDiff(chartStart, chartEnd));
  const bucketKind: 'hour' | 'day' | 'week' | 'month' = singleDayKey
    ? 'hour'
    : range === 'all' && chartSpan > 150
      ? 'month'
      : range === 'all' && chartSpan > 45
        ? 'week'
        : 'day';

  const bucketMap = new Map<string, UsageSeriesPoint>();
  if (bucketKind === 'hour') {
    for (let h = 0; h < 24; h++) {
      const hh = String(h).padStart(2, '0');
      const key = `${singleDayKey}T${hh}`;
      bucketMap.set(key, {
        bucket: key,
        label: `${hh}:00`,
        startDay: singleDayKey!,
        endDay: singleDayKey!,
        totalTokens: 0,
        totalCostUsd: 0,
        values: {},
      });
    }
  } else if (bucketKind === 'day') {
    for (let i = 0; i <= chartSpan; i++) {
      const day = shiftDay(chartStart, i);
      bucketMap.set(day, {
        bucket: day,
        label: day.slice(5),
        startDay: day,
        endDay: day,
        totalTokens: 0,
        totalCostUsd: 0,
        values: {},
      });
    }
  } else if (bucketKind === 'week') {
    let cursor = weekStart(chartStart);
    while (cursor <= chartEnd) {
      const end = shiftDay(cursor, 6);
      bucketMap.set(cursor, {
        bucket: cursor,
        label: cursor.slice(5),
        startDay: cursor,
        endDay: end > chartEnd ? chartEnd : end,
        totalTokens: 0,
        totalCostUsd: 0,
        values: {},
      });
      cursor = shiftDay(cursor, 7);
    }
  } else {
    let [y, m] = chartStart.split('-').map(Number);
    const [endY, endM] = chartEnd.split('-').map(Number);
    while (y < endY || (y === endY && m <= endM)) {
      const key = `${y}-${String(m).padStart(2, '0')}`;
      const startDay = `${key}-01`;
      const endDate = new Date(y, m, 0);
      const endDay = localDayKey(endDate.getTime());
      bucketMap.set(key, {
        bucket: key,
        label: key,
        startDay,
        endDay: endDay > chartEnd ? chartEnd : endDay,
        totalTokens: 0,
        totalCostUsd: 0,
        values: {},
      });
      m++;
      if (m > 12) {
        m = 1;
        y++;
      }
    }
  }

  if (bucketKind === 'hour') {
    const hourlyRows = db
      .prepare(
        `SELECT occurred_at,
                ${groupKeySql} AS g_key,
                total_tokens AS tokens,
                CASE WHEN cost_kind = 'actual_estimate' AND cost_usd IS NOT NULL THEN cost_usd ELSE 0 END AS api_cost_usd
         FROM usage_ledger ${scopeAnd} local_day = ?`,
      )
      .all(...scopeParams, singleDayKey!) as Array<{
      occurred_at: number;
      g_key: string;
      tokens: number;
      api_cost_usd: number;
    }>;

    for (const row of hourlyRows) {
      const hour = String(new Date(Number(row.occurred_at)).getHours()).padStart(2, '0');
      const point = bucketMap.get(`${singleDayKey}T${hour}`);
      if (!point) continue;
      const tokens = Number(row.tokens ?? 0);
      const apiCost = Number(row.api_cost_usd ?? 0);
      const seriesKey = topKeySet.has(row.g_key) ? row.g_key : OTHER_SERIES_KEY;
      const val = metric === 'cost' ? apiCost : tokens;
      point.totalTokens += tokens;
      point.totalCostUsd += apiCost;
      point.values[seriesKey] = (point.values[seriesKey] ?? 0) + val;
    }
  } else {
    const seriesRows = db
      .prepare(
        `SELECT local_day,
                ${groupKeySql} AS g_key,
                COALESCE(SUM(total_tokens), 0) AS tokens,
                COALESCE(SUM(CASE WHEN cost_kind = 'actual_estimate' AND cost_usd IS NOT NULL THEN cost_usd ELSE 0 END), 0) AS api_cost_usd
         FROM usage_ledger ${scopeAnd} local_day >= ? AND local_day <= ?
         GROUP BY local_day, g_key`,
      )
      .all(...scopeParams, chartStart, chartEnd) as Array<{
      local_day: string;
      g_key: string;
      tokens: number;
      api_cost_usd: number;
    }>;

    for (const row of seriesRows) {
      const bKey =
        bucketKind === 'day'
          ? row.local_day
          : bucketKind === 'week'
            ? weekStart(row.local_day)
            : row.local_day.slice(0, 7);
      const point = bucketMap.get(bKey);
      if (!point) continue;
      const tokens = Number(row.tokens ?? 0);
      const apiCost = Number(row.api_cost_usd ?? 0);
      const seriesKey = topKeySet.has(row.g_key) ? row.g_key : OTHER_SERIES_KEY;
      const val = metric === 'cost' ? apiCost : tokens;
      point.totalTokens += tokens;
      point.totalCostUsd += apiCost;
      point.values[seriesKey] = (point.values[seriesKey] ?? 0) + val;
    }
  }

  const legend: UsageSeriesLegendItem[] = topGroups.map((g, index) => ({
    key: g.key,
    label: g.label,
    colorIndex: index + 1,
    totalTokens: g.tokens,
    totalCostUsd: g.costUsd,
  }));
  if (hasOther) {
    const rest = sortedGroups.slice(MAX_SERIES_KEYS);
    legend.push({
      key: OTHER_SERIES_KEY,
      label: 'Other',
      colorIndex: 0,
      totalTokens: rest.reduce((s, r) => s + r.tokens, 0),
      totalCostUsd: rest.reduce((s, r) => s + r.costUsd, 0),
    });
  }

  // Build tool breakdown using a targeted SQL join instead of full-table `store.list('runs')`.
  const buildToolBreakdown = (): UsageBreakdownRow[] => {
    if (toolCalls <= 0) return [];
    type ToolAcc = {
      name: string;
      calls: number;
      errors: number;
      durations: number[];
    };
    const byTool = new Map<string, ToolAcc>();
    const joinConds = ["r.scope = 'runs'", 'u.tool_calls > 0', ...rangeConds.map((c) => `u.${c}`)];
    const runRows = db
      .prepare(
        `SELECT r.body
         FROM records r
         INNER JOIN usage_ledger u ON u.run_id = r.id
         WHERE ${joinConds.join(' AND ')}`,
      )
      .all(...rangeParams) as Array<{ body: string }>;
    for (const row of runRows) {
      let parsed: {
        steps?: Array<{ kind?: string; name?: string; status?: string; startedAt?: number; endedAt?: number }>;
      };
      try {
        parsed = JSON.parse(row.body) as typeof parsed;
      } catch {
        continue;
      }
      if (!Array.isArray(parsed.steps)) continue;
      for (const step of parsed.steps) {
        if (step.kind !== 'tool' || typeof step.name !== 'string' || !step.name) continue;
        const acc = byTool.get(step.name) ?? { name: step.name, calls: 0, errors: 0, durations: [] };
        acc.calls += 1;
        if (step.status === 'failed' || step.status === 'denied' || step.status === 'error') {
          acc.errors += 1;
        }
        if (typeof step.startedAt === 'number' && typeof step.endedAt === 'number' && step.endedAt >= step.startedAt) {
          acc.durations.push(step.endedAt - step.startedAt);
        }
        byTool.set(step.name, acc);
      }
    }
    const sorted = [...byTool.values()].sort((a, b) => b.calls - a.calls || b.errors - a.errors);
    const totalToolCalls = sorted.reduce((sum, item) => sum + item.calls, 0);
    return sorted.map((item, idx) => ({
      key: `tool:${item.name}`,
      label: item.name,
      secondary: item.errors > 0 ? `${item.errors} failed` : 'ok',
      colorIndex: idx < MAX_SERIES_KEYS ? idx + 1 : 0,
      runs: item.calls,
      todayTokens: 0,
      totalTokens: item.calls,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      share: totalToolCalls > 0 ? item.calls / totalToolCalls : 0,
      cacheHitRate: null,
      apiCostUsd: 0,
      subscriptionValueUsd: 0,
      unpricedRuns: 0,
      avgTtftMs: null,
      p50TtftMs: percentile(item.durations, 0.5, 0),
      p95TtftMs: percentile(item.durations, 0.95, 0),
      avgDurationMs:
        item.durations.length > 0
          ? Math.round(item.durations.reduce((s, v) => s + v, 0) / item.durations.length)
          : null,
      p50TokensPerSec: null,
      p95TokensPerSec: null,
      successRate: item.calls > 0 ? (item.calls - item.errors) / item.calls : null,
      errorCount: item.errors,
    }));
  };

  // Roll up all 6 standard breakdowns in-memory from the compact `compositeRows` SQL output.
  const buildBreakdown = (dim: UsageBreakdownDimension): UsageBreakdownRow[] => {
    if (dim === 'tools') return buildToolBreakdown();
    if (compositeRows.length === 0) return [];
    type Acc = {
      key: string;
      label: string;
      secondary?: string;
      harness?: string;
      executorKind?: 'bot' | 'flow';
      executorId?: string;
      runs: number;
      todayTokens: number;
      totalTokens: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      reasoningTokens: number;
      apiCostUsd: number;
      subscriptionValueUsd: number;
      unpricedRuns: number;
      ttftSum: number;
      ttftCount: number;
      durSum: number;
      durCount: number;
      ok: number;
      fail: number;
      fallbacks: number;
    };
    const map = new Map<string, Acc>();
    for (const row of compositeRows) {
      const key = dimKeyOf(dim, row);
      let label: string;
      let secondary: string | undefined;
      let harness: string | undefined = row.harness ?? undefined;
      let executorKind: 'bot' | 'flow' | undefined;
      let executorId: string | undefined;

      if (dim === 'model') {
        label = row.model_id ?? 'unknown';
        secondary = row.connection_name ?? row.provider_key ?? undefined;
      } else if (dim === 'provider') {
        label = row.connection_name ?? row.provider_key ?? row.harness ?? 'unknown';
        secondary = row.harness ?? undefined;
      } else if (dim === 'harness') {
        const h = row.harness ?? 'unknown';
        label = h;
        harness = h;
      } else if (dim === 'executor') {
        label = resolveExecName(row.executor_kind, row.executor_id, row.executor_name);
        executorKind = row.executor_kind;
        executorId = row.executor_id;
        secondary = row.executor_kind === 'bot' ? 'BOT' : 'Flow';
        harness = undefined;
      } else if (dim === 'routing') {
        const decision = row.dispatch_decision ?? 'direct';
        label = row.route_name ?? (decision === 'direct' ? 'Direct selection' : decision);
        secondary = decision;
        harness = undefined;
      } else {
        label = row.trigger_kind;
        harness = undefined;
      }

      const acc = map.get(key) ?? {
        key,
        label,
        secondary,
        harness,
        executorKind,
        executorId,
        runs: 0,
        todayTokens: 0,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        apiCostUsd: 0,
        subscriptionValueUsd: 0,
        unpricedRuns: 0,
        ttftSum: 0,
        ttftCount: 0,
        durSum: 0,
        durCount: 0,
        ok: 0,
        fail: 0,
        fallbacks: 0,
      };
      acc.runs += Number(row.runs ?? 0);
      acc.todayTokens += Number(row.today_tokens ?? 0);
      acc.totalTokens += Number(row.total_tokens ?? 0);
      acc.inputTokens += Number(row.input_tokens ?? 0);
      acc.outputTokens += Number(row.output_tokens ?? 0);
      acc.cacheReadTokens += Number(row.cache_read_tokens ?? 0);
      acc.cacheWriteTokens += Number(row.cache_write_tokens ?? 0);
      acc.reasoningTokens += Number(row.reasoning_tokens ?? 0);
      acc.apiCostUsd += Number(row.api_cost_usd ?? 0);
      acc.subscriptionValueUsd += Number(row.subscription_value_usd ?? 0);
      acc.unpricedRuns += Number(row.unpriced_runs ?? 0);
      acc.ttftSum += Number(row.ttft_sum ?? 0);
      acc.ttftCount += Number(row.ttft_count ?? 0);
      acc.durSum += Number(row.dur_sum ?? 0);
      acc.durCount += Number(row.dur_count ?? 0);
      acc.ok += Number(row.ok_count ?? 0);
      acc.fail += Number(row.fail_count ?? 0);
      acc.fallbacks += Number(row.fallback_count ?? 0);
      map.set(key, acc);
    }

    const sorted = [...map.values()].sort((a, b) =>
      dim === 'routing'
        ? b.runs - a.runs || b.fail - a.fail
        : metric === 'cost'
          ? b.apiCostUsd - a.apiCostUsd || b.totalTokens - a.totalTokens
          : b.totalTokens - a.totalTokens || b.runs - a.runs,
    );
    const denom =
      dim === 'routing'
        ? sorted.reduce((s, r) => s + r.runs, 0)
        : metric === 'cost'
          ? sorted.reduce((s, r) => s + r.apiCostUsd, 0)
          : sorted.reduce((s, r) => s + r.totalTokens, 0);

    const ttftByKey = dimTtftHist.get(dim)!;
    const tpsByKey = dimTpsHist.get(dim)!;

    return sorted.map((item, idx) => ({
      key: item.key,
      label: item.label,
      secondary: item.secondary,
      harness: item.harness,
      executorKind: item.executorKind,
      executorId: item.executorId,
      colorIndex: idx < MAX_SERIES_KEYS ? idx + 1 : 0,
      runs: item.runs,
      todayTokens: item.todayTokens,
      totalTokens: item.totalTokens,
      inputTokens: item.inputTokens,
      outputTokens: item.outputTokens,
      cacheReadTokens: item.cacheReadTokens,
      cacheWriteTokens: item.cacheWriteTokens,
      reasoningTokens: item.reasoningTokens,
      share:
        denom > 0
          ? (dim === 'routing' ? item.runs : metric === 'cost' ? item.apiCostUsd : item.totalTokens) / denom
          : 0,
      cacheHitRate: computeCacheHitRate(item.inputTokens, item.cacheReadTokens, item.cacheWriteTokens),
      apiCostUsd: item.apiCostUsd,
      subscriptionValueUsd: item.subscriptionValueUsd,
      unpricedRuns: item.unpricedRuns,
      avgTtftMs: item.ttftCount > 0 ? Math.round(item.ttftSum / item.ttftCount) : null,
      p50TtftMs: weightedPercentile(ttftByKey.get(item.key), 0.5, 0),
      p95TtftMs: weightedPercentile(ttftByKey.get(item.key), 0.95, 0),
      avgDurationMs: item.durCount > 0 ? Math.round(item.durSum / item.durCount) : null,
      p50TokensPerSec: weightedPercentile(tpsByKey.get(item.key), 0.5, 1),
      p95TokensPerSec: weightedPercentile(tpsByKey.get(item.key), 0.95, 1),
      successRate: item.ok + item.fail > 0 ? item.ok / (item.ok + item.fail) : null,
      errorCount: item.fail,
      fallbackCount: item.fallbacks,
    }));
  };

  // Fetch only the requested page of runs via SQL LIMIT / OFFSET (supporting optional failed-only filter).
  const runsConds = [...rangeConds];
  if (filter.statusFilter === 'failed') {
    runsConds.push("status IN ('failed', 'interrupted')");
  }
  const runsWhere = runsConds.length ? `WHERE ${runsConds.join(' AND ')}` : '';
  const runsTotal =
    filter.statusFilter === 'failed'
      ? Number(
          (
            db.prepare(`SELECT COUNT(*) AS count FROM usage_ledger ${runsWhere}`).get(...rangeParams) as
              | { count?: number }
              | undefined
          )?.count ?? 0,
        )
      : runCount;

  const pagedLedgerRows = db
    .prepare(
      `SELECT run_id, occurred_at, local_day, executor_kind, executor_id, executor_name, session_id,
              trigger_kind, status, error_code, connection_id, connection_name, provider_key, harness,
              model_id, route_id, route_name, dispatch_decision, billing_kind, input_tokens, output_tokens,
              cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens, incomplete_usage,
              cost_kind, cost_usd, pricing_source, ttft_ms, duration_ms, generation_ms,
              tool_calls, tool_errors, child_runs, backfilled
       FROM usage_ledger ${runsWhere}
       ORDER BY occurred_at DESC
       LIMIT ? OFFSET ?`,
    )
    .all(...rangeParams, limit, offset) as unknown as LedgerRow[];

  const pagedRuns: UsageRunRow[] = pagedLedgerRows.map((row) => {
    const outTok = (row.output_tokens ?? 0) + (row.reasoning_tokens ?? 0);
    const tps =
      row.generation_ms !== null && row.generation_ms >= 100 && outTok > 0
        ? Math.round((outTok / (row.generation_ms / 1000)) * 10) / 10
        : null;
    return {
      runId: row.run_id,
      occurredAt: row.occurred_at,
      localDay: row.local_day,
      executorKind: row.executor_kind,
      executorId: row.executor_id,
      executorName: resolveExecName(row.executor_kind, row.executor_id, row.executor_name),
      sessionId: row.session_id ?? undefined,
      triggerKind: row.trigger_kind,
      status: row.status,
      errorCode: row.error_code ?? undefined,
      connectionId: row.connection_id ?? undefined,
      connectionName: row.connection_name ?? undefined,
      providerKey: row.provider_key ?? undefined,
      harness: row.harness ?? undefined,
      modelId: row.model_id ?? undefined,
      routeName: row.route_name ?? undefined,
      dispatchDecision: row.dispatch_decision ?? undefined,
      billingKind: row.billing_kind,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      cacheReadTokens: row.cache_read_tokens,
      cacheWriteTokens: row.cache_write_tokens,
      reasoningTokens: row.reasoning_tokens,
      totalTokens: row.total_tokens,
      incompleteUsage: row.incomplete_usage === 1,
      costKind: row.cost_kind,
      costUsd: row.cost_usd,
      pricingSource: row.pricing_source,
      ttftMs: row.ttft_ms,
      durationMs: row.duration_ms,
      tokensPerSec: tps,
      toolCalls: row.tool_calls,
      toolErrors: row.tool_errors,
      childRuns: row.child_runs,
    };
  });

  const backfillMeta = store.get<Item & { collectionStartedAt?: string }>('settings', 'usage_backfill_v1');
  const collectionStartedAt =
    typeof backfillMeta?.collectionStartedAt === 'string'
      ? backfillMeta.collectionStartedAt
      : new Date(now).toISOString();

  const preferences = readUsagePreferences(store);
  const budgetStatus: UsageBudgetStatus = {
    dailySpentUsd: todayApiCostUsd,
    monthlySpentUsd: monthApiCostUsd,
    dailyBudgetUsd: preferences.dailyBudgetUsd,
    monthlyBudgetUsd: preferences.monthlyBudgetUsd,
    dailyState: evaluateBudgetState(todayApiCostUsd, preferences.dailyBudgetUsd),
    monthlyState: evaluateBudgetState(monthApiCostUsd, preferences.monthlyBudgetUsd),
  };
  const catalogMeta = readPricingCatalogMeta(options.root);
  const overrideCount = countUserPriceOverrides(store);
  const pricingStatus: UsagePricingStatus = {
    source: catalogMeta.source,
    updatedAt: catalogMeta.updatedAt,
    modelCount: catalogMeta.modelCount,
    overrideCount,
    unpricedRuns: unpricedCount,
    etag: catalogMeta.etag,
  };

  return {
    todayKey,
    generatedAt: now,
    range,
    metric,
    groupBy,
    bucketKind,
    totals,
    integrity: {
      collectionStartedAt,
      earliestDay,
      unpricedCount,
      incompleteCount,
      backfilledCount,
      pricingSourceLabel: catalogMeta.source === 'cached' ? 'models.dev cached catalog' : 'Bundled offline catalog',
      overrideCount,
    },
    heatmap: {
      mode: heatmapMode,
      days: heatmapDays,
    },
    series: {
      legend,
      points: [...bucketMap.values()],
    },
    breakdowns: {
      model: buildBreakdown('model'),
      provider: buildBreakdown('provider'),
      harness: buildBreakdown('harness'),
      executor: buildBreakdown('executor'),
      trigger: buildBreakdown('trigger'),
      routing: buildBreakdown('routing'),
      tools: buildBreakdown('tools'),
    },
    runs: {
      total: runsTotal,
      items: pagedRuns,
    },
    quotas: queryUsageQuotas(store, options.reportsQuotaFor, now),
    preferences,
    budgetStatus,
    pricingStatus,
    availableHarnesses,
    availableTriggers,
  };
}
