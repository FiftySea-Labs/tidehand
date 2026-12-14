import { createEffect, createMemo, Show } from 'solid-js';
import type { ModelSelection } from '../../../../shared/host';
import { createHostAction, invoke, refreshHostViews } from '../../../app/host';
import { href } from '../../../app/navigation';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Modal } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { modelLabel, ModelPicker } from '../../settings/ModelPicker';
import type { ModelDirectory } from '../../settings/model-types';
import type { Bot, Conversation } from '../live-types';

function selectionsEqual(a: ModelSelection | undefined, b: ModelSelection | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  if ((a.effort ?? '') !== (b.effort ?? '')) return false;
  if ((a.fast === true) !== (b.fast === true)) return false;
  if (a.kind === 'direct' && b.kind === 'direct') {
    return a.connectionId === b.connectionId && a.modelId === b.modelId;
  }
  if (a.kind === 'providerRoute' && b.kind === 'providerRoute') {
    return a.routeId === b.routeId && a.modelKey === b.modelKey;
  }
  if (a.kind === 'modelRoute' && b.kind === 'modelRoute') {
    return a.routeId === b.routeId;
  }
  return false;
}

function isSelectionUnavailable(models: ModelDirectory | undefined, sel: ModelSelection | undefined): boolean {
  if (!models || !sel) return false;
  if (sel.kind === 'direct') {
    const conn = models.connections.find((c) => c.id === sel.connectionId);
    if (!conn || !conn.enabled || conn.disconnected) return true;
    const matched = models.models.find(
      (m) => m.connectionId === sel.connectionId && m.id === sel.modelId && m.available !== false && !m.disabled,
    );
    return !matched;
  }
  const route = models.routes.find((r) => r.id === sel.routeId && r.kind === sel.kind);
  return !route || !route.enabled;
}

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
  const modelAction = createHostAction();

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
  const unavailable = createMemo(() => isSelectionUnavailable(props.models, activeOverride()));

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
          name: props.bot.name,
          role: props.bot.role,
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
            class="model-link"
            disabled={props.disabled}
            aria-expanded={props.open ? 'true' : 'false'}
            onClick={() => props.onOpenChange(!props.open)}
          >
            <Icon name="sparkles" size="sm" />
            <span>{activeLabel()}</span>
            <Show when={effectiveSelection()?.effort}>{(eff) => <small class="model-effort-pill">{eff()}</small>}</Show>
            <Icon name="down" size="xs" />
          </button>
        }
      >
        <div class={['composer-model-override', { 'is-unavailable': unavailable() }]}>
          <button
            type="button"
            class="model-link is-override"
            disabled={props.disabled}
            aria-expanded={props.open ? 'true' : 'false'}
            title={t('desktop.bots.sessionModelOverrideHint', { defaultModel: defaultLabel() })}
            onClick={() => props.onOpenChange(!props.open)}
          >
            <Icon name={unavailable() ? 'alertCircle' : 'sparkles'} size="sm" />
            <span>{activeLabel()}</span>
            <Show when={effectiveSelection()?.effort}>{(eff) => <small class="model-effort-pill">{eff()}</small>}</Show>
            <Icon name="down" size="xs" />
          </button>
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
        </div>
      </Show>

      <Show when={props.open}>
        <Modal title={t('desktop.bots.sessionModelTitle')} class="modal-wide" onClose={() => props.onOpenChange(false)}>
          <div class="live-stack">
            <p class="composer-model-scope-hint">
              {t('desktop.bots.sessionModelScopeHint', { defaultModel: defaultLabel() })}
            </p>
            <ModelPicker
              label={t('desktop.base.model')}
              emptyLabel={t('desktop.bots.resetToDefaultModel')}
              selection={activeOverride()}
              autoOpen
              onChange={(next) => applySessionOverride(next)}
            />
            <div class="dialog-footer-actions">
              <div class="composer-model-footer-links">
                <Show when={hasOverride()}>
                  <button
                    type="button"
                    class="text-link"
                    disabled={modelAction.pending()}
                    onClick={() => promoteToBotDefault()}
                  >
                    {t('desktop.bots.setAsBotDefault')}
                  </button>
                </Show>
                <a
                  class="text-link"
                  href={href(`settings/models/routes/${props.bot.id}`)}
                  onClick={() => props.onOpenChange(false)}
                >
                  {t('desktop.bots.openSmartRoutingSettings')} <Icon name="next" />
                </a>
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
