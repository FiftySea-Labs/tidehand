import { createMemo, For, Show } from 'solid-js';
import {
  Bar,
  BarChart,
  BarStack,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  type TooltipContentProps,
} from 'solid-recharts';
import type { UsageGroupBy, UsageMetric, UsageSeriesLegendItem, UsageSeriesPoint } from '../../../../shared/usage';
import { usePreferences } from '../../../i18n/preferences';
import { ChoiceGroup } from '../../../ui/components';
import { chartColorVar, formatCompactTokens, formatExactTokens, formatUsd, triggerLabel } from '../usage-format';

const BAR_RADIUS: [number, number, number, number] = [3, 3, 0, 0];

export function UsageBarChart(props: {
  points: UsageSeriesPoint[];
  legend: UsageSeriesLegendItem[];
  metric: UsageMetric;
  groupBy: UsageGroupBy;
  bucketKind: 'day' | 'week' | 'month';
  selectedDay?: string | null;
  onGroupByChange: (next: UsageGroupBy) => void;
  onSelectDay: (day: string) => void;
}) {
  const { i18nT } = usePreferences();

  const legendMap = createMemo(() => {
    const map = new Map<string, UsageSeriesLegendItem>();
    for (const item of props.legend) map.set(item.key, item);
    return map;
  });

  const seriesKeys = createMemo(() => props.legend.map((item) => item.key));

  const chartData = createMemo(() =>
    props.points.map((point) => {
      const row: Record<string, string | number> = {
        bucket: point.bucket,
        label: point.label,
        startDay: point.startDay,
        endDay: point.endDay,
        totalTokens: point.totalTokens,
        totalCostUsd: point.totalCostUsd,
      };
      for (const key of seriesKeys()) {
        row[key] = point.values[key] ?? 0;
      }
      return row;
    }),
  );

  const hasData = createMemo(() =>
    props.points.some((point) => (props.metric === 'cost' ? point.totalCostUsd > 0 : point.totalTokens > 0)),
  );

  const displayName = (item: UsageSeriesLegendItem) => {
    if (item.key === '__other__') return i18nT('desktop.usage.other');
    if (props.groupBy === 'trigger') return triggerLabel(item.label, i18nT);
    return item.label;
  };

  const formatYAxis = (value: unknown) => {
    const num = Number(value);
    if (!Number.isFinite(num)) return '';
    return props.metric === 'cost' ? formatUsd(num, true) : formatCompactTokens(num);
  };

  const formatVal = (value: number) => (props.metric === 'cost' ? formatUsd(value) : `${formatExactTokens(value)} tok`);

  const bucketTitle = () => {
    if (props.bucketKind === 'month') {
      return props.metric === 'cost'
        ? i18nT('desktop.usage.monthlyApiEstimate')
        : i18nT('desktop.usage.monthlyTokens');
    }
    if (props.bucketKind === 'week') {
      return props.metric === 'cost'
        ? i18nT('desktop.usage.weeklyApiEstimate')
        : i18nT('desktop.usage.weeklyTokens');
    }
    return props.metric === 'cost'
      ? i18nT('desktop.usage.dailyApiEstimate30d')
      : i18nT('desktop.usage.dailyTokens30d');
  };

  return (
    <section class="usage-section">
      <header class="usage-section-head">
        <div class="usage-section-title">
          <h3>{bucketTitle()}</h3>
          <Show when={props.selectedDay}>
            <span class="muted">{i18nT('desktop.usage.focused', { selectedDay: props.selectedDay ?? '' })}</span>
          </Show>
        </div>
        <ChoiceGroup
          label={i18nT('desktop.usage.stackBy')}
          value={props.groupBy}
          onChange={props.onGroupByChange}
          items={[
            { value: 'model', label: i18nT('desktop.usage.model2') },
            { value: 'provider', label: i18nT('desktop.usage.provider2') },
            { value: 'harness', label: i18nT('desktop.usage.engine2') },
            { value: 'trigger', label: i18nT('desktop.usage.source') },
          ]}
        />
      </header>

      <Show
        when={hasData() && seriesKeys().length > 0}
        fallback={
          <div class="usage-chart-empty" role="status">
            <span class="muted">
              {props.metric === 'cost'
                ? i18nT('desktop.usage.noPayAsYouGo')
                : i18nT('desktop.usage.noTokenUsageRecordedIn')}
            </span>
          </div>
        }
      >
        <div class="usage-recharts-wrap" role="img" aria-label={bucketTitle()}>
          <ResponsiveContainer width="100%" height={208} initialDimension={{ width: 640, height: 208 }}>
            <BarChart
              data={chartData()}
              margin={{ top: 8, right: 8, bottom: 0, left: 0 }}
              barCategoryGap="24%"
              onClick={(state) => {
                if (props.bucketKind !== 'day') return;
                const active = state?.activeLabel;
                if (typeof active === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(active)) {
                  props.onSelectDay(active);
                }
              }}
            >
              <CartesianGrid vertical={false} stroke="var(--chart-grid)" strokeDasharray="0" />
              <XAxis
                dataKey="bucket"
                tickLine={false}
                axisLine={false}
                minTickGap={22}
                tickMargin={8}
                stroke="var(--chart-axis)"
                tickFormatter={(value: unknown) => {
                  const str = String(value ?? '');
                  return props.bucketKind === 'month' ? str : str.slice(5);
                }}
              />
              <YAxis
                tickLine={false}
                axisLine={false}
                width={52}
                tickCount={4}
                stroke="var(--chart-axis)"
                tickFormatter={formatYAxis}
              />
              <Tooltip
                cursor={{ fill: 'var(--hover)', opacity: 0.45 }}
                content={(tipProps: TooltipContentProps) => {
                  const entries = () =>
                    (tipProps.payload ?? [])
                      .filter((entry) => typeof entry.value === 'number' && entry.value > 0)
                      .map((entry) => ({
                        key: String(entry.dataKey ?? ''),
                        value: Number(entry.value),
                      }))
                      .sort((a, b) => b.value - a.value);
                  const total = () => entries().reduce((s, e) => s + e.value, 0);
                  return (
                    <Show when={tipProps.active && entries().length > 0}>
                      <div class="usage-chart-tooltip">
                        <div class="usage-chart-tooltip-title">{String(tipProps.label ?? '')}</div>
                        <For each={entries()}>
                          {(entry) => {
                            const meta = () => legendMap().get(entry.key);
                            return (
                              <div class="usage-chart-tooltip-row">
                                <span class="usage-chart-tooltip-name">
                                  <span
                                    class="usage-swatch"
                                    style={{ 'background-color': chartColorVar(meta()?.colorIndex ?? 0) }}
                                  />
                                  <span>{meta() ? displayName(meta()!) : entry.key}</span>
                                </span>
                                <span class="usage-num">{formatVal(entry.value)}</span>
                              </div>
                            );
                          }}
                        </For>
                        <Show when={entries().length > 1}>
                          <div class="usage-chart-tooltip-row usage-chart-tooltip-total">
                            <span>{i18nT('desktop.usage.total')}</span>
                            <span class="usage-num">{formatVal(total())}</span>
                          </div>
                        </Show>
                      </div>
                    </Show>
                  );
                }}
              />
              <BarStack stackId="usage" radius={BAR_RADIUS}>
                <For each={props.legend}>
                  {(item) => (
                    <Bar
                      dataKey={item.key}
                      name={displayName(item)}
                      fill={chartColorVar(item.colorIndex)}
                      maxBarSize={24}
                      isAnimationActive={false}
                    />
                  )}
                </For>
              </BarStack>
            </BarChart>
          </ResponsiveContainer>
        </div>
        <div class="usage-legend">
          <For each={props.legend}>
            {(item) => (
              <span class="usage-legend-item">
                <span class="usage-swatch" style={{ 'background-color': chartColorVar(item.colorIndex) }} />
                <span class="usage-legend-label">{displayName(item)}</span>
              </span>
            )}
          </For>
        </div>
      </Show>
    </section>
  );
}
