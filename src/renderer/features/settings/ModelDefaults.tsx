import { createSignal, For, Show } from 'solid-js';
import type { CrossProviderHandoffPolicy, ModelSelection } from '../../../shared/host';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, LiveForm, SwitchField } from '../../ui/live';
import { SelectMenu } from '../../ui/SelectMenu';
import type { Bot } from '../bots/live-types';
import { ModelPicker, modelLabel } from './ModelPicker';
import type { ModelDirectory } from './model-types';

type Target = 'bot' | 'flow' | Bot | { modelRole: 'subagent' | 'auxiliary'; slot?: number };

/**
 * Centralized default model assignments for flows, companions (including per-BOT overrides),
 * subagents, and the ordered three-slot auxiliary chain.
 */
export function ModelDefaults(props: { directory?: ModelDirectory; botId?: string }) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const bots = createHostQuery<Bot[]>('bots.list');
  const handoffPolicy = createHostQuery<{ policy: CrossProviderHandoffPolicy }>(
    'models.getHandoffPolicy',
    () => (remote.isRemote() ? undefined : {}),
    true,
  );
  const [target, setTarget] = createSignal<Target>();
  const resetAction = createHostAction();
  const handoffAction = createHostAction();

  function updateHandoffPolicy(policy: CrossProviderHandoffPolicy) {
    void handoffAction.execute(
      () => invoke('models.setHandoffPolicy', { policy }),
      () => handoffPolicy.refresh(),
    );
  }

  const defaultLabel = (scope: 'bot' | 'flow') =>
    scope === 'bot' ? t('desktop.settingsModels.defaultCompanionModel') : t('desktop.settingsModels.defaultFlowModel');

  const auxSlots = [0, 1, 2].map((slot) => ({ modelRole: 'auxiliary' as const, slot }));
  const auxLabel = (slot: number) =>
    [
      t('desktop.settingsModels.preferred'),
      t('desktop.settingsModels.firstBackup'),
      t('desktop.settingsModels.secondBackup'),
    ][slot];

  const orderedBots = () =>
    (bots.data() ?? [])
      .slice()
      .sort((a, b) => Number(b.id === props.botId) - Number(a.id === props.botId) || a.name.localeCompare(b.name));

  function resetBotOverride(bot: Bot) {
    void resetAction.execute(() =>
      invoke('bots.save', {
        id: bot.id,
        expectedVersion: bot.version,
        name: bot.name,
        role: bot.role,
        selection: null,
      }),
    );
  }

  return (
    <>
      <RemoteLockBox>
        <section class="model-defaults" data-setting-target="routes.defaultModels">
          <h3>{t('desktop.settingsModels.defaultModels')}</h3>
          <div class="settings-rows compact-rows">
            <For each={['flow', 'bot'] as const}>
              {(scope) => {
                const selection = () => (scope === 'bot' ? props.directory?.botSelection : props.directory?.selection);
                const label = () => modelLabel(props.directory, selection());
                const inherited = () => scope === 'bot' && props.directory?.botInheritsFlow;
                return (
                  <div class="setting-row">
                    <div class="setting-label">
                      <span>{defaultLabel(scope)}</span>
                      <Show when={inherited()}>
                        <small class="muted">{t('desktop.settingsModels.inheritsFlowDefault')}</small>
                      </Show>
                    </div>
                    <button
                      type="button"
                      class={['model-value-button', { 'is-placeholder': !label() }]}
                      onClick={() => setTarget(scope)}
                    >
                      <span>{label() || t('desktop.base.noModel')}</span>
                      <Icon name="down" />
                    </button>
                  </div>
                );
              }}
            </For>
            <div class="setting-row" data-setting-target="routes.handoff">
              <div class="setting-label">
                <span>{t('desktop.settingsModels.crossProviderHandoff')}</span>
              </div>
              <SelectMenu
                variant="compact"
                align="end"
                class="setting-select"
                ariaLabel={t('desktop.settingsModels.crossProviderHandoffPolicy')}
                value={handoffPolicy.data()?.policy ?? 'ask_on_cross_provider'}
                disabled={handoffAction.pending()}
                options={[
                  { value: 'ask_on_cross_provider', label: t('desktop.settingsModels.askOnlyOnAutomaticCross') },
                  {
                    value: 'trust_configured_routes',
                    label: t('desktop.settingsModels.trustConfiguredRoutesAutomatically'),
                  },
                  {
                    value: 'strict_always_ask',
                    label: t('desktop.settingsModels.alwaysAskWhenSwitchingConnections'),
                  },
                ]}
                onChange={(next) => updateHandoffPolicy(next as CrossProviderHandoffPolicy)}
              />
            </div>
          </div>
        </section>
      </RemoteLockBox>

      <Show when={orderedBots().length > 0 || bots.error()}>
        <section class="model-defaults">
          <h3>{t('desktop.settingsModels.companionModels')}</h3>
          <ErrorNotice error={bots.error()} onRetry={bots.refresh} />
          <ErrorNotice error={resetAction.error()} />
          <div class="settings-rows compact-rows">
            <For each={orderedBots()}>
              {(bot) => {
                const label = () => modelLabel(props.directory, bot.selection);
                return (
                  <div class={['setting-row model-bot-row', { 'model-bot-highlight': bot.id === props.botId }]}>
                    <span class="model-bot-name">
                      <Icon name="chat" />
                      {bot.name}
                    </span>
                    <div class="model-bot-controls">
                      <Show when={bot.selection}>
                        <div class="row-secondary">
                          <button
                            type="button"
                            class="text-link"
                            disabled={resetAction.pending()}
                            onClick={() => resetBotOverride(bot)}
                          >
                            {t('desktop.settingsGeneral.reset')}
                          </button>
                        </div>
                      </Show>
                      <button
                        type="button"
                        class={['model-value-button', { 'is-placeholder': !label() }]}
                        onClick={() => setTarget(bot)}
                      >
                        <span>{label() || t('desktop.base.inheritDefault')}</span>
                        <Icon name="down" />
                      </button>
                    </div>
                  </div>
                );
              }}
            </For>
          </div>
        </section>
      </Show>

      <section class="model-defaults" data-setting-target="routes.subagentAuxiliary">
        <h3>{t('desktop.settingsModels.subagentAndAuxiliaryModels')}</h3>
        <RemoteLockBox>
          <div class="settings-rows compact-rows">
            <div class="setting-row">
              <div class="setting-label">
                <span>{t('desktop.settingsModels.subagent')}</span>
                <small class="muted">{t('desktop.settingsModels.usedForChildRunsOn')}</small>
              </div>
              <button
                type="button"
                class={['model-value-button', { 'is-placeholder': !props.directory?.roleDefaults?.subagent }]}
                onClick={() => setTarget({ modelRole: 'subagent' })}
              >
                <span>
                  {modelLabel(props.directory, props.directory?.roleDefaults?.subagent ?? undefined) ||
                    t('desktop.settingsModels.followTheOriginalModel')}
                </span>
                <Icon name="down" />
              </button>
            </div>

            <div class="setting-row auxiliary-chain-row">
              <div class="setting-label">
                <span>{t('desktop.settingsModels.auxiliaryModels')}</span>
                <small class="muted">{t('desktop.settingsModels.orderedFallbackSlotsForBackground')}</small>
              </div>
              <div class="auxiliary-slots">
                <For each={auxSlots}>
                  {(item) => {
                    const sel = () => props.directory?.roleDefaults?.auxiliary?.[item.slot] ?? undefined;
                    const label = () => modelLabel(props.directory, sel());
                    return (
                      <div class="auxiliary-slot">
                        <span class="muted">{auxLabel(item.slot)}</span>
                        <button
                          type="button"
                          class={['model-value-button', { 'is-placeholder': !label() }]}
                          onClick={() => setTarget(item)}
                        >
                          <span>{label() || t('desktop.settingsModels.followTheOriginalModel')}</span>
                          <Icon name="down" />
                        </button>
                      </div>
                    );
                  }}
                </For>
              </div>
            </div>
          </div>
        </RemoteLockBox>
      </section>

      <Show when={target()} keyed>
        {(item) => (
          <SelectionEditor
            title={
              typeof item === 'string'
                ? defaultLabel(item)
                : 'modelRole' in item
                  ? item.modelRole === 'subagent'
                    ? t('desktop.settingsModels.subagent')
                    : `${t('desktop.settingsModels.auxiliary')} · ${auxLabel(item.slot ?? 0)}`
                  : item.name
            }
            target={item}
            directory={props.directory}
            onClose={() => setTarget(undefined)}
          />
        )}
      </Show>
    </>
  );
}

function SelectionEditor(props: { title: string; target: Target; directory?: ModelDirectory; onClose: () => void }) {
  const { t } = usePreferences();
  const role = typeof props.target === 'object' && 'modelRole' in props.target ? props.target : undefined;
  const roleVersion = props.directory?.roleDefaults?.version ?? 0;
  const initial =
    typeof props.target === 'object'
      ? 'modelRole' in props.target
        ? props.target.modelRole === 'subagent'
          ? props.directory?.roleDefaults?.subagent
          : props.directory?.roleDefaults?.auxiliary?.[props.target.slot ?? 0]
        : props.target.selection
      : props.target === 'bot'
        ? props.directory?.botSelection
        : props.directory?.selection;
  const [selection, setSelection] = createSignal<ModelSelection | undefined>(initial ?? undefined);
  const [inheritFlow, setInheritFlow] = createSignal(
    props.target === 'bot' && props.directory?.botInheritsFlow === true,
  );

  function save() {
    const target = props.target;
    if (typeof target === 'object' && 'modelRole' in target) {
      return invoke('models.setRoleDefault', {
        role: target.modelRole,
        slot: target.slot,
        expectedVersion: roleVersion,
        selection: selection() ?? null,
      });
    }
    if (typeof target === 'object') {
      return invoke('bots.save', {
        id: target.id,
        expectedVersion: target.version,
        name: target.name,
        role: target.role,
        selection: selection() ?? null,
      });
    }
    return invoke('models.setDefault', { scope: target, inheritFlow: inheritFlow(), selection: selection() ?? null });
  }

  return (
    <Modal title={props.title} onClose={props.onClose} class="selection-editor-modal">
      <LiveForm onSubmit={save} onSuccess={props.onClose}>
        <Show when={props.target === 'bot'}>
          <SwitchField
            label={t('desktop.settingsModels.useTheDefaultFlowModel')}
            checked={inheritFlow()}
            onChange={setInheritFlow}
          />
        </Show>
        <Show when={!inheritFlow()}>
          <ModelPicker
            label={t('desktop.base.model')}
            emptyLabel={
              role
                ? t('desktop.settingsModels.followTheOriginalModel')
                : typeof props.target === 'object'
                  ? t('desktop.base.inheritDefault')
                  : t('desktop.base.noModel')
            }
            requireTools={role?.modelRole === 'auxiliary'}
            selection={selection()}
            autoOpen
            onChange={setSelection}
          />
          <Show when={role}>
            <p class="muted">
              {role?.modelRole === 'subagent'
                ? t('desktop.settingsModels.appliesToTidehandChildRuns')
                : t('desktop.settingsModels.usedForMemoryReviewsOn')}
            </p>
          </Show>
        </Show>
      </LiveForm>
    </Modal>
  );
}
