import { createSignal, For, Show } from 'solid-js';
import type { FlowMapItemStatus, FlowMapProgress } from '../../../../shared/flow-graph';
import { usePreferences } from '../../../i18n/preferences';

const FOLD_THRESHOLD = 8;

function itemDotClass(status: FlowMapItemStatus['status']): string {
  if (status === 'succeeded') return 'is-ok';
  if (status === 'failed') return 'is-failed';
  if (status === 'running') return 'is-live';
  return '';
}

function formatMs(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = Math.round(ms / 100) / 10;
  return `${s}s`;
}

/**
 * Editorial L1 frameless `1.5px` left-rail item progress list for DAG `map` steps.
 * Folds gently beyond 8 items with an in-place expand/collapse control.
 */
export function FlowMapProgressRail(props: { progress: FlowMapProgress; showHairline?: boolean }) {
  const { t } = usePreferences();
  const [expanded, setExpanded] = createSignal(false);

  const items = () => props.progress.items ?? [];
  const visibleItems = () =>
    expanded() || items().length <= FOLD_THRESHOLD ? items() : items().slice(0, FOLD_THRESHOLD);
  const pct = () => {
    const total = props.progress.total;
    if (total <= 0) return 100;
    return Math.min(100, Math.max(0, Math.round((props.progress.completed / total) * 100)));
  };

  return (
    <div class="flow-map-progress-block">
      <div class="flow-map-progress-meta">
        <span class="flow-map-progress-ratio">
          {t('desktop.flows.mapProgressRatio', {
            completed: props.progress.completed,
            total: props.progress.total,
          })}
        </span>
        <Show when={props.progress.failed > 0}>
          <span class="flow-map-progress-failed">
            · {t('desktop.flows.mapProgressFailed', { failed: props.progress.failed })}
          </span>
        </Show>
        <span class="muted">· ×{props.progress.concurrency}</span>
      </div>
      <Show when={props.showHairline !== false && props.progress.total > 0}>
        <div class="flow-map-hairline-track" aria-hidden="true">
          <div
            class={['flow-map-hairline-fill', { 'has-failures': props.progress.failed > 0 }]}
            style={{ width: `${pct()}%` }}
          />
        </div>
      </Show>
      <Show when={items().length > 0}>
        <ul class="flow-map-item-rail">
          <For each={visibleItems()}>
            {(item) => (
              <li class={['flow-map-item-row', { 'is-failed': item.status === 'failed' }]}>
                <span class={['run-step-dot', itemDotClass(item.status)]} />
                <span class="flow-map-item-label" title={item.label}>
                  {item.label}
                </span>
                <Show when={item.error}>
                  <span class="flow-map-item-error" title={item.error}>
                    {item.error}
                  </span>
                </Show>
                <Show when={item.durationMs !== undefined}>
                  <span class="flow-map-item-dur">{formatMs(item.durationMs)}</span>
                </Show>
              </li>
            )}
          </For>
        </ul>
        <Show when={items().length > FOLD_THRESHOLD}>
          <button
            type="button"
            class="text-link run-mini-link flow-map-fold-btn"
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded()
              ? t('desktop.flows.mapItemsCollapse')
              : t('desktop.flows.mapItemsShowAll', { total: items().length })}
          </button>
        </Show>
      </Show>
    </div>
  );
}
