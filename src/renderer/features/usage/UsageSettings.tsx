import { createEffect, createSignal, For, Show } from 'solid-js';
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

export function UsageSettings(props: { desktop?: boolean }) {
  const { tr, language } = usePreferences();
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
  const [pricingSyncing, setPricingSyncing] = createSignal(false);
  const [exporting, setExporting] = createSignal(false);
  const [actionMessage, setActionMessage] = createSignal('');
  const [dailyBudgetInput, setDailyBudgetInput] = createSignal('');
  const [monthlyBudgetInput, setMonthlyBudgetInput] = createSignal('');
  let autoQuotaRefreshed = false;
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
    { scopes: ['usage', 'runs'], debounceMs: 2_500 },
  );

  const handleDaySelect = (day: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(day)) return;
    if (selectedDay() === day) setRange('30d');
    else setRange(`day:${day}`);
  };

  async function refreshQuotas() {
    if (quotaRefreshing()) return;
    setQuotaRefreshing(true);
    try {
      const updated = await invoke<UsageQuotaConnectionView[]>('usage.quotas', { forceRefresh: true });
      const nextErrors: Record<string, string> = {};
      if (Array.isArray(updated)) {
        for (const item of updated) {
          if (item.refreshError) nextErrors[item.connectionId] = item.refreshError;
        }
      }
      setQuotaErrors(nextErrors);
      dashboard.refresh();
    } catch {
      setQuotaErrors({ __all__: 'MODEL_QUOTA_UNAVAILABLE' });
    } finally {
      setQuotaRefreshing(false);
    }
  }

  // Automatically fetch live subscription quota once when opening Usage if no snapshot is cached yet.
  createEffect(
    () => (props.desktop && !remote.isRemote() ? dashboard.data()?.quotas : undefined),
    (quotas) => {
      if (!quotas || autoQuotaRefreshed || remote.isRemote()) return;
      autoQuotaRefreshed = true;
      if (quotas.some((item) => item.reportsQuota && item.windows.length === 0)) {
        void refreshQuotas();
      }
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
        flashMessage(
          tr(
            `Pricing sync unavailable (${res.error}); using offline catalog.`,
            `价目同步不可用（${res.error}），继续使用离线参考价。`,
          ),
        );
      } else if (res.notModified) {
        flashMessage(tr('Pricing catalog is already up to date.', '开源价目表已是最新。'));
      } else {
        flashMessage(
          tr(
            `Pricing catalog synced${res.repricedRuns > 0 ? ` · repriced ${res.repricedRuns} runs` : ''}.`,
            `开源价目表已同步${res.repricedRuns > 0 ? ` · 已补算 ${res.repricedRuns} 条未定价记录` : ''}。`,
          ),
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
        flashMessage(
          tr(
            `Exported ${res.rows} rows to ${format.toUpperCase()}.`,
            `已导出 ${res.rows} 条脱敏记录（${format.toUpperCase()}）。`,
          ),
        );
      }
    } finally {
      setExporting(false);
    }
  }

  const rowPrimaryLabel = (row: UsageBreakdownRow) => {
    if (breakdownTab() === 'trigger') return triggerLabel(row.label, tr);
    if (breakdownTab() === 'harness') return harnessLabel(row.label, tr);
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
          <h2>{tr('Usage & analytics', '用量与分析')}</h2>
          <div class="usage-header-controls">
            <ChoiceGroup
              label={tr('Primary metric', '统计口径')}
              value={metric()}
              onChange={setMetric}
              items={[
                { value: 'tokens', label: tr('Tokens', 'Token') },
                { value: 'cost', label: tr('Est. cost', '估算费用') },
              ]}
            />
            <Show when={props.desktop}>
              <ChoiceGroup<UsageDisplayCurrency>
                label={tr('Display currency', '显示币种')}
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
              aria-label={tr('Refresh usage', '刷新用量')}
              title={tr('Refresh usage', '刷新用量')}
              onClick={() => dashboard.refresh()}
            >
              <Icon name="refresh" />
            </button>
          </div>
        </div>

        <div class="usage-filter-bar">
          <ChoiceGroup
            label={tr('Time range', '时间范围')}
            value={presetValue()}
            onChange={(next) => {
              setRange(next);
              setRunLimit(20);
            }}
            items={[
              { value: 'today', label: tr('Today', '今天') },
              { value: '7d', label: tr('7d', '7 天') },
              { value: '30d', label: tr('30d', '30 天') },
              { value: 'all', label: tr('All', '全部') },
            ]}
          />
          <label class="usage-date-picker">
            <span class="sr-only">{tr('Exact date', '指定日期')}</span>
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
            label={tr('Executor scope', '对象范围')}
            value={executorKind()}
            onChange={(next) => {
              setExecutorKind(next);
              setRunLimit(20);
            }}
            items={[
              { value: 'all', label: tr('All', '全部') },
              { value: 'bot', label: 'BOT' },
              { value: 'flow', label: tr('Flow', '流程') },
            ]}
          />
          <Show when={(dashboard.data()?.availableHarnesses.length ?? 0) > 1}>
            <select
              class="usage-select"
              aria-label={tr('Engine filter', '引擎筛选')}
              value={harness()}
              onChange={(e) => setHarness(e.currentTarget.value)}
            >
              <option value="">{tr('All engines', '全部引擎')}</option>
              <For each={dashboard.data()?.availableHarnesses ?? []}>
                {(item) => <option value={item}>{harnessLabel(item, tr)}</option>}
              </For>
            </select>
          </Show>
        </div>
      </header>

      <Show
        when={props.desktop}
        fallback={
          <Empty
            icon="chart"
            compact
            label={tr('Connect the desktop host to inspect local usage.', '连接桌面宿主后可查看本机用量与分析。')}
          />
        }
      >
        <Loading active={dashboard.loading() && !dashboard.data()} />
        <ErrorNotice error={dashboard.error()} onRetry={dashboard.refresh} />

        <Show when={dashboard.data()}>
          {(data) => (
            <>
              <QuotaStrip
                quotas={data().quotas}
                errors={quotaErrors()}
                refreshing={quotaRefreshing()}
                onRefresh={() => void refreshQuotas()}
              />

              <Show when={data().budgetStatus.dailyState !== 'ok' || data().budgetStatus.monthlyState !== 'ok'}>
                <div
                  class={`usage-budget-banner ${data().budgetStatus.dailyState === 'exceeded' || data().budgetStatus.monthlyState === 'exceeded' ? 'danger' : 'warning'}`}
                  role="status"
                >
                  <span>
                    {data().budgetStatus.dailyState !== 'ok' && data().budgetStatus.dailyBudgetUsd
                      ? tr(
                          `Daily API spend ${formatUsd(data().budgetStatus.dailySpentUsd, false, currency())} / ${formatUsd(data().budgetStatus.dailyBudgetUsd, false, currency())}.`,
                          `今日 API 估算支出 ${formatUsd(data().budgetStatus.dailySpentUsd, false, currency())} / 预算 ${formatUsd(data().budgetStatus.dailyBudgetUsd, false, currency())}。`,
                        )
                      : ''}{' '}
                    {data().budgetStatus.monthlyState !== 'ok' && data().budgetStatus.monthlyBudgetUsd
                      ? tr(
                          `Monthly API spend ${formatUsd(data().budgetStatus.monthlySpentUsd, false, currency())} / ${formatUsd(data().budgetStatus.monthlyBudgetUsd, false, currency())}.`,
                          `本月 API 估算支出 ${formatUsd(data().budgetStatus.monthlySpentUsd, false, currency())} / 预算 ${formatUsd(data().budgetStatus.monthlyBudgetUsd, false, currency())}。`,
                        )
                      : ''}
                  </span>
                </div>
              </Show>

              {/* 5-cell KPI overview strip */}
              <section class="usage-kpi-strip" aria-label={tr('Overview metrics', '核心总览指标')}>
                <div class="usage-kpi-cell">
                  <span class="usage-kpi-label">{tr('Total tokens', '区间总 Token')}</span>
                  <strong class="usage-kpi-value">{formatCompactTokens(data().totals.totalTokens)}</strong>
                  <span class="usage-kpi-sub">
                    {tr('Today', '今日')} {formatCompactTokens(data().totals.todayTokens)}
                  </span>
                </div>

                <div class="usage-kpi-cell">
                  <span class="usage-kpi-label">{tr('API estimate', 'API 估算费用')}</span>
                  <strong class="usage-kpi-value">{formatUsd(data().totals.apiCostUsd, false, currency())}</strong>
                  <span class="usage-kpi-sub">
                    <Show
                      when={data().totals.subscriptionValueUsd > 0}
                      fallback={`${tr('Today', '今日')} ${formatUsd(data().totals.todayApiCostUsd, false, currency())}`}
                    >
                      {tr(
                        `Plan ≈${formatUsd(data().totals.subscriptionValueUsd, false, currency())}`,
                        `订阅折算 ≈${formatUsd(data().totals.subscriptionValueUsd, false, currency())}`,
                      )}
                    </Show>
                  </span>
                </div>

                <div class="usage-kpi-cell">
                  <span class="usage-kpi-label">{tr('Cache hit rate', '缓存命中率')}</span>
                  <strong class="usage-kpi-value">{formatPercent(data().totals.cacheHitRate)}</strong>
                  <span class="usage-kpi-sub">
                    {tr(
                      `Streak ${data().totals.streak.current}d (best ${data().totals.streak.longest}d)`,
                      `连续 ${data().totals.streak.current} 天（最长 ${data().totals.streak.longest}）`,
                    )}
                  </span>
                </div>

                <div class="usage-kpi-cell">
                  <span class="usage-kpi-label">{tr('Success rate', '成功率')}</span>
                  <strong class="usage-kpi-value">{formatPercent(data().totals.successRate)}</strong>
                  <span class="usage-kpi-sub">
                    {tr(
                      `${data().totals.runCount} runs · ${data().totals.modelCount} models`,
                      `${data().totals.runCount} 次 · ${data().totals.modelCount} 模型`,
                    )}
                  </span>
                </div>

                <div class="usage-kpi-cell">
                  <span class="usage-kpi-label">{tr('TTFT (P50)', '首字延迟 P50')}</span>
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
                fallback={
                  <Empty
                    icon="chart"
                    compact
                    label={tr(
                      'No completed runs yet. Usage appears here automatically after your first BOT or Flow run.',
                      '尚无已完成的运行记录。首次运行 BOT 或流程后，用量与分析将自动出现在这里。',
                    )}
                  />
                }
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
                    <h3>{tr('Breakdown', '分组拆解')}</h3>
                    <ChoiceGroup
                      label={tr('Breakdown dimension', '分组维度')}
                      value={breakdownTab()}
                      onChange={setBreakdownTab}
                      items={[
                        { value: 'model', label: tr('Model', '模型') },
                        { value: 'provider', label: tr('Provider', '供应商') },
                        { value: 'harness', label: tr('Engine', '引擎') },
                        { value: 'executor', label: tr('BOT / Flow', 'BOT / 流程') },
                        { value: 'trigger', label: tr('Source', '来源') },
                        { value: 'routing', label: tr('Routing', '路由可靠性') },
                        { value: 'tools', label: tr('Tools', '工具与耗时') },
                      ]}
                    />
                  </header>

                  <Show
                    when={activeRows().length > 0}
                    fallback={
                      <p class="muted usage-empty-inline">
                        {tr('No matching records in this range.', '该时间范围内暂无匹配记录。')}
                      </p>
                    }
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
                            <th class="col-name">{tr('Name', '名称')}</th>
                            <th>{breakdownTab() === 'tools' ? tr('Calls', '调用') : tr('Runs', '运行')}</th>
                            <th>
                              {breakdownTab() === 'tools'
                                ? tr('Success', '成功率')
                                : metric() === 'cost'
                                  ? tr('API cost', 'API 费用')
                                  : tr('Tokens', '总 Token')}
                            </th>
                            <th>{tr('Share', '占比')}</th>
                            <th>{tr('Input', '输入')}</th>
                            <th>{tr('Output', '输出')}</th>
                            <th>{tr('Reasoning', '推理')}</th>
                            <th>{tr('Cache', '缓存读/写')}</th>
                            <th>{metric() === 'cost' ? tr('Tokens', '总 Token') : tr('Est. cost', '估算费用')}</th>
                            <th>
                              {breakdownTab() === 'tools'
                                ? tr('P50 / P95', 'P50 / P95 耗时')
                                : tr('TTFT P50/P95', 'TTFT P50/P95')}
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
                                                ? harnessLabel(row.harness, tr)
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
                      <h3>{tr('Run drilldown', '运行级明细')}</h3>
                      <span class="muted">
                        {tr(
                          `Showing ${data().runs.items.length} of ${data().runs.total}`,
                          `展示 ${data().runs.items.length} / ${data().runs.total} 条`,
                        )}
                      </span>
                    </div>
                  </header>

                  <Show
                    when={data().runs.items.length > 0}
                    fallback={
                      <p class="muted usage-empty-inline">{tr('No runs in this range.', '该范围内暂无运行记录。')}</p>
                    }
                  >
                    <div class="usage-table-wrap">
                      <table class="usage-table usage-runs-table">
                        <thead>
                          <tr>
                            <th class="col-name">{tr('Object & model', '对象与模型')}</th>
                            <th>{tr('Source', '来源')}</th>
                            <th>{tr('Status', '状态')}</th>
                            <th>{tr('Tokens', 'Token')}</th>
                            <th>{tr('Cost', '费用')}</th>
                            <th>{tr('TTFT / Duration', 'TTFT / 耗时')}</th>
                            <th class="col-actions">{tr('Jump', '定位')}</th>
                          </tr>
                        </thead>
                        <tbody>
                          <For each={data().runs.items}>
                            {(run) => {
                              const cost = () => formatRunCost(run.costKind, run.costUsd, tr, currency());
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
                                              ? `${run.routeName} · ${tr('Fallback', '已回退')}`
                                              : run.routeName
                                            : undefined,
                                          timestamp(run.occurredAt, language()),
                                        ]
                                          .filter(Boolean)
                                          .join(' · ')}
                                      </span>
                                    </div>
                                  </td>
                                  <td class="muted">{triggerLabel(run.triggerKind, tr)}</td>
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
                                            ? `${tr('Reason', '推理')} ${formatCompactTokens(run.reasoningTokens)}`
                                            : undefined,
                                          run.cacheReadTokens && run.cacheReadTokens > 0
                                            ? `${tr('Cache', '缓存')} ${formatCompactTokens(run.cacheReadTokens)}`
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
                                        {run.executorKind === 'bot' ? tr('Chat', '对话') : tr('Flow', '流程')}
                                      </a>
                                      <a class="text-link" href={href(`runs/${run.runId}`)}>
                                        {tr('Evidence', '证据')}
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
                          {tr('Load more runs', '加载更多运行')}
                        </button>
                      </div>
                    </Show>
                  </Show>
                </section>

                {/* Pricing, budget & data governance */}
                <RemoteLockBox>
                  <section class="usage-section">
                    <header class="usage-section-head">
                      <h3>{tr('Pricing, budgets & data', '价目表、预算与数据治理')}</h3>
                      <Show when={actionMessage()}>
                        <span class="muted">{actionMessage()}</span>
                      </Show>
                    </header>
                    <div class="settings-rows">
                      <div class="setting-row">
                        <span>
                          {data().pricingStatus.source === 'cached'
                            ? tr(
                                `models.dev catalog (${data().pricingStatus.modelCount} models)`,
                                `models.dev 开源价目缓存（${data().pricingStatus.modelCount} 个模型）`,
                              )
                            : tr('Bundled offline pricing baseline', '内置离线参考价目基线')}
                        </span>
                        <Action disabled={pricingSyncing()} onClick={() => void syncPricingCatalog()}>
                          {pricingSyncing() ? tr('Syncing…', '同步中…') : tr('Sync models.dev', '同步 models.dev')}
                        </Action>
                      </div>
                      <div class="setting-row">
                        <span>{tr('Retention period', '账本保留周期')}</span>
                        <ChoiceGroup
                          label={tr('Retention period', '账本保留周期')}
                          value={String(data().preferences.retentionDays)}
                          onChange={(val) =>
                            void updateUsagePreferences(
                              { retentionDays: Number(val) as UsageRetentionDays },
                              tr('Usage retention updated.', '用量保留策略已更新。'),
                            )
                          }
                          items={[
                            { value: '30', label: tr('30d', '30 天') },
                            { value: '90', label: tr('90d', '90 天') },
                            { value: '365', label: tr('1y', '1 年') },
                            { value: '0', label: tr('Forever', '永久') },
                          ]}
                        />
                      </div>
                      <div class="setting-row">
                        <span>{tr('Soft API budget alerts (USD)', 'API 估算费用软预算提醒（USD）')}</span>
                        <div class="usage-budget-inputs">
                          <input
                            type="number"
                            min="0"
                            step="1"
                            placeholder={tr('Daily $', '日预算 $')}
                            value={dailyBudgetInput()}
                            onInput={(e) => setDailyBudgetInput(e.currentTarget.value)}
                          />
                          <input
                            type="number"
                            min="0"
                            step="5"
                            placeholder={tr('Monthly $', '月预算 $')}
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
                                tr('Budget alerts saved.', '预算提醒已保存。'),
                              )
                            }
                          >
                            {tr('Save', '保存')}
                          </Action>
                        </div>
                      </div>
                      <div class="setting-row">
                        <span>{tr('Export & reset local ledger', '脱敏导出与清空本地账本')}</span>
                        <div class="usage-gov-actions">
                          <Action disabled={exporting()} onClick={() => void exportUsage('csv')}>
                            {tr('Export CSV', '导出 CSV')}
                          </Action>
                          <Action disabled={exporting()} onClick={() => void exportUsage('json')}>
                            {tr('Export JSON', '导出 JSON')}
                          </Action>
                          <CommandButton
                            action="usage.clear"
                            label={tr('Clear ledger', '清空用量')}
                            confirm={tr(
                              'Clear local usage statistics? Your BOTs, Flows, conversations, and run history will NOT be affected.',
                              '确认清空本机用量统计账本？此操作不会删除任何 BOT、流程、聊天记录或运行历史。',
                            )}
                            onSuccess={() => {
                              dashboard.refresh();
                              flashMessage(tr('Local usage ledger cleared.', '本机用量账本已清空。'));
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
                      ? tr(
                          ` (${data().integrity.overrideCount} custom overrides)`,
                          `（含 ${data().integrity.overrideCount} 项自定义单价）`,
                        )
                      : ''}
                  </span>
                  <Show when={data().integrity.unpricedCount > 0}>
                    <span>
                      {tr(
                        `${data().integrity.unpricedCount} unpriced runs (shown as —)`,
                        `${data().integrity.unpricedCount} 条未定价运行（记为 —）`,
                      )}
                    </span>
                  </Show>
                  <Show when={data().integrity.incompleteCount > 0}>
                    <span>
                      {tr(
                        `${data().integrity.incompleteCount} runs with partial token fields`,
                        `${data().integrity.incompleteCount} 条运行上游未上报完整 Token 分项`,
                      )}
                    </span>
                  </Show>
                  <Show when={data().integrity.backfilledCount > 0}>
                    <span>
                      {tr(
                        `${data().integrity.backfilledCount} historical runs backfilled on upgrade`,
                        `含 ${data().integrity.backfilledCount} 条升级回填历史运行`,
                      )}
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
