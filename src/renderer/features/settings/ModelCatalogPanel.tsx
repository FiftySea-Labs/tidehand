import { formatCompactTokens } from '@tidehand/i18n';
import { createMemo, createSignal, For, Show } from 'solid-js';
import { createHostAction, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Empty, IconButton } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, SwitchControl } from '../../ui/live';
import { EXTENDED_CONTEXT_SOFT_CAP } from '../../../shared/context';
import { isFreeOpenCodeModel } from '../../../shared/opencode-models';
import { MAGPIE_ROUTING_GROUP_SUPPLIER } from '../../../shared/provider-presets';
import { ModelDetailModal } from './ModelDetailModal';
import type { ModelChoice, ModelConnection } from './model-types';

function formatTokens(count?: number): string | undefined {
  if (!count || !Number.isFinite(count) || count <= 0) return undefined;
  return formatCompactTokens(count, { millionDecimals: 'auto', thousandDecimals: 0 });
}

/**
 * Direct-manipulation model catalogue for a provider connection.
 * Displays visible models first and hidden models in a dedicated group below,
 * with inline picker visibility switches and a unified Model Settings dialog.
 */
export function ModelCatalogPanel(props: {
  connection: ModelConnection;
  models: ModelChoice[];
  onAddModel: () => void;
}) {
  const { t } = usePreferences();
  const [query, setQuery] = createSignal('');
  const [filter, setFilter] = createSignal<'all' | 'visible' | 'reasoning' | 'vision' | 'tools'>('all');
  const [editing, setEditing] = createSignal<string>();
  const [feedback, setFeedback] = createSignal('');
  const action = createHostAction();

  const filtered = createMemo(() => {
    const term = query().trim().toLocaleLowerCase();
    const mode = filter();
    return props.models.filter((model) => {
      if (term && !(model.name + ' ' + model.id + ' ' + (model.supplierLabel ?? '')).toLocaleLowerCase().includes(term))
        return false;
      if (mode === 'visible') return !model.hidden;
      if (mode === 'reasoning') return (model.efforts?.length ?? 0) > 0;
      if (mode === 'vision') return model.images === true;
      if (mode === 'tools') return model.tools === true;
      return true;
    });
  });

  const shownModels = createMemo(() => filtered().filter((model) => !model.hidden));
  const hiddenModels = createMemo(() => filtered().filter((model) => model.hidden));
  const activeModel = createMemo(() => props.models.find((model) => model.id === editing()));

  function setBulkVisibility(visible: boolean) {
    const targetIds = filtered().map((item) => item.id);
    if (!targetIds.length) return;
    run('models.setModelsVisibility', { modelIds: targetIds, visible });
  }

  function run(command: string, input: Record<string, unknown> = {}) {
    setFeedback('');
    void action.execute(
      () => invoke(command, { connectionId: props.connection.id, ...input }),
      () => setFeedback(t('desktop.settingsModels.completed')),
    );
  }

  const renderRow = (model: ModelChoice) => {
    const tokens = formatTokens(model.contextWindow);
    return (
      <li class={['catalogue-row', { 'is-muted': model.hidden || model.disabled }]}>
        <button type="button" class="catalogue-row-main" onClick={() => setEditing(model.id)}>
          <div class="catalogue-row-title">
            <strong>{model.name}</strong>
            <span class="catalogue-row-chips">
              <Show when={props.connection.kind === 'opencode' && isFreeOpenCodeModel(model.id)}>
                <span class="status-chip">{t('desktop.settingsModels.free')}</span>
              </Show>
              <Show when={model.disabled}>
                <span class="status-chip">{t('desktop.base.paused')}</span>
              </Show>
              <Show when={model.verified && !model.disabled}>
                <span class="status-chip passed">{t('desktop.settingsModels.verified')}</span>
              </Show>
            </span>
          </div>
          <div class="catalogue-row-meta muted">
            <Show when={model.supplierLabel}>
              <span>
                {model.supplierLabel === MAGPIE_ROUTING_GROUP_SUPPLIER
                  ? t('desktop.settingsModels.magpieRoutingGroup')
                  : model.supplierLabel}
              </span>
            </Show>
            <Show when={model.name !== model.id}>
              <span>{model.id}</span>
            </Show>
            <Show when={tokens}>
              <span>{tokens}</span>
            </Show>
            <Show when={(model.contextWindow ?? 0) > EXTENDED_CONTEXT_SOFT_CAP}>
              <span title={t('desktop.settingsModels.softCapDefaultHint')}>
                {t('desktop.settingsModels.softCapDefault')}
              </span>
            </Show>
            <Show when={model.fast}>
              <span>{t('desktop.settingsModels.fast')}</span>
            </Show>
            <Show when={(model.efforts?.length ?? 0) > 0}>
              <span>{t('desktop.settingsModels.reasoning')}</span>
            </Show>
            <Show when={model.images}>
              <span>{t('desktop.settingsModels.images')}</span>
            </Show>
            <Show when={model.price && (model.price.input > 0 || model.price.output > 0)}>
              <span>
                ${model.price!.input}/${model.price!.output}
              </span>
            </Show>
          </div>
        </button>
        <div class="catalogue-row-controls">
          <div class="row-secondary">
            <IconButton
              icon="sliders"
              label={t('desktop.settingsModels.modelDetails')}
              onClick={() => setEditing(model.id)}
            />
          </div>
          <SwitchControl
            label={t('desktop.settingsModels.showInModelPicker') + ' · ' + model.name}
            checked={!model.hidden}
            disabled={action.pending()}
            onChange={(visible) => run('models.editModel', { modelId: model.id, hidden: !visible })}
          />
        </div>
      </li>
    );
  };

  return (
    <div class="catalogue-panel">
      <div class="catalogue-toolbar">
        <label class="search-field compact-search">
          <Icon name="search" />
          <input
            type="search"
            aria-label={t('desktop.settingsModels.searchModels')}
            placeholder={t('desktop.settingsModels.searchModels')}
            value={query()}
            onInput={(event) => setQuery(event.currentTarget.value)}
          />
        </label>
        <div class="actions">
          <Action
            icon="refresh"
            disabled={action.pending() || !props.connection.enabled}
            onClick={() => run('models.refreshCatalog')}
          >
            {t('desktop.settingsModels.refreshCatalogue')}
          </Action>
          <Show when={props.connection.kind !== 'codex'}>
            <Action icon="plus" onClick={props.onAddModel}>
              {t('desktop.settingsModels.addModelId')}
            </Action>
          </Show>
        </div>
      </div>

      <Show when={props.models.length > 0}>
        <div class="catalogue-filter-bar">
          <div class="catalogue-filter-pills" role="group" aria-label={t('desktop.base.capabilities')}>
            {(
              [
                ['all', 'desktop.settingsModels.filterAll'],
                ['visible', 'desktop.settingsModels.filterVisible'],
                ['reasoning', 'desktop.settingsModels.filterReasoning'],
                ['vision', 'desktop.settingsModels.filterVision'],
                ['tools', 'desktop.settingsModels.filterTools'],
              ] as const
            ).map(([key, labelKey]) => (
              <button
                type="button"
                class={['catalogue-filter-pill', { 'is-active': filter() === key }]}
                aria-pressed={filter() === key ? 'true' : 'false'}
                onClick={() => setFilter(key)}
              >
                {t(labelKey)}
              </button>
            ))}
          </div>
          <Show when={filtered().length > 1}>
            <div class="catalogue-bulk-actions">
              <Show when={hiddenModels().length > 0}>
                <button
                  type="button"
                  class="text-link"
                  disabled={action.pending()}
                  onClick={() => setBulkVisibility(true)}
                >
                  {t('desktop.settingsModels.showAll')}
                </button>
              </Show>
              <Show when={shownModels().length > 0}>
                <button
                  type="button"
                  class="text-link"
                  disabled={action.pending()}
                  onClick={() => setBulkVisibility(false)}
                >
                  {t('desktop.settingsModels.hideAll')}
                </button>
              </Show>
            </div>
          </Show>
        </div>
      </Show>

      <Show when={feedback()}>
        <p class="muted" role="status">
          {feedback()}
        </p>
      </Show>
      <ErrorNotice error={action.error()} />

      <Show
        when={props.models.length > 0}
        fallback={<Empty icon="cpu" compact label={t('desktop.settingsModels.noModelsInCatalogueYet')} />}
      >
        <Show
          when={filtered().length > 0}
          fallback={<p class="muted">{t('desktop.settingsModels.noMatchingModels')}</p>}
        >
          <Show when={shownModels().length > 0}>
            <div class="catalogue-group">
              <div class="catalogue-group-head">
                <span>
                  {t('desktop.settingsModels.shownInPicker')} · {shownModels().length}
                </span>
              </div>
              <ul class="catalogue-list" aria-label={t('desktop.base.model')}>
                <For each={shownModels()}>{renderRow}</For>
              </ul>
            </div>
          </Show>

          <Show when={hiddenModels().length > 0}>
            <div class="catalogue-group">
              <div class="catalogue-group-head">
                <span>
                  {t('desktop.settingsModels.hidden')} · {hiddenModels().length}
                </span>
              </div>
              <ul class="catalogue-list" aria-label={t('desktop.settingsModels.hiddenModels')}>
                <For each={hiddenModels()}>{renderRow}</For>
              </ul>
            </div>
          </Show>
        </Show>
      </Show>

      <Show when={activeModel()}>
        {(model) => (
          <ModelDetailModal
            model={model()}
            connectionEnabled={props.connection.enabled}
            onClose={() => setEditing(undefined)}
          />
        )}
      </Show>
    </div>
  );
}
