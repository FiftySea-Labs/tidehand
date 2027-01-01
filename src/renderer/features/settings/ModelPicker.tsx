import { MODEL_PICKER_PREFS_CAPABILITY } from '@tidehand/remote-protocol';
import { createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js';
import type { ModelSelection } from '../../../shared/host';
import { quotaRemainingPercentForModel } from '../../../shared/model-routing';
import { MAGPIE_ROUTING_GROUP_SUPPLIER } from '../../../shared/provider-presets';
import { createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { ChoiceGroup } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, Loading, SwitchField } from '../../ui/live';
import { isReducedMotion } from '../../ui/motion/reduced-motion';
import type { ModelChoice, ModelDirectory, ModelRoute } from './model-types';
import './styles/model-picker.css';

type Choice = {
  selection: ModelSelection;
  label: string;
  subtitle?: string;
  models: ModelChoice[];
  sourceName?: string;
};
type SourceItem = {
  key: string;
  name: string;
  count: number;
  kind: 'favorites' | 'recent' | 'routes' | 'provider' | 'connection' | 'available';
};
const routingKey = 'routes';
const favoritesKey = 'favorites';
const recentKey = 'recent';
const availableKey = 'available';

function resolvedModelId(model: Pick<ModelChoice, 'id' | 'modelId'>): string {
  return model.modelId || model.id;
}

function matchesDirectModel(
  model: Pick<ModelChoice, 'id' | 'modelId' | 'connectionId'>,
  selection: { connectionId?: string; modelId: string },
): boolean {
  const idMatch = model.id === selection.modelId || model.modelId === selection.modelId;
  if (!idMatch) return false;
  if (!model.connectionId || !selection.connectionId) return true;
  return model.connectionId === selection.connectionId;
}

/**
 * Returns true when `models.list` carries an ACL-scrubbed non-owner catalog
 * where owner `connections` are intentionally empty while selectable/display models remain.
 */
export function isScrubbedModelDirectory(directory: ModelDirectory | undefined): boolean {
  if (!directory) return false;
  if (directory.connectionsScrubbed === true) return true;
  return directory.connections.length === 0 && directory.models.length > 0;
}

/**
 * Checks whether a persisted model selection is unavailable in the given model catalog.
 * Handles both owner catalogs (connection + model validation) and ACL-scrubbed non-owner
 * catalogs (model-only validation when `connections` is intentionally empty).
 */
export function isModelSelectionUnavailable(
  directory: ModelDirectory | undefined,
  selection: ModelSelection | undefined,
): boolean {
  if (!directory || !selection) return false;
  const scrubbed = isScrubbedModelDirectory(directory);
  if (selection.kind === 'direct') {
    if (!scrubbed) {
      const conn = directory.connections.find(
        (item) => item.id === selection.connectionId && item.enabled && !item.disconnected && !item.removed,
      );
      if (!conn) return true;
    }
    const matched = directory.models.find(
      (item) => matchesDirectModel(item, selection) && item.available !== false && !item.disabled,
    );
    return !matched;
  }
  if (scrubbed) return false;
  const route = directory.routes.find((item) => item.id === selection.routeId && item.kind === selection.kind);
  return !route || route.removed === true || (!route.enabled && !route.automatic);
}

function sourceKey(selection?: ModelSelection): string {
  if (!selection) return '';
  if (selection.kind === 'direct') return 'connection:' + selection.connectionId;
  return selection.kind === 'modelRoute' ? routingKey : 'provider:' + selection.routeId;
}

function choiceKey(selection?: ModelSelection): string {
  if (!selection) return '';
  if (selection.kind === 'direct') return selection.modelId;
  return selection.kind === 'modelRoute' ? selection.routeId : selection.modelKey;
}

function selectionId(selection?: ModelSelection): string {
  if (!selection) return '';
  if (selection.kind === 'direct') return `direct:${selection.connectionId}:${selection.modelId}`;
  if (selection.kind === 'modelRoute') return `modelRoute:${selection.routeId}`;
  return `providerRoute:${selection.routeId}:${selection.modelKey}`;
}

function members(directory: ModelDirectory, route: ModelRoute, modelKey?: string): ModelChoice[] {
  return route.candidates.flatMap((candidate) => {
    if (
      candidate.enabled === false ||
      !directory.connections.some((connection) => connection.id === candidate.connectionId && connection.enabled)
    )
      return [];
    return directory.models.filter(
      (model) =>
        model.connectionId === candidate.connectionId &&
        model.available !== false &&
        !model.disabled &&
        (route.kind === 'providerRoute' ? !modelKey || model.modelKey === modelKey : model.id === candidate.modelId),
    );
  });
}

export function modelLabel(directory: ModelDirectory | undefined, selection?: ModelSelection): string {
  if (!selection) return '';
  if (selection.kind === 'direct') {
    const model = directory?.models.find((item) => matchesDirectModel(item, selection));
    const connection = directory?.connections.find((item) => item.id === selection.connectionId);
    const displayName = model?.name || selection.modelId;
    return connection ? `${displayName} · ${connection.name}` : displayName;
  }
  const route = directory?.routes.find((item) => item.id === selection.routeId);
  if (selection.kind === 'modelRoute') return route?.name ?? selection.routeId;
  const model = route && directory ? members(directory, route, selection.modelKey)[0] : undefined;
  return `${model?.name ?? (selection.modelKey.split('/').slice(1).join('/') || selection.modelKey)} · ${route?.name ?? selection.routeId}`;
}

/**
 * Shared two-column model & smart route picker.
 * Supports Recent and Favorites quick groups, global cross-source search,
 * auto-merged provider sources with on-demand "Specify source" drill-down,
 * hidden model toggle, reasoning effort, and Fast mode.
 */
export function ModelPicker(props: {
  label: string;
  emptyLabel: string;
  selection?: ModelSelection;
  showClear?: boolean;
  requireTools?: boolean;
  excludeOptInEfforts?: boolean;
  autoOpen?: boolean;
  onChange: (selection?: ModelSelection) => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const catalog = createHostQuery<ModelDirectory>('models.list');
  const [open, setOpen] = createSignal(props.autoOpen === true);
  const [browsed, setBrowsed] = createSignal<string>();
  const [search, setSearch] = createSignal('');
  const [direct, setDirect] = createSignal(untrack(() => props.selection?.kind === 'direct'));
  const [hidden, setHidden] = createSignal(false);
  const scrubbedCatalog = () => isScrubbedModelDirectory(catalog.data());
  const compatible = (model: ModelChoice) =>
    !props.requireTools || model.tools === true || (scrubbedCatalog() && model.tools === undefined);
  let rootEl: HTMLDivElement | undefined;
  let trigger: HTMLButtonElement | undefined;
  let panel: HTMLDivElement | undefined;
  let scrollFrame: number | undefined;
  const onRootEscape = (event: KeyboardEvent) => {
    if (!props.autoOpen && open() && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closePanel(true);
    }
  };
  onCleanup(() => {
    rootEl?.removeEventListener('keydown', onRootEscape);
  });
  function cancelPendingScroll() {
    if (scrollFrame !== undefined) {
      cancelAnimationFrame(scrollFrame);
      scrollFrame = undefined;
    }
  }
  function closePanel(restoreFocus = false) {
    cancelPendingScroll();
    panel = undefined;
    setOpen(false);
    if (restoreFocus) trigger?.focus();
  }
  onCleanup(() => {
    cancelPendingScroll();
    panel = undefined;
  });

  const favoriteIds = () => new Set((catalog.data()?.pickerPrefs?.favorites ?? []).map(selectionId));

  function formatModelSubtitle(model: ModelChoice): string | undefined {
    const parts: string[] = [];
    if (model.supplierLabel) {
      parts.push(
        model.supplierLabel === MAGPIE_ROUTING_GROUP_SUPPLIER
          ? t('desktop.settingsModels.magpieRoutingGroup')
          : model.supplierLabel,
      );
    }
    const mid = resolvedModelId(model);
    if (mid && model.name !== mid) parts.push(mid);
    return parts.length ? parts.join(' · ') : undefined;
  }

  function resolveSavedChoice(directory: ModelDirectory, sel: ModelSelection): Choice | undefined {
    if (sel.kind === 'direct') {
      const conn = directory.connections.find(
        (item) => item.id === sel.connectionId && item.enabled && !item.disconnected && !item.removed,
      );
      const model =
        conn &&
        directory.models.find(
          (item) =>
            item.connectionId === conn.id &&
            item.id === sel.modelId &&
            item.available !== false &&
            !item.disabled &&
            compatible(item),
        );
      if (!conn || !model) return undefined;
      return {
        selection: { kind: 'direct', connectionId: conn.id, modelId: model.id },
        label: model.name,
        subtitle: formatModelSubtitle(model),
        models: [model],
        sourceName: conn.name,
      };
    }
    const route = directory.routes.find((item) => item.id === sel.routeId && item.enabled && !item.removed);
    if (!route) return undefined;
    if (sel.kind === 'modelRoute') {
      const list = members(directory, route).filter(compatible);
      if (!list.length) return undefined;
      return {
        selection: { kind: 'modelRoute', routeId: route.id },
        label: route.name,
        subtitle: `${route.candidates.length} ${t('desktop.settingsModels.sources')}`,
        models: list,
        sourceName: t('desktop.base.routes'),
      };
    }
    const list = members(directory, route, sel.modelKey).filter(compatible);
    if (!list.length) return undefined;
    return {
      selection: { kind: 'providerRoute', routeId: route.id, modelKey: sel.modelKey },
      label: list[0].name,
      subtitle: list[0].name !== list[0].id ? list[0].id : undefined,
      models: list,
      sourceName: route.name,
    };
  }

  const favoriteChoices = (): Choice[] => {
    const directory = catalog.data();
    if (!directory) return [];
    return (directory.pickerPrefs?.favorites ?? [])
      .map((sel) => resolveSavedChoice(directory, sel))
      .filter((item): item is Choice => !!item);
  };

  const recentChoices = (): Choice[] => {
    const directory = catalog.data();
    if (!directory) return [];
    return (directory.pickerPrefs?.recent ?? [])
      .map((sel) => resolveSavedChoice(directory, sel))
      .filter((item): item is Choice => !!item);
  };

  const sources = (): SourceItem[] => {
    const directory = catalog.data();
    if (!directory) return [];
    if (isScrubbedModelDirectory(directory)) {
      const selectableModels = directory.models.filter(
        (model) => model.available !== false && !model.disabled && Boolean(model.connectionId) && compatible(model),
      );
      return selectableModels.length > 0
        ? [
            {
              key: availableKey,
              name: t('desktop.base.models'),
              count: selectableModels.length,
              kind: 'available' as const,
            },
          ]
        : [];
    }
    const pools = directory.routes.filter(
      (route) =>
        route.kind === 'providerRoute' &&
        route.enabled &&
        !route.accountPool &&
        !route.removed &&
        members(directory, route).some(compatible),
    );
    const folded = new Set(
      pools
        .filter((route) => route.automatic)
        .flatMap((route) =>
          route.candidates
            .filter((candidate) => candidate.enabled !== false)
            .map((candidate) => candidate.connectionId),
        ),
    );
    const values: SourceItem[] = [
      ...pools.map((route) => ({
        key: 'provider:' + route.id,
        name: route.name,
        count: route.candidates.length,
        kind: 'provider' as const,
      })),
      ...directory.connections
        .filter(
          (connection) =>
            connection.enabled &&
            !connection.disconnected &&
            !connection.removed &&
            (direct() || !folded.has(connection.id)) &&
            directory.models.some(
              (model) =>
                model.connectionId === connection.id &&
                model.available !== false &&
                !model.disabled &&
                compatible(model),
            ),
        )
        .map((connection) => ({
          key: 'connection:' + connection.id,
          name: connection.name,
          count: 0,
          kind: 'connection' as const,
        })),
    ];
    if (
      directory.routes.some(
        (route) =>
          route.kind === 'modelRoute' && route.enabled && !route.removed && members(directory, route).some(compatible),
      )
    ) {
      values.unshift({ key: routingKey, name: t('desktop.base.routes'), count: 0, kind: 'routes' });
    }
    if (recentChoices().length > 0) {
      values.unshift({
        key: recentKey,
        name: t('desktop.settingsModels.recent'),
        count: recentChoices().length,
        kind: 'recent',
      });
    }
    if (favoriteChoices().length > 0) {
      values.unshift({
        key: favoritesKey,
        name: t('desktop.settingsModels.favorites'),
        count: favoriteChoices().length,
        kind: 'favorites',
      });
    }
    return values;
  };

  const source = () => {
    const list = sources();
    const preferred = browsed() ?? sourceKey(props.selection);
    if (preferred && list.some((item) => item.key === preferred)) return preferred;
    return list[0]?.key ?? '';
  };

  const choicesForSource = (key: string): Choice[] => {
    const directory = catalog.data();
    if (!directory || !key) return [];
    if (key === availableKey) {
      return directory.models
        .filter(
          (model) => model.available !== false && !model.disabled && Boolean(model.connectionId) && compatible(model),
        )
        .map((model) => {
          const mid = resolvedModelId(model);
          return {
            selection: { kind: 'direct', connectionId: model.connectionId, modelId: mid },
            label: model.name || mid,
            subtitle: formatModelSubtitle(model),
            models: [model],
          };
        });
    }
    if (key === favoritesKey) return favoriteChoices();
    if (key === recentKey) return recentChoices();
    if (key === routingKey) {
      return directory.routes
        .filter(
          (route) =>
            route.kind === 'modelRoute' &&
            route.enabled &&
            !route.removed &&
            members(directory, route).some(compatible),
        )
        .map((route) => ({
          selection: { kind: 'modelRoute', routeId: route.id },
          label: route.name,
          subtitle: `${route.candidates.length} ${t('desktop.settingsModels.sources')}`,
          models: members(directory, route).filter(compatible),
          sourceName: t('desktop.base.routes'),
        }));
    }
    if (key.startsWith('provider:')) {
      const route = directory.routes.find((item) => item.id === key.slice('provider:'.length));
      if (!route?.enabled) return [];
      const groups = new Map<string, ModelChoice[]>();
      for (const model of members(directory, route).filter(compatible)) {
        const group = groups.get(model.modelKey) ?? [];
        groups.set(model.modelKey, [...group, model]);
      }
      return [...groups].map(([modelKey, models]) => ({
        selection: { kind: 'providerRoute', routeId: route.id, modelKey },
        label: models[0].name,
        subtitle: models[0].name !== models[0].id ? models[0].id : undefined,
        models,
        sourceName: route.name,
      }));
    }
    const id = key.slice('connection:'.length);
    const connection = directory.connections.find((item) => item.id === id && item.enabled);
    if (!connection) return [];
    return directory.models
      .filter((model) => model.connectionId === id && model.available !== false && !model.disabled && compatible(model))
      .map((model) => ({
        selection: { kind: 'direct', connectionId: id, modelId: model.id },
        label: model.name,
        subtitle: formatModelSubtitle(model),
        models: [model],
        sourceName: connection.name,
      }));
  };

  const searching = () => search().trim().length > 0;

  const visibleChoices = () => {
    const term = search().trim().toLocaleLowerCase();
    const list = term
      ? sources()
          .filter((item) => item.kind !== 'favorites' && item.kind !== 'recent')
          .flatMap((item) => choicesForSource(item.key))
      : choicesForSource(source());
    return list.filter(
      (choice) =>
        (hidden() || choice.models.some((model) => !model.hidden)) &&
        (!term ||
          [
            choice.label,
            choice.sourceName ?? '',
            ...choice.models.flatMap((model) => [resolvedModelId(model) ?? '', model.supplierLabel ?? '']),
          ].some((label) => label.toLocaleLowerCase().includes(term))),
    );
  };

  const selectedModels = () => {
    const directory = catalog.data();
    const selected = props.selection;
    if (!directory || !selected) return [];
    if (selected.kind === 'direct') {
      return directory.models.filter((model) => matchesDirectModel(model, selected));
    }
    const route = directory.routes.find((item) => item.id === selected.routeId);
    return route ? members(directory, route, selected.kind === 'providerRoute' ? selected.modelKey : undefined) : [];
  };

  const unavailable = () => {
    const directory = catalog.data();
    const chosen = props.selection;
    if (!directory || !chosen) return;
    if (isScrubbedModelDirectory(directory)) {
      if (chosen.kind === 'direct') {
        const model = selectedModels()[0];
        if (!model || model.available === false || model.disabled) return 'MODEL_DISABLED';
      }
      return;
    }
    if (chosen.kind === 'direct') {
      const connection = directory.connections.find((item) => item.id === chosen.connectionId);
      if (!connection || connection.removed || !connection.enabled || connection.disconnected)
        return 'MODEL_CONNECTION_DISABLED';
      const model = selectedModels()[0];
      if (!model || model.available === false || model.disabled) return 'MODEL_DISABLED';
    } else {
      const route = directory.routes.find((item) => item.id === chosen.routeId);
      if (!route || route.removed || (!route.enabled && !route.automatic) || !selectedModels().length)
        return 'MODEL_ROUTE_UNAVAILABLE';
    }
  };

  const efforts = () => [
    ...new Set(
      [...selectedModels().flatMap((model) => model.efforts ?? []), props.selection?.effort].filter(
        (effort): effort is string =>
          !!effort && (!props.excludeOptInEfforts || effort.trim().toLowerCase() !== 'persistent'),
      ),
    ),
  ];

  const quota = (choice: Choice) => {
    const first = choice.models[0];
    const value = catalog.data()?.connections.find((connection) => connection.id === first?.connectionId)?.quota;
    return quotaRemainingPercentForModel(value, first?.id);
  };

  const isSelected = (choice: Choice) =>
    sourceKey(props.selection) === sourceKey(choice.selection) &&
    choiceKey(props.selection) === choiceKey(choice.selection);

  const hasAutoMerged = () =>
    catalog
      .data()
      ?.routes.some((route) => route.kind === 'providerRoute' && route.automatic && route.enabled && !route.removed) ??
    false;

  const isQuickGroup = () => source() === favoritesKey || source() === recentKey;

  const canSyncPickerPrefs = () => {
    if (!remote.isRemote()) return true;
    const host = remote.activeHost();
    return host?.effectiveAcl?.isOwner === true && Boolean(host.capabilities?.includes(MODEL_PICKER_PREFS_CAPABILITY));
  };

  function pickChoice(choice: Choice) {
    if (!isSelected(choice)) props.onChange(choice.selection);
    if (canSyncPickerPrefs()) {
      void invoke('models.recordRecent', { selection: choice.selection }).then(
        () => catalog.refresh(),
        () => {},
      );
    }
    if (!props.autoOpen) {
      closePanel(true);
    }
  }

  function toggleFavorite(event: MouseEvent, choice: Choice) {
    event.stopPropagation();
    void invoke('models.toggleFavorite', { selection: choice.selection }).then(
      () => catalog.refresh(),
      () => {},
    );
  }

  return (
    <div
      class={['model-picker', { 'is-embedded': props.autoOpen }]}
      ref={(element) => {
        rootEl?.removeEventListener('keydown', onRootEscape);
        rootEl = element;
        element.addEventListener('keydown', onRootEscape);
      }}
    >
      <Show when={!props.autoOpen}>
        <div class="model-picker-control">
          <span>{props.label}</span>
          <button
            ref={(element) => {
              trigger = element;
            }}
            type="button"
            class="model-picker-trigger"
            aria-label={props.label}
            aria-expanded={open() ? 'true' : 'false'}
            onClick={() => {
              const nextOpen = !open();
              if (!nextOpen) {
                closePanel();
                return;
              }
              setSearch('');
              setDirect(props.selection?.kind === 'direct');
              setHidden(false);
              setBrowsed(sourceKey(props.selection) || sources()[0]?.key);
              setOpen(true);
              cancelPendingScroll();
              scrollFrame = requestAnimationFrame(() => {
                scrollFrame = undefined;
                if (open() && panel?.isConnected && typeof panel.scrollIntoView === 'function') {
                  panel.scrollIntoView({
                    block: 'nearest',
                    behavior: isReducedMotion() ? 'auto' : 'smooth',
                  });
                }
              });
            }}
          >
            <span>{modelLabel(catalog.data(), props.selection) || props.emptyLabel}</span>
            <Icon name="down" />
          </button>
        </div>
      </Show>

      <Show when={open()}>
        <div
          ref={(element) => {
            panel = element;
          }}
          class="model-picker-panel"
        >
          <div class="model-picker-search-bar">
            <label class="search-field compact-search">
              <Icon name="search" />
              <input
                type="search"
                aria-label={t('desktop.settingsModels.searchModels')}
                placeholder={t('desktop.settingsModels.searchModelsAcrossAllSources')}
                value={search()}
                onInput={(event) => setSearch(event.currentTarget.value)}
              />
            </label>
          </div>

          <div class="model-picker-body">
            <div class="model-picker-rail">
              <div class="model-picker-sources" role="group" aria-label={t('desktop.settingsModels.sources2')}>
                <For each={sources()}>
                  {(item) => (
                    <button
                      type="button"
                      class={[
                        'picker-source-btn',
                        {
                          'is-route-tab': item.kind === 'routes' || item.kind === 'favorites' || item.kind === 'recent',
                        },
                      ]}
                      aria-pressed={!searching() && source() === item.key ? 'true' : 'false'}
                      onClick={() => {
                        setSearch('');
                        setBrowsed(item.key);
                      }}
                    >
                      <span class="picker-source-name">
                        <Show when={item.kind === 'favorites'}>
                          <Icon name="star" size="sm" filled={!searching() && source() === item.key} />
                        </Show>
                        <Show when={item.kind === 'recent'}>
                          <Icon name="history" size="sm" />
                        </Show>
                        <Show when={item.kind === 'routes'}>
                          <Icon name="layers" size="sm" />
                        </Show>
                        <span>{item.name}</span>
                      </span>
                      <Show when={item.count > 0}>
                        <span
                          class="model-source-badge"
                          title={item.kind === 'provider' ? t('desktop.settingsModels.routingSources') : undefined}
                        >
                          <Show when={item.kind === 'provider'}>
                            <Icon name="layers" />
                          </Show>
                          {item.count}
                        </span>
                      </Show>
                    </button>
                  )}
                </For>
              </div>

              <Show when={!scrubbedCatalog()}>
                <div class="model-picker-toggles">
                  <Show when={hasAutoMerged() || direct()}>
                    <button
                      type="button"
                      class="picker-toggle-chip"
                      aria-pressed={direct() ? 'true' : 'false'}
                      onClick={() => {
                        setDirect(!direct());
                        if (!sources().some((item) => item.key === source())) setBrowsed(sources()[0]?.key);
                      }}
                    >
                      {t('desktop.settingsModels.specifySource')}
                    </button>
                  </Show>
                  <button
                    type="button"
                    class="picker-toggle-chip"
                    aria-pressed={hidden() ? 'true' : 'false'}
                    onClick={() => setHidden(!hidden())}
                  >
                    {t('desktop.settingsModels.hiddenModels')}
                  </button>
                </div>
              </Show>
            </div>

            <ul class="model-picker-options" aria-label={t('desktop.base.model')}>
              <For each={visibleChoices()} fallback={<li class="muted picker-empty">{t('desktop.base.noModel')}</li>}>
                {(choice) => {
                  const q = createMemo(() => quota(choice));
                  const selected = () => isSelected(choice);
                  const starred = () => favoriteIds().has(selectionId(choice.selection));
                  return (
                    <li class="picker-option-row">
                      <button
                        type="button"
                        class="picker-option-btn"
                        aria-pressed={selected() ? 'true' : 'false'}
                        onClick={() => pickChoice(choice)}
                      >
                        <span class="picker-option-copy">
                          <strong>{choice.label}</strong>
                          <Show when={searching() || isQuickGroup() ? choice.sourceName : choice.subtitle}>
                            <small class="muted">
                              {searching() || isQuickGroup()
                                ? [choice.sourceName, choice.subtitle].filter(Boolean).join(' · ')
                                : choice.subtitle}
                            </small>
                          </Show>
                        </span>
                        <span class="picker-option-end">
                          <Show when={q() !== undefined}>
                            <small
                              class={q()! <= 15 ? 'quota-low' : 'muted'}
                              title={t('desktop.settingsModels.remainingQuotaOnTheFirst')}
                            >
                              {q()}%
                            </small>
                          </Show>
                          <Show when={selected()}>
                            <Icon name="check" />
                          </Show>
                        </span>
                      </button>
                      <Show when={canSyncPickerPrefs()}>
                        <button
                          type="button"
                          class={['picker-star-btn', { 'is-starred': starred(), 'row-secondary': !starred() }]}
                          aria-label={
                            starred()
                              ? t('desktop.settingsModels.removeFromFavorites') + ' · ' + choice.label
                              : t('desktop.settingsModels.addToFavorites') + ' · ' + choice.label
                          }
                          aria-pressed={starred() ? 'true' : 'false'}
                          onClick={(event) => toggleFavorite(event, choice)}
                        >
                          <Icon name="star" size="sm" filled={starred()} />
                        </button>
                      </Show>
                    </li>
                  );
                }}
              </For>
            </ul>
          </div>

          <Show when={props.selection && props.showClear !== false}>
            <div class="model-picker-footer">
              <span class="muted">{modelLabel(catalog.data(), props.selection)}</span>
              <button
                type="button"
                class="text-link"
                onClick={() => {
                  props.onChange(undefined);
                  if (!props.autoOpen) {
                    closePanel(true);
                  }
                }}
              >
                {props.emptyLabel}
              </button>
            </div>
          </Show>
        </div>
      </Show>

      <Show when={props.selection && efforts().length > 0}>
        <div class="field">
          <span>{t('desktop.settingsModels.reasoningEffort')}</span>
          <ChoiceGroup
            label={t('desktop.settingsModels.reasoningEffort')}
            value={props.selection?.effort ?? ''}
            items={[
              { value: '', label: t('desktop.settingsModels.modelDefault') },
              ...efforts().map((value) => ({ value, label: value })),
            ]}
            onChange={(effort) => {
              if (props.selection) props.onChange({ ...props.selection, effort: effort || undefined });
            }}
          />
        </div>
      </Show>

      <Show when={props.selection && (selectedModels().some((model) => model.fast) || props.selection.fast)}>
        <SwitchField
          label="Fast"
          checked={props.selection?.fast === true}
          onChange={(fast) => {
            if (props.selection) props.onChange({ ...props.selection, fast: fast || undefined });
          }}
        />
      </Show>

      <ErrorNotice error={unavailable()} showCode={false} />
      <Loading active={catalog.loading()} />
      <ErrorNotice error={catalog.error()} onRetry={catalog.refresh} />
    </div>
  );
}
