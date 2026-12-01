import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js';
import type { ExecutorPermissionPolicy } from '../../../shared/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';

/**
 * Three-tier F10 permission policy control shared by BOT and Flow inspectors.
 * Renders as a quiet Key-Value row with a smooth popover menu (or standalone section).
 * Enabling `trusted` always prompts an explicit confirmation dialog while keeping
 * destructive tools and cross-model data handoffs gated by F10.
 */
export function PermissionPolicySection(props: {
  executorKind: 'bot' | 'flow';
  policy: ExecutorPermissionPolicy;
  archived?: boolean;
  embedded?: boolean;
  onChange: (next: ExecutorPermissionPolicy) => void;
}) {
  const { t, tr } = usePreferences();
  const remote = useRemoteContext();
  const [menuOpen, setMenuOpen] = createSignal(false);
  const [confirmTrusted, setConfirmTrusted] = createSignal(false);
  let wrapEl: HTMLDivElement | undefined;

  const policyRank = (p: ExecutorPermissionPolicy) => (p === 'trusted' ? 2 : p === 'workspace_auto' ? 1 : 0);

  const options = () => [
    { value: 'ask' as const, label: tr('Ask', '谨慎询问') },
    { value: 'workspace_auto' as const, label: tr('Workspace', '工作区自动') },
    { value: 'trusted' as const, label: tr('Trusted', '高信任') },
  ];

  const currentLabel = () => options().find((o) => o.value === props.policy)?.label ?? tr('Workspace', '工作区自动');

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
    onCleanup(() => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    });
  });

  function selectPolicy(next: ExecutorPermissionPolicy) {
    setMenuOpen(false);
    if (props.archived || next === props.policy) return;
    if (remote.isRemote() && (next === 'trusted' || policyRank(next) > policyRank(props.policy))) {
      remote.notifyRemoteReadOnly(
        tr(
          'Elevating permission policy can only be done on the host computer.',
          '提高权限策略仅支持在被控主机本机操作。',
        ),
      );
      return;
    }
    if (next === 'trusted') {
      setConfirmTrusted(true);
      return;
    }
    props.onChange(next);
  }

  const row = () => (
    <div ref={wrapEl} class="inspector-group-row inspector-policy-wrap">
      <span class="inspector-group-label">
        <Icon name="shield" />
        <span>{tr('Permission policy', '权限策略')}</span>
      </span>
      <button
        type="button"
        class="inspector-group-pill"
        aria-haspopup="menu"
        aria-expanded={menuOpen() ? 'true' : 'false'}
        aria-label={tr('Permission policy', '权限策略')}
        disabled={props.archived}
        onClick={() => setMenuOpen((prev) => !prev)}
      >
        <span>{currentLabel()}</span>
        <Icon name="down" />
      </button>
      <Show when={menuOpen()}>
        <div class="inspector-policy-menu" role="menu" aria-label={tr('Permission policy', '权限策略')}>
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
                    <Icon name="check" />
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
          <h3>{tr('Permission policy', '权限策略')}</h3>
          <div class="inspector-group">{row()}</div>
        </section>
      </Show>

      <Show when={confirmTrusted()}>
        <Modal title={tr('Enable trusted policy?', '启用高信任权限？')} onClose={() => setConfirmTrusted(false)}>
          <div class="live-stack">
            <p>
              {props.executorKind === 'flow'
                ? tr(
                    'Trusted mode allows this Flow to invoke its explicitly enabled non-destructive MCP tools without asking each time (useful for scheduled runs). Destructive tools and cross-model data handoffs still require your approval.',
                    '高信任模式允许此流程免逐次确认调用其已启用的非破坏性 MCP 工具（适合无人值守定时运行）；涉及删除类危险工具或跨模型数据交接时仍会强制请求你的审批。',
                  )
                : tr(
                    'Trusted mode allows this BOT to invoke its explicitly enabled non-destructive MCP tools without asking each time. Destructive tools and cross-model data handoffs still require your approval.',
                    '高信任模式允许此 BOT 免逐次确认调用其已启用的非破坏性 MCP 工具；涉及删除类危险工具或跨模型数据交接时仍会强制请求你的审批。',
                  )}
            </p>
            <div class="dialog-footer-actions">
              <Action onClick={() => setConfirmTrusted(false)}>{t('cancel')}</Action>
              <Action
                primary
                onClick={() => {
                  setConfirmTrusted(false);
                  props.onChange('trusted');
                }}
              >
                {tr('Enable trusted', '确认启用')}
              </Action>
            </div>
          </div>
        </Modal>
      </Show>
    </>
  );
}
