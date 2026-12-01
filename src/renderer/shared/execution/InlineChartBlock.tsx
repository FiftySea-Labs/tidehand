import { createMemo, createSignal, For, Show } from 'solid-js';
import { formatChartValue, type InlineChartSpec } from '../../../shared/inline-chart';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';

const SERIES_TOKEN_COLORS = [
  'var(--accent)',
  'var(--status-info)',
  'var(--status-success)',
  'var(--status-warning)',
  'var(--muted)',
  'var(--text)',
] as const;

const CHART_W = 560;
const CHART_H = 220;
const PAD = { top: 18, right: 20, bottom: 34, left: 48 };

function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
}

function donutSlicePath(
  cx: number,
  cy: number,
  outerR: number,
  innerR: number,
  startAngle: number,
  endAngle: number,
): string {
  const sweep = Math.min(endAngle - startAngle, 359.95);
  const largeArc = sweep > 180 ? 1 : 0;
  const p1 = polarToCartesian(cx, cy, outerR, startAngle);
  const p2 = polarToCartesian(cx, cy, outerR, startAngle + sweep);
  if (innerR <= 0) {
    return `M ${cx} ${cy} L ${p1.x} ${p1.y} A ${outerR} ${outerR} 0 ${largeArc} 1 ${p2.x} ${p2.y} Z`;
  }
  const p3 = polarToCartesian(cx, cy, innerR, startAngle + sweep);
  const p4 = polarToCartesian(cx, cy, innerR, startAngle);
  return [
    `M ${p1.x} ${p1.y}`,
    `A ${outerR} ${outerR} 0 ${largeArc} 1 ${p2.x} ${p2.y}`,
    `L ${p3.x} ${p3.y}`,
    `A ${innerR} ${innerR} 0 ${largeArc} 0 ${p4.x} ${p4.y}`,
    'Z',
  ].join(' ');
}

/**
 * Zero-dependency semantic-token SVG inline chart component for Markdown `chart` / `chart-json` blocks.
 * Adapts automatically to Light, Dark, High Contrast, and custom TideHand themes.
 */
export function InlineChartBlock(props: { spec: InlineChartSpec; raw: string }) {
  const { i18nT } = usePreferences();
  const [mode, setMode] = createSignal<'preview' | 'code'>('preview');
  const [copied, setCopied] = createSignal(false);

  const plotW = CHART_W - PAD.left - PAD.right;
  const plotH = CHART_H - PAD.top - PAD.bottom;

  const domain = createMemo(() => {
    const allValues = props.spec.series.flatMap((s) => s.values);
    const maxVal = Math.max(0, ...allValues);
    const minVal = Math.min(0, ...allValues);
    const span = maxVal - minVal || 1;
    const paddedMax = maxVal === 0 ? 1 : maxVal * 1.1;
    const paddedMin = minVal < 0 ? minVal * 1.1 : 0;
    return { min: paddedMin, max: paddedMax, span: paddedMax - paddedMin || span };
  });

  const yOf = (val: number) => {
    const { min, span } = domain();
    return PAD.top + plotH - ((val - min) / span) * plotH;
  };

  const yTicks = createMemo(() => {
    const { min, max } = domain();
    return [0, 0.25, 0.5, 0.75, 1].map((ratio) => {
      const value = min + (max - min) * ratio;
      return { value, y: yOf(value) };
    });
  });

  const pieSlices = createMemo(() => {
    const values = props.spec.series[0]?.values ?? [];
    const total = values.reduce((sum, v) => sum + Math.max(0, v), 0) || 1;
    let angle = 0;
    return props.spec.labels.map((label, idx) => {
      const val = Math.max(0, values[idx] ?? 0);
      const pct = (val / total) * 100;
      const start = angle;
      const end = start + (val / total) * 360;
      angle = end;
      return {
        label,
        value: val,
        pct,
        start,
        end,
        color: SERIES_TOKEN_COLORS[idx % SERIES_TOKEN_COLORS.length],
      };
    });
  });

  async function copySource() {
    try {
      await navigator.clipboard.writeText(props.raw);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Ignore clipboard failures.
    }
  }

  return (
    <div class="md-chart-block">
      <div class="md-code-head">
        <span class="md-code-lang">
          {props.spec.title ? `${props.spec.type} · ${props.spec.title}` : `chart · ${props.spec.type}`}
        </span>
        <div class="md-mermaid-actions">
          <button
            type="button"
            class="md-code-copy"
            aria-pressed={mode() === 'preview' ? 'true' : 'false'}
            onClick={() => setMode('preview')}
          >
            <span>{i18nT('desktop.execution.chart')}</span>
          </button>
          <button
            type="button"
            class="md-code-copy"
            aria-pressed={mode() === 'code' ? 'true' : 'false'}
            onClick={() => setMode('code')}
          >
            <span>{i18nT('desktop.execution.data')}</span>
          </button>
          <button type="button" class="md-code-copy" onClick={() => void copySource()}>
            <Icon name={copied() ? 'check' : 'copy'} />
            <span>{copied() ? i18nT('common.action.copied') : i18nT('common.action.copy')}</span>
          </button>
        </div>
      </div>

      <Show
        when={mode() === 'preview'}
        fallback={
          <pre class="md-code-pre">
            <code>{props.raw}</code>
          </pre>
        }
      >
        <div class="md-chart-body">
          <Show
            when={props.spec.type === 'pie' || props.spec.type === 'donut'}
            fallback={
              <svg
                class="md-chart-svg"
                viewBox={`0 0 ${CHART_W} ${CHART_H}`}
                role="img"
                aria-label={props.spec.title ?? 'Chart'}
              >
                {/* Horizontal gridlines + Y labels */}
                <For each={yTicks()}>
                  {(tick) => (
                    <g>
                      <line x1={PAD.left} y1={tick.y} x2={CHART_W - PAD.right} y2={tick.y} class="md-chart-grid" />
                      <text x={PAD.left - 8} y={tick.y + 4} text-anchor="end" class="md-chart-axis-text">
                        {formatChartValue(tick.value, props.spec.unit)}
                      </text>
                    </g>
                  )}
                </For>

                {/* Bar chart */}
                <Show when={props.spec.type === 'bar'}>
                  {(() => {
                    const count = Math.max(1, props.spec.labels.length);
                    const seriesCount = props.spec.series.length;
                    const groupW = plotW / count;
                    const innerW = groupW * 0.72;
                    const barW = Math.max(4, innerW / seriesCount - 2);
                    const zeroY = yOf(0);
                    return (
                      <For each={props.spec.labels}>
                        {(_label, i) => {
                          const groupLeft = PAD.left + i() * groupW + (groupW - innerW) / 2;
                          return (
                            <For each={props.spec.series}>
                              {(series, sIdx) => {
                                const val = series.values[i()] ?? 0;
                                const topY = Math.min(zeroY, yOf(val));
                                const h = Math.max(2, Math.abs(zeroY - yOf(val)));
                                const x = groupLeft + sIdx() * (barW + 2);
                                const color = SERIES_TOKEN_COLORS[sIdx() % SERIES_TOKEN_COLORS.length];
                                return (
                                  <rect x={x} y={topY} width={barW} height={h} rx="3" fill={color} class="md-chart-bar">
                                    <title>{`${props.spec.labels[i()]} · ${series.name}: ${formatChartValue(val, props.spec.unit)}`}</title>
                                  </rect>
                                );
                              }}
                            </For>
                          );
                        }}
                      </For>
                    );
                  })()}
                </Show>

                {/* Line & Area chart */}
                <Show when={props.spec.type === 'line' || props.spec.type === 'area'}>
                  <For each={props.spec.series}>
                    {(series, sIdx) => {
                      const count = Math.max(1, props.spec.labels.length);
                      const step = count > 1 ? plotW / (count - 1) : 0;
                      const pts = series.values.map((v, i) => ({
                        x: count > 1 ? PAD.left + i * step : PAD.left + plotW / 2,
                        y: yOf(v),
                        v,
                        label: props.spec.labels[i] ?? '',
                      }));
                      const linePath = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x} ${p.y}`).join(' ');
                      const baseY = yOf(0);
                      const areaPath =
                        pts.length > 0
                          ? `${linePath} L ${pts[pts.length - 1]!.x} ${baseY} L ${pts[0]!.x} ${baseY} Z`
                          : '';
                      const color = SERIES_TOKEN_COLORS[sIdx() % SERIES_TOKEN_COLORS.length];
                      return (
                        <g>
                          <Show when={props.spec.type === 'area' && areaPath}>
                            <path d={areaPath} fill={color} class="md-chart-area" />
                          </Show>
                          <path
                            d={linePath}
                            fill="none"
                            stroke={color}
                            stroke-width="2"
                            stroke-linejoin="round"
                            stroke-linecap="round"
                          />
                          <For each={pts}>
                            {(pt) => (
                              <circle cx={pt.x} cy={pt.y} r="3.5" fill={color} class="md-chart-dot">
                                <title>{`${pt.label} · ${series.name}: ${formatChartValue(pt.v, props.spec.unit)}`}</title>
                              </circle>
                            )}
                          </For>
                        </g>
                      );
                    }}
                  </For>
                </Show>

                {/* X-axis labels (thin out automatically if > 10 points) */}
                <For each={props.spec.labels}>
                  {(label, i) => {
                    const count = props.spec.labels.length;
                    const stride = count > 10 ? Math.ceil(count / 8) : 1;
                    if (i() % stride !== 0 && i() !== count - 1) return null;
                    const x =
                      props.spec.type === 'bar'
                        ? PAD.left + (i() + 0.5) * (plotW / count)
                        : count > 1
                          ? PAD.left + i() * (plotW / (count - 1))
                          : PAD.left + plotW / 2;
                    return (
                      <text x={x} y={CHART_H - 10} text-anchor="middle" class="md-chart-axis-text">
                        {label.length > 10 ? `${label.slice(0, 9)}…` : label}
                      </text>
                    );
                  }}
                </For>
              </svg>
            }
          >
            <div class="md-chart-pie-wrap">
              <svg
                class="md-chart-pie-svg"
                viewBox="0 0 200 200"
                role="img"
                aria-label={props.spec.title ?? 'Pie chart'}
              >
                <For each={pieSlices()}>
                  {(slice) => (
                    <path
                      d={donutSlicePath(100, 100, 82, props.spec.type === 'donut' ? 46 : 0, slice.start, slice.end)}
                      fill={slice.color}
                      class="md-chart-slice"
                    >
                      <title>{`${slice.label}: ${formatChartValue(slice.value, props.spec.unit)} (${slice.pct.toFixed(1)}%)`}</title>
                    </path>
                  )}
                </For>
              </svg>
              <div class="md-chart-legend">
                <For each={pieSlices()}>
                  {(slice) => (
                    <div class="md-chart-legend-item">
                      <span class="md-chart-swatch" style={{ background: slice.color }} />
                      <span class="md-chart-legend-label">{slice.label}</span>
                      <span class="md-chart-legend-val">
                        {formatChartValue(slice.value, props.spec.unit)} ({slice.pct.toFixed(0)}%)
                      </span>
                    </div>
                  )}
                </For>
              </div>
            </div>
          </Show>

          <Show when={props.spec.series.length > 1 && props.spec.type !== 'pie' && props.spec.type !== 'donut'}>
            <div class="md-chart-series-legend">
              <For each={props.spec.series}>
                {(series, idx) => (
                  <span class="md-chart-legend-item">
                    <span
                      class="md-chart-swatch"
                      style={{ background: SERIES_TOKEN_COLORS[idx() % SERIES_TOKEN_COLORS.length] }}
                    />
                    <span>{series.name}</span>
                  </span>
                )}
              </For>
            </div>
          </Show>
        </div>
      </Show>
    </div>
  );
}
