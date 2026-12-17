import { createEffect, createSignal, For, Show } from 'solid-js';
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
  UsageRetentionDays,
} from '../../../shared/usage';
import { createHostQuery, invoke } from '../../app/host';
import { href } from '../../app/navigation';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Empty } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CommandButton, ErrorNotice, Loading, Status, timestamp } from '../../ui/live';
import { SelectMenu } from '../../ui/SelectMenu';
import { ActivityHeatmap } from './charts/ActivityHeatmap';
import { QuotaStrip } from './charts/QuotaStrip';
import { UsageBarChart } from './charts/UsageBarChart';
import {
  chartColorVar,
  formatCompactTokens,
  formatDurationMs,
  formatPercent,
  formatRunCost,
  formatUsd,
  harnessLabel,
  triggerLabel,
} from './usage-format';
import './usage.css';

type PresetRange = 'today' | '7d' | '30d' | 'all';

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
  const { language, t } = usePreferences();
  const remote = useRemoteContext();
  const [range, setRange] = createSignal<UsageRange>('30d');
  const [metric, setMetric] = createSignal<UsageMetric>('tokens');
  const [groupBy, setGroupBy] = createSignal<UsageGroupBy>('model');
  const [executorKind, setExecutorKind] = createSignal<'all' | 'bot' | 'flow'>('all');
  const [harness, setHarness] = createSignal<string>('');
  const [breakdownTab, setBreakdownTab] = createSignal<UsageBreakdownDimension>('model');
  const [runLimit, setRunLimit] = createSignal(20);
  const [quotaRefreshing, setQuotaRefreshing] = createSignal(false);
  const [quotaErrors, setQuotaErrors] = createSignal<Record<string, string>>({});
  const [liveQuotas, setLiveQuotas] = createSignal<UsageQuotaConnectionView[] | undefined>();
  const [pricingSyncing, setPricingSyncing] = createSignal(false);
  const [exporting, setExporting] = createSignal(false);
  const [actionMessage, setActionMessage] = createSignal('');
  const [dailyBudgetInput, setDailyBudgetInput] = createSignal('');
  const [monthlyBudgetInput, setMonthlyBudgetInput] = createSignal('');
  let quotaReqSeq = 0;
  let quotaRefreshInFlight = false;
  let lastQuotaRefreshAttemptAt = 0;
  let lastQuotaHostKey = '';
  let latestQuotasRef: UsageQuotaConnectionView[] = [];
  let budgetHydrated = false;

  const selectedDay = () => (range().startsWith('day:') ? range().slice(4) : null);
  const presetValue = (): PresetRange => (range().startsWith('day:') ? '30d' : (range() as PresetRange));

  const dashboard = createHostQuery<UsageDashboardDto>(
    'usage.dashboard',
    () =>
      props.desktop
        ? {
            range: range(),
            metric: metric(),
            groupBy: groupBy(),
            executorKind: executorKind(),
            ...(harness() ? { harness: harness() } : {}),
            limit: runLimit(),
            offset: 0,
          }
        : undefined,
    true,
    { scopes: ['usage', 'runs', 'model_connection_quota'], debounceMs: 2_500 },
  );

  const handleDaySelect = (day: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(day)) return;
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

  // Reset host-scoped quota overrides and invalidate in-flight probes when switching hosts.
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

  // Sync liveQuotas when dashboard delivers a newer snapshot.
  createEffect(
    () => dashboard.data()?.quotas,
    (quotas) => {
      if (quotas && !quotaRefreshInFlight) {
        latestQuotasRef = quotas;
        setLiveQuotas(quotas);
      }
    },
  );

  // Automatically refresh missing or stale subscription/balance quotas when opening Usage
  // (works for both local host and connected remote Mac host).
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

  // Keep visible Usage page fresh on a strict 5m cadence without polling while hidden.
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

  createEffect(
    () => dashboard.data()?.preferences,
    (prefs) => {
      if (!prefs || budgetHydrated) return;
      budgetHydrated = true;
      setDailyBudgetInput(prefs.dailyBudgetUsd ? String(prefs.dailyBudgetUsd) : '');
      setMonthlyBudgetInput(prefs.monthlyBudgetUsd ? String(prefs.monthlyBudgetUsd) : '');
    },
  );

  function flashMessage(msg: string) {
    setActionMessage(msg);
    setTimeout(() => setActionMessage(''), 3_500);
  }

  async function updateUsagePreferences(patch: Record<string, unknown>, message?: string) {
    if (!props.desktop) return;
    await invoke('usage.setPreferences', patch);
    dashboard.refresh();
    if (message) flashMessage(message);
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
        flashMessage(t('desktop.usage.pricingSyncUnavailableUsingOffline', { error: res.error }));
      } else if (res.notModified) {
        flashMessage(t('desktop.usage.pricingCatalogIsAlreadyUp'));
      } else {
        flashMessage(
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
        executorKind: executorKind(),
        ...(harness() ? { harness: harness() } : {}),
      });
      if (res.saved) {
        flashMessage(t('desktop.usage.exportedRowsTo', { rows: res.rows, p1: format.toUpperCase() }));
      }
    } finally {
      setExporting(false);
    }
  }

  const rowPrimaryLabel = (row: UsageBreakdownRow) => {
    if (breakdownTab() === 'trigger') return triggerLabel(row.label, t);
    if (breakdownTab() === 'harness') return harnessLabel(row.label, t);
    return row.label;
  };

  const rowTargetHref = (row: UsageBreakdownRow) => {
    if (row.executorKind === 'bot' && row.executorId) return href(`bots/${row.executorId}`);
    if (row.executorKind === 'flow' && row.executorId) return href(`flows/${row.executorId}`);
    return undefined;
  };

  return (
    <div class="usage-page">
      <header class="usage-header">
        <div class="usage-header-top">
          <h2>{t('desktop.usage.usageAnalytics')}</h2>
          <div class="usage-header-controls">
            <ChoiceGroup
              label={t('desktop.usage.primaryMetric')}
              value={metric()}
              onChange={setMetric}
              items={[
                { value: 'tokens', label: t('desktop.usage.tokens') },
                { value: 'cost', label: t('desktop.usage.estCost') },
              ]}
            />
            <Show when={props.desktop}>
              <ChoiceGroup<UsageDisplayCurrency>
                label={t('desktop.usage.displayCurrency')}
                value={currency()}
                onChange={(next) => void updateUsagePreferences({ currency: next })}
                items={[
                  { value: 'USD', label: 'USD $' },
                  { value: 'CNY', label: 'CNY ¥' },
                ]}
              />
            </Show>
            <button
              type="button"
              class="icon-button outlined"
              disabled={dashboard.loading()}
              aria-label={t('desktop.usage.refreshUsage')}
              title={t('desktop.usage.refreshUsage')}
              onClick={() => {
                dashboard.refresh();
                void refreshQuotas({ force: false });
              }}
            >
              <Icon name="refresh" />
            </button>
          </div>
        </div>

        <div class="usage-filter-bar">
          <ChoiceGroup
            label={t('desktop.usage.timeRange')}
            value={presetValue()}
            onChange={(next) => {
              setRange(next);
              setRunLimit(20);
            }}
            items={[
              { value: 'today', label: t('common.time.today') },
              { value: '7d', label: t('desktop.usage.7d') },
              { value: '30d', label: t('desktop.usage.30d') },
              { value: 'all', label: t('desktop.settingsRemote.all') },
            ]}
          />
          <label class="usage-date-picker">
            <span class="sr-only">{t('desktop.usage.exactDate')}</span>
            <input
              type="date"
              value={selectedDay() ?? ''}
              max={dashboard.data()?.todayKey}
              onInput={(e) => {
                const value = e.currentTarget.value;
                if (!value) setRange('30d');
                else if (!dashboard.data()?.todayKey || value <= dashboard.data()!.todayKey) setRange(`day:${value}`);
              }}
            />
          </label>
          <Show when={selectedDay()}>
            <button type="button" class="usage-clear-day" onClick={() => setRange('30d')}>
              <Icon name="close" />
              <span>{selectedDay()}</span>
            </button>
          </Show>
          <ChoiceGroup
            label={t('desktop.usage.executorScope')}
            value={executorKind()}
            onChange={(next) => {
              setExecutorKind(next);
              setRunLimit(20);
            }}
            items={[
              { value: 'all', label: t('desktop.settingsRemote.all') },
              { value: 'bot', label: 'BOT' },
              { value: 'flow', label: t('desktop.nav.flow') },
            ]}
          />
          <Show when={(dashboard.data()?.availableHarnesses.length ?? 0) > 1}>
            <SelectMenu
              variant="compact"
              align="end"
              class="usage-select"
              ariaLabel={t('desktop.usage.engineFilter')}
              value={harness()}
              options={[
                { value: '', label: t('desktop.usage.allEngines') },
                ...(dashboard.data()?.availableHarnesses ?? []).map((item) => ({
                  value: item,
                  label: harnessLabel(item, t),
                })),
              ]}
              onChange={(next) => setHarness(next)}
            />
          </Show>
        </div>
      </header>

      <Show
        when={props.desktop}
        fallback={<Empty icon="chart" compact label={t('desktop.usage.connectTheDesktopHostTo')} />}
      >
        <Loading active={dashboard.loading() && !dashboard.data()} />
        <ErrorNotice error={dashboard.error()} onRetry={dashboard.refresh} />

        <Show when={dashboard.data()}>
          {(data) => (
            <>
              <QuotaStrip
                quotas={displayedQuotas()}
                errors={quotaErrors()}
                refreshing={quotaRefreshing()}
                onRefresh={() => void refreshQuotas({ force: true })}
              />

              <Show when={data().budgetStatus.dailyState !== 'ok' || data().budgetStatus.monthlyState !== 'ok'}>
                <div
                  class={`usage-budget-banner ${data().budgetStatus.dailyState === 'exceeded' || data().budgetStatus.monthlyState === 'exceeded' ? 'danger' : 'warning'}`}
                  role="status"
                >
                  <span>
                    {data().budgetStatus.dailyState !== 'ok' && data().budgetStatus.dailyBudgetUsd
                      ? t('desktop.usage.dailyApiSpend', {
                          p0: formatUsd(data().budgetStatus.dailySpentUsd, false, currency()),
                          p1: formatUsd(data().budgetStatus.dailyBudgetUsd, false, currency()),
                        })
                      : ''}{' '}
                    {data().budgetStatus.monthlyState !== 'ok' && data().budgetStatus.monthlyBudgetUsd
                      ? t('desktop.usage.monthlyApiSpend', {
                          p0: formatUsd(data().budgetStatus.monthlySpentUsd, false, currency()),
                          p1: formatUsd(data().budgetStatus.monthlyBudgetUsd, false, currency()),
                        })
                      : ''}
                  </span>
                </div>
              </Show>

              {/* 5-cell KPI overview strip */}
              <section
                class="usage-kpi-strip"
                data-setting-target="usage.summary"
                aria-label={t('desktop.usage.overviewMetrics')}
              >
                <div class="usage-kpi-cell">
                  <span class="usage-kpi-label">{t('desktop.usage.totalTokens')}</span>
                  <strong class="usage-kpi-value">{formatCompactTokens(data().totals.totalTokens)}</strong>
                  <span class="usage-kpi-sub">
                    {t('desktop.usage.today')} {formatCompactTokens(data().totals.todayTokens)}
                  </span>
                </div>

                <div class="usage-kpi-cell">
                  <span class="usage-kpi-label">{t('desktop.usage.apiEstimate')}</span>
                  <strong class="usage-kpi-value">{formatUsd(data().totals.apiCostUsd, false, currency())}</strong>
                  <span class="usage-kpi-sub">
                    <Show
                      when={data().totals.subscriptionValueUsd > 0}
                      fallback={`${t('desktop.usage.today')} ${formatUsd(data().totals.todayApiCostUsd, false, currency())}`}
                    >
                      {t('desktop.usage.plan', {
                        p0: formatUsd(data().totals.subscriptionValueUsd, false, currency()),
                      })}
                    </Show>
                  </span>
                </div>

                <div class="usage-kpi-cell">
                  <span class="usage-kpi-label">{t('desktop.usage.cacheHitRate')}</span>
                  <strong class="usage-kpi-value">{formatPercent(data().totals.cacheHitRate)}</strong>
                  <span class="usage-kpi-sub">
                    {t('desktop.usage.streakDBestD', {
                      current: data().totals.streak.current,
                      longest: data().totals.streak.longest,
                    })}
                  </span>
                </div>

                <div class="usage-kpi-cell">
                  <span class="usage-kpi-label">{t('desktop.usage.successRate')}</span>
                  <strong class="usage-kpi-value">{formatPercent(data().totals.successRate)}</strong>
                  <span class="usage-kpi-sub">
                    {t('desktop.usage.runsModels', {
                      runCount: data().totals.runCount,
                      modelCount: data().totals.modelCount,
                    })}
                  </span>
                </div>

                <div class="usage-kpi-cell">
                  <span class="usage-kpi-label">{t('desktop.usage.ttftP50')}</span>
                  <strong class="usage-kpi-value">
                    {formatDurationMs(data().totals.p50TtftMs ?? data().totals.avgTtftMs)}
                  </strong>
                  <span class="usage-kpi-sub">
                    {[
                      data().totals.p95TtftMs !== null ? `P95 ${formatDurationMs(data().totals.p95TtftMs)}` : undefined,
                      data().totals.p50TokensPerSec !== null ? `${data().totals.p50TokensPerSec} tok/s` : undefined,
                    ]
                      .filter(Boolean)
                      .join(' · ') || formatDurationMs(data().totals.avgDurationMs)}
                  </span>
                </div>
              </section>

              <Show
                when={data().totals.runCount > 0 || data().heatmap.days.some((d) => d.runs > 0)}
                fallback={<Empty icon="chart" compact label={t('desktop.usage.noCompletedRunsYetUsage')} />}
              >
                <ActivityHeatmap
                  mode={data().heatmap.mode}
                  days={data().heatmap.days}
                  metric={metric()}
                  selectedDay={selectedDay()}
                  onSelectDay={handleDaySelect}
                />

                <UsageBarChart
                  points={data().series.points}
                  legend={data().series.legend}
                  metric={metric()}
                  groupBy={groupBy()}
                  bucketKind={data().bucketKind}
                  selectedDay={selectedDay()}
                  onGroupByChange={setGroupBy}
                  onSelectDay={handleDaySelect}
                />

                {/* Multi-dimensional breakdown */}
                <section class="usage-section">
                  <header class="usage-section-head">
                    <h3>{t('desktop.usage.breakdown')}</h3>
                    <ChoiceGroup
                      label={t('desktop.usage.breakdownDimension')}
                      value={breakdownTab()}
                      onChange={setBreakdownTab}
                      items={[
                        { value: 'model', label: t('desktop.usage.model') },
                        { value: 'provider', label: t('desktop.usage.provider') },
                        { value: 'harness', label: t('desktop.usage.engine') },
                        { value: 'executor', label: t('desktop.usage.botFlow') },
                        { value: 'trigger', label: t('desktop.settingsCapabilities.source') },
                        { value: 'routing', label: t('desktop.usage.routing') },
                        { value: 'tools', label: t('desktop.usage.tools') },
                      ]}
                    />
                  </header>

                  <Show
                    when={activeRows().length > 0}
                    fallback={<p class="muted usage-empty-inline">{t('desktop.usage.noMatchingRecordsInThis')}</p>}
                  >
                    <div class="usage-proportion-bar" aria-hidden="true">
                      <For each={activeRows()}>
                        {(row) => (
                          <span
                            style={{
                              width: `${Math.max(0.8, row.share * 100)}%`,
                              'background-color': chartColorVar(row.colorIndex),
                            }}
                            title={`${rowPrimaryLabel(row)} · ${formatPercent(row.share)}`}
                          />
                        )}
                      </For>
                    </div>

                    <div class="usage-table-wrap">
                      <table class="usage-table">
                        <thead>
                          <tr>
                            <th class="col-name">{t('desktop.usage.name')}</th>
                            <th>{breakdownTab() === 'tools' ? t('desktop.usage.calls') : t('desktop.usage.runs')}</th>
                            <th>
                              {breakdownTab() === 'tools'
                                ? t('desktop.usage.success')
                                : metric() === 'cost'
                                  ? t('desktop.usage.apiCost')
                                  : t('desktop.usage.tokens2')}
                            </th>
                            <th>{t('desktop.usage.share')}</th>
                            <th>{t('desktop.settingsModels.input')}</th>
                            <th>{t('desktop.settingsModels.output')}</th>
                            <th>{t('desktop.usage.reasoning')}</th>
                            <th>{t('desktop.usage.cache')}</th>
                            <th>{metric() === 'cost' ? t('desktop.usage.tokens2') : t('desktop.usage.estCost')}</th>
                            <th>
                              {breakdownTab() === 'tools' ? t('desktop.usage.p50P95') : t('desktop.usage.ttftP50P95')}
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          <For each={activeRows()}>
                            {(row) => {
                              const link = rowTargetHref(row);
                              return (
                                <tr>
                                  <td class="col-name">
                                    <span class="usage-name-cell">
                                      <span
                                        class="usage-swatch"
                                        style={{ 'background-color': chartColorVar(row.colorIndex) }}
                                      />
                                      <span class="usage-name-copy">
                                        <Show
                                          when={link}
                                          fallback={
                                            <strong title={rowPrimaryLabel(row)}>{rowPrimaryLabel(row)}</strong>
                                          }
                                        >
                                          <a class="usage-row-link" href={link!}>
                                            {rowPrimaryLabel(row)}
                                          </a>
                                        </Show>
                                        <Show when={row.secondary || row.harness}>
                                          <span class="muted usage-name-sub">
                                            {[
                                              row.secondary,
                                              row.harness && row.harness !== row.secondary
                                                ? harnessLabel(row.harness, t)
                                                : undefined,
                                            ]
                                              .filter(Boolean)
                                              .join(' · ')}
                                          </span>
                                        </Show>
                                      </span>
                                    </span>
                                  </td>
                                  <td class="usage-num">{row.runs.toLocaleString()}</td>
                                  <td class="usage-num strong">
                                    {breakdownTab() === 'tools'
                                      ? formatPercent(row.successRate)
                                      : metric() === 'cost'
                                        ? row.apiCostUsd > 0
                                          ? formatUsd(row.apiCostUsd, false, currency())
                                          : row.subscriptionValueUsd > 0
                                            ? `≈${formatUsd(row.subscriptionValueUsd, false, currency())}`
                                            : '—'
                                        : formatCompactTokens(row.totalTokens)}
                                  </td>
                                  <td class="usage-num muted">{formatPercent(row.share)}</td>
                                  <td class="usage-num">
                                    {breakdownTab() === 'tools' ? '—' : formatCompactTokens(row.inputTokens)}
                                  </td>
                                  <td class="usage-num">
                                    {breakdownTab() === 'tools' ? '—' : formatCompactTokens(row.outputTokens)}
                                  </td>
                                  <td class="usage-num muted">
                                    {breakdownTab() === 'tools' || row.reasoningTokens === 0
                                      ? '—'
                                      : formatCompactTokens(row.reasoningTokens)}
                                  </td>
                                  <td class="usage-num muted">
                                    {breakdownTab() === 'tools'
                                      ? '—'
                                      : `${formatCompactTokens(row.cacheReadTokens)} / ${formatCompactTokens(row.cacheWriteTokens)}`}
                                  </td>
                                  <td class="usage-num">
                                    {breakdownTab() === 'tools' ? (
                                      row.errorCount ? (
                                        `${row.errorCount} err`
                                      ) : (
                                        '0 err'
                                      )
                                    ) : metric() === 'cost' ? (
                                      formatCompactTokens(row.totalTokens)
                                    ) : row.apiCostUsd > 0 ? (
                                      formatUsd(row.apiCostUsd, false, currency())
                                    ) : row.subscriptionValueUsd > 0 ? (
                                      <span class="muted">{`≈${formatUsd(row.subscriptionValueUsd, false, currency())}`}</span>
                                    ) : (
                                      <span class="muted">—</span>
                                    )}
                                  </td>
                                  <td class="usage-num muted">
                                    {row.p50TtftMs !== null
                                      ? `${formatDurationMs(row.p50TtftMs)} / ${formatDurationMs(row.p95TtftMs)}`
                                      : formatDurationMs(row.avgDurationMs)}
                                  </td>
                                </tr>
                              );
                            }}
                          </For>
                        </tbody>
                      </table>
                    </div>
                  </Show>
                </section>

                {/* Run-level drilldown */}
                <section class="usage-section">
                  <header class="usage-section-head">
                    <div class="usage-section-title">
                      <h3>{t('desktop.usage.runDrilldown')}</h3>
                      <span class="muted">
                        {t('desktop.usage.showingOf', { count: data().runs.items.length, total: data().runs.total })}
                      </span>
                    </div>
                  </header>

                  <Show
                    when={data().runs.items.length > 0}
                    fallback={<p class="muted usage-empty-inline">{t('desktop.usage.noRunsInThisRange')}</p>}
                  >
                    <div class="usage-table-wrap">
                      <table class="usage-table usage-runs-table">
                        <thead>
                          <tr>
                            <th class="col-name">{t('desktop.usage.objectModel')}</th>
                            <th>{t('desktop.settingsCapabilities.source')}</th>
                            <th>{t('desktop.usage.status')}</th>
                            <th>{t('desktop.usage.tokens')}</th>
                            <th>{t('desktop.usage.cost')}</th>
                            <th>{t('desktop.usage.ttftDuration')}</th>
                            <th class="col-actions">{t('desktop.usage.jump')}</th>
                          </tr>
                        </thead>
                        <tbody>
                          <For each={data().runs.items}>
                            {(run) => {
                              const cost = () => formatRunCost(run.costKind, run.costUsd, t, currency());
                              const entityHref = () =>
                                run.executorKind === 'bot'
                                  ? href(`bots/${run.executorId}${run.sessionId ? `/${run.sessionId}` : ''}`)
                                  : href(`flows/${run.executorId}`);
                              return (
                                <tr>
                                  <td class="col-name">
                                    <div class="usage-name-copy">
                                      <strong>{run.executorName}</strong>
                                      <span class="muted usage-name-sub">
                                        {[
                                          run.modelId ?? '—',
                                          run.connectionName,
                                          run.routeName
                                            ? run.dispatchDecision === 'fallback'
                                              ? `${run.routeName} · ${t('desktop.usage.fallback')}`
                                              : run.routeName
                                            : undefined,
                                          timestamp(run.occurredAt, language()),
                                        ]
                                          .filter(Boolean)
                                          .join(' · ')}
                                      </span>
                                    </div>
                                  </td>
                                  <td class="muted">{triggerLabel(run.triggerKind, t)}</td>
                                  <td>
                                    <Status value={run.status} />
                                  </td>
                                  <td class="usage-num">
                                    <div>{formatCompactTokens(run.totalTokens)}</div>
                                    <Show
                                      when={
                                        (run.reasoningTokens && run.reasoningTokens > 0) ||
                                        (run.cacheReadTokens && run.cacheReadTokens > 0)
                                      }
                                    >
                                      <span class="muted usage-cell-sub">
                                        {[
                                          run.reasoningTokens && run.reasoningTokens > 0
                                            ? `${t('desktop.usage.reason')} ${formatCompactTokens(run.reasoningTokens)}`
                                            : undefined,
                                          run.cacheReadTokens && run.cacheReadTokens > 0
                                            ? `${t('desktop.operations.cache')} ${formatCompactTokens(run.cacheReadTokens)}`
                                            : undefined,
                                        ]
                                          .filter(Boolean)
                                          .join(' · ')}
                                      </span>
                                    </Show>
                                  </td>
                                  <td class="usage-num">
                                    <div>{cost().primary}</div>
                                    <Show when={cost().secondary}>
                                      <span class="muted usage-cell-sub">{cost().secondary}</span>
                                    </Show>
                                  </td>
                                  <td class="usage-num muted">
                                    <div>
                                      {formatDurationMs(run.ttftMs)} / {formatDurationMs(run.durationMs)}
                                    </div>
                                    <Show when={run.tokensPerSec !== null}>
                                      <span class="usage-cell-sub">{run.tokensPerSec} tok/s</span>
                                    </Show>
                                  </td>
                                  <td class="col-actions">
                                    <div class="usage-row-actions">
                                      <a class="text-link" href={entityHref()}>
                                        {run.executorKind === 'bot' ? t('desktop.usage.chat') : t('desktop.nav.flow')}
                                      </a>
                                      <a class="text-link" href={href(`runs/${run.runId}`)}>
                                        {t('desktop.usage.evidence')}
                                      </a>
                                    </div>
                                  </td>
                                </tr>
                              );
                            }}
                          </For>
                        </tbody>
                      </table>
                    </div>
                    <Show when={data().runs.total > data().runs.items.length}>
                      <div class="usage-load-more">
                        <button type="button" class="action" onClick={() => setRunLimit((n) => n + 25)}>
                          {t('desktop.usage.loadMoreRuns')}
                        </button>
                      </div>
                    </Show>
                  </Show>
                </section>

                {/* Pricing, budget & data governance */}
                <RemoteLockBox>
                  <section class="usage-section" data-setting-target="usage.budget">
                    <header class="usage-section-head">
                      <h3>{t('desktop.usage.pricingBudgetsData')}</h3>
                      <Show when={actionMessage()}>
                        <span class="muted">{actionMessage()}</span>
                      </Show>
                    </header>
                    <div class="settings-rows">
                      <div class="setting-row">
                        <span>
                          {data().pricingStatus.source === 'cached'
                            ? t('desktop.usage.modelsDevCatalogModels', { modelCount: data().pricingStatus.modelCount })
                            : t('desktop.usage.bundledOfflinePricingBaseline')}
                        </span>
                        <Action disabled={pricingSyncing()} onClick={() => void syncPricingCatalog()}>
                          {pricingSyncing() ? t('desktop.usage.syncing') : t('desktop.usage.syncModelsDev')}
                        </Action>
                      </div>
                      <div class="setting-row">
                        <span>{t('desktop.usage.retentionPeriod2')}</span>
                        <ChoiceGroup
                          label={t('desktop.usage.retentionPeriod2')}
                          value={String(data().preferences.retentionDays)}
                          onChange={(val) =>
                            void updateUsagePreferences(
                              { retentionDays: Number(val) as UsageRetentionDays },
                              t('desktop.usage.usageRetentionUpdated'),
                            )
                          }
                          items={[
                            { value: '30', label: t('desktop.usage.30d') },
                            { value: '90', label: t('desktop.usage.90d') },
                            { value: '365', label: t('desktop.usage.1y') },
                            { value: '0', label: t('desktop.usage.forever') },
                          ]}
                        />
                      </div>
                      <div class="setting-row">
                        <span>{t('desktop.usage.softApiBudgetAlertsUsd')}</span>
                        <div class="usage-budget-inputs">
                          <input
                            type="number"
                            min="0"
                            step="1"
                            placeholder={t('desktop.usage.daily')}
                            value={dailyBudgetInput()}
                            onInput={(e) => setDailyBudgetInput(e.currentTarget.value)}
                          />
                          <input
                            type="number"
                            min="0"
                            step="5"
                            placeholder={t('desktop.usage.monthly')}
                            value={monthlyBudgetInput()}
                            onInput={(e) => setMonthlyBudgetInput(e.currentTarget.value)}
                          />
                          <Action
                            onClick={() =>
                              void updateUsagePreferences(
                                {
                                  dailyBudgetUsd: dailyBudgetInput().trim() ? Number(dailyBudgetInput()) : null,
                                  monthlyBudgetUsd: monthlyBudgetInput().trim() ? Number(monthlyBudgetInput()) : null,
                                },
                                t('desktop.usage.budgetAlertsSaved'),
                              )
                            }
                          >
                            {t('common.action.save')}
                          </Action>
                        </div>
                      </div>
                      <div class="setting-row">
                        <span>{t('desktop.usage.exportResetLocalLedger')}</span>
                        <div class="usage-gov-actions">
                          <Action disabled={exporting()} onClick={() => void exportUsage('csv')}>
                            {t('desktop.usage.exportCsv')}
                          </Action>
                          <Action disabled={exporting()} onClick={() => void exportUsage('json')}>
                            {t('desktop.usage.exportJson')}
                          </Action>
                          <CommandButton
                            action="usage.clear"
                            label={t('desktop.usage.clearLedger')}
                            confirm={t('desktop.usage.clearLocalUsageStatisticsYour')}
                            onSuccess={() => {
                              dashboard.refresh();
                              flashMessage(t('desktop.usage.localUsageLedgerCleared'));
                            }}
                            input={() => ({})}
                          />
                        </div>
                      </div>
                    </div>
                  </section>
                </RemoteLockBox>

                {/* Data integrity footer */}
                <footer class="usage-footer muted">
                  <span>
                    {data().integrity.pricingSourceLabel}
                    {data().integrity.overrideCount > 0
                      ? t('desktop.usage.customOverrides', { overrideCount: data().integrity.overrideCount })
                      : ''}
                  </span>
                  <Show when={data().integrity.unpricedCount > 0}>
                    <span>
                      {t('desktop.usage.unpricedRunsShownAs', { unpricedCount: data().integrity.unpricedCount })}
                    </span>
                  </Show>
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
                </footer>
              </Show>
            </>
          )}
        </Show>
      </Show>
    </div>
  );
}
