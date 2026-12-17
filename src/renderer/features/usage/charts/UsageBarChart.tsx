import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type {
  UsageDisplayCurrency,
  UsageGroupBy,
  UsageMetric,
  UsageRange,
  UsageSeriesLegendItem,
  UsageSeriesPoint,
} from '../../../../shared/usage';
import { usePreferences } from '../../../i18n/preferences';
import { ChoiceGroup } from '../../../ui/components';
import {
  chartColorVar,
  currencySymbol,
  formatCompactTokens,
  formatExactTokens,
  formatUsd,
  harnessLabel,
  triggerLabel,
  usdToDisplayCurrency,
} from '../usage-format';

const DEFAULT_SVG_WIDTH = 700;
const SVG_HEIGHT = 192;
const PAD_TOP = 14;
const PAD_RIGHT = 8;
const PAD_BOTTOM = 26;
const PAD_LEFT = 52;
const PLOT_H = SVG_HEIGHT - PAD_TOP - PAD_BOTTOM;

/**
 * Computes clean, human-readable Y-axis ticks (3-4 steps) covering `[0, max]`.
 */
function computeNiceScale(rawMax: number): { max: number; ticks: number[] } {
  if (!(rawMax > 0)) return { max: 1, ticks: [0] };
  const targetSteps = 3;
  const roughStep = rawMax / targetSteps;
  const pow = 10 ** Math.floor(Math.log10(roughStep));
  const niceUnit = [1, 2, 2.5, 5, 10].find((m) => m * pow >= roughStep) ?? 10;
  const step = niceUnit * pow;
  const top = Math.ceil(rawMax / step) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= top + step * 0.001; v += step) {
    ticks.push(Math.round(v * 1e6) / 1e6);
  }
  return { max: top, ticks };
}

function roundedTopRectPath(x: number, y: number, w: number, h: number, r: number): string {
  const radius = Math.min(r, w / 2, h);
  if (radius <= 0) return `M${x},${y}h${w}v${h}h${-w}Z`;
  return [
    `M${x},${y + radius}`,
    `Q${x},${y} ${x + radius},${y}`,
    `H${x + w - radius}`,
    `Q${x + w},${y} ${x + w},${y + radius}`,
    `V${y + h}`,
    `H${x}`,
    'Z',
  ].join(' ');
}

export function UsageBarChart(props: {
  points: UsageSeriesPoint[];
  legend: UsageSeriesLegendItem[];
  metric: UsageMetric;
  currency: UsageDisplayCurrency;
  range: UsageRange;
  groupBy: UsageGroupBy;
  bucketKind: 'hour' | 'day' | 'week' | 'month';
  selectedDay?: string | null;
  onGroupByChange: (next: UsageGroupBy) => void;
  onSelectDay: (day: string) => void;
  onLegendClick?: (item: UsageSeriesLegendItem) => void;
}) {
  const { t } = usePreferences();
  const [hoveredIdx, setHoveredIdx] = createSignal<number | null>(null);
  const [isolatedKey, setIsolatedKey] = createSignal<string | null>(null);
  const [wrapEl, setWrapEl] = createSignal<HTMLDivElement | undefined>();
  const [chartWidth, setChartWidth] = createSignal(DEFAULT_SVG_WIDTH);

  createEffect(
    () => wrapEl(),
    (el) => {
      if (!el || typeof ResizeObserver === 'undefined') return;
      const update = () => {
        const w = Math.round(el.clientWidth);
        if (w >= 240) setChartWidth(w);
      };
      update();
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    },
  );

  const svgWidth = () => chartWidth();
  const plotWidth = () => Math.max(160, svgWidth() - PAD_LEFT - PAD_RIGHT);

  const legendMap = createMemo(() => {
    const map = new Map<string, UsageSeriesLegendItem>();
    for (const item of props.legend) map.set(item.key, item);
    return map;
  });

  const displayName = (item: UsageSeriesLegendItem) => {
    if (item.key === '__other__') return t('desktop.usage.other');
    if (props.groupBy === 'trigger') return triggerLabel(item.label, t);
    if (props.groupBy === 'harness') return harnessLabel(item.label, t);
    return item.label;
  };

  const pointTotal = (point: UsageSeriesPoint) => {
    const iso = isolatedKey();
    if (iso) return point.values[iso] ?? 0;
    return props.metric === 'cost' ? point.totalCostUsd : point.totalTokens;
  };

  const hasData = createMemo(() =>
    props.points.some((point) => (props.metric === 'cost' ? point.totalCostUsd > 0 : point.totalTokens > 0)),
  );

  const toAxisAmount = (rawValue: number) =>
    props.metric === 'cost' ? usdToDisplayCurrency(rawValue, props.currency) : rawValue;

  const scale = createMemo(() => {
    const maxVal = props.points.reduce((m, point) => {
      const total = toAxisAmount(props.metric === 'cost' ? point.totalCostUsd : point.totalTokens);
      return total > m ? total : m;
    }, 0);
    return computeNiceScale(maxVal);
  });

  const barGeometry = createMemo(() => {
    const count = Math.max(1, props.points.length);
    const slotW = plotWidth() / count;
    const barW = Math.max(4, Math.min(28, slotW * 0.62));
    const maxVal = scale().max;

    return props.points.map((point, index) => {
      const slotX = PAD_LEFT + index * slotW;
      const barX = slotX + (slotW - barW) / 2;
      let cursorY = PAD_TOP + PLOT_H;
      const rawSegs = props.legend
        .map((item) => ({
          key: item.key,
          colorIndex: item.colorIndex,
          value: point.values[item.key] ?? 0,
        }))
        .filter((seg) => seg.value > 0);

      const segGap = rawSegs.length > 1 ? 1.5 : 0;
      const availablePlotH = Math.max(24, PLOT_H - Math.max(0, rawSegs.length - 1) * segGap);
      const segments = rawSegs.map((seg, segIdx) => {
        const scaledVal = toAxisAmount(seg.value);
        const segH = Math.max(2, (scaledVal / maxVal) * availablePlotH);
        const topGap = segIdx > 0 ? segGap : 0;
        const bottom = cursorY - topGap;
        const y = Math.max(PAD_TOP, bottom - segH);
        const actualH = Math.max(1.5, bottom - y);
        cursorY = y;
        return {
          ...seg,
          x: barX,
          y,
          w: barW,
          h: actualH,
          isTop: segIdx === rawSegs.length - 1,
        };
      });

      const totalVal = props.metric === 'cost' ? point.totalCostUsd : point.totalTokens;
      const intensity = maxVal > 0 ? Math.min(1, toAxisAmount(totalVal) / maxVal) : 0;

      return {
        index,
        point,
        slotX,
        slotW,
        barX,
        barW,
        topY: cursorY,
        segments,
        total: totalVal,
        intensity,
      };
    });
  });

  const xTickIndices = createMemo(() => {
    const count = props.points.length;
    if (count === 0) return new Set<number>();
    if (props.bucketKind === 'hour') return new Set([0, 6, 12, 18, 23].filter((i) => i < count));
    if (count <= 8) return new Set(Array.from({ length: count }, (_, i) => i));
    const step = Math.max(1, Math.ceil((count - 1) / 5));
    const set = new Set<number>();
    for (let i = 0; i < count; i += step) set.add(i);
    set.add(count - 1);
    return set;
  });

  const formatYAxis = (value: number) => {
    if (props.metric !== 'cost') return formatCompactTokens(value);
    const sym = currencySymbol(props.currency);
    if (value === 0) return `${sym}0`;
    if (value < 0.01) return `<${sym}0.01`;
    if (value >= 10 && Number.isInteger(value)) return `${sym}${value.toLocaleString()}`;
    return `${sym}${value.toFixed(value >= 1 ? 2 : 3).replace(/\.?0+$/u, (m) => (m === '.' ? '' : m))}`;
  };

  const formatTooltipVal = (value: number) =>
    props.metric === 'cost' ? formatUsd(value, false, props.currency) : `${formatExactTokens(value)} tok`;

  const bucketTitle = () => {
    const day = props.selectedDay ?? props.points[0]?.startDay ?? '';
    if (props.bucketKind === 'hour') {
      return props.metric === 'cost'
        ? t('desktop.usage.hourlyApiEstimate', { day })
        : t('desktop.usage.hourlyTokens', { day });
    }
    if (props.bucketKind === 'month') {
      return props.metric === 'cost' ? t('desktop.usage.monthlyApiEstimate') : t('desktop.usage.monthlyTokens');
    }
    if (props.bucketKind === 'week') {
      return props.metric === 'cost' ? t('desktop.usage.weeklyApiEstimate') : t('desktop.usage.weeklyTokens');
    }
    if (props.range === '7d') {
      return props.metric === 'cost' ? t('desktop.usage.dailyApiEstimate7d') : t('desktop.usage.dailyTokens7d');
    }
    if (props.range === 'all') {
      return props.metric === 'cost' ? t('desktop.usage.dailyApiEstimateAll') : t('desktop.usage.dailyTokensAll');
    }
    return props.metric === 'cost' ? t('desktop.usage.dailyApiEstimate30d') : t('desktop.usage.dailyTokens30d');
  };

  const activeTooltip = createMemo(() => {
    const idx = hoveredIdx();
    if (idx === null) return null;
    const bar = barGeometry()[idx];
    if (!bar) return null;
    const entries = Object.entries(bar.point.values)
      .filter(([, v]) => typeof v === 'number' && v > 0)
      .map(([key, value]) => ({ key, value }))
      .sort((a, b) => b.value - a.value);
    if (entries.length === 0) return null;
    const centerPct = ((bar.slotX + bar.slotW / 2) / svgWidth()) * 100;
    return {
      bar,
      entries,
      leftPct: Math.max(8, Math.min(92, centerPct)),
      alignRight: centerPct > 64,
    };
  });

  const canClickDay = () => props.bucketKind === 'day';

  return (
    <div class="usage-trend-block">
      <header class="usage-trend-head">
        <div class="usage-section-title">
          <h3>{bucketTitle()}</h3>
          <Show when={props.selectedDay && props.bucketKind !== 'hour'}>
            <span class="usage-meta-pill">{t('desktop.usage.focused', { selectedDay: props.selectedDay ?? '' })}</span>
          </Show>
        </div>
        <ChoiceGroup
          label={t('desktop.usage.stackBy')}
          value={props.groupBy}
          onChange={props.onGroupByChange}
          items={[
            { value: 'model', label: t('desktop.usage.model2') },
            { value: 'provider', label: t('desktop.usage.provider2') },
            { value: 'harness', label: t('desktop.usage.engine2') },
            { value: 'trigger', label: t('desktop.usage.source') },
          ]}
        />
      </header>

      <Show
        when={hasData() && props.legend.length > 0}
        fallback={
          <div class="usage-chart-empty" role="status">
            <span class="muted">
              {props.metric === 'cost' ? t('desktop.usage.noPayAsYouGo') : t('desktop.usage.noTokenUsageRecordedIn')}
            </span>
          </div>
        }
      >
        <div ref={setWrapEl} class="usage-svg-chart-wrap" onPointerLeave={() => setHoveredIdx(null)}>
          <svg
            class="usage-svg-chart"
            viewBox={`0 0 ${svgWidth()} ${SVG_HEIGHT}`}
            role="img"
            aria-label={bucketTitle()}
          >
            {/* Horizontal hairline grid & Y-axis ticks */}
            <For each={scale().ticks}>
              {(tick) => {
                const y = () => PAD_TOP + PLOT_H - (tick / scale().max) * PLOT_H;
                return (
                  <g class="usage-svg-grid-row">
                    <line
                      x1={PAD_LEFT}
                      x2={svgWidth() - PAD_RIGHT}
                      y1={y()}
                      y2={y()}
                      class={tick === 0 ? 'usage-svg-baseline' : 'usage-svg-gridline'}
                    />
                    <text x={PAD_LEFT - 10} y={y() + 4} text-anchor="end" class="usage-svg-axis-label">
                      {formatYAxis(tick)}
                    </text>
                  </g>
                );
              }}
            </For>

            {/* Stacked bars & hit columns */}
            <For each={barGeometry()}>
              {(bar) => {
                const isHovered = () => hoveredIdx() === bar.index;
                const isDimmed = () => hoveredIdx() !== null && hoveredIdx() !== bar.index;
                const isSelectedDay = () => props.bucketKind === 'day' && props.selectedDay === bar.point.bucket;
                return (
                  <g
                    class="usage-svg-col"
                    data-clickable={canClickDay() ? 'true' : undefined}
                    data-selected={isSelectedDay() ? 'true' : undefined}
                    tabindex={0}
                    role={canClickDay() ? 'button' : 'img'}
                    aria-label={`${bar.point.label}: ${formatTooltipVal(pointTotal(bar.point))}`}
                    onPointerEnter={() => setHoveredIdx(bar.index)}
                    onFocus={() => setHoveredIdx(bar.index)}
                    onBlur={() => setHoveredIdx((cur) => (cur === bar.index ? null : cur))}
                    onClick={() => {
                      if (canClickDay() && /^\d{4}-\d{2}-\d{2}$/u.test(bar.point.bucket)) {
                        props.onSelectDay(bar.point.bucket);
                      }
                    }}
                    onKeyDown={(e) => {
                      if (!canClickDay()) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        if (/^\d{4}-\d{2}-\d{2}$/u.test(bar.point.bucket)) {
                          props.onSelectDay(bar.point.bucket);
                        }
                      }
                    }}
                  >
                    <rect
                      x={bar.slotX}
                      y={PAD_TOP}
                      width={bar.slotW}
                      height={PLOT_H}
                      rx={4}
                      class={isHovered() || isSelectedDay() ? 'usage-svg-col-bg active' : 'usage-svg-col-bg'}
                    />
                    <For each={bar.segments}>
                      {(seg) => {
                        const segDimmed = () => {
                          const iso = isolatedKey();
                          if (iso && iso !== seg.key) return true;
                          return isDimmed();
                        };
                        const restOpacity = () =>
                          isHovered() || isSelectedDay() ? 1 : Number((0.78 + 0.22 * bar.intensity).toFixed(2));
                        return (
                          <path
                            d={
                              seg.isTop
                                ? roundedTopRectPath(seg.x, seg.y, seg.w, seg.h, 4)
                                : roundedTopRectPath(seg.x, seg.y, seg.w, seg.h, 1.5)
                            }
                            fill={chartColorVar(seg.colorIndex)}
                            fill-opacity={segDimmed() ? 0.22 : restOpacity()}
                            class={segDimmed() ? 'usage-svg-seg dimmed' : 'usage-svg-seg'}
                          />
                        );
                      }}
                    </For>
                    <Show when={xTickIndices().has(bar.index)}>
                      <text
                        x={bar.slotX + bar.slotW / 2}
                        y={SVG_HEIGHT - 6}
                        text-anchor="middle"
                        class="usage-svg-axis-label"
                      >
                        {bar.point.label}
                      </text>
                    </Show>
                  </g>
                );
              }}
            </For>
          </svg>

          {/* Floating L3 tooltip */}
          <Show when={activeTooltip()}>
            {(tip) => (
              <div
                class={`usage-chart-tooltip usage-chart-tooltip-floating${tip().alignRight ? ' align-right' : ''}`}
                style={{ left: `${tip().leftPct}%` }}
                role="status"
              >
                <div class="usage-chart-tooltip-title">
                  {props.bucketKind === 'hour'
                    ? `${tip().bar.point.startDay} · ${tip().bar.point.label}`
                    : props.bucketKind === 'week'
                      ? `${tip().bar.point.startDay} – ${tip().bar.point.endDay.slice(5)}`
                      : tip().bar.point.bucket}
                </div>
                <For each={tip().entries}>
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
                        <span class="usage-num">{formatTooltipVal(entry.value)}</span>
                      </div>
                    );
                  }}
                </For>
                <Show when={tip().entries.length > 1}>
                  <div class="usage-chart-tooltip-row usage-chart-tooltip-total">
                    <span>{t('desktop.usage.total')}</span>
                    <span class="usage-num">{formatTooltipVal(tip().bar.total)}</span>
                  </div>
                </Show>
                <Show when={canClickDay()}>
                  <div class="usage-chart-tooltip-hint">{t('desktop.usage.clickDayToFocus')}</div>
                </Show>
              </div>
            )}
          </Show>
        </div>

        {/* Interactive legend: hover isolates series (including Other), click filters dashboard */}
        <div class="usage-legend">
          <For each={props.legend}>
            {(item) => {
              const clickable = () => Boolean(props.onLegendClick && item.key !== '__other__');
              const isIsolated = () => isolatedKey() === item.key;
              return (
                <button
                  type="button"
                  class={`usage-legend-item${isIsolated() ? ' isolated' : ''}${isolatedKey() && !isIsolated() ? ' dimmed' : ''}`}
                  aria-disabled={!clickable() ? 'true' : undefined}
                  onPointerEnter={() => setIsolatedKey(item.key)}
                  onPointerLeave={() => setIsolatedKey(null)}
                  onFocus={() => setIsolatedKey(item.key)}
                  onBlur={() => setIsolatedKey(null)}
                  onClick={() => {
                    if (clickable()) props.onLegendClick?.(item);
                  }}
                >
                  <span class="usage-swatch" style={{ 'background-color': chartColorVar(item.colorIndex) }} />
                  <span class="usage-legend-label">{displayName(item)}</span>
                </button>
              );
            }}
          </For>
        </div>
      </Show>
    </div>
  );
}
