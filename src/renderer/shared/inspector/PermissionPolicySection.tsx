import { createEffect, createSignal, For, Show } from 'solid-js';
import type { ExecutorPermissionPolicy } from '../../../shared/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';

/**
 * Three-tier F10 permission policy control shared by BOT and Flow inspectors.
 * Renders as a quiet Key-Value row with a smooth popover menu (or standalone section).
 * Enabling `trusted` always prompts an explicit confirmation dialog explaining the
 * owner auto-allow semantics, the privilege-escalation confirmation boundary,
 * and strict group/non-owner isolation.
 */
export function PermissionPolicySection(props: {
  executorKind: 'bot' | 'flow';
  policy: ExecutorPermissionPolicy;
  archived?: boolean;
  readOnly?: boolean;
  embedded?: boolean;
  onChange: (next: ExecutorPermissionPolicy) => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [menuOpen, setMenuOpen] = createSignal(false);
  const [pendingPolicy, setPendingPolicy] = createSignal<ExecutorPermissionPolicy | undefined>(undefined);
  let wrapEl: HTMLDivElement | undefined;
  const isInteractive = () => !props.archived && !props.readOnly;

  const policyRank = (p: ExecutorPermissionPolicy) => (p === 'trusted' ? 2 : p === 'workspace_auto' ? 1 : 0);

  const options = () => [
    { value: 'ask' as const, label: t('desktop.bots.ask') },
    { value: 'workspace_auto' as const, label: t('desktop.bots.workspace') },
    { value: 'trusted' as const, label: t('desktop.bots.trusted') },
  ];

  const currentLabel = () => options().find((o) => o.value === props.policy)?.label ?? t('desktop.bots.workspace');

  createEffect(menuOpen, (open) => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (wrapEl && !wrapEl.contains(event.target as Node)) setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setMenuOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  });

  function selectPolicy(next: ExecutorPermissionPolicy) {
    setMenuOpen(false);
    if (!isInteractive() || next === props.policy) return;
    const isElevating = policyRank(next) > policyRank(props.policy);
    if (remote.isRemote() && (next === 'trusted' || isElevating)) {
      if (!remote.canElevatePrivilege()) {
        remote.notifyPrivilegeElevationUnavailable();
        return;
      }
    }
    if (next === 'trusted' || (remote.isRemote() && isElevating)) {
      setPendingPolicy(next);
      return;
    }
    props.onChange(next);
  }

  const row = () => (
    <div ref={wrapEl} class="inspector-group-row inspector-policy-wrap" data-inspector-target="permissions">
      <span class="inspector-group-label">
        <Icon name="shield" />
        <span>{t('desktop.bots.permissionPolicy')}</span>
      </span>
      <button
        type="button"
        class="inspector-group-pill"
        aria-haspopup={isInteractive() ? 'menu' : undefined}
        aria-expanded={isInteractive() && menuOpen() ? 'true' : undefined}
        aria-label={t('desktop.bots.permissionPolicy')}
        disabled={!isInteractive()}
        onClick={() => {
          if (isInteractive()) setMenuOpen((prev) => !prev);
        }}
      >
        <span>{currentLabel()}</span>
        <Show when={isInteractive()}>
          <Icon name="down" />
        </Show>
      </button>
      <Show when={isInteractive() && menuOpen()}>
        <div class="inspector-policy-menu" role="menu" aria-label={t('desktop.bots.permissionPolicy')}>
          <For each={options()}>
            {(item) => {
              const active = () => item.value === props.policy;
              return (
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={active() ? 'true' : 'false'}
                  class={['inspector-policy-option', { 'is-active': active() }]}
                  onClick={() => selectPolicy(item.value)}
                >
                  <span>{item.label}</span>
                  <Show when={active()}>
                    <Icon name="check" size="xs" />
                  </Show>
                </button>
              );
            }}
          </For>
        </div>
      </Show>
    </div>
  );

  return (
    <>
      <Show when={!props.embedded} fallback={row()}>
        <section class="detail-section">
          <h3>{t('desktop.bots.permissionPolicy')}</h3>
          <div class="inspector-group">{row()}</div>
        </section>
      </Show>

      <Show when={isInteractive() ? pendingPolicy() : undefined}>
        {(targetPolicy) => (
          <Modal
            title={
              targetPolicy() === 'trusted'
                ? t('desktop.bots.enableTrustedPolicy')
                : t('desktop.bots.confirmPolicyElevationTitle')
            }
            onClose={() => setPendingPolicy(undefined)}
          >
            <div class="live-stack">
              <p>
                {targetPolicy() === 'trusted'
                  ? props.executorKind === 'flow'
                    ? t('desktop.execution.trustedModeAllowsThisFlow')
                    : t('desktop.execution.trustedModeAllowsThisBot')
                  : props.executorKind === 'flow'
                    ? t('desktop.execution.workspaceAutoElevationAllowsThisFlow')
                    : t('desktop.execution.workspaceAutoElevationAllowsThisBot')}
              </p>
              <div class="dialog-footer-actions">
                <Action autoFocus onClick={() => setPendingPolicy(undefined)}>
                  {t('desktop.base.cancel')}
                </Action>
                <Action
                  primary={targetPolicy() !== 'trusted'}
                  danger={targetPolicy() === 'trusted'}
                  onClick={() => {
                    const next = targetPolicy();
                    setPendingPolicy(undefined);
                    props.onChange(next);
                  }}
                >
                  {targetPolicy() === 'trusted'
                    ? t('desktop.bots.enableTrusted')
                    : t('desktop.bots.confirmPolicyElevationAction')}
                </Action>
              </div>
            </div>
          </Modal>
        )}
      </Show>
    </>
  );
}
