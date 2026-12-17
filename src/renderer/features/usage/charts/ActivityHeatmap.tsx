import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { UsageDisplayCurrency, UsageHeatmapDay, UsageMetric } from '../../../../shared/usage';
import { usePreferences } from '../../../i18n/preferences';
import { formatCompactTokens, formatUsd } from '../usage-format';

function heatLevel(value: number, max: number): 0 | 1 | 2 | 3 | 4 {
  if (value <= 0 || max <= 0) return 0;
  const ratio = value / max;
  if (ratio <= 0.15) return 1;
  if (ratio <= 0.4) return 2;
  if (ratio <= 0.72) return 3;
  return 4;
}

function monthShort(dayKey: string, locale: string): string {
  const [y, m] = dayKey.split('-').map(Number);
  const date = new Date(y, (m ?? 1) - 1, 1);
  return new Intl.DateTimeFormat(locale, { month: 'short' }).format(date);
}

function fullDateLabel(dayKey: string, locale: string): string {
  const [y, m, d] = dayKey.split('-').map(Number);
  const date = new Date(y, (m ?? 1) - 1, d ?? 1);
  return new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' }).format(date);
}

export function ActivityHeatmap(props: {
  mode: 'short' | 'year';
  days: UsageHeatmapDay[];
  metric: UsageMetric;
  currency: UsageDisplayCurrency;
  streak: { current: number; longest: number };
  selectedDay?: string | null;
  onSelectDay: (day: string) => void;
}) {
  const { t } = usePreferences();
  const [hovered, setHovered] = createSignal<{ day: UsageHeatmapDay; colPct: number } | null>(null);
  let scrollRef: HTMLDivElement | undefined;
  const locale = () => t('desktop.operations.enUs');

  createEffect(
    () => [props.days.length, props.mode] as const,
    () => {
      queueMicrotask(() => {
        if (scrollRef) scrollRef.scrollLeft = scrollRef.scrollWidth;
      });
    },
  );

  const grid = createMemo(() => {
    const rows = props.mode === 'year' ? 7 : 4;
    const days = props.days;
    const values = days.map((d) => (props.metric === 'cost' ? d.apiCostUsd : d.tokens));
    const max = values.reduce((m, v) => (v > m ? v : m), 0);
    const cols: Array<Array<UsageHeatmapDay | null>> = [];

    if (rows === 7 && days.length > 0) {
      const first = days[0]!;
      const [y, m, d] = first.day.split('-').map(Number);
      const pad = (new Date(y, (m ?? 1) - 1, d ?? 1).getDay() + 6) % 7;
      const padded: Array<UsageHeatmapDay | null> = [...Array<null>(pad).fill(null), ...days];
      for (let i = 0; i < padded.length; i += 7) {
        const col = padded.slice(i, i + 7);
        while (col.length < 7) col.push(null);
        cols.push(col);
      }
    } else {
      const colCount = Math.ceil(days.length / rows);
      for (let c = 0; c < colCount; c++) {
        const col: Array<UsageHeatmapDay | null> = [];
        for (let r = 0; r < rows; r++) {
          col.push(days[c * rows + r] ?? null);
        }
        cols.push(col);
      }
    }

    const months: Array<{ col: number; label: string }> = [];
    let lastMonth = '';
    cols.forEach((col, colIndex) => {
      const firstCell = col.find((c): c is UsageHeatmapDay => c !== null);
      if (!firstCell) return;
      const ym = firstCell.day.slice(0, 7);
      if (ym !== lastMonth) {
        lastMonth = ym;
        if (months.length === 0 || colIndex - months[months.length - 1]!.col >= 3) {
          months.push({ col: colIndex, label: monthShort(firstCell.day, locale()) });
        }
      }
    });

    const activeCount = days.filter((d) => d.tokens > 0 || d.runs > 0).length;
    return { rows, cols, months, max, activeCount };
  });

  const metricValue = (day: UsageHeatmapDay) => (props.metric === 'cost' ? day.apiCostUsd : day.tokens);

  return (
    <section class="usage-heatmap-card" aria-label={t('desktop.usage.activity')}>
      <header class="usage-heatmap-head">
        <div class="usage-section-title">
          <h3>{t('desktop.usage.activity')}</h3>
          <span class="muted usage-heatmap-meta">
            {t('desktop.usage.activeDaysRange', {
              count: grid().activeCount,
              range: t(props.mode === 'year' ? 'desktop.usage.range52Weeks' : 'desktop.usage.rangeRecent7Months'),
            })}
            {' · '}
            {t('desktop.usage.streakDBestD', {
              current: props.streak.current,
              longest: props.streak.longest,
            })}
          </span>
        </div>
        <div class="usage-heatmap-legend" aria-hidden="true">
          <span class="muted">{t('desktop.usage.less')}</span>
          <For each={[0, 1, 2, 3, 4] as const}>{(level) => <span class="usage-heat-swatch" data-level={level} />}</For>
          <span class="muted">{t('desktop.usage.more')}</span>
        </div>
      </header>

      <div class="usage-heatmap-stage" onPointerLeave={() => setHovered(null)}>
        <div ref={scrollRef} class="usage-heatmap-scroll">
          <div
            class="usage-heatmap-months"
            style={{ 'grid-template-columns': `repeat(${grid().cols.length}, minmax(8px, 1fr))` }}
            aria-hidden="true"
          >
            <For each={grid().months}>
              {(m) => (
                <span class="usage-heatmap-month" style={{ 'grid-column': `${m.col + 1} / span 3` }}>
                  {m.label}
                </span>
              )}
            </For>
          </div>
          <div
            class="usage-heatmap-grid"
            style={{
              'grid-template-columns': `repeat(${grid().cols.length}, minmax(8px, 1fr))`,
              'grid-template-rows': `repeat(${grid().rows}, 12px)`,
            }}
          >
            <For each={grid().cols}>
              {(col, colIdx) => (
                <For each={col}>
                  {(cell, rowIdx) => (
                    <Show
                      when={cell}
                      fallback={
                        <span
                          class="usage-heat-cell empty"
                          style={{ 'grid-column': colIdx() + 1, 'grid-row': rowIdx() + 1 }}
                          aria-hidden="true"
                        />
                      }
                    >
                      {(day) => {
                        const level = () => heatLevel(metricValue(day()), grid().max);
                        const selected = () => props.selectedDay === day().day;
                        const colPct = () => ((colIdx() + 0.5) / Math.max(1, grid().cols.length)) * 100;
                        return (
                          <button
                            type="button"
                            class="usage-heat-cell"
                            style={{ 'grid-column': colIdx() + 1, 'grid-row': rowIdx() + 1 }}
                            data-level={level()}
                            aria-pressed={selected() ? 'true' : 'false'}
                            aria-label={`${fullDateLabel(day().day, locale())} · ${formatCompactTokens(day().tokens)} tokens`}
                            onPointerEnter={() => setHovered({ day: day(), colPct: colPct() })}
                            onFocus={() => setHovered({ day: day(), colPct: colPct() })}
                            onBlur={() => setHovered((cur) => (cur?.day.day === day().day ? null : cur))}
                            onClick={() => props.onSelectDay(day().day)}
                          />
                        );
                      }}
                    </Show>
                  )}
                </For>
              )}
            </For>
          </div>
        </div>

        {/* Non-shifting L3 floating readout anchored above the grid */}
        <Show when={hovered()}>
          {(entry) => (
            <div
              class={`usage-heatmap-tooltip${entry().colPct > 70 ? ' align-right' : entry().colPct < 24 ? ' align-left' : ''}`}
              style={{ left: `${Math.max(6, Math.min(94, entry().colPct))}%` }}
              role="status"
            >
              <strong>{fullDateLabel(entry().day.day, locale())}</strong>
              <span class="usage-num">{formatCompactTokens(entry().day.tokens)} tok</span>
              <Show when={entry().day.apiCostUsd > 0}>
                <span class="usage-num">{formatUsd(entry().day.apiCostUsd, false, props.currency)}</span>
              </Show>
              <span class="muted">{t('desktop.usage.runs2', { runs: entry().day.runs })}</span>
            </div>
          )}
        </Show>
      </div>
    </section>
  );
}
