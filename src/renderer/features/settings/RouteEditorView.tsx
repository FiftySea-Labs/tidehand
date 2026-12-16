import { normalizeLocale, weekdayOrder } from '@tidehand/i18n';
import { createSignal, For, Show } from 'solid-js';
import {
  RECOMMENDED_ROUTE_RESERVE_PERCENT,
  ROUTE_RESERVE_PERCENTS,
  routeStrategy,
  sanitizeRouteReservePercent,
  strategies,
  type RouteStrategy,
  type RouteWindow,
} from '../../../shared/model-routing';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, IconButton } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CommandButton, ErrorNotice, Loading, SelectField, SwitchControl, SwitchField, timestamp } from '../../ui/live';
import { SelectMenu } from '../../ui/SelectMenu';
import { RouteCandidatePicker, type RouteCandidateOption } from './RouteCandidatePicker';
import { strategyDescription, strategyLabel } from './route-labels';
import type { ModelDirectory, ModelRoute } from './model-types';

type Candidate = ModelRoute['candidates'][number];

export type RoutePreviewData = {
  picked?: string;
  ranking?: string;
  effective?: string;
  candidates: Array<{
    key: string;
    connectionId: string;
    connectionName?: string;
    modelId?: string;
    status: string;
    reason?: string;
    retryAt?: number;
    reservePercent?: number;
    quotaObservedAt?: number;
  }>;
};

export type RouteInspectionData = {
  affected: Array<{ type: string; id?: string; name?: string }>;
  recent: Array<{
    runId: string;
    connectionName: string;
    modelId: string;
    routingReason: string;
    fallbackReason?: string;
  }>;
};

export function PreviewRows(props: { data: RoutePreviewData }) {
  const { language, t } = usePreferences();
  return (
    <div class="route-preview-results">
      <p class="muted route-preview-summary">
        {[props.data.effective, strategyLabel(props.data.ranking ?? '', t)].filter(Boolean).join(' · ')}
      </p>
      <ul class="route-preview-list">
        <For each={props.data.candidates}>
          {(item) => {
            const picked = item.key === props.data.picked;
            const skipped = item.status === 'ineligible';
            const title = [item.connectionName ?? item.connectionId, item.modelId].filter(Boolean).join(' · ');
            return (
              <li class={['route-preview-item', { 'is-picked': picked, 'is-skipped': skipped }]}>
                <div class="route-preview-item-head">
                  <strong>{title}</strong>
                  <span class={`status-chip ${picked ? 'picked' : skipped ? 'muted' : 'backup'}`}>
                    {picked
                      ? t('desktop.settingsModels.selected')
                      : skipped
                        ? t('desktop.flows.skipped')
                        : t('desktop.settingsModels.backup')}
                  </span>
                </div>
                <ErrorNotice error={item.reason} showCode={false} />
                <Show when={item.retryAt || item.quotaObservedAt}>
                  <div class="route-preview-meta muted">
                    <Show when={item.retryAt}>
                      <span>
                        {t('desktop.settingsModels.resets2')} · {timestamp(item.retryAt, language())}
                      </span>
                    </Show>
                    <Show when={item.quotaObservedAt}>
                      <span>
                        {t('desktop.settingsModels.quotaChecked')} · {timestamp(item.quotaObservedAt, language())}
                      </span>
                    </Show>
                  </div>
                </Show>
              </li>
            );
          }}
        </For>
      </ul>
    </div>
  );
}

export function ImpactRows(props: { rows: RouteInspectionData['affected'] }) {
  const { t } = usePreferences();
  const label = (type: string) =>
    ({
      default: t('desktop.settingsModels.flowDefault'),
      'bot-default': t('desktop.settingsModels.companionDefault'),
      routes: t('desktop.settingsModels.route'),
      bots: t('desktop.settingsModels.companion'),
      flows: t('desktop.nav.flow'),
      schedules: t('desktop.nav.schedule'),
      subagent: t('desktop.settingsModels.subagent'),
      auxiliary: t('desktop.settingsModels.auxiliaryModel'),
    })[type] ?? type;
  return (
    <ul class="impact-list">
      <For each={props.rows} fallback={<li class="muted">{t('desktop.settingsModels.noSavedReferences')}</li>}>
        {(row) => <li>{[label(row.type), row.name || row.id].filter(Boolean).join(' · ')}</li>}
      </For>
    </ul>
  );
}

/**
 * Inline full-width route editor using clean, cardless setting rows.
 * Uses explicit Save/Cancel actions so cancelling a new draft never persists an empty route.
 */
export function RouteEditorView(props: {
  route?: ModelRoute;
  catalog?: ModelDirectory;
  readOnly?: boolean;
  onClose: () => void;
}) {
  const { t, language } = usePreferences();
  const [name, setName] = createSignal(props.route?.name ?? '');
  const [kind, setKind] = createSignal<ModelRoute['kind']>(props.route?.kind ?? 'modelRoute');
  const [strategy, setStrategy] = createSignal<RouteStrategy>(routeStrategy(props.route?.strategy) ?? 'expiring');
  const [automatic, setAutomatic] = createSignal(props.route?.autoFallback ?? true);
  const [windows, setWindows] = createSignal<RouteWindow[]>(props.route?.windows ?? []);
  const [effort, setEffort] = createSignal(props.route?.effort ?? '');
  const [reservePercent, setReservePercent] = createSignal<number | undefined>(
    sanitizeRouteReservePercent(props.route?.reservePercent),
  );
  const [entries, setEntries] = createSignal<Candidate[]>(props.route?.candidates ?? []);
  const [preferImages, setPreferImages] = createSignal(props.route?.preferImages ?? false);
  const [includeImages, setIncludeImages] = createSignal(false);
  const [previewModel, setPreviewModel] = createSignal('');
  const [draftResult, setDraftResult] = createSignal<{ signature: string; value: RoutePreviewData }>();
  const [draggingIndex, setDraggingIndex] = createSignal<number>();
  const [dropIndex, setDropIndex] = createSignal<number>();
  const saveAction = createHostAction();
  const previewAction = createHostAction();
  const inspection = createHostQuery<RouteInspectionData>('models.routeInspection', () =>
    props.route && !props.readOnly ? { id: props.route.id } : undefined,
  );

  const candidateKey = (entry: Candidate) => JSON.stringify([entry.connectionId, entry.modelId ?? null]);
  const connections = () => props.catalog?.connections ?? [];
  const activeConnectionIds = () =>
    new Set(
      connections()
        .filter((item) => !item.removed)
        .map((item) => item.id),
    );
  const variants = (): Candidate[] => {
    const activeIds = activeConnectionIds();
    return kind() === 'providerRoute'
      ? connections()
          .filter((item) => !item.removed)
          .map((item) => ({ connectionId: item.id }))
      : (props.catalog?.models ?? [])
          .filter((item) => activeIds.has(item.connectionId) && item.available !== false && !item.disabled)
          .map((item) => ({ connectionId: item.connectionId, modelId: item.id }));
  };

  const remainingOptions = (): RouteCandidateOption[] =>
    remaining().map((entry) => {
      const connection = connections().find((item) => item.id === entry.connectionId);
      const model = entry.modelId
        ? props.catalog?.models.find((item) => item.connectionId === entry.connectionId && item.id === entry.modelId)
        : undefined;
      const group = connection?.name ?? entry.connectionId;
      const label = model?.name ?? entry.modelId ?? group;
      const sublabel = model?.id && model.id !== label ? model.id : undefined;
      return {
        value: candidateKey(entry),
        group,
        label,
        sublabel,
        searchText: [group, label, model?.id ?? '', entry.modelId ?? ''].filter(Boolean).join(' '),
      };
    });

  const candidateLabel = (entry: Candidate) => {
    const connection = connections().find((item) => item.id === entry.connectionId);
    const model = entry.modelId
      ? props.catalog?.models.find((item) => item.connectionId === entry.connectionId && item.id === entry.modelId)
      : undefined;
    return [connection?.name ?? entry.connectionId, model?.name ?? entry.modelId].filter(Boolean).join(' · ');
  };

  const candidateStatus = (entry: Candidate) => {
    const connection = connections().find((item) => item.id === entry.connectionId);
    if (!connection || connection.removed || !connection.enabled || connection.disconnected) return 'paused';
    return entry.enabled === false ? 'paused' : 'active';
  };

  const effortOptions = () => [
    ...new Set([
      ...entries().flatMap(
        (entry) =>
          props.catalog?.models.find((model) => model.connectionId === entry.connectionId && model.id === entry.modelId)
            ?.efforts ?? [],
      ),
      ...(effort() ? [effort()] : []),
    ]),
  ];

  const cheapestAvailable = () =>
    new Set(
      entries().map((entry) => {
        const connection = connections().find((item) => item.id === entry.connectionId);
        return connection?.providerKey ?? entry.connectionId;
      }),
    ).size > 1;

  const activeStrategy = () => (strategy() === 'cheapest' && !cheapestAvailable() ? 'expiring' : strategy());
  const mainOptions = () => strategies.slice(0, 3).filter((value) => value !== 'cheapest' || cheapestAvailable());
  const reserveOptions = () => {
    const current = reservePercent();
    const values: number[] = [...ROUTE_RESERVE_PERCENTS];
    if (current !== undefined && !values.includes(current)) {
      values.push(current);
      values.sort((a, b) => a - b);
    }
    return [
      { value: '0', label: t('desktop.settingsModels.quotaReserveOff') },
      ...values.map((pct) => ({
        value: String(pct),
        label:
          pct === RECOMMENDED_ROUTE_RESERVE_PERCENT
            ? t('desktop.settingsModels.quotaReserveRecommended', { percent: String(pct) })
            : `${pct}%`,
      })),
    ];
  };
  const remaining = () =>
    variants().filter((entry) => !entries().some((existing) => candidateKey(existing) === candidateKey(entry)));

  function move(index: number, offset: number) {
    setEntries((current) => {
      const copy = [...current];
      [copy[index], copy[index + offset]] = [copy[index + offset], copy[index]];
      return copy;
    });
  }

  function beginCandidateDrag(event: PointerEvent, fromIndex: number) {
    if (event.button !== 0 || entries().length < 2) return;
    event.preventDefault();
    const listEl = (event.currentTarget as HTMLElement).closest('.route-candidate-list');
    if (!listEl) return;
    setDraggingIndex(fromIndex);
    setDropIndex(fromIndex);

    const resolveIndex = (clientY: number) => {
      const items = [...listEl.querySelectorAll<HTMLElement>('[data-candidate-index]')];
      let target = fromIndex;
      for (const item of items) {
        const idx = Number(item.dataset.candidateIndex);
        const rect = item.getBoundingClientRect();
        if (clientY <= rect.bottom) {
          target = idx;
          break;
        }
        target = idx;
      }
      return target;
    };

    const onMove = (moveEvent: PointerEvent) => setDropIndex(resolveIndex(moveEvent.clientY));
    const onUp = (upEvent: PointerEvent) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      const toIndex = resolveIndex(upEvent.clientY);
      setDraggingIndex(undefined);
      setDropIndex(undefined);
      if (toIndex !== fromIndex) {
        setEntries((current) => {
          const copy = [...current];
          const [moved] = copy.splice(fromIndex, 1);
          copy.splice(toIndex, 0, moved);
          return copy;
        });
      }
    };
    const onCancel = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      setDraggingIndex(undefined);
      setDropIndex(undefined);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  }

  function appendCandidate(serialized: string) {
    if (!serialized) return;
    const entry = remaining().find((item) => candidateKey(item) === serialized);
    if (entry) setEntries((all) => [...all, { ...entry, enabled: true }]);
  }

  const input = () => ({
    id: props.route?.id,
    expectedVersion: props.route?.version,
    kind: kind(),
    name: name().trim(),
    strategy: activeStrategy(),
    autoFallback: automatic(),
    candidates: entries(),
    windows: kind() === 'modelRoute' ? windows() : undefined,
    effort: effort() || null,
    reservePercent: reservePercent() ?? null,
    preferImages: preferImages(),
  });

  const invalid = () =>
    !name().trim() ||
    !entries().length ||
    (kind() === 'modelRoute' && windows().some((rule) => !rule.routeId || rule.start === rule.end));

  const previewRequest = () => ({ ...input(), images: includeImages(), modelKey: previewModel() || undefined });
  const keys = () => {
    const activeIds = activeConnectionIds();
    return [
      ...new Map(
        (props.catalog?.models ?? [])
          .filter(
            (model) =>
              activeIds.has(model.connectionId) &&
              model.available !== false &&
              !model.disabled &&
              entries().some((entry) => entry.connectionId === model.connectionId && entry.enabled !== false),
          )
          .map((model) => [model.modelKey, { value: model.modelKey, label: model.name }]),
      ).values(),
    ];
  };

  function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    if (props.readOnly || invalid() || saveAction.pending()) return;
    void saveAction.execute(() => invoke('models.saveRoute', input()), props.onClose);
  }

  return (
    <form
      class="route-editor-view"
      aria-label={props.route ? props.route.name : t('desktop.base.newRoute')}
      onSubmit={handleSubmit}
    >
      <header class="route-editor-header">
        <button type="button" class="breadcrumb" onClick={props.onClose}>
          <Icon name="back" />
          {t('desktop.base.routes')}
        </button>
        <div class="route-editor-title-bar">
          <h2>{props.route ? props.route.name : t('desktop.base.newRoute')}</h2>
          <Show when={props.route?.automatic}>
            <span class="status-chip">{t('desktop.settingsModels.automaticGroup')}</span>
          </Show>
        </div>
      </header>

      <section class="route-editor-section">
        <div class="settings-rows compact-rows">
          <Show when={!props.route?.automatic}>
            <div class="setting-row">
              <label for="route-name-input" class="setting-label">
                <span>{t('desktop.base.name')}</span>
              </label>
              <input
                id="route-name-input"
                class="setting-input"
                type="text"
                required
                disabled={props.readOnly}
                aria-label={t('desktop.base.name')}
                placeholder={t('desktop.settingsModels.eGDailyCoding')}
                value={name()}
                onInput={(event) => setName(event.currentTarget.value)}
              />
            </div>
          </Show>

          <Show when={!props.route}>
            <div class="setting-row">
              <div class="setting-label">
                <span>{t('desktop.base.routeType')}</span>
                <small class="muted">
                  {kind() === 'modelRoute'
                    ? t('desktop.settingsModels.combineSpecificModelsAcrossAny')
                    : t('desktop.settingsModels.combineWholeProvidersAndPick')}
                </small>
              </div>
              <ChoiceGroup
                label={t('desktop.base.routeType')}
                value={kind()}
                items={[
                  { value: 'modelRoute', label: t('desktop.base.byModel') },
                  { value: 'providerRoute', label: t('desktop.base.byProvider') },
                ]}
                onChange={(value) => {
                  setKind(value);
                  setEntries([]);
                }}
              />
            </div>
          </Show>

          <div class="setting-row">
            <label for="route-strategy-select" class="setting-label">
              <span>{t('desktop.settingsModels.selectionStrategy')}</span>
              <small class="muted">{strategyDescription(activeStrategy(), t)}</small>
            </label>
            <SelectMenu
              id="route-strategy-select"
              variant="compact"
              align="end"
              class="setting-select"
              ariaLabel={t('desktop.settingsModels.selectionStrategy')}
              disabled={props.readOnly}
              value={activeStrategy()}
              options={[
                ...mainOptions().map((value) => ({ value, label: strategyLabel(value, t) })),
                ...strategies.slice(3).map((value) => ({ value, label: strategyLabel(value, t) })),
              ]}
              onChange={(next) => setStrategy(next as RouteStrategy)}
            />
          </div>

          <div class="setting-row">
            <label for="route-reserve-select" class="setting-label">
              <span>{t('desktop.settingsModels.quotaReserve')}</span>
              <small class="muted">{t('desktop.settingsModels.quotaReserveDescription')}</small>
            </label>
            <SelectMenu
              id="route-reserve-select"
              variant="compact"
              align="end"
              class="setting-select"
              ariaLabel={t('desktop.settingsModels.quotaReserve')}
              disabled={props.readOnly}
              value={String(reservePercent() ?? 0)}
              options={reserveOptions()}
              onChange={(next) => setReservePercent(sanitizeRouteReservePercent(Number(next)))}
            />
          </div>

          <Show when={kind() === 'modelRoute' && effortOptions().length > 0}>
            <div class="setting-row">
              <div class="setting-label">
                <span>{t('desktop.settingsModels.reasoningEffort')}</span>
              </div>
              <ChoiceGroup
                label={t('desktop.settingsModels.reasoningEffort')}
                value={effort()}
                items={[
                  { value: '', label: t('desktop.settingsModels.modelDefault') },
                  ...effortOptions().map((value) => ({ value, label: value })),
                ]}
                onChange={setEffort}
              />
            </div>
          </Show>

          <div class="setting-row">
            <SwitchField
              label={t('desktop.settingsModels.switchSourcesWhenUnavailable')}
              description={t('desktop.settingsModels.automaticallyTryTheNextEligible')}
              checked={automatic()}
              disabled={props.readOnly}
              onChange={setAutomatic}
            />
          </div>
        </div>
      </section>

      <section class="route-editor-section">
        <div class="route-section-head">
          <h3>{t('desktop.settingsModels.availableSources')}</h3>
          <span class="muted">{entries().length}</span>
        </div>

        <Show
          when={entries().length > 0}
          fallback={<p class="muted route-empty-note">{t('desktop.settingsModels.noSourcesAddedYetChoose')}</p>}
        >
          <ul class="route-candidate-list">
            <For each={entries()}>
              {(entry, index) => (
                <li
                  class={[
                    'route-candidate-row',
                    {
                      'is-muted': entry.enabled === false,
                      'is-dragging': draggingIndex() === index(),
                      'is-drop-target':
                        dropIndex() === index() && draggingIndex() !== undefined && draggingIndex() !== index(),
                    },
                  ]}
                  data-candidate-index={index()}
                >
                  <Show when={entries().length > 1}>
                    <span
                      class="drag-handle"
                      role="presentation"
                      title={t('desktop.settingsModels.dragToReorder')}
                      aria-label={t('desktop.settingsModels.dragToReorder') + ' · ' + candidateLabel(entry)}
                      onPointerDown={(event) => beginCandidateDrag(event, index())}
                    >
                      <Icon name="menu" />
                    </span>
                  </Show>
                  <span class="route-rank">{index() + 1}</span>
                  <span class="route-candidate-copy">
                    <i class={`status-dot ${candidateStatus(entry)}`} aria-hidden="true" />
                    <strong class="live-wrap">{candidateLabel(entry)}</strong>
                  </span>
                  <Show when={activeStrategy() === 'weighted'}>
                    <label class="route-weight">
                      <span class="muted">{t('desktop.settingsModels.weight')}</span>
                      <input
                        type="number"
                        min="1"
                        max="1000"
                        step="1"
                        required
                        value={entry.weight ?? 1}
                        aria-label={t('desktop.settingsModels.weight') + ' · ' + candidateLabel(entry)}
                        onChange={(event) => {
                          const weight = event.currentTarget.valueAsNumber;
                          if (Number.isInteger(weight) && weight >= 1 && weight <= 1000) {
                            setEntries((all) => all.map((item) => (item === entry ? { ...item, weight } : item)));
                          }
                        }}
                      />
                    </label>
                  </Show>
                  <Show when={kind() === 'modelRoute'}>
                    {(() => {
                      const modelEfforts =
                        props.catalog?.models.find(
                          (m) => m.connectionId === entry.connectionId && m.id === entry.modelId,
                        )?.efforts ?? [];
                      return (
                        <Show when={modelEfforts.length > 0 || Boolean(entry.effort)}>
                          <SelectMenu
                            variant="compact"
                            align="end"
                            class="setting-select route-candidate-effort"
                            ariaLabel={t('desktop.settingsModels.effortOverride') + ' · ' + candidateLabel(entry)}
                            value={entry.effort ?? ''}
                            options={[
                              { value: '', label: t('desktop.settingsModels.routeEffort') },
                              ...[...new Set([...modelEfforts, ...(entry.effort ? [entry.effort] : [])])].map(
                                (tier) => ({
                                  value: tier,
                                  label: tier,
                                }),
                              ),
                            ]}
                            onChange={(next) => {
                              const nextEffort = next || undefined;
                              setEntries((all) =>
                                all.map((item) => (item === entry ? { ...item, effort: nextEffort } : item)),
                              );
                            }}
                          />
                        </Show>
                      );
                    })()}
                  </Show>
                  <div class="route-candidate-controls">
                    <Show when={!props.readOnly}>
                      <div class="row-secondary">
                        <IconButton
                          icon="up"
                          label={t('desktop.settingsModels.moveUp')}
                          disabled={index() === 0}
                          onClick={() => move(index(), -1)}
                        />
                        <IconButton
                          icon="down"
                          label={t('desktop.settingsModels.moveDown')}
                          disabled={index() === entries().length - 1}
                          onClick={() => move(index(), 1)}
                        />
                        <Show when={!props.route?.automatic}>
                          <IconButton
                            icon="close"
                            label={t('desktop.settingsModels.removeCandidate')}
                            onClick={() => setEntries((all) => all.filter((item) => item !== entry))}
                          />
                        </Show>
                      </div>
                    </Show>
                    <SwitchControl
                      label={t('desktop.base.enabled') + ' · ' + candidateLabel(entry)}
                      checked={entry.enabled !== false}
                      disabled={props.readOnly}
                      onChange={(enabled) =>
                        setEntries((all) => all.map((item) => (item === entry ? { ...item, enabled } : item)))
                      }
                    />
                  </div>
                </li>
              )}
            </For>
          </ul>
        </Show>

        <Show when={!props.route?.automatic && !props.readOnly}>
          <div class="route-add-source">
            <label for="route-add-candidate" class="muted">
              {t('desktop.settingsModels.addSource')}
            </label>
            <RouteCandidatePicker
              id="route-add-candidate"
              ariaLabel={t('desktop.settingsModels.availableCandidates')}
              placeholder={
                remaining().length === 0
                  ? t('desktop.settingsModels.allCompatibleSourcesAdded')
                  : t('desktop.settingsModels.chooseASourceToAdd')
              }
              disabled={remaining().length === 0}
              options={remainingOptions()}
              onSelect={(value) => {
                if (value) appendCandidate(value);
              }}
            />
          </div>
        </Show>
      </section>

      <Show when={kind() === 'modelRoute'}>
        <section class="route-editor-section">
          <h3>{t('desktop.settingsModels.exceptions')}</h3>
          <div class="settings-rows compact-rows">
            <div class="setting-row">
              <SwitchField
                label={t('desktop.settingsModels.preferModelsWithImageInput')}
                checked={preferImages()}
                disabled={props.readOnly}
                onChange={setPreferImages}
              />
            </div>
          </div>
          <TimeRules
            windows={windows()}
            setWindows={setWindows}
            language={language()}
            readOnly={props.readOnly}
            routes={(props.catalog?.routes ?? []).filter(
              (route) => route.kind === 'modelRoute' && !route.removed && route.id !== props.route?.id,
            )}
          />
        </section>
      </Show>

      <section class="route-editor-section route-inspect-section">
        <div class="route-section-head">
          <h3>{t('desktop.settingsModels.testInspection')}</h3>
          <Show when={!props.readOnly}>
            <Action
              icon="play"
              disabled={invalid() || previewAction.pending()}
              onClick={() => {
                const request = previewRequest();
                void previewAction.execute(
                  () => invoke<RoutePreviewData>('models.previewRouteDraft', request),
                  (value) => setDraftResult({ signature: JSON.stringify(request), value }),
                );
              }}
            >
              {t('desktop.base.previewRouting')}
            </Action>
          </Show>
        </div>

        <Show when={!props.readOnly && ((kind() === 'providerRoute' && keys().length > 0) || preferImages())}>
          <div class="route-preview-controls">
            <Show when={kind() === 'providerRoute' && keys().length > 0}>
              <div class="route-add-source">
                <label for="route-preview-model" class="muted">
                  {t('desktop.base.model')}
                </label>
                <RouteCandidatePicker
                  id="route-preview-model"
                  ariaLabel={t('desktop.base.model')}
                  placeholder={
                    keys().find((item) => item.value === previewModel())?.label ??
                    t('desktop.settingsModels.firstAvailableModel')
                  }
                  options={[
                    {
                      value: '',
                      label: t('desktop.settingsModels.firstAvailableModel'),
                      group: '',
                      searchText: t('desktop.settingsModels.firstAvailableModel'),
                    },
                    ...keys().map((item) => ({
                      value: item.value,
                      label: item.label,
                      group: t('desktop.base.model'),
                      sublabel: item.value !== item.label ? item.value : undefined,
                      searchText: `${item.label} ${item.value}`,
                    })),
                  ]}
                  onSelect={setPreviewModel}
                />
              </div>
            </Show>
            <Show when={preferImages()}>
              <SwitchField
                label={t('desktop.settingsModels.previewAnInputWithAn')}
                checked={includeImages()}
                onChange={setIncludeImages}
              />
            </Show>
          </div>
        </Show>

        <ErrorNotice error={previewAction.error()} />
        <Show when={draftResult()?.signature === JSON.stringify(previewRequest()) ? draftResult()?.value : undefined}>
          {(value) => <PreviewRows data={value()} />}
        </Show>

        <Show when={props.route}>
          <div class="route-inspection-grid">
            <div>
              <h4>{t('desktop.settingsModels.recentDecisions')}</h4>
              <Loading active={inspection.loading()} />
              <Show when={inspection.data()}>
                {(value) => (
                  <ul class="route-recent-list">
                    <For
                      each={value().recent}
                      fallback={<li class="muted">{t('desktop.settingsModels.noRunsUsedThisRoute')}</li>}
                    >
                      {(row) => (
                        <li>
                          <strong>
                            {row.connectionName} · {row.modelId}
                          </strong>
                          <span class="muted">
                            {strategyLabel(row.routingReason, t)}
                            <Show when={row.fallbackReason}> · {t('desktop.settingsModels.switchedSource')}</Show>
                          </span>
                        </li>
                      )}
                    </For>
                  </ul>
                )}
              </Show>
            </div>

            <div>
              <h4>{t('desktop.settingsModels.usedBy2')}</h4>
              <Show when={inspection.data()}>{(value) => <ImpactRows rows={value().affected} />}</Show>
            </div>
          </div>
          <ErrorNotice error={inspection.error()} onRetry={inspection.refresh} />

          <Show when={!props.route?.automatic && !props.readOnly}>
            <div class="route-danger-zone">
              <CommandButton
                action="models.removeRoute"
                label={t('desktop.settingsModels.removeRoute')}
                confirm={t('desktop.settingsModels.removeThisRouteAffectedSelections')}
                input={() => ({ id: props.route?.id, expectedVersion: props.route?.version })}
                onSuccess={props.onClose}
              />
            </div>
          </Show>
        </Show>
      </section>

      <footer class="route-editor-footer">
        <ErrorNotice error={saveAction.error()} />
        <div class="actions">
          <Action onClick={props.onClose}>
            {props.readOnly ? t('common.action.close') : t('desktop.base.cancel')}
          </Action>
          <Show when={!props.readOnly}>
            <button type="submit" class="action primary" disabled={invalid() || saveAction.pending()}>
              {saveAction.pending() ? t('desktop.settingsCapabilities.working') : t('desktop.base.save')}
            </button>
          </Show>
        </div>
      </footer>
    </form>
  );
}

function TimeRules(props: {
  windows: RouteWindow[];
  setWindows: (value: RouteWindow[]) => void;
  language: string;
  readOnly?: boolean;
  routes: ModelRoute[];
}) {
  const { t } = usePreferences();
  const hours = Array.from({ length: 24 }, (_, value) => ({
    value: String(value),
    label: String(value).padStart(2, '0') + ':00',
  }));
  const weekdays = () => {
    const formatter = new Intl.DateTimeFormat(props.language, { weekday: 'short', timeZone: 'UTC' });
    return weekdayOrder(normalizeLocale(props.language)).map((day) => ({
      day,
      label: formatter.format(new Date(Date.UTC(2026, 10, 22 + day))),
    }));
  };
  function change(index: number, value: Partial<RouteWindow>) {
    if (props.readOnly) return;
    props.setWindows(props.windows.map((rule, row) => (row === index ? { ...rule, ...value } : rule)));
  }
  return (
    <Show when={props.routes.length > 0 || props.windows.length > 0}>
      <div class="route-time-rules">
        <div class="route-section-head">
          <h4>{t('desktop.settingsModels.timeExceptions')}</h4>
          <Show when={!props.readOnly}>
            <Action
              icon="plus"
              disabled={props.windows.length >= 8 || !props.routes.length}
              onClick={() => props.setWindows([...props.windows, { start: 9, end: 17, days: [], routeId: '' }])}
            >
              {t('desktop.settingsModels.addTimeException')}
            </Action>
          </Show>
        </div>
        <p class="muted route-time-hint">{t('desktop.settingsModels.usesThisMacsLocalTime')}</p>
        <ul class="live-rows">
          <For each={props.windows}>
            {(rule, index) => (
              <li class="live-row live-stack">
                <div class="route-hours">
                  <SelectField
                    label={t('desktop.settingsModels.from')}
                    value={String(rule.start)}
                    items={hours}
                    disabled={props.readOnly}
                    onChange={(value) => change(index(), { start: Number(value) })}
                  />
                  <SelectField
                    label={t('desktop.settingsModels.until')}
                    value={String(rule.end)}
                    items={hours}
                    disabled={props.readOnly}
                    onChange={(value) => change(index(), { end: Number(value) })}
                  />
                  <SelectField
                    label={t('desktop.settingsModels.switchTo')}
                    value={rule.routeId}
                    disabled={props.readOnly}
                    onChange={(routeId) => change(index(), { routeId })}
                    items={[
                      { value: '', label: '—' },
                      ...props.routes.map((route) => ({ value: route.id, label: route.name })),
                    ]}
                  />
                </div>
                <div class="route-days-bar">
                  <div class="route-day-pills" role="group" aria-label={t('desktop.settingsModels.daysOfWeek')}>
                    <For each={weekdays()}>
                      {(item) => {
                        const active = () => rule.days.includes(item.day);
                        return (
                          <button
                            type="button"
                            class="day-pill"
                            disabled={props.readOnly}
                            aria-pressed={active() ? 'true' : 'false'}
                            onClick={() =>
                              change(index(), {
                                days: active() ? rule.days.filter((day) => day !== item.day) : [...rule.days, item.day],
                              })
                            }
                          >
                            {item.label}
                          </button>
                        );
                      }}
                    </For>
                  </div>
                  <Show when={!props.readOnly}>
                    <IconButton
                      icon="trash"
                      label={t('desktop.settingsModels.removeException')}
                      onClick={() => props.setWindows(props.windows.filter((item) => item !== rule))}
                    />
                  </Show>
                </div>
              </li>
            )}
          </For>
        </ul>
      </div>
    </Show>
  );
}
