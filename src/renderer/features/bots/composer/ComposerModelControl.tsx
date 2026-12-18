import { createEffect, createMemo, Show } from 'solid-js';
import type { ModelSelection } from '../../../../shared/host';
import { selectionsEqual } from '../../../../shared/model-selection';
import { createHostAction, invoke, refreshHostViews } from '../../../app/host';
import { href } from '../../../app/navigation';
import { useRemoteContext } from '../../../app/remote-context';
import {
  canConfigureHostModelsForHost,
  canEditBotDefaultModelForHost,
  canSwitchBotModelForHost,
} from '../../../app/remote-privilege-gates';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Modal } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import {
  isModelSelectionUnavailable,
  isScrubbedModelDirectory,
  modelLabel,
  ModelPicker,
} from '../../settings/ModelPicker';
import type { ModelDirectory } from '../../settings/model-types';
import type { Bot, Conversation } from '../live-types';

/**
 * Conversation-scoped temporary model control rendered inside the Desktop chat composer.
 * Changes apply strictly to the active conversation (`session.modelOverride`) or unsaved draft
 * without mutating `bot.selection` unless the user explicitly chooses "Set as BOT default".
 */
export function ComposerModelControl(props: {
  bot: Bot;
  session?: Conversation;
  models?: ModelDirectory;
  draftOverride?: ModelSelection;
  onDraftOverrideChange: (next: ModelSelection | undefined) => void;
  inProgress?: boolean;
  disabled?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onNotice?: (text: string) => void;
  onError?: (err: unknown) => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const modelAction = createHostAction();
  const canSwitchModel = createMemo(
    () => !props.disabled && canSwitchBotModelForHost(remote.activeHost(), props.bot, props.session),
  );
  const canPromoteToDefault = createMemo(() => canEditBotDefaultModelForHost(remote.activeHost(), props.bot));
  const canOpenRoutingSettings = createMemo(() => canConfigureHostModelsForHost(remote.activeHost()));

  // Discard unsaved draft override whenever switching BOTs or attaching to a persisted session.
  createEffect(
    () => `${props.bot.id}:${props.session?.id ?? ''}`,
    () => {
      if (props.draftOverride) props.onDraftOverrideChange(undefined);
    },
  );

  createEffect(
    () => modelAction.error(),
    (err) => {
      props.onError?.(err);
    },
  );

  const defaultSelection = createMemo(
    () => props.bot.selection ?? props.models?.botSelection ?? props.models?.selection,
  );
  const activeOverride = createMemo(() => (props.session ? props.session.modelOverride : props.draftOverride));
  const effectiveSelection = createMemo(() => activeOverride() ?? defaultSelection());
  const hasOverride = createMemo(() => Boolean(activeOverride()));
  const unavailable = createMemo(() => {
    // Non-owner members who cannot switch models receive an ACL-scrubbed catalog that may not
    // include every active override on legacy hosts; never falsely flag a read-only override unavailable.
    if (!canSwitchModel() && isScrubbedModelDirectory(props.models)) return false;
    return isModelSelectionUnavailable(props.models, activeOverride());
  });

  const defaultLabel = () => modelLabel(props.models, defaultSelection()) || t('desktop.base.workspaceDefault');
  const activeLabel = () => modelLabel(props.models, effectiveSelection()) || t('desktop.base.workspaceDefault');

  function applySessionOverride(next?: ModelSelection) {
    const normalized = next && defaultSelection() && selectionsEqual(next, defaultSelection()) ? undefined : next;
    const nextLabel = modelLabel(props.models, normalized) || t('desktop.base.workspaceDefault');

    if (!props.session) {
      props.onDraftOverrideChange(normalized);
      if (normalized) {
        props.onNotice?.(t('desktop.bots.sessionModelSwitched', { model: nextLabel }));
      } else {
        props.onNotice?.(t('desktop.bots.sessionModelResetDone'));
      }
      return;
    }

    const sessionId = props.session.id;
    void modelAction.execute(
      () =>
        invoke('conversations.setModelOverride', {
          botId: props.bot.id,
          sessionId,
          selection: normalized ?? null,
        }),
      () => {
        refreshHostViews();
        if (normalized) {
          props.onNotice?.(
            props.inProgress
              ? t('desktop.bots.sessionModelSwitchedNextTurn', { model: nextLabel })
              : t('desktop.bots.sessionModelSwitched', { model: nextLabel }),
          );
        } else {
          props.onNotice?.(
            props.inProgress ? t('desktop.bots.sessionModelResetNextTurn') : t('desktop.bots.sessionModelResetDone'),
          );
        }
      },
    );
  }

  function promoteToBotDefault() {
    const target = activeOverride();
    if (!target) return;
    void modelAction.execute(
      async () => {
        await invoke('bots.save', {
          id: props.bot.id,
          expectedVersion: props.bot.version,
          ...(remote.isRemote() ? {} : { name: props.bot.name, role: props.bot.role }),
          selection: target,
        });
        if (props.session) {
          await invoke('conversations.setModelOverride', {
            botId: props.bot.id,
            sessionId: props.session.id,
            selection: null,
          });
        } else {
          props.onDraftOverrideChange(undefined);
        }
      },
      () => {
        refreshHostViews();
        props.onOpenChange(false);
        props.onNotice?.(t('desktop.bots.botDefaultUpdated'));
      },
    );
  }

  return (
    <>
      <Show
        when={hasOverride()}
        fallback={
          <button
            type="button"
            class={['model-link', { 'is-readonly': !canSwitchModel() }]}
            disabled={!canSwitchModel()}
            aria-expanded={canSwitchModel() && props.open ? 'true' : undefined}
            onClick={() => {
              if (canSwitchModel()) props.onOpenChange(!props.open);
            }}
          >
            <Icon name="sparkles" size="sm" />
            <span>{activeLabel()}</span>
            <Show when={effectiveSelection()?.effort}>{(eff) => <small class="model-effort-pill">{eff()}</small>}</Show>
            <Show when={canSwitchModel()}>
              <Icon name="down" size="xs" />
            </Show>
          </button>
        }
      >
        <div class={['composer-model-override', { 'is-unavailable': unavailable() }]}>
          <button
            type="button"
            class={['model-link is-override', { 'is-readonly': !canSwitchModel() }]}
            disabled={!canSwitchModel()}
            aria-expanded={canSwitchModel() && props.open ? 'true' : undefined}
            title={t('desktop.bots.sessionModelOverrideHint', { defaultModel: defaultLabel() })}
            onClick={() => {
              if (canSwitchModel()) props.onOpenChange(!props.open);
            }}
          >
            <Icon name={unavailable() ? 'alertCircle' : 'sparkles'} size="sm" />
            <span>{activeLabel()}</span>
            <Show when={effectiveSelection()?.effort}>{(eff) => <small class="model-effort-pill">{eff()}</small>}</Show>
            <Show when={canSwitchModel()}>
              <Icon name="down" size="xs" />
            </Show>
          </button>
          <Show when={canSwitchModel()}>
            <button
              type="button"
              class="composer-model-reset-btn"
              disabled={props.disabled || modelAction.pending()}
              title={t('desktop.bots.sessionModelResetLabel', { defaultModel: defaultLabel() })}
              aria-label={t('desktop.bots.sessionModelResetLabel', { defaultModel: defaultLabel() })}
              onClick={() => applySessionOverride(undefined)}
            >
              <Icon name="close" size="xs" />
            </button>
          </Show>
        </div>
      </Show>

      <Show when={canSwitchModel() && props.open}>
        <Modal title={t('desktop.bots.sessionModelTitle')} class="modal-wide" onClose={() => props.onOpenChange(false)}>
          <div class="live-stack">
            <p class="composer-model-scope-hint">
              {t('desktop.bots.sessionModelScopeHint', { defaultModel: defaultLabel() })}
            </p>
            <ModelPicker
              label={t('desktop.base.model')}
              emptyLabel={t('desktop.bots.resetToDefaultModel')}
              selection={effectiveSelection()}
              showClear={hasOverride()}
              autoOpen
              onChange={(next) => applySessionOverride(next)}
            />
            <div class="dialog-footer-actions">
              <div class="composer-model-footer-links">
                <Show when={hasOverride() && canPromoteToDefault()}>
                  <button
                    type="button"
                    class="text-link"
                    disabled={modelAction.pending()}
                    onClick={() => promoteToBotDefault()}
                  >
                    {t('desktop.bots.setAsBotDefault')}
                  </button>
                </Show>
                <Show when={canOpenRoutingSettings()}>
                  <a
                    class="text-link"
                    href={href(`settings/models/routes/${props.bot.id}`)}
                    onClick={() => props.onOpenChange(false)}
                  >
                    {t('desktop.bots.openSmartRoutingSettings')} <Icon name="next" />
                  </a>
                </Show>
              </div>
              <Action primary onClick={() => props.onOpenChange(false)}>
                {t('common.action.done')}
              </Action>
            </div>
          </div>
        </Modal>
      </Show>
    </>
  );
}
