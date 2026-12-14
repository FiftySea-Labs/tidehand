import { createEffect, createSignal, For, Show } from 'solid-js';
import type { ModelSelection } from '../../../shared/host';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Empty, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CommandButton, ErrorNotice, Loading } from '../../ui/live';
import { ModelDefaults } from './ModelDefaults';
import { ModelPicker } from './ModelPicker';
import { ModelSettingsHeader } from './ModelSectionTabs';
import { ImpactRows, PreviewRows, RouteEditorView, type RoutePreviewData } from './RouteEditorView';
import { RouteFlowMap } from './RouteFlowMap';
import { strategyLabel } from './route-labels';
import type { ModelDirectory, ModelRoute } from './model-types';

export { ImpactRows };

/**
 * Smart routing overview displaying a collapsible routing flow map, scannable route rows
 * with member summaries, and centralized workspace/companion/subagent/auxiliary defaults.
 */
export function ModelRoutes(props: { botId?: string; routeId?: string }) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const catalog = createHostQuery<ModelDirectory>('models.list');
  const [editor, setEditor] = createSignal<ModelRoute | 'new'>();
  const [preview, setPreview] = createSignal(false);
  const [showMap, setShowMap] = createSignal(false);
  let lastFocus: string | undefined;

  createEffect(
    () => ({ id: props.routeId, routes: catalog.data()?.routes }),
    ({ id, routes }) => {
      const found = routes?.find((route) => route.id === id && !route.removed);
      if (found && lastFocus !== id) {
        lastFocus = id;
        setEditor(found);
      }
    },
  );

  const routes = () => catalog.data()?.routes.filter((route) => !route.removed) ?? [];
  const sections = () => [
    { title: t('desktop.base.byModel'), rows: routes().filter((route) => route.kind === 'modelRoute') },
    {
      title: t('desktop.base.byProvider'),
      rows: routes().filter((route) => route.kind === 'providerRoute' && !route.accountPool),
    },
    { title: t('desktop.settingsModels.subscriptionAccounts'), rows: routes().filter((route) => route.accountPool) },
  ];

  const memberPreview = (route: ModelRoute) => {
    const connections = new Map((catalog.data()?.connections ?? []).map((item) => [item.id, item.name]));
    const names = route.candidates.slice(0, 3).map((candidate) => {
      const conn = connections.get(candidate.connectionId) ?? candidate.connectionId;
      return route.kind === 'modelRoute' && candidate.modelId ? `${conn}` : conn;
    });
    const suffix = route.candidates.length > 3 ? ` +${route.candidates.length - 3}` : '';
    return names.join(' → ') + suffix;
  };

  return (
    <Show
      when={!editor()}
      fallback={
        <RouteEditorView
          route={editor() === 'new' ? undefined : (editor() as ModelRoute)}
          catalog={catalog.data()}
          readOnly={remote.isRemote()}
          onClose={() => setEditor(undefined)}
        />
      }
    >
      <ModelSettingsHeader
        active="routes"
        actions={
          <>
            <Show when={routes().length > 0}>
              <Action icon="layers" onClick={() => setShowMap(!showMap())}>
                {showMap() ? t('desktop.settingsModels.hideMap') : t('desktop.settingsModels.routingMap')}
              </Action>
            </Show>
            <RemoteLockBox inline>
              <Action onClick={() => setPreview(true)}>{t('desktop.base.previewRouting')}</Action>
              <Action primary icon="plus" onClick={() => setEditor('new')}>
                {t('desktop.base.newRoute')}
              </Action>
            </RemoteLockBox>
          </>
        }
      />

      <Loading active={catalog.loading()} />
      <ErrorNotice error={catalog.error()} onRetry={catalog.refresh} />

      <Show when={showMap() && catalog.data() && routes().length > 0}>
        <RouteFlowMap catalog={catalog.data()!} routes={routes()} onSelectRoute={(route) => setEditor(route)} />
      </Show>

      <Show
        when={routes().length > 0}
        fallback={
          <Show when={!catalog.loading()}>
            <Empty icon="layers" compact label={t('desktop.base.noRoutes')} />
          </Show>
        }
      >
        <For each={sections()}>
          {(section) => (
            <Show when={section.rows.length > 0}>
              <section class="smart-route-section">
                <h3>{section.title}</h3>
                <ul class="live-rows">
                  <For each={section.rows}>
                    {(route) => {
                      const enabledCount = () =>
                        route.candidates.filter(
                          (candidate) =>
                            candidate.enabled !== false &&
                            catalog
                              .data()
                              ?.connections.some(
                                (connection) =>
                                  connection.id === candidate.connectionId &&
                                  connection.enabled &&
                                  !connection.disconnected,
                              ),
                        ).length;
                      return (
                        <li class={['live-row smart-route-row', { 'is-muted': !route.enabled }]}>
                          <button type="button" class="smart-route-open" onClick={() => setEditor(route)}>
                            <span class="smart-route-icon">
                              <Icon name="layers" />
                            </span>
                            <span class="smart-route-copy">
                              <span class="smart-route-title-line">
                                <strong>{route.name}</strong>
                                <Show when={route.automatic && !route.accountPool}>
                                  <span class="status-chip">{t('desktop.settingsModels.automatic')}</span>
                                </Show>
                                <Show when={!route.enabled}>
                                  <span class="status-chip">
                                    {route.automatic && !route.accountPool
                                      ? t('desktop.settingsModels.hidden')
                                      : t('desktop.base.paused')}
                                  </span>
                                </Show>
                              </span>
                              <small class="muted">
                                {[
                                  strategyLabel(route.strategy, t),
                                  route.reservePercent
                                    ? t('desktop.settingsModels.quotaReserveSummary', {
                                        percent: String(route.reservePercent),
                                      })
                                    : undefined,
                                  `${enabledCount()}/${route.candidates.length} ${t('desktop.settingsModels.enabledSources')}`,
                                  memberPreview(route),
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </small>
                            </span>
                            <Icon name="next" />
                          </button>
                          <RemoteLockBox inline class="live-actions row-secondary smart-route-actions">
                            <CommandButton
                              action="models.setRouteEnabled"
                              label={
                                route.automatic && !route.accountPool
                                  ? route.enabled
                                    ? t('desktop.settingsModels.hide')
                                    : t('desktop.settingsModels.show')
                                  : route.enabled
                                    ? t('desktop.bots.pause')
                                    : t('common.action.enable')
                              }
                              confirm={
                                route.enabled && !route.automatic
                                  ? t('desktop.settingsModels.pauseThisRouteForFuture')
                                  : undefined
                              }
                              input={() => ({ id: route.id, expectedVersion: route.version, enabled: !route.enabled })}
                            />
                          </RemoteLockBox>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </section>
            </Show>
          )}
        </For>
      </Show>

      <Show when={catalog.data() && !catalog.data()?.routingCapabilities?.remoteDevices}>
        <section class="smart-route-section">
          <div class="computer-group-note">
            <Icon name="monitor" />
            <div>
              <strong>{t('desktop.settingsModels.computerGroups')}</strong>
              <span class="muted">{t('desktop.settingsModels.availableWhenThisAppSupports')}</span>
            </div>
          </div>
        </section>
      </Show>

      <Show when={catalog.data()}>
        <ModelDefaults directory={catalog.data()} botId={props.botId} />
      </Show>

      <Show when={preview()}>
        <RoutingPreview onClose={() => setPreview(false)} />
      </Show>
    </Show>
  );
}

function RoutingPreview(props: { onClose: () => void }) {
  const { t } = usePreferences();
  const [selection, setSelection] = createSignal<ModelSelection>();
  const [preview, setPreview] = createSignal<RoutePreviewData>();
  const action = createHostAction();
  return (
    <Modal title={t('desktop.base.previewRouting')} onClose={props.onClose} class="routing-preview-modal">
      <div class="live-stack">
        <ModelPicker
          label={t('desktop.base.model')}
          emptyLabel={t('desktop.base.noModel')}
          selection={selection()}
          autoOpen
          onChange={(value) => {
            setPreview(undefined);
            setSelection(value);
          }}
        />
        <div class="dialog-footer-actions">
          <Action
            primary
            disabled={!selection() || action.pending()}
            onClick={() =>
              void action.execute(
                () => invoke<RoutePreviewData>('models.preview', { selection: selection() }),
                setPreview,
              )
            }
          >
            {t('desktop.base.previewRouting')}
          </Action>
        </div>
        <ErrorNotice error={action.error()} />
        <Show when={preview()}>{(data) => <PreviewRows data={data()} />}</Show>
      </div>
    </Modal>
  );
}
