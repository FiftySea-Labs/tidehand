import { createEffect, createMemo, createSignal, Show } from 'solid-js';
import { hasQuotaReading } from '../../../shared/model-routing';
import type {
  UsageBreakdownDimension,
  UsageBreakdownRow,
  UsageDashboardDto,
  UsageDisplayCurrency,
  UsageExportResult,
  UsageGroupBy,
  UsageMetric,
  UsageQuotaConnectionView,
  UsageRange,
  UsageSeriesLegendItem,
} from '../../../shared/usage';
import { createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Empty } from '../../ui/components';
import { ErrorNotice, Loading } from '../../ui/live';
import { toast } from '../../ui/toast';
import { ActivityHeatmap } from './charts/ActivityHeatmap';
import { QuotaStrip } from './charts/QuotaStrip';
import { UsageBreakdownSection } from './UsageBreakdownSection';
import { type ActiveDrillFilterChip, UsageHeader, UsageHistoryControls } from './UsageHeader';
import { UsageHeroStage } from './UsageHeroStage';
import { UsageManageModal } from './UsageManageModal';
import { UsageRunsSection } from './UsageRunsSection';
import { harnessLabel, triggerLabel } from './usage-format';
import './usage.css';

const QUOTA_AUTO_REFRESH_INTERVAL_MS = 5 * 60_000;
const QUOTA_AUTO_REFRESH_CHECK_MS = 60_000;
const QUOTA_AUTO_REFRESH_MIN_GAP_MS = 60_000;

function extractQuotaConnections(raw: unknown): UsageQuotaConnectionView[] | undefined {
  if (Array.isArray(raw)) return raw as UsageQuotaConnectionView[];
  if (raw && typeof raw === 'object' && 'connections' in raw) {
    const conns = (raw as { connections?: unknown }).connections;
    if (Array.isArray(conns)) return conns as UsageQuotaConnectionView[];
  }
  return undefined;
}

export function UsageSettings(props: { desktop?: boolean }) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [range, setRange] = createSignal<UsageRange>('30d');
  const [metric, setMetric] = createSignal<UsageMetric>('tokens');
  const [groupBy, setGroupBy] = createSignal<UsageGroupBy>('model');
  const [executorKind, setExecutorKind] = createSignal<'all' | 'bot' | 'flow'>('all');
  const [harness, setHarness] = createSignal<string>('');
  const [modelFilter, setModelFilter] = createSignal<{ id: string; label: string } | null>(null);
  const [providerFilter, setProviderFilter] = createSignal<{ key: string; label: string } | null>(null);
  const [executorFilter, setExecutorFilter] = createSignal<{ kind: 'bot' | 'flow'; id: string; label: string } | null>(
    null,
  );
  const [triggerFilter, setTriggerFilter] = createSignal<{ key: string; label: string } | null>(null);
  const [failedOnly, setFailedOnly] = createSignal(false);
  const [breakdownTab, setBreakdownTab] = createSignal<UsageBreakdownDimension>('model');
  const [runLimit, setRunLimit] = createSignal(10);
  const [manageOpen, setManageOpen] = createSignal(false);
  const [quotaRefreshing, setQuotaRefreshing] = createSignal(false);
  const [quotaErrors, setQuotaErrors] = createSignal<Record<string, string>>({});
  const [liveQuotas, setLiveQuotas] = createSignal<UsageQuotaConnectionView[] | undefined>();
  const [pricingSyncing, setPricingSyncing] = createSignal(false);
  const [exporting, setExporting] = createSignal(false);
  let quotaReqSeq = 0;
  let quotaRefreshInFlight = false;
  let lastQuotaRefreshAttemptAt = 0;
  let lastQuotaHostKey = '';
  let latestQuotasRef: UsageQuotaConnectionView[] = [];
  const [budgetAnchorEl, setBudgetAnchorEl] = createSignal<HTMLButtonElement | undefined>();

  const selectedDay = () => (range().startsWith('day:') ? range().slice(4) : null);

  const dashboard = createHostQuery<UsageDashboardDto>(
    'usage.dashboard',
    () =>
      props.desktop
        ? {
            range: range(),
            metric: metric(),
            groupBy: groupBy(),
            executorKind: executorFilter()?.kind ?? executorKind(),
            ...(executorFilter() ? { executorId: executorFilter()!.id } : {}),
            ...(harness() ? { harness: harness() } : {}),
            ...(modelFilter() ? { modelId: modelFilter()!.id } : {}),
            ...(providerFilter() ? { providerKey: providerFilter()!.key } : {}),
            ...(triggerFilter() ? { trigger: triggerFilter()!.key } : {}),
            ...(failedOnly() ? { statusFilter: 'failed' as const } : {}),
            limit: runLimit(),
            offset: 0,
          }
        : undefined,
    true,
    { scopes: ['usage', 'runs', 'model_connection_quota'], debounceMs: 2_500 },
  );

  // Open Manage modal automatically when Settings search highlights the `usage.budget` target anchor.
  createEffect(
    () => (props.desktop ? budgetAnchorEl() : undefined),
    (el) => {
      if (!el || typeof MutationObserver === 'undefined') return;
      const check = () => {
        if (el.getAttribute('data-setting-highlighted') === 'true') {
          setManageOpen(true);
        }
      };
      check();
      const observer = new MutationObserver(check);
      observer.observe(el, { attributes: true, attributeFilter: ['data-setting-highlighted'] });
      return () => observer.disconnect();
    },
  );

  const handleDaySelect = (day: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(day)) return;
    setRunLimit(10);
    if (selectedDay() === day) setRange('30d');
    else setRange(`day:${day}`);
  };

  async function refreshQuotas(options?: { force?: boolean }) {
    if (!props.desktop || quotaRefreshInFlight) return;
    const force = options?.force !== false;
    const seq = ++quotaReqSeq;
    const prevObservedByConn = new Map(latestQuotasRef.map((item) => [item.connectionId, item.observedAt]));
    quotaRefreshInFlight = true;
    setQuotaRefreshing(true);
    lastQuotaRefreshAttemptAt = Date.now();
    try {
      const raw = await invoke<unknown>('usage.quotas', force ? { forceRefresh: true } : { refreshIfStale: true });
      if (seq !== quotaReqSeq) return;
      const updated = extractQuotaConnections(raw);
      let anySnapshotChanged = false;
      if (updated) {
        latestQuotasRef = updated;
        setLiveQuotas(updated);
        for (const item of updated) {
          if (item.observedAt !== prevObservedByConn.get(item.connectionId)) {
            anySnapshotChanged = true;
          }
        }
        setQuotaErrors((prevErrors) => {
          const nextErrors: Record<string, string> = {};
          for (const item of updated) {
            if (item.refreshError) {
              nextErrors[item.connectionId] = item.refreshError;
            } else if (!force && item.observedAt === prevObservedByConn.get(item.connectionId)) {
              const prior = prevErrors[item.connectionId];
              if (prior) nextErrors[item.connectionId] = prior;
            }
          }
          return nextErrors;
        });
      }
      if (force || anySnapshotChanged) {
        dashboard.refresh();
      }
    } catch {
      if (seq !== quotaReqSeq) return;
      if (force) setQuotaErrors({ __all__: 'MODEL_QUOTA_UNAVAILABLE' });
    } finally {
      if (seq === quotaReqSeq) {
        quotaRefreshInFlight = false;
        setQuotaRefreshing(false);
      }
    }
  }

  const displayedQuotas = () => liveQuotas() ?? dashboard.data()?.quotas ?? [];

  createEffect(
    () => remote.activeHost()?.hostId ?? 'local',
    (hostKey) => {
      if (hostKey !== lastQuotaHostKey) {
        lastQuotaHostKey = hostKey;
        quotaReqSeq += 1;
        quotaRefreshInFlight = false;
        lastQuotaRefreshAttemptAt = 0;
        latestQuotasRef = [];
        setQuotaRefreshing(false);
        setLiveQuotas(undefined);
        setQuotaErrors({});
      }
    },
  );

  createEffect(
    () => dashboard.data()?.quotas,
    (quotas) => {
      if (quotas && !quotaRefreshInFlight) {
        latestQuotasRef = quotas;
        setLiveQuotas(quotas);
      }
    },
  );

  createEffect(
    () => (props.desktop ? dashboard.data()?.quotas : undefined),
    (quotas) => {
      if (!quotas || quotaRefreshInFlight) return;
      const needsRefresh = quotas.some((item) => item.reportsQuota && (item.stale || !hasQuotaReading(item)));
      if (!needsRefresh) return;
      if (Date.now() - lastQuotaRefreshAttemptAt < QUOTA_AUTO_REFRESH_MIN_GAP_MS) return;
      void refreshQuotas({ force: false });
    },
  );

  createEffect(
    () => Boolean(props.desktop),
    (enabled) => {
      if (!enabled || typeof window === 'undefined' || typeof document === 'undefined') return;
      const refreshWhenDue = () => {
        if (document.hidden || quotaRefreshInFlight) return;
        const current = latestQuotasRef;
        if (!current.some((item) => item.reportsQuota)) return;
        if (Date.now() - lastQuotaRefreshAttemptAt >= QUOTA_AUTO_REFRESH_INTERVAL_MS) {
          void refreshQuotas({ force: false });
        }
      };
      const timer = window.setInterval(refreshWhenDue, QUOTA_AUTO_REFRESH_CHECK_MS);
      document.addEventListener('visibilitychange', refreshWhenDue);
      return () => {
        window.clearInterval(timer);
        document.removeEventListener('visibilitychange', refreshWhenDue);
      };
    },
  );

  const activeRows = (): UsageBreakdownRow[] => dashboard.data()?.breakdowns[breakdownTab()] ?? [];
  const currency = (): UsageDisplayCurrency => dashboard.data()?.preferences?.currency ?? 'USD';

  const drillChips = createMemo<ActiveDrillFilterChip[]>(() => {
    const chips: ActiveDrillFilterChip[] = [];
    const model = modelFilter();
    if (model) {
      chips.push({
        id: `model:${model.id}`,
        label: `${t('desktop.usage.model')}: ${model.label}`,
        onRemove: () => {
          setModelFilter(null);
          setRunLimit(10);
        },
      });
    }
    const provider = providerFilter();
    if (provider) {
      chips.push({
        id: `provider:${provider.key}`,
        label: `${t('desktop.usage.provider')}: ${provider.label}`,
        onRemove: () => {
          setProviderFilter(null);
          setRunLimit(10);
        },
      });
    }
    const exec = executorFilter();
    if (exec) {
      chips.push({
        id: `exec:${exec.kind}:${exec.id}`,
        label: `${exec.kind === 'bot' ? 'BOT' : t('desktop.nav.flow')}: ${exec.label}`,
        onRemove: () => {
          setExecutorFilter(null);
          setRunLimit(10);
        },
      });
    }
    const trig = triggerFilter();
    if (trig) {
      chips.push({
        id: `trigger:${trig.key}`,
        label: `${t('desktop.settingsCapabilities.source')}: ${trig.label}`,
        onRemove: () => {
          setTriggerFilter(null);
          setRunLimit(10);
        },
      });
    }
    const activeHarness = harness();
    if (activeHarness) {
      chips.push({
        id: `harness:${activeHarness}`,
        label: `${t('desktop.usage.engine')}: ${harnessLabel(activeHarness, t)}`,
        onRemove: () => {
          setHarness('');
          setRunLimit(10);
        },
      });
    }
    return chips;
  });

  function clearAllDrillFilters() {
    setModelFilter(null);
    setProviderFilter(null);
    setExecutorFilter(null);
    setTriggerFilter(null);
    setHarness('');
    setExecutorKind('all');
    setFailedOnly(false);
    setRunLimit(10);
  }

  function handleBreakdownDrillDown(dim: UsageBreakdownDimension, row: UsageBreakdownRow) {
    setRunLimit(10);
    if (dim === 'model' && row.label && row.label !== 'unknown') {
      setModelFilter({ id: row.label, label: row.label });
    } else if (dim === 'provider') {
      const sep = row.key.lastIndexOf(':');
      const key = sep > 0 ? row.key.slice(0, sep) : row.key;
      setProviderFilter({ key, label: row.label });
    } else if (dim === 'harness' && row.harness) {
      setHarness(row.harness);
    } else if (dim === 'executor' && row.executorKind && row.executorId) {
      setExecutorFilter({ kind: row.executorKind, id: row.executorId, label: row.label });
    } else if (dim === 'trigger') {
      setTriggerFilter({ key: row.key, label: triggerLabel(row.label, t) });
    }
  }

  function handleLegendDrillDown(item: UsageSeriesLegendItem) {
    if (item.key === '__other__') return;
    setRunLimit(10);
    const currentGroup = groupBy();
    if (currentGroup === 'model') {
      if (item.label && item.label !== 'unknown') {
        setModelFilter((cur) => (cur?.id === item.label ? null : { id: item.label, label: item.label }));
      }
    } else if (currentGroup === 'provider') {
      setProviderFilter((cur) => (cur?.key === item.key ? null : { key: item.key, label: item.label }));
    } else if (currentGroup === 'harness') {
      setHarness((cur) => (cur === item.key ? '' : item.key));
    } else if (currentGroup === 'trigger') {
      setTriggerFilter((cur) => (cur?.key === item.key ? null : { key: item.key, label: triggerLabel(item.label, t) }));
    }
  }

  async function updateUsagePreferences(patch: Record<string, unknown>, message?: string) {
    if (!props.desktop) return;
    await invoke('usage.setPreferences', patch);
    dashboard.refresh();
    if (message) toast.success(message);
  }

  async function syncPricingCatalog() {
    if (!props.desktop || pricingSyncing()) return;
    setPricingSyncing(true);
    try {
      const res = await invoke<{ updated: boolean; notModified: boolean; repricedRuns: number; error?: string }>(
        'usage.refreshPricing',
        {},
      );
      dashboard.refresh();
      if (res.error) {
        toast.warning(t('desktop.usage.pricingSyncUnavailableUsingOffline', { error: res.error }));
      } else if (res.notModified) {
        toast.info(t('desktop.usage.pricingCatalogIsAlreadyUp'));
      } else {
        toast.success(
          res.repricedRuns > 0
            ? t('desktop.usage.pricingSyncedRepriced', { count: res.repricedRuns })
            : t('desktop.usage.pricingSynced'),
        );
      }
    } finally {
      setPricingSyncing(false);
    }
  }

  async function exportUsage(format: 'csv' | 'json') {
    if (!props.desktop || exporting()) return;
    setExporting(true);
    try {
      const res = await invoke<UsageExportResult>('usage.export', {
        format,
        range: range(),
        executorKind: executorFilter()?.kind ?? executorKind(),
        ...(executorFilter() ? { executorId: executorFilter()!.id } : {}),
        ...(harness() ? { harness: harness() } : {}),
        ...(modelFilter() ? { modelId: modelFilter()!.id } : {}),
        ...(providerFilter() ? { providerKey: providerFilter()!.key } : {}),
        ...(triggerFilter() ? { trigger: triggerFilter()!.key } : {}),
      });
      if (res.saved) {
        toast.success(t('desktop.usage.exportedRowsTo', { rows: res.rows, p1: format.toUpperCase() }));
      }
    } finally {
      setExporting(false);
    }
  }

  return (
    <div class="usage-page">
      <UsageHeader
        desktop={props.desktop}
        loading={dashboard.loading()}
        canManage={Boolean(dashboard.data())}
        onOpenManage={() => {
          if (dashboard.data()) setManageOpen(true);
        }}
        onRefresh={() => {
          dashboard.refresh();
          void refreshQuotas({ force: false });
        }}
      />

      <Show
        when={props.desktop}
        fallback={<Empty icon="chart" compact label={t('desktop.usage.connectTheDesktopHostTo')} />}
      >
        <Loading active={dashboard.loading() && !dashboard.data()} />
        <ErrorNotice error={dashboard.error()} onRetry={dashboard.refresh} />

        <Show when={dashboard.data()}>
          {(data) => {
            const hasActivity = () => data().totals.runCount > 0 || data().heatmap.days.some((d) => d.runs > 0);
            return (
              <>
                <QuotaStrip
                  quotas={displayedQuotas()}
                  errors={quotaErrors()}
                  refreshing={quotaRefreshing()}
                  onRefresh={() => void refreshQuotas({ force: true })}
                />

                <section class="usage-history-section" aria-label={t('desktop.usage.usageHistory')}>
                  <UsageHistoryControls
                    desktop={props.desktop}
                    range={range()}
                    todayKey={data().todayKey}
                    metric={metric()}
                    currency={currency()}
                    executorKind={executorKind()}
                    harness={harness()}
                    availableHarnesses={data().availableHarnesses}
                    drillChips={drillChips()}
                    onMetricChange={setMetric}
                    onCurrencyChange={(next) => void updateUsagePreferences({ currency: next })}
                    onRangeChange={(next) => {
                      setRange(next);
                      setRunLimit(10);
                    }}
                    onExecutorKindChange={(next) => {
                      setExecutorFilter(null);
                      setExecutorKind(next);
                      setRunLimit(10);
                    }}
                    onHarnessChange={(next) => {
                      setHarness(next);
                      setRunLimit(10);
                    }}
                    onClearAllFilters={clearAllDrillFilters}
                  />

                  <Show
                    when={hasActivity() || drillChips().length > 0 || executorKind() !== 'all' || Boolean(harness())}
                    fallback={<Empty icon="chart" compact label={t('desktop.usage.noCompletedRunsYetUsage')} />}
                  >
                    <UsageHeroStage
                      totals={data().totals}
                      budgetStatus={data().budgetStatus}
                      seriesPoints={data().series.points}
                      seriesLegend={data().series.legend}
                      metric={metric()}
                      currency={currency()}
                      range={range()}
                      groupBy={groupBy()}
                      bucketKind={data().bucketKind}
                      selectedDay={selectedDay()}
                      hasRuns={hasActivity()}
                      onGroupByChange={setGroupBy}
                      onSelectDay={handleDaySelect}
                      onLegendClick={handleLegendDrillDown}
                    />

                    <ActivityHeatmap
                      mode={data().heatmap.mode}
                      days={data().heatmap.days}
                      metric={metric()}
                      currency={currency()}
                      streak={data().totals.streak}
                      selectedDay={selectedDay()}
                      onSelectDay={handleDaySelect}
                    />

                    <UsageBreakdownSection
                      dimension={breakdownTab()}
                      rows={activeRows()}
                      metric={metric()}
                      currency={currency()}
                      onDimensionChange={setBreakdownTab}
                      onDrillDown={handleBreakdownDrillDown}
                    />

                    <UsageRunsSection
                      runs={data().runs.items}
                      total={data().runs.total}
                      currency={currency()}
                      failedOnly={failedOnly()}
                      onFailedOnlyChange={(next) => {
                        setFailedOnly(next);
                        setRunLimit(10);
                      }}
                      onLoadMore={() => setRunLimit((n) => n + 20)}
                    />
                  </Show>
                </section>

                {/* Collapsible data integrity footer + budget search anchor */}
                <footer class="usage-footer">
                  <details class="usage-integrity-details">
                    <summary>
                      <span>{data().integrity.pricingSourceLabel}</span>
                      <Show when={data().integrity.unpricedCount > 0}>
                        <span>
                          {' · '}
                          {t('desktop.usage.unpricedRunsShownAs', {
                            unpricedCount: data().integrity.unpricedCount,
                          })}
                        </span>
                      </Show>
                    </summary>
                    <div class="usage-integrity-body muted">
                      <span>
                        {data().integrity.pricingSourceLabel}
                        {data().integrity.overrideCount > 0
                          ? t('desktop.usage.customOverrides', { overrideCount: data().integrity.overrideCount })
                          : ''}
                      </span>
                      <Show when={data().integrity.incompleteCount > 0}>
                        <span>
                          {t('desktop.usage.runsWithPartialTokenFields', {
                            incompleteCount: data().integrity.incompleteCount,
                          })}
                        </span>
                      </Show>
                      <Show when={data().integrity.backfilledCount > 0}>
                        <span>
                          {t('desktop.usage.historicalRunsBackfilledOnUpgrade', {
                            backfilledCount: data().integrity.backfilledCount,
                          })}
                        </span>
                      </Show>
                    </div>
                  </details>
                  <button
                    ref={setBudgetAnchorEl}
                    type="button"
                    class="text-link usage-footer-manage"
                    data-setting-target="usage.budget"
                    onClick={() => setManageOpen(true)}
                  >
                    {t('desktop.usage.pricingBudgetsData')}
                  </button>
                </footer>

                <Show when={manageOpen()}>
                  <UsageManageModal
                    preferences={data().preferences}
                    pricingStatus={data().pricingStatus}
                    pricingSyncing={pricingSyncing()}
                    exporting={exporting()}
                    onClose={() => setManageOpen(false)}
                    onUpdatePreferences={updateUsagePreferences}
                    onSyncPricing={syncPricingCatalog}
                    onExport={exportUsage}
                    onLedgerCleared={() => {
                      dashboard.refresh();
                      toast.success(t('desktop.usage.localUsageLedgerCleared'));
                      setManageOpen(false);
                    }}
                  />
                </Show>
              </>
            );
          }}
        </Show>
      </Show>
    </div>
  );
}
