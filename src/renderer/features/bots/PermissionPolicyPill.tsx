import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js';
import type { ExecutorPermissionPolicy } from '../../../shared/host';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import type { Bot } from './live-types';

type SessionScopeItem = { key: string; label: string };

/**
 * Minimalist composer-bar permission policy pill for quick switching and session
 * approval inspection without opening the right-hand Inspector.
 */
export function PermissionPolicyPill(props: { bot: Bot; sessionId?: string; disabled?: boolean }) {
  const { t, i18nT } = usePreferences();
  const remote = useRemoteContext();
  const [open, setOpen] = createSignal(false);
  const [confirmTrusted, setConfirmTrusted] = createSignal(false);
  const action = createHostAction();
  let wrapRef: HTMLDivElement | undefined;

  const currentPolicy = (): ExecutorPermissionPolicy => props.bot.permissionPolicy ?? 'workspace_auto';
  const sessionApprovals = createHostQuery<{ scopes: SessionScopeItem[] }>(
    'attention.sessionApprovals',
    () => (!remote.isRemote() && props.sessionId ? { sessionId: props.sessionId } : undefined),
    true,
  );
  const scopeList = () => sessionApprovals.data()?.scopes ?? [];

  createEffect(open, (isOpen) => {
    if (!isOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (wrapRef && !wrapRef.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    onCleanup(() => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    });
  });

  const shortLabel = () => {
    switch (currentPolicy()) {
      case 'ask':
        return i18nT('desktop.bots.ask');
      case 'trusted':
        return i18nT('desktop.bots.trusted');
      default:
        return i18nT('desktop.bots.workspace');
    }
  };

  function commitPolicy(next: ExecutorPermissionPolicy) {
    setOpen(false);
    if (props.disabled || next === currentPolicy()) return;
    void action.execute(
      () =>
        invoke('bots.save', {
          id: props.bot.id,
          expectedVersion: props.bot.version,
          name: props.bot.name,
          role: props.bot.role,
          permissionPolicy: next,
        }),
      () => refreshHostViews(),
    );
  }

  function handleSelect(next: ExecutorPermissionPolicy) {
    if (props.disabled || next === currentPolicy()) {
      setOpen(false);
      return;
    }
    if (next === 'trusted') {
      if (remote.isRemote()) {
        setOpen(false);
        remote.notifyRemoteReadOnly(
          i18nT('desktop.bots.trustedPermissionModeCanOnly'),
        );
        return;
      }
      setOpen(false);
      setConfirmTrusted(true);
      return;
    }
    commitPolicy(next);
  }

  function clearSessionApprovals() {
    if (!props.sessionId) return;
    void action.execute(
      () => invoke('attention.clearSessionApprovals', { sessionId: props.sessionId }),
      () => {
        sessionApprovals.refresh();
        refreshHostViews();
      },
    );
  }

  const options: Array<{ value: ExecutorPermissionPolicy; label: () => string }> = [
    { value: 'ask', label: () => i18nT('desktop.bots.ask') },
    { value: 'workspace_auto', label: () => i18nT('desktop.bots.workspaceAuto') },
    { value: 'trusted', label: () => i18nT('desktop.bots.trusted') },
  ];

  return (
    <>
      <div ref={wrapRef} class="composer-policy-wrap">
        <button
          type="button"
          class={['model-link composer-policy-pill', { 'is-trusted': currentPolicy() === 'trusted' }]}
          disabled={props.disabled || action.pending()}
          aria-expanded={open() ? 'true' : 'false'}
          aria-haspopup="menu"
          title={i18nT('desktop.bots.permissionPolicy')}
          onClick={() => setOpen((v) => !v)}
        >
          <Icon name="shield" />
          <span>{shortLabel()}</span>
          <Show when={scopeList().length > 0}>
            <small class="model-effort-pill">+{scopeList().length}</small>
          </Show>
        </button>

        <Show when={open()}>
          <div role="menu" class="action-popover composer-policy-menu">
            <For each={options}>
              {(opt) => (
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={currentPolicy() === opt.value ? 'true' : 'false'}
                  class={['nav-link', { 'is-active': currentPolicy() === opt.value }]}
                  onClick={() => handleSelect(opt.value)}
                >
                  <Icon name={currentPolicy() === opt.value ? 'check' : 'shield'} />
                  <span>{opt.label()}</span>
                </button>
              )}
            </For>
            <Show when={scopeList().length > 0 && props.sessionId}>
              <div class="composer-policy-divider" />
              <div class="composer-policy-session-row">
                <span class="muted">
                  {i18nT('desktop.bots.sessionGrants', { count: scopeList().length })}
                </span>
                <button type="button" class="text-link" disabled={action.pending()} onClick={clearSessionApprovals}>
                  {i18nT('common.action.clear')}
                </button>
              </div>
            </Show>
          </div>
        </Show>
      </div>

      <Show when={confirmTrusted()}>
        <Modal title={i18nT('desktop.bots.enableTrustedPolicy')} onClose={() => setConfirmTrusted(false)}>
          <div class="live-stack">
            <p>
              {i18nT('desktop.bots.trustedModeAllowsThisBot')}
            </p>
            <div class="dialog-footer-actions">
              <Action onClick={() => setConfirmTrusted(false)}>{t('cancel')}</Action>
              <Action
                primary
                onClick={() => {
                  setConfirmTrusted(false);
                  commitPolicy('trusted');
                }}
              >
                {i18nT('desktop.bots.enableTrusted')}
              </Action>
            </div>
          </div>
        </Modal>
      </Show>
    </>
  );
}
