import type { Data, Handlers, Run } from '../../shared/host';
import type {
  UsageBreakdownDimension,
  UsageDisplayCurrency,
  UsageExportResult,
  UsageGroupBy,
  UsageMetric,
  UsagePreferences,
  UsagePricingStatus,
  UsageQueryFilter,
  UsageRange,
  UsageRetentionDays,
} from '../../shared/usage';
import type { WorkspaceStore } from '../storage/sqlite';
import { registerStoreDataRoot } from '../models/metadata-catalog';
import { supportsConnectionQuota } from '../models/quota-providers';
import { createQuotaRefreshScheduler } from '../models/quota-scheduler';
import type { Connection } from '../models/types';
import { queryUsageDashboard, queryUsageQuotas, readUsagePreferences } from './analytics';
import { MODELS_DEV_CATALOG_SCHEMA_VERSION, readPricingCatalogMeta, syncModelsDevPricingCatalog } from './catalog-sync';
import { serializeUsageExportCsv, serializeUsageExportJson } from './export';
import {
  backfillLegacyRuns,
  clearUsageLedger,
  pruneUsageLedger,
  recordRunToLedger,
  repriceUnpricedLedgerRows,
} from './ledger';
import { countUserPriceOverrides, loadCachedPricingCatalog } from './pricing';

const VALID_RANGES = new Set(['today', '7d', '30d', 'all']);
const VALID_METRICS = new Set<UsageMetric>(['tokens', 'cost']);
const VALID_GROUPS = new Set<UsageGroupBy>(['model', 'provider', 'harness', 'trigger']);
const VALID_DIMS = new Set<UsageBreakdownDimension>([
  'model',
  'provider',
  'harness',
  'executor',
  'trigger',
  'routing',
  'tools',
]);

function parseRange(value: unknown): UsageRange {
  if (typeof value === 'string') {
    if (VALID_RANGES.has(value)) return value as UsageRange;
    if (/^day:\d{4}-\d{2}-\d{2}$/u.test(value)) return value as UsageRange;
  }
  return '30d';
}

function parseFilter(input: Data): UsageQueryFilter {
  const executorKind = input.executorKind === 'bot' || input.executorKind === 'flow' ? input.executorKind : 'all';
  const metric: UsageMetric =
    typeof input.metric === 'string' && VALID_METRICS.has(input.metric as UsageMetric)
      ? (input.metric as UsageMetric)
      : 'tokens';
  const groupBy: UsageGroupBy =
    typeof input.groupBy === 'string' && VALID_GROUPS.has(input.groupBy as UsageGroupBy)
      ? (input.groupBy as UsageGroupBy)
      : 'model';
  const limit = typeof input.limit === 'number' && Number.isFinite(input.limit) ? Math.round(input.limit) : 25;
  const offset = typeof input.offset === 'number' && Number.isFinite(input.offset) ? Math.round(input.offset) : 0;
  return {
    range: parseRange(input.range),
    executorKind,
    ...(typeof input.executorId === 'string' && input.executorId ? { executorId: input.executorId } : {}),
    ...(typeof input.principalId === 'string' && input.principalId ? { principalId: input.principalId } : {}),
    ...(typeof input.harness === 'string' && input.harness ? { harness: input.harness } : {}),
    ...(typeof input.trigger === 'string' && input.trigger ? { trigger: input.trigger } : {}),
    metric,
    groupBy,
    limit,
    offset,
  };
}

export interface UsageServiceOptions {
  root?: string;
  refreshConnectionQuota?: (connectionId: string, force?: boolean) => Promise<void>;
  reportsQuotaFor?: (connection: Connection) => boolean;
  saveExportFile?: (
    defaultFileName: string,
    content: string,
    format: 'csv' | 'json',
  ) => Promise<{ saved: boolean; path?: string }>;
  fetchPricing?: typeof fetch;
  autoSyncCatalog?: boolean;
  autoRefreshQuotas?: boolean;
}

export function createUsageService(store: WorkspaceStore, options: UsageServiceOptions = {}) {
  if (!store.db) throw new Error('UsageService requires a SQLite-backed WorkspaceStore');
  const db = store.db;
  registerStoreDataRoot(store, options.root);
  let cachedCatalog = loadCachedPricingCatalog(options.root);
  const reportsQuotaFor = options.reportsQuotaFor ?? supportsConnectionQuota;
  const quotaScheduler = options.refreshConnectionQuota
    ? createQuotaRefreshScheduler({
        store,
        refreshConnectionQuota: options.refreshConnectionQuota,
        reportsQuotaFor,
      })
    : undefined;
  if (quotaScheduler && options.autoRefreshQuotas) {
    quotaScheduler.start();
  }
  let closed = false;
  const shutdownAbort = new AbortController();

  function getPricingStatus(): UsagePricingStatus {
    const meta = readPricingCatalogMeta(options.root);
    const unpricedRow = db
      .prepare("SELECT COUNT(*) AS count FROM usage_ledger WHERE cost_kind = 'unpriced' AND total_tokens > 0")
      .get() as { count?: number } | undefined;
    return {
      source: meta.source,
      updatedAt: meta.updatedAt,
      modelCount: meta.modelCount,
      overrideCount: countUserPriceOverrides(store),
      unpricedRuns: Number(unpricedRow?.count ?? 0),
      etag: meta.etag,
    };
  }

  function applyRetentionIfConfigured(): number {
    const prefs = readUsagePreferences(store);
    if (prefs.retentionDays > 0) {
      return pruneUsageLedger(db, prefs.retentionDays);
    }
    return 0;
  }

  const handlers: Handlers = {
    'usage.dashboard': (input) =>
      queryUsageDashboard(db, store, parseFilter(input), { root: options.root, reportsQuotaFor }),
    'usage.summary': (input) => {
      const dto = queryUsageDashboard(db, store, parseFilter(input), { root: options.root, reportsQuotaFor });
      return {
        todayKey: dto.todayKey,
        generatedAt: dto.generatedAt,
        range: dto.range,
        metric: dto.metric,
        groupBy: dto.groupBy,
        bucketKind: dto.bucketKind,
        totals: dto.totals,
        integrity: dto.integrity,
        heatmap: dto.heatmap,
        series: dto.series,
        preferences: dto.preferences,
        budgetStatus: dto.budgetStatus,
        pricingStatus: dto.pricingStatus,
      };
    },
    'usage.breakdown': (input) => {
      const dto = queryUsageDashboard(db, store, parseFilter(input), { root: options.root, reportsQuotaFor });
      const dim =
        typeof input.dimension === 'string' && VALID_DIMS.has(input.dimension as UsageBreakdownDimension)
          ? (input.dimension as UsageBreakdownDimension)
          : undefined;
      return dim ? dto.breakdowns[dim] : dto.breakdowns;
    },
    'usage.runs': (input) =>
      queryUsageDashboard(db, store, parseFilter(input), { root: options.root, reportsQuotaFor }).runs,
    'usage.quotas': async (input) => {
      const force = input.forceRefresh === true;
      const refreshIfStale = !force && input.refreshIfStale === true;
      const current = queryUsageQuotas(store, reportsQuotaFor);
      if ((force || refreshIfStale) && options.refreshConnectionQuota) {
        const targets = current.filter((item) => {
          if (!item.reportsQuota) return false;
          if (force) return true;
          return item.stale === true || item.windows.length === 0;
        });
        if (targets.length === 0) return current;
        const settled = await Promise.allSettled(
          targets.map((item) => options.refreshConnectionQuota!(item.connectionId, force)),
        );
        const errorByConnection = new Map<string, string>();
        settled.forEach((result, idx) => {
          if (result.status === 'rejected') {
            const reason = result.reason;
            const details =
              reason && typeof reason === 'object' && 'details' in reason
                ? (reason as { details?: Record<string, unknown> }).details
                : undefined;
            // Passive `refreshIfStale` skips connections currently in failure backoff without
            // surfacing transient throttle errors as hard UI failures.
            if (refreshIfStale && details?.backoff === true) return;
            const code =
              reason &&
              typeof reason === 'object' &&
              'code' in reason &&
              typeof (reason as { code?: unknown }).code === 'string'
                ? (reason as { code: string }).code
                : 'MODEL_QUOTA_UNAVAILABLE';
            errorByConnection.set(targets[idx]!.connectionId, code);
          }
        });
        cachedTraySummary = undefined;
        return queryUsageQuotas(store, reportsQuotaFor).map((item) => {
          const refreshError = errorByConnection.get(item.connectionId);
          return refreshError ? { ...item, refreshError } : item;
        });
      }
      return current;
    },
    'usage.pricingStatus': () => getPricingStatus(),
    'usage.refreshPricing': async () => {
      const sync = await syncModelsDevPricingCatalog({
        root: options.root,
        fetchFn: options.fetchPricing,
        signal: shutdownAbort.signal,
      });
      if (closed) {
        return {
          updated: sync.updated,
          notModified: sync.notModified,
          repricedRuns: 0,
          ...(sync.error ? { error: sync.error } : {}),
          status: getPricingStatus(),
        };
      }
      cachedCatalog = loadCachedPricingCatalog(options.root);
      const repricedRuns = cachedCatalog.size > 0 ? repriceUnpricedLedgerRows(db, store, cachedCatalog) : 0;
      return {
        updated: sync.updated,
        notModified: sync.notModified,
        repricedRuns,
        ...(sync.error ? { error: sync.error } : {}),
        status: getPricingStatus(),
      };
    },
    'usage.getPreferences': () => readUsagePreferences(store),
    'usage.setPreferences': (input) => {
      const current = readUsagePreferences(store);
      const currency: UsageDisplayCurrency =
        input.currency === 'CNY' ? 'CNY' : input.currency === 'USD' ? 'USD' : current.currency;
      const retentionDays: UsageRetentionDays =
        input.retentionDays === 0 ||
        input.retentionDays === 30 ||
        input.retentionDays === 90 ||
        input.retentionDays === 365
          ? input.retentionDays
          : current.retentionDays;
      const parseBudget = (val: unknown, fallback: number | null): number | null => {
        if (val === undefined) return fallback;
        if (val === null || val === '' || val === 0) return null;
        const num = Number(val);
        if (!Number.isFinite(num) || num <= 0) return null;
        return Math.min(100_000, Math.round(num * 10_000) / 10_000);
      };
      const next: UsagePreferences = {
        currency,
        retentionDays,
        dailyBudgetUsd: parseBudget(input.dailyBudgetUsd, current.dailyBudgetUsd),
        monthlyBudgetUsd: parseBudget(input.monthlyBudgetUsd, current.monthlyBudgetUsd),
      };
      store.put('settings', { id: 'usage_preferences_v1', ...next, updatedAt: Date.now() });
      const prunedRuns = retentionDays > 0 ? pruneUsageLedger(db, retentionDays) : 0;
      return { preferences: next, prunedRuns };
    },
    'usage.setRetention': (input) => {
      const days = input.retentionDays;
      const retentionDays: UsageRetentionDays = days === 30 || days === 90 || days === 365 ? days : 0;
      const current = readUsagePreferences(store);
      const next: UsagePreferences = { ...current, retentionDays };
      store.put('settings', { id: 'usage_preferences_v1', ...next, updatedAt: Date.now() });
      const prunedRuns = retentionDays > 0 ? pruneUsageLedger(db, retentionDays) : 0;
      return { preferences: next, prunedRuns };
    },
    'usage.export': async (input) => {
      const format: 'csv' | 'json' = input.format === 'json' ? 'json' : 'csv';
      const filter = { ...parseFilter(input), limit: 50_000, offset: 0 };
      const dto = queryUsageDashboard(db, store, filter, { root: options.root, reportsQuotaFor });
      const content =
        format === 'json' ? serializeUsageExportJson(dto.runs.items) : serializeUsageExportCsv(dto.runs.items);
      const stamp = dto.todayKey.replace(/-/g, '');
      const defaultFileName = `TideHand-usage-${filter.range.replace(':', '-')}-${stamp}.${format}`;
      if (!options.saveExportFile) {
        const res: UsageExportResult & { content: string } = {
          saved: false,
          format,
          rows: dto.runs.items.length,
          content,
        };
        return res;
      }
      const saved = await options.saveExportFile(defaultFileName, content, format);
      const result: UsageExportResult = {
        saved: saved.saved,
        ...(saved.path ? { path: saved.path } : {}),
        format,
        rows: dto.runs.items.length,
      };
      return result;
    },
    'usage.clear': () => {
      cachedTraySummary = undefined;
      return clearUsageLedger(db);
    },
  };

  const TRAY_SUMMARY_TTL_MS = 2_000;
  let cachedTraySummary:
    | {
        at: number;
        value: { todayTokens: number; todayApiCostUsd: number; lowestQuotaRemainingPercent?: number };
      }
    | undefined;

  function getTraySummary(): { todayTokens: number; todayApiCostUsd: number; lowestQuotaRemainingPercent?: number } {
    const now = Date.now();
    if (cachedTraySummary && now - cachedTraySummary.at < TRAY_SUMMARY_TTL_MS) {
      return cachedTraySummary.value;
    }
    const dto = queryUsageDashboard(
      db,
      store,
      { range: 'today', limit: 1, offset: 0 },
      { root: options.root, reportsQuotaFor },
    );
    let lowest: number | undefined;
    for (const conn of dto.quotas) {
      if (conn.stale) continue;
      for (const win of conn.windows) {
        if (lowest === undefined || win.remaining < lowest) {
          lowest = win.remaining;
        }
      }
    }
    const value = {
      todayTokens: dto.totals.todayTokens,
      todayApiCostUsd: dto.totals.todayApiCostUsd,
      ...(lowest !== undefined ? { lowestQuotaRemainingPercent: Math.round(lowest) } : {}),
    };
    cachedTraySummary = { at: now, value };
    return value;
  }

  const CATALOG_AUTO_SYNC_TTL_MS = 24 * 60 * 60 * 1000;
  const CATALOG_AUTO_SYNC_INTERVAL_MS = 12 * 60 * 60 * 1000;
  let backgroundSyncInFlight: Promise<void> | undefined;
  let periodicSyncTimer: ReturnType<typeof setInterval> | undefined;

  function ensureFreshCatalog(): Promise<void> {
    if (closed || !options.root) return Promise.resolve();
    if (backgroundSyncInFlight) return backgroundSyncInFlight;
    const meta = readPricingCatalogMeta(options.root);
    const updatedMs = meta.updatedAt ? Date.parse(meta.updatedAt) : Number.NaN;
    const elapsed = Number.isFinite(updatedMs) ? Date.now() - updatedMs : Number.NaN;
    const isFresh =
      meta.source === 'cached' &&
      meta.schemaVersion === MODELS_DEV_CATALOG_SCHEMA_VERSION &&
      Number.isFinite(elapsed) &&
      elapsed >= 0 &&
      elapsed < CATALOG_AUTO_SYNC_TTL_MS;
    if (isFresh) return Promise.resolve();
    backgroundSyncInFlight = syncModelsDevPricingCatalog({
      root: options.root,
      fetchFn: options.fetchPricing,
      signal: shutdownAbort.signal,
    })
      .then((sync) => {
        if (!closed && sync.updated) {
          cachedCatalog = loadCachedPricingCatalog(options.root);
          if (cachedCatalog.size > 0) repriceUnpricedLedgerRows(db, store, cachedCatalog);
        }
      })
      .catch(() => {
        // Best-effort background catalog refresh; offline bundled specs remain active.
      })
      .finally(() => {
        backgroundSyncInFlight = undefined;
      });
    return backgroundSyncInFlight;
  }

  if (options.autoSyncCatalog && options.root) {
    void ensureFreshCatalog();
    periodicSyncTimer = setInterval(() => {
      void ensureFreshCatalog();
    }, CATALOG_AUTO_SYNC_INTERVAL_MS);
    periodicSyncTimer.unref?.();
  }

  return {
    handlers,
    backfill: () => {
      const inserted = backfillLegacyRuns(db, store, cachedCatalog);
      applyRetentionIfConfigured();
      cachedTraySummary = undefined;
      return inserted;
    },
    ensureFreshCatalog,
    close: () => {
      closed = true;
      quotaScheduler?.close();
      if (periodicSyncTimer) {
        clearInterval(periodicSyncTimer);
        periodicSyncTimer = undefined;
      }
      shutdownAbort.abort(new Error('usage_service_closed'));
    },
    getTraySummary,
    onRunSettled: (run: Run) => {
      try {
        recordRunToLedger(db, store, run, { cachedCatalog });
        cachedTraySummary = undefined;
      } catch {
        // Never allow analytics persistence failure to disrupt run settlement.
      }
      quotaScheduler?.onRunSettled(run);
    },
  };
}
