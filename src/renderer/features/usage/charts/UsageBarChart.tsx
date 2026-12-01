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
  const { tr } = usePreferences();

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
    if (item.key === '__other__') return tr('Other', '其他');
    if (props.groupBy === 'trigger') return triggerLabel(item.label, tr);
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
        ? tr('Monthly API estimate', '按月 API 估算费用')
        : tr('Monthly tokens', '按月 Token 消耗');
    }
    if (props.bucketKind === 'week') {
      return props.metric === 'cost'
        ? tr('Weekly API estimate', '按周 API 估算费用')
        : tr('Weekly tokens', '按周 Token 消耗');
    }
    return props.metric === 'cost'
      ? tr('Daily API estimate (30d)', '近 30 天每日 API 估算费用')
      : tr('Daily tokens (30d)', '近 30 天每日 Token');
  };

  return (
    <section class="usage-section">
      <header class="usage-section-head">
        <div class="usage-section-title">
          <h3>{bucketTitle()}</h3>
          <Show when={props.selectedDay}>
            <span class="muted">{tr(`Focused: ${props.selectedDay}`, `已聚焦：${props.selectedDay}`)}</span>
          </Show>
        </div>
        <ChoiceGroup
          label={tr('Stack by', '柱图分色维度')}
          value={props.groupBy}
          onChange={props.onGroupByChange}
          items={[
            { value: 'model', label: tr('Model', '按模型') },
            { value: 'provider', label: tr('Provider', '按供应商') },
            { value: 'harness', label: tr('Engine', '按引擎') },
            { value: 'trigger', label: tr('Source', '按来源') },
          ]}
        />
      </header>

      <Show
        when={hasData() && seriesKeys().length > 0}
        fallback={
          <div class="usage-chart-empty" role="status">
            <span class="muted">
              {props.metric === 'cost'
                ? tr(
                    'No pay-as-you-go API spend in this window (subscription and local runs are $0).',
                    '当前窗口内暂无按量 API 估算支出（订阅套餐与本机模型计为 $0）。',
                  )
                : tr('No token usage recorded in this window yet.', '当前窗口内暂无 Token 消耗记录。')}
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
                            <span>{tr('Total', '合计')}</span>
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
