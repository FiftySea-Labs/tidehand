import { Show } from 'solid-js';
import type {
  UsageBudgetStatus,
  UsageDisplayCurrency,
  UsageGroupBy,
  UsageMetric,
  UsageRange,
  UsageSeriesLegendItem,
  UsageSeriesPoint,
  UsageTotalsView,
} from '../../../shared/usage';
import { usePreferences } from '../../i18n/preferences';
import { UsageBarChart } from './charts/UsageBarChart';
import { formatCompactTokens, formatDurationMs, formatPercent, formatUsd } from './usage-format';

function BudgetMeterRow(props: {
  label: string;
  spentUsd: number;
  budgetUsd: number;
  state: 'ok' | 'warning' | 'exceeded';
}) {
  const pct = () => Math.min(100, Math.max(0, Math.round((props.spentUsd / Math.max(0.0001, props.budgetUsd)) * 100)));
  const tone = () => {
    if (props.state === 'exceeded') return 'exceeded';
    if (props.state === 'warning') return 'warning';
    return pct() >= 50 ? 'moderate' : 'healthy';
  };
  return (
    <div class="usage-budget-meter" data-tone={tone()}>
      <div class="usage-budget-meter-head">
        <span class="usage-dot-status">
          <Show when={props.state !== 'ok'}>
            <span class={`usage-dot ${props.state === 'exceeded' ? 'danger' : 'warning'}`} aria-hidden="true" />
          </Show>
          <span>{props.label}</span>
        </span>
        <span class="usage-num muted">{pct()}%</span>
      </div>
      <div class="usage-budget-track" aria-hidden="true">
        <span class="usage-budget-fill" style={{ width: `${pct()}%` }} />
      </div>
    </div>
  );
}

export function UsageHeroStage(props: {
  totals: UsageTotalsView;
  budgetStatus: UsageBudgetStatus;
  seriesPoints: UsageSeriesPoint[];
  seriesLegend: UsageSeriesLegendItem[];
  metric: UsageMetric;
  currency: UsageDisplayCurrency;
  range: UsageRange;
  groupBy: UsageGroupBy;
  bucketKind: 'hour' | 'day' | 'week' | 'month';
  selectedDay: string | null;
  hasRuns: boolean;
  onGroupByChange: (next: UsageGroupBy) => void;
  onSelectDay: (day: string) => void;
  onLegendClick: (item: UsageSeriesLegendItem) => void;
}) {
  const { t } = usePreferences();

  const isSubscriptionPrimaryCost = () =>
    props.metric === 'cost' && props.totals.apiCostUsd <= 0 && props.totals.subscriptionValueUsd > 0;

  const heroLabel = () => {
    if (props.metric === 'tokens') return t('desktop.usage.totalTokens');
    if (isSubscriptionPrimaryCost()) return t('desktop.usage.planValueHeading');
    return t('desktop.usage.apiEstimate');
  };

  const heroValue = () => {
    if (props.metric === 'tokens') return formatCompactTokens(props.totals.totalTokens);
    if (isSubscriptionPrimaryCost()) return `≈${formatUsd(props.totals.subscriptionValueUsd, false, props.currency)}`;
    return formatUsd(props.totals.apiCostUsd, false, props.currency);
  };

  const heroSubParts = () => {
    const parts: string[] = [];
    if (props.metric === 'tokens') {
      parts.push(`${t('desktop.usage.today')} ${formatCompactTokens(props.totals.todayTokens)}`);
      if (props.totals.apiCostUsd > 0) {
        parts.push(`${t('desktop.usage.apiCost')} ${formatUsd(props.totals.apiCostUsd, false, props.currency)}`);
      }
      if (props.totals.subscriptionValueUsd > 0) {
        parts.push(
          t('desktop.usage.plan', { p0: formatUsd(props.totals.subscriptionValueUsd, false, props.currency) }),
        );
      }
    } else if (isSubscriptionPrimaryCost()) {
      parts.push(t('desktop.usage.planValueHeroNote'));
      parts.push(`${t('desktop.usage.tokens2')} ${formatCompactTokens(props.totals.totalTokens)}`);
    } else {
      parts.push(`${t('desktop.usage.today')} ${formatUsd(props.totals.todayApiCostUsd, false, props.currency)}`);
      if (props.totals.subscriptionValueUsd > 0) {
        parts.push(
          t('desktop.usage.plan', { p0: formatUsd(props.totals.subscriptionValueUsd, false, props.currency) }),
        );
      }
      parts.push(`${t('desktop.usage.tokens2')} ${formatCompactTokens(props.totals.totalTokens)}`);
    }
    if (props.totals.cacheSavingsUsd && props.totals.cacheSavingsUsd >= 0.01) {
      parts.push(
        t('desktop.usage.cacheSavedEst', {
          amount: formatUsd(props.totals.cacheSavingsUsd, false, props.currency),
        }),
      );
    }
    return parts;
  };

  const hasBudgetConfigured = () => Boolean(props.budgetStatus.dailyBudgetUsd || props.budgetStatus.monthlyBudgetUsd);

  return (
    <section
      class="usage-hero-stage"
      data-setting-target="usage.summary"
      aria-label={t('desktop.usage.overviewMetrics')}
    >
      <div class="usage-hero-top">
        <div class="usage-hero-anchor">
          <span class="usage-hero-label">{heroLabel()}</span>
          <strong class="usage-hero-value">{heroValue()}</strong>
          <p class="usage-hero-sub">{heroSubParts().join(' · ')}</p>
        </div>

        <div class="usage-hero-companions">
          <div class="usage-companion-cell">
            <span class="usage-kpi-label">{t('desktop.usage.cacheHitRate')}</span>
            <strong class="usage-companion-value">{formatPercent(props.totals.cacheHitRate)}</strong>
            <span class="usage-kpi-sub">
              {props.totals.cacheReadTokens > 0
                ? `${t('desktop.usage.cacheReadShort')} ${formatCompactTokens(props.totals.cacheReadTokens)}`
                : '—'}
            </span>
          </div>

          <div class="usage-companion-cell">
            <span class="usage-kpi-label">{t('desktop.usage.successRate')}</span>
            <strong class="usage-companion-value">{formatPercent(props.totals.successRate)}</strong>
            <span class="usage-kpi-sub">
              {t('desktop.usage.runsModels', {
                runCount: props.totals.runCount,
                modelCount: props.totals.modelCount,
              })}
            </span>
          </div>

          <div class="usage-companion-cell">
            <span class="usage-kpi-label">{t('desktop.usage.ttftP50')}</span>
            <strong class="usage-companion-value">
              {formatDurationMs(props.totals.p50TtftMs ?? props.totals.avgTtftMs)}
            </strong>
            <span class="usage-kpi-sub">
              {[
                props.totals.p95TtftMs !== null ? `P95 ${formatDurationMs(props.totals.p95TtftMs)}` : undefined,
                props.totals.p50TokensPerSec !== null ? `${props.totals.p50TokensPerSec} tok/s` : undefined,
              ]
                .filter(Boolean)
                .join(' · ') || formatDurationMs(props.totals.avgDurationMs)}
            </span>
          </div>
        </div>
      </div>

      <Show when={hasBudgetConfigured()}>
        <div class="usage-budget-strip" role="status">
          <Show when={props.budgetStatus.dailyBudgetUsd}>
            {(limit) => (
              <BudgetMeterRow
                label={t('desktop.usage.dailyBudgetProgress', {
                  spent: formatUsd(props.budgetStatus.dailySpentUsd, false, props.currency),
                  limit: formatUsd(limit(), false, props.currency),
                })}
                spentUsd={props.budgetStatus.dailySpentUsd}
                budgetUsd={limit()}
                state={props.budgetStatus.dailyState}
              />
            )}
          </Show>
          <Show when={props.budgetStatus.monthlyBudgetUsd}>
            {(limit) => (
              <BudgetMeterRow
                label={t('desktop.usage.monthlyBudgetProgress', {
                  spent: formatUsd(props.budgetStatus.monthlySpentUsd, false, props.currency),
                  limit: formatUsd(limit(), false, props.currency),
                })}
                spentUsd={props.budgetStatus.monthlySpentUsd}
                budgetUsd={limit()}
                state={props.budgetStatus.monthlyState}
              />
            )}
          </Show>
        </div>
      </Show>

      <Show when={props.hasRuns}>
        <div class="usage-stage-divider" aria-hidden="true" />
        <UsageBarChart
          points={props.seriesPoints}
          legend={props.seriesLegend}
          metric={props.metric}
          currency={props.currency}
          range={props.range}
          groupBy={props.groupBy}
          bucketKind={props.bucketKind}
          selectedDay={props.selectedDay}
          onGroupByChange={props.onGroupByChange}
          onSelectDay={props.onSelectDay}
          onLegendClick={props.onLegendClick}
        />
      </Show>
    </section>
  );
}
