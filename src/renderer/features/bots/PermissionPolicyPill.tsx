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
  const { t, tr } = usePreferences();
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
        return tr('Ask', '谨慎询问');
      case 'trusted':
        return tr('Trusted', '高信任');
      default:
        return tr('Workspace', '工作区自动');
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
          tr(
            'Trusted permission mode can only be enabled on the host computer.',
            '高信任权限策略仅支持在被控主机本机开启。',
          ),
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
    { value: 'ask', label: () => tr('Ask', '谨慎询问') },
    { value: 'workspace_auto', label: () => tr('Workspace auto', '工作区自动') },
    { value: 'trusted', label: () => tr('Trusted', '高信任') },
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
          title={tr('Permission policy', '权限策略')}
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
                  {tr(`Session grants (${scopeList().length})`, `本会话临时许可 (${scopeList().length})`)}
                </span>
                <button type="button" class="text-link" disabled={action.pending()} onClick={clearSessionApprovals}>
                  {tr('Clear', '清空')}
                </button>
              </div>
            </Show>
          </div>
        </Show>
      </div>

      <Show when={confirmTrusted()}>
        <Modal title={tr('Enable trusted policy?', '启用高信任权限？')} onClose={() => setConfirmTrusted(false)}>
          <div class="live-stack">
            <p>
              {tr(
                'Trusted mode allows this BOT to run sandboxed workspace shell commands and explicitly bound non-destructive MCP tools without asking each time. Destructive tools, network shell, and unauthorized cross-provider handoffs still require your approval.',
                '高信任模式允许此 BOT 免逐次确认执行沙箱内工作区命令与已启用的非破坏性 MCP 工具；涉及删除类危险工具、联网命令或未预授权的跨供应商交接时仍会强制请求你的审批。',
              )}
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
                {tr('Enable trusted', '确认启用')}
              </Action>
            </div>
          </div>
        </Modal>
      </Show>
    </>
  );
}
