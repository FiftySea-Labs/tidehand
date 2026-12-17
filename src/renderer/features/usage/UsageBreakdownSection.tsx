import { createMemo, createSignal, For, Show } from 'solid-js';
import type {
  UsageBreakdownDimension,
  UsageBreakdownRow,
  UsageDisplayCurrency,
  UsageMetric,
} from '../../../shared/usage';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { ChoiceGroup } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';
import {
  chartColorVar,
  formatCompactTokens,
  formatDurationMs,
  formatPercent,
  formatUsd,
  harnessLabel,
  triggerLabel,
} from './usage-format';

type PrimaryDim = 'model' | 'provider' | 'executor';
type SecondaryDim = 'harness' | 'trigger' | 'routing' | 'tools';
type SortKey = 'primary' | 'share' | 'secondary' | 'cache' | 'latency' | 'runs' | 'errors';

const PRIMARY_DIMS = new Set<UsageBreakdownDimension>(['model', 'provider', 'executor']);

function shareUsageTier(share: number): 'dominant' | 'significant' | 'moderate' | 'light' {
  if (share >= 0.5) return 'dominant';
  if (share >= 0.25) return 'significant';
  if (share >= 0.1) return 'moderate';
  return 'light';
}

export function UsageBreakdownSection(props: {
  dimension: UsageBreakdownDimension;
  rows: UsageBreakdownRow[];
  metric: UsageMetric;
  currency: UsageDisplayCurrency;
  onDimensionChange: (next: UsageBreakdownDimension) => void;
  onDrillDown: (dim: UsageBreakdownDimension, row: UsageBreakdownRow) => void;
}) {
  const { t } = usePreferences();
  const [expandedKey, setExpandedKey] = createSignal<string | null>(null);
  const [hoveredKey, setHoveredKey] = createSignal<string | null>(null);
  const [sortKey, setSortKey] = createSignal<SortKey>('primary');
  const [sortDir, setSortDir] = createSignal<'desc' | 'asc'>('desc');

  const isTools = () => props.dimension === 'tools';
  const isSecondaryDim = () => !PRIMARY_DIMS.has(props.dimension);

  const toggleSort = (key: SortKey) => {
    if (sortKey() === key) {
      setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortKey(key);
      setSortDir('desc');
    }
  };

  const rowCostValue = (row: UsageBreakdownRow) => (row.apiCostUsd > 0 ? row.apiCostUsd : row.subscriptionValueUsd);

  const sortedRows = createMemo(() => {
    const key = sortKey();
    const dir = sortDir() === 'desc' ? -1 : 1;
    const metricIsCost = props.metric === 'cost';
    const tools = isTools();
    const sortValueOf = (row: UsageBreakdownRow): number => {
      if (tools) {
        if (key === 'runs' || key === 'primary') return row.runs;
        if (key === 'share') return row.share;
        if (key === 'secondary') return row.successRate ?? -1;
        if (key === 'errors') return row.errorCount ?? 0;
        if (key === 'latency') return row.p50TtftMs ?? row.avgDurationMs ?? -1;
        return row.runs;
      }
      if (key === 'primary') return metricIsCost ? rowCostValue(row) : row.totalTokens;
      if (key === 'secondary') return metricIsCost ? row.totalTokens : rowCostValue(row);
      if (key === 'share') return row.share;
      if (key === 'cache') return row.cacheHitRate ?? -1;
      if (key === 'latency') return row.p50TtftMs ?? row.avgDurationMs ?? -1;
      return row.runs;
    };
    return [...props.rows].sort((a, b) => (sortValueOf(a) - sortValueOf(b)) * dir);
  });

  const rowPrimaryLabel = (row: UsageBreakdownRow) => {
    if (props.dimension === 'trigger') return triggerLabel(row.label, t);
    if (props.dimension === 'harness') return harnessLabel(row.label, t);
    return row.label;
  };

  const rowTargetHref = (row: UsageBreakdownRow) => {
    if (row.executorKind === 'bot' && row.executorId) return href(`bots/${row.executorId}`);
    if (row.executorKind === 'flow' && row.executorId) return href(`flows/${row.executorId}`);
    return undefined;
  };

  const canDrillRow = (row: UsageBreakdownRow) => {
    if (props.dimension === 'tools' || props.dimension === 'routing') return false;
    if (props.dimension === 'model' && row.label === 'unknown') return false;
    return true;
  };

  const renderCostCell = (row: UsageBreakdownRow) => {
    if (row.apiCostUsd > 0) return formatUsd(row.apiCostUsd, false, props.currency);
    if (row.subscriptionValueUsd > 0) {
      return <span class="muted">{`≈${formatUsd(row.subscriptionValueUsd, false, props.currency)}`}</span>;
    }
    return <span class="muted">—</span>;
  };

  const sortIndicator = (key: SortKey) => {
    if (sortKey() !== key) return null;
    return <Icon name={sortDir() === 'desc' ? 'down' : 'up'} size="xs" />;
  };

  return (
    <section class="usage-section">
      <header class="usage-section-head">
        <h3>{t('desktop.usage.breakdown')}</h3>
        <div class="usage-breakdown-controls">
          <ChoiceGroup<PrimaryDim | ''>
            label={t('desktop.usage.breakdownDimension')}
            value={isSecondaryDim() ? '' : (props.dimension as PrimaryDim)}
            onChange={(next) => {
              if (!next) return;
              setExpandedKey(null);
              setSortKey('primary');
              setSortDir('desc');
              props.onDimensionChange(next);
            }}
            items={[
              { value: 'model', label: t('desktop.usage.model') },
              { value: 'provider', label: t('desktop.usage.provider') },
              { value: 'executor', label: t('desktop.usage.botFlow') },
            ]}
          />
          <SelectMenu
            variant="compact"
            align="end"
            class={`usage-select usage-more-dim-select${isSecondaryDim() ? ' active' : ''}`}
            ariaLabel={t('desktop.usage.moreDimensions')}
            value={isSecondaryDim() ? props.dimension : ''}
            options={[
              { value: '', label: t('desktop.usage.moreDimensions') },
              { value: 'harness', label: t('desktop.usage.engine') },
              { value: 'trigger', label: t('desktop.settingsCapabilities.source') },
              { value: 'routing', label: t('desktop.usage.routing') },
              { value: 'tools', label: t('desktop.usage.tools') },
            ]}
            onChange={(next) => {
              if (!next) return;
              setExpandedKey(null);
              setSortKey('primary');
              setSortDir('desc');
              props.onDimensionChange(next as SecondaryDim);
            }}
          />
        </div>
      </header>

      <Show
        when={sortedRows().length > 0}
        fallback={<p class="muted usage-empty-inline">{t('desktop.usage.noMatchingRecordsInThis')}</p>}
      >
        {/* Slim proportional overview bar linked to table hover */}
        <div class="usage-proportion-bar" aria-hidden="true">
          <For each={sortedRows()}>
            {(row) => (
              <span
                class={hoveredKey() && hoveredKey() !== row.key ? 'dimmed' : undefined}
                style={{
                  width: `${Math.max(0.8, row.share * 100)}%`,
                  'background-color': chartColorVar(row.colorIndex),
                }}
                title={`${rowPrimaryLabel(row)} · ${formatPercent(row.share)}`}
                onPointerEnter={() => setHoveredKey(row.key)}
                onPointerLeave={() => setHoveredKey(null)}
              />
            )}
          </For>
        </div>

        <div class="usage-table-wrap">
          <Show
            when={!isTools()}
            fallback={
              /* Dedicated 6-column Tools table (no empty token columns) */
              <table class="usage-table">
                <thead>
                  <tr>
                    <th class="col-name">{t('desktop.usage.name')}</th>
                    <th>
                      <button type="button" class="usage-sort-btn" onClick={() => toggleSort('share')}>
                        <span>{t('desktop.usage.share')}</span>
                        {sortIndicator('share')}
                      </button>
                    </th>
                    <th>
                      <button type="button" class="usage-sort-btn" onClick={() => toggleSort('runs')}>
                        <span>{t('desktop.usage.calls')}</span>
                        {sortIndicator('runs')}
                      </button>
                    </th>
                    <th>
                      <button type="button" class="usage-sort-btn" onClick={() => toggleSort('secondary')}>
                        <span>{t('desktop.usage.success')}</span>
                        {sortIndicator('secondary')}
                      </button>
                    </th>
                    <th>
                      <button type="button" class="usage-sort-btn" onClick={() => toggleSort('errors')}>
                        <span>{t('desktop.usage.errorsCol')}</span>
                        {sortIndicator('errors')}
                      </button>
                    </th>
                    <th>
                      <button type="button" class="usage-sort-btn" onClick={() => toggleSort('latency')}>
                        <span>{t('desktop.usage.p50P95')}</span>
                        {sortIndicator('latency')}
                      </button>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <For each={sortedRows()}>
                    {(row) => (
                      <tr
                        class={hoveredKey() === row.key ? 'highlighted' : undefined}
                        onPointerEnter={() => setHoveredKey(row.key)}
                        onPointerLeave={() => setHoveredKey(null)}
                      >
                        <td class="col-name">
                          <span class="usage-name-cell">
                            <span class="usage-swatch" style={{ 'background-color': chartColorVar(row.colorIndex) }} />
                            <strong title={row.label}>{row.label}</strong>
                          </span>
                        </td>
                        <td class="usage-num usage-share-cell">
                          <span class="usage-share-inline">
                            <span class="usage-share-track" aria-hidden="true">
                              <span
                                class="usage-share-fill"
                                data-tier={shareUsageTier(row.share)}
                                style={{ width: `${Math.max(4, Math.round(row.share * 100))}%` }}
                              />
                            </span>
                            <span class="muted usage-share-pct">{formatPercent(row.share)}</span>
                          </span>
                        </td>
                        <td class="usage-num strong">{row.runs.toLocaleString()}</td>
                        <td class="usage-num">{formatPercent(row.successRate)}</td>
                        <td class="usage-num muted">{row.errorCount ?? 0}</td>
                        <td class="usage-num muted">
                          {row.p50TtftMs !== null
                            ? `${formatDurationMs(row.p50TtftMs)} / ${formatDurationMs(row.p95TtftMs)}`
                            : formatDurationMs(row.avgDurationMs)}
                        </td>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            }
          >
            {/* Standard 6-column sortable table with expandable L1 row detail */}
            <table class="usage-table usage-breakdown-table">
              <thead>
                <tr>
                  <th class="col-name">{t('desktop.usage.name')}</th>
                  <th>
                    <button type="button" class="usage-sort-btn" onClick={() => toggleSort('share')}>
                      <span>{t('desktop.usage.share')}</span>
                      {sortIndicator('share')}
                    </button>
                  </th>
                  <th>
                    <button type="button" class="usage-sort-btn" onClick={() => toggleSort('primary')}>
                      <span>{props.metric === 'cost' ? t('desktop.usage.apiCost') : t('desktop.usage.tokens2')}</span>
                      {sortIndicator('primary')}
                    </button>
                  </th>
                  <th>
                    <button type="button" class="usage-sort-btn" onClick={() => toggleSort('secondary')}>
                      <span>{props.metric === 'cost' ? t('desktop.usage.tokens2') : t('desktop.usage.estCost')}</span>
                      {sortIndicator('secondary')}
                    </button>
                  </th>
                  <th>
                    <button type="button" class="usage-sort-btn" onClick={() => toggleSort('cache')}>
                      <span>{t('desktop.usage.cacheHitRate')}</span>
                      {sortIndicator('cache')}
                    </button>
                  </th>
                  <th>
                    <button type="button" class="usage-sort-btn" onClick={() => toggleSort('latency')}>
                      <span>{t('desktop.usage.latencyRuns')}</span>
                      {sortIndicator('latency')}
                    </button>
                  </th>
                </tr>
              </thead>
              <tbody>
                <For each={sortedRows()}>
                  {(row) => {
                    const isExpanded = () => expandedKey() === row.key;
                    const link = rowTargetHref(row);
                    return (
                      <>
                        <tr
                          class={`usage-expandable-row${isExpanded() ? ' expanded' : ''}${hoveredKey() === row.key ? ' highlighted' : ''}`}
                          tabindex={0}
                          aria-expanded={isExpanded() ? 'true' : 'false'}
                          onPointerEnter={() => setHoveredKey(row.key)}
                          onPointerLeave={() => setHoveredKey(null)}
                          onClick={() => setExpandedKey((cur) => (cur === row.key ? null : row.key))}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              setExpandedKey((cur) => (cur === row.key ? null : row.key));
                            }
                          }}
                        >
                          <td class="col-name">
                            <span class="usage-name-cell">
                              <span
                                class="usage-swatch"
                                style={{ 'background-color': chartColorVar(row.colorIndex) }}
                              />
                              <span class="usage-name-copy">
                                <strong title={rowPrimaryLabel(row)}>{rowPrimaryLabel(row)}</strong>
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
                          <td class="usage-num usage-share-cell">
                            <span class="usage-share-inline">
                              <span class="usage-share-track" aria-hidden="true">
                                <span
                                  class="usage-share-fill"
                                  data-tier={shareUsageTier(row.share)}
                                  style={{ width: `${Math.max(4, Math.round(row.share * 100))}%` }}
                                />
                              </span>
                              <span class="muted usage-share-pct">{formatPercent(row.share)}</span>
                            </span>
                          </td>
                          <td class="usage-num strong">
                            {props.metric === 'cost' ? renderCostCell(row) : formatCompactTokens(row.totalTokens)}
                          </td>
                          <td class="usage-num">
                            {props.metric === 'cost' ? formatCompactTokens(row.totalTokens) : renderCostCell(row)}
                          </td>
                          <td class="usage-num muted">{formatPercent(row.cacheHitRate)}</td>
                          <td class="usage-num muted">
                            {formatDurationMs(row.p50TtftMs ?? row.avgDurationMs)} · {row.runs.toLocaleString()}
                          </td>
                        </tr>

                        {/* Smooth L1 expandable detail drawer */}
                        <tr
                          class={`usage-detail-row${isExpanded() ? ' open' : ''}`}
                          aria-hidden={isExpanded() ? 'false' : 'true'}
                          inert={!isExpanded()}
                        >
                          <td colspan={6}>
                            <div class="usage-detail-collapse">
                              <div class="usage-detail-inner">
                                <div class="usage-detail-rail">
                                  <dl class="usage-detail-metrics">
                                    <div>
                                      <dt>{t('desktop.settingsModels.input')}</dt>
                                      <dd class="usage-num">{formatCompactTokens(row.inputTokens)}</dd>
                                    </div>
                                    <div>
                                      <dt>{t('desktop.settingsModels.output')}</dt>
                                      <dd class="usage-num">{formatCompactTokens(row.outputTokens)}</dd>
                                    </div>
                                    <Show when={row.reasoningTokens > 0}>
                                      <div>
                                        <dt>{t('desktop.usage.reasoning')}</dt>
                                        <dd class="usage-num">{formatCompactTokens(row.reasoningTokens)}</dd>
                                      </div>
                                    </Show>
                                    <div>
                                      <dt>{t('desktop.usage.cacheReadShort')}</dt>
                                      <dd class="usage-num">{formatCompactTokens(row.cacheReadTokens)}</dd>
                                    </div>
                                    <div>
                                      <dt>{t('desktop.usage.cacheWriteShort')}</dt>
                                      <dd class="usage-num">{formatCompactTokens(row.cacheWriteTokens)}</dd>
                                    </div>
                                    <div>
                                      <dt>{t('desktop.usage.ttftP50P95')}</dt>
                                      <dd class="usage-num">
                                        {row.p50TtftMs !== null
                                          ? `${formatDurationMs(row.p50TtftMs)} / ${formatDurationMs(row.p95TtftMs)}`
                                          : formatDurationMs(row.avgDurationMs)}
                                      </dd>
                                    </div>
                                    <Show when={row.p50TokensPerSec !== null}>
                                      <div>
                                        <dt>{t('desktop.usage.throughput')}</dt>
                                        <dd class="usage-num">{row.p50TokensPerSec} tok/s</dd>
                                      </div>
                                    </Show>
                                    <Show when={row.fallbackCount && row.fallbackCount > 0}>
                                      <div>
                                        <dt>{t('desktop.usage.fallbacksCount')}</dt>
                                        <dd class="usage-num">{row.fallbackCount}</dd>
                                      </div>
                                    </Show>
                                  </dl>
                                  <div class="usage-detail-actions">
                                    <Show when={canDrillRow(row)}>
                                      <button
                                        type="button"
                                        class="usage-ghost-btn"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          props.onDrillDown(props.dimension, row);
                                        }}
                                      >
                                        <Icon name="sliders" size="xs" />
                                        <span>{t('desktop.usage.filterByItem')}</span>
                                      </button>
                                    </Show>
                                    <Show when={link}>
                                      {(url) => (
                                        <a class="usage-ghost-btn" href={url()} onClick={(e) => e.stopPropagation()}>
                                          <span>{t('desktop.usage.openEntity')}</span>
                                          <Icon name="arrowUpRight" size="xs" />
                                        </a>
                                      )}
                                    </Show>
                                  </div>
                                </div>
                              </div>
                            </div>
                          </td>
                        </tr>
                      </>
                    );
                  }}
                </For>
              </tbody>
            </table>
          </Show>
        </div>
      </Show>
    </section>
  );
}
