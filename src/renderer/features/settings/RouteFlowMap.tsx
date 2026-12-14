import { For, Show } from 'solid-js';
import { quotaRemainingPercentForModel } from '../../../shared/model-routing';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { strategyLabel } from './route-labels';
import type { ModelConnection, ModelDirectory, ModelRoute } from './model-types';

interface FlowSource {
  key: string;
  label: string;
  quota?: number;
  disabled: boolean;
}

interface FlowBand {
  title: string;
  routes: ModelRoute[];
  sources: FlowSource[];
  links: Array<{ routeIndex: number; sourceIndex: number; primary: boolean; disabled: boolean }>;
}

const ROW_HEIGHT = 48;
const ROW_GAP = 8;
const STEP = ROW_HEIGHT + ROW_GAP;

function connectionQuota(connection?: ModelConnection, modelId?: string): number | undefined {
  return quotaRemainingPercentForModel(connection?.quota, modelId);
}

function bandHeight(count: number): number {
  return Math.max(1, count) * ROW_HEIGHT + Math.max(0, count - 1) * ROW_GAP;
}

function nodeY(index: number, count: number, totalHeight: number): number {
  const stackHeight = bandHeight(count);
  const offset = (totalHeight - stackHeight) / 2;
  return offset + index * STEP + ROW_HEIGHT / 2;
}

/**
 * Collapsible left-to-right visual smart routing overview map.
 * Connects each route to its active/backup sources via clean Bezier curves and lets users
 * click any route node to open its inline editor.
 */
export function RouteFlowMap(props: {
  catalog: ModelDirectory;
  routes: ModelRoute[];
  onSelectRoute: (route: ModelRoute) => void;
}) {
  const { t } = usePreferences();

  const buildBand = (title: string, items: ModelRoute[]): FlowBand | undefined => {
    if (!items.length) return undefined;
    const connections = new Map(props.catalog.connections.map((item) => [item.id, item]));
    const models = new Map(props.catalog.models.map((item) => [`${item.connectionId}:${item.id}`, item]));
    const sourceMap = new Map<string, FlowSource>();
    const links: FlowBand['links'] = [];

    items.forEach((route, routeIndex) => {
      let seenPrimary = false;
      route.candidates.forEach((candidate) => {
        const connection = connections.get(candidate.connectionId);
        const model = candidate.modelId ? models.get(`${candidate.connectionId}:${candidate.modelId}`) : undefined;
        const key =
          route.kind === 'modelRoute' ? `${candidate.connectionId}:${candidate.modelId ?? ''}` : candidate.connectionId;
        const disabled =
          !route.enabled ||
          candidate.enabled === false ||
          !connection?.enabled ||
          !!connection?.disconnected ||
          !!model?.disabled;
        if (!sourceMap.has(key)) {
          const name =
            route.kind === 'modelRoute'
              ? [model?.name ?? candidate.modelId, connection?.name ?? candidate.connectionId]
                  .filter(Boolean)
                  .join(' · ')
              : (connection?.name ?? candidate.connectionId);
          sourceMap.set(key, {
            key,
            label: name,
            quota: connectionQuota(connection, route.kind === 'modelRoute' ? candidate.modelId : undefined),
            disabled: !connection?.enabled || !!connection?.disconnected,
          });
        }
        const sourceIndex = [...sourceMap.keys()].indexOf(key);
        const primary = !disabled && !seenPrimary;
        if (primary) seenPrimary = true;
        links.push({ routeIndex, sourceIndex, primary, disabled });
      });
    });

    return { title, routes: items, sources: [...sourceMap.values()], links };
  };

  const bands = () =>
    [
      buildBand(
        t('desktop.base.byModel'),
        props.routes.filter((route) => route.kind === 'modelRoute'),
      ),
      buildBand(
        t('desktop.base.byProvider'),
        props.routes.filter((route) => route.kind === 'providerRoute' && !route.accountPool),
      ),
    ].filter((band): band is FlowBand => !!band);

  return (
    <section class="route-flow-map" aria-label={t('desktop.settingsModels.routingMap')}>
      <For each={bands()}>
        {(band, bandIndex) => {
          const height = Math.max(bandHeight(band.routes.length), bandHeight(band.sources.length));
          return (
            <div class={['route-flow-band', { 'has-divider': bandIndex() > 0 }]}>
              <div class="route-flow-head">
                <span>{band.title}</span>
                <span>{t('desktop.settingsModels.sources2')}</span>
              </div>
              <div class="route-flow-canvas" style={{ 'min-height': `${height}px` }}>
                <div class="route-flow-col">
                  <For each={band.routes}>
                    {(route) => (
                      <button
                        type="button"
                        class="route-flow-node route-flow-route"
                        onClick={() => props.onSelectRoute(route)}
                      >
                        <span class="route-flow-route-icon">
                          <Icon name="layers" />
                        </span>
                        <span class="route-flow-route-copy">
                          <strong>{route.name}</strong>
                          <small class="muted">
                            {[
                              strategyLabel(route.strategy, t),
                              route.reservePercent ? `≥${route.reservePercent}%` : undefined,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </small>
                        </span>
                      </button>
                    )}
                  </For>
                </div>

                <svg
                  class="route-flow-wires"
                  viewBox={`0 0 96 ${height}`}
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  <For each={band.links}>
                    {(link) => {
                      const y1 = nodeY(link.routeIndex, band.routes.length, height);
                      const y2 = nodeY(link.sourceIndex, band.sources.length, height);
                      const d = `M 0 ${y1} C 44 ${y1}, 52 ${y2}, 96 ${y2}`;
                      return (
                        <path
                          d={d}
                          class={[
                            'route-flow-wire',
                            link.disabled ? 'is-disabled' : link.primary ? 'is-primary' : 'is-backup',
                          ].join(' ')}
                        />
                      );
                    }}
                  </For>
                </svg>

                <div class="route-flow-col">
                  <For each={band.sources}>
                    {(source) => (
                      <div class={['route-flow-node route-flow-source', { 'is-disabled': source.disabled }]}>
                        <span class="route-flow-label">
                          <i class={`status-dot ${source.disabled ? 'paused' : 'active'}`} aria-hidden="true" />
                          <span>{source.label}</span>
                        </span>
                        <Show when={source.quota !== undefined}>
                          <small class={source.quota! <= 15 ? 'quota-low' : 'muted'}>{source.quota}%</small>
                        </Show>
                      </div>
                    )}
                  </For>
                </div>
              </div>
            </div>
          );
        }}
      </For>
    </section>
  );
}
