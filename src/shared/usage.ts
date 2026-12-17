import type { QuotaBalance, RateWindow } from './model-routing';

export type BillingKind = 'api' | 'subscription' | 'local' | 'unknown';
export type CostKind = 'actual_estimate' | 'subscription_value' | 'free' | 'unpriced';
export type PricingSource = 'reported' | 'user_override' | 'catalog_cached' | 'catalog_bundled' | 'none';

export type UsageRange = 'today' | '7d' | '30d' | 'all' | `day:${string}`;
export type UsageMetric = 'tokens' | 'cost';
export type UsageDisplayCurrency = 'USD' | 'CNY';
export type UsageRetentionDays = 0 | 30 | 90 | 365;
export type UsageBreakdownDimension = 'model' | 'provider' | 'harness' | 'executor' | 'trigger' | 'routing' | 'tools';
export type UsageGroupBy = 'model' | 'provider' | 'harness' | 'trigger';

export interface UsagePreferences {
  currency: UsageDisplayCurrency;
  retentionDays: UsageRetentionDays;
  dailyBudgetUsd: number | null;
  monthlyBudgetUsd: number | null;
}

export interface UsageBudgetStatus {
  dailySpentUsd: number;
  monthlySpentUsd: number;
  dailyBudgetUsd: number | null;
  monthlyBudgetUsd: number | null;
  dailyState: 'ok' | 'warning' | 'exceeded';
  monthlyState: 'ok' | 'warning' | 'exceeded';
}

export interface UsagePricingStatus {
  source: 'cached' | 'bundled';
  updatedAt: string | null;
  modelCount: number;
  overrideCount: number;
  unpricedRuns: number;
  etag?: string | null;
}

export interface UsageExportResult {
  saved: boolean;
  path?: string;
  format: 'csv' | 'json';
  rows: number;
}

export interface UsageQueryFilter {
  range: UsageRange;
  executorKind?: 'all' | 'bot' | 'flow';
  executorId?: string;
  principalId?: string;
  harness?: string;
  modelId?: string;
  providerKey?: string;
  trigger?: string;
  statusFilter?: 'all' | 'failed';
  groupBy?: UsageGroupBy;
  metric?: UsageMetric;
  limit?: number;
  offset?: number;
}

export interface UsageQuotaWindowView extends RateWindow {
  label: string;
  paceRemainingPercent: number | null;
}

export interface UsageQuotaConnectionView {
  connectionId: string;
  connectionName: string;
  harness: string;
  providerKey?: string;
  accountLabel?: string;
  reportsQuota: boolean;
  observedAt?: number;
  /** True when the cached snapshot exceeded freshness TTL or crossed a window reset boundary. */
  stale?: boolean;
  blocked?: boolean;
  credits?: boolean;
  refreshError?: string;
  windows: UsageQuotaWindowView[];
  balances?: QuotaBalance[];
}

export interface UsageTotalsView {
  todayTokens: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  cacheHitRate: number | null;
  cacheSavingsUsd?: number | null;
  apiCostUsd: number;
  todayApiCostUsd: number;
  subscriptionValueUsd: number;
  runCount: number;
  succeededCount: number;
  failedCount: number;
  cancelledCount: number;
  successRate: number | null;
  avgTtftMs: number | null;
  p50TtftMs: number | null;
  p95TtftMs: number | null;
  avgDurationMs: number | null;
  avgTokensPerSec: number | null;
  p50TokensPerSec: number | null;
  p95TokensPerSec: number | null;
  modelCount: number;
  streak: { current: number; longest: number };
  toolCalls: number;
  toolErrors: number;
  childRuns: number;
  routedRuns: number;
  fallbackRuns: number;
  fallbackRate: number | null;
}

export interface UsageIntegrityView {
  collectionStartedAt: string;
  earliestDay: string | null;
  unpricedCount: number;
  incompleteCount: number;
  backfilledCount: number;
  pricingSourceLabel: string;
  overrideCount: number;
}

export interface UsageHeatmapDay {
  day: string;
  tokens: number;
  apiCostUsd: number;
  runs: number;
}

export interface UsageSeriesLegendItem {
  key: string;
  label: string;
  colorIndex: number;
  totalTokens: number;
  totalCostUsd: number;
}

export interface UsageSeriesPoint {
  bucket: string;
  label: string;
  startDay: string;
  endDay: string;
  totalTokens: number;
  totalCostUsd: number;
  values: Record<string, number>;
}

export interface UsageBreakdownRow {
  key: string;
  label: string;
  secondary?: string;
  harness?: string;
  executorKind?: 'bot' | 'flow';
  executorId?: string;
  colorIndex: number;
  runs: number;
  todayTokens: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  share: number;
  cacheHitRate: number | null;
  cacheSavingsUsd?: number | null;
  apiCostUsd: number;
  subscriptionValueUsd: number;
  unpricedRuns: number;
  avgTtftMs: number | null;
  p50TtftMs: number | null;
  p95TtftMs: number | null;
  avgDurationMs: number | null;
  p50TokensPerSec: number | null;
  p95TokensPerSec: number | null;
  successRate: number | null;
  errorCount?: number;
  fallbackCount?: number;
}

export interface UsageRunRow {
  runId: string;
  occurredAt: number;
  localDay: string;
  executorKind: 'bot' | 'flow';
  executorId: string;
  executorName: string;
  sessionId?: string;
  triggerKind: string;
  status: string;
  errorCode?: string;
  connectionId?: string;
  connectionName?: string;
  providerKey?: string;
  harness?: string;
  modelId?: string;
  routeName?: string;
  dispatchDecision?: string;
  billingKind: BillingKind;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number;
  incompleteUsage: boolean;
  costKind: CostKind;
  costUsd: number | null;
  pricingSource: PricingSource;
  ttftMs: number | null;
  durationMs: number | null;
  tokensPerSec: number | null;
  toolCalls: number;
  toolErrors: number;
  childRuns: number;
}

export interface UsageDashboardDto {
  todayKey: string;
  generatedAt: number;
  range: UsageRange;
  metric: UsageMetric;
  groupBy: UsageGroupBy;
  bucketKind: 'hour' | 'day' | 'week' | 'month';
  totals: UsageTotalsView;
  integrity: UsageIntegrityView;
  heatmap: {
    mode: 'short' | 'year';
    days: UsageHeatmapDay[];
  };
  series: {
    legend: UsageSeriesLegendItem[];
    points: UsageSeriesPoint[];
  };
  breakdowns: Record<UsageBreakdownDimension, UsageBreakdownRow[]>;
  runs: {
    total: number;
    items: UsageRunRow[];
  };
  quotas: UsageQuotaConnectionView[];
  preferences: UsagePreferences;
  budgetStatus: UsageBudgetStatus;
  pricingStatus: UsagePricingStatus;
  availableHarnesses: string[];
  availableTriggers: string[];
}
