import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { ExecutorPermissionPolicy } from '../../../shared/host';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { canEditBotConfigForHost } from '../../app/remote-privilege-gates';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { createKeyedEffect } from '../../ui/reactivity';
import type { Bot } from './live-types';

type SessionScopeItem = { key: string; label: string };

/**
 * Minimalist composer-bar permission policy pill for quick switching and session
 * approval inspection without opening the right-hand Inspector.
 */
export function PermissionPolicyPill(props: {
  bot: Bot;
  sessionId?: string;
  session?: { id?: string; planMode?: boolean };
  disabled?: boolean;
  planMode?: boolean;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [open, setOpen] = createSignal(false);
  const [pendingPolicy, setPendingPolicy] = createSignal<ExecutorPermissionPolicy | undefined>(undefined);
  const action = createHostAction();
  let wrapRef: HTMLDivElement | undefined;

  createKeyedEffect(
    () => props.bot.id,
    () => {
      setOpen(false);
      setPendingPolicy(undefined);
      action.clearError();
    },
  );

  const effectiveSessionId = () => props.sessionId ?? props.session?.id;
  const effectivePlanMode = () => props.planMode ?? props.session?.planMode === true;
  const currentPolicy = (): ExecutorPermissionPolicy => props.bot.permissionPolicy ?? 'workspace_auto';
  const canEditPolicy = createMemo(() => !props.disabled && canEditBotConfigForHost(remote.activeHost(), props.bot));
  const sessionApprovals = createHostQuery<{ scopes: SessionScopeItem[] }>(
    'attention.sessionApprovals',
    () => (!remote.isRemote() && effectiveSessionId() ? { sessionId: effectiveSessionId() } : undefined),
    true,
  );
  const scopeList = () => sessionApprovals.data()?.scopes ?? [];
  const schedules = createHostQuery<{
    rules?: Array<{ enabled?: boolean; mode?: string; targetId?: string; owner?: { kind?: string; id?: string } }>;
  }>('schedules.list', () => (pendingPolicy() === 'trusted' ? {} : undefined), true);
  const activeScheduleCount = () => {
    const rules = schedules.data()?.rules;
    if (!Array.isArray(rules)) return 0;
    return rules.filter(
      (s) =>
        s.enabled !== false &&
        ((s.mode === 'bot' && s.targetId === props.bot.id) ||
          (s.owner?.kind === 'bot' && s.owner?.id === props.bot.id)),
    ).length;
  };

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
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  });

  const shortLabel = () => {
    switch (currentPolicy()) {
      case 'ask':
        return t('desktop.bots.ask');
      case 'trusted':
        return t('desktop.bots.trusted');
      default:
        return t('desktop.bots.workspace');
    }
  };

  const policyRank = (p: ExecutorPermissionPolicy) => (p === 'trusted' ? 2 : p === 'workspace_auto' ? 1 : 0);

  function commitPolicy(next: ExecutorPermissionPolicy) {
    setOpen(false);
    if (!canEditPolicy() || next === currentPolicy()) return;
    const isElevating = policyRank(next) > policyRank(currentPolicy());
    void action.execute(
      () =>
        invoke('bots.save', {
          id: props.bot.id,
          expectedVersion: props.bot.version,
          ...(remote.isRemote() ? {} : { name: props.bot.name, role: props.bot.role }),
          permissionPolicy: next,
          ...(isElevating ? { confirmedHighRisk: true } : {}),
        }),
      () => refreshHostViews(),
    );
  }

  function handleSelect(next: ExecutorPermissionPolicy) {
    if (!canEditPolicy() || next === currentPolicy()) {
      setOpen(false);
      return;
    }
    const isElevating = policyRank(next) > policyRank(currentPolicy());
    if (remote.isRemote() && (next === 'trusted' || isElevating)) {
      if (!remote.canElevatePrivilege()) {
        setOpen(false);
        remote.notifyPrivilegeElevationUnavailable();
        return;
      }
    }
    if (next === 'trusted' || (remote.isRemote() && isElevating)) {
      setOpen(false);
      setPendingPolicy(next);
      return;
    }
    commitPolicy(next);
  }

  function clearSessionApprovals() {
    const sid = effectiveSessionId();
    if (!sid) return;
    void action.execute(
      () => invoke('attention.clearSessionApprovals', { sessionId: sid }),
      () => {
        sessionApprovals.refresh();
        refreshHostViews();
      },
    );
  }

  const options: Array<{ value: ExecutorPermissionPolicy; label: () => string }> = [
    { value: 'ask', label: () => t('desktop.bots.ask') },
    { value: 'workspace_auto', label: () => t('desktop.bots.workspaceAuto') },
    { value: 'trusted', label: () => t('desktop.bots.trusted') },
  ];

  return (
    <>
      <div ref={wrapRef} class="composer-policy-wrap">
        <button
          type="button"
          class={[
            'model-link composer-policy-pill',
            { 'is-trusted': currentPolicy() === 'trusted', 'is-readonly': !canEditPolicy() },
          ]}
          disabled={!canEditPolicy() || action.pending()}
          aria-expanded={canEditPolicy() && open() ? 'true' : undefined}
          aria-haspopup={canEditPolicy() ? 'menu' : undefined}
          title={t('desktop.bots.permissionPolicy')}
          onClick={() => {
            if (canEditPolicy()) setOpen((v) => !v);
          }}
        >
          <Icon name="shield" size="sm" />
          <span>{shortLabel()}</span>
          <Show when={scopeList().length > 0}>
            <small class="model-effort-pill">+{scopeList().length}</small>
          </Show>
        </button>

        <Show when={canEditPolicy() && open()}>
          <div role="menu" class="action-popover composer-policy-menu">
            <div class="composer-policy-scope-hint muted">{t('desktop.bots.policyMenuScopeHint')}</div>
            <Show when={effectivePlanMode()}>
              <div class="composer-policy-scope-hint muted">{t('desktop.bots.policyMenuPlanModeHint')}</div>
            </Show>
            <For each={options}>
              {(opt) => (
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={currentPolicy() === opt.value ? 'true' : 'false'}
                  class={['nav-link', { 'is-active': currentPolicy() === opt.value }]}
                  onClick={() => handleSelect(opt.value)}
                >
                  <Icon name={currentPolicy() === opt.value ? 'check' : 'shield'} size="sm" />
                  <span>{opt.label()}</span>
                </button>
              )}
            </For>
            <Show when={scopeList().length > 0 && effectiveSessionId()}>
              <div class="composer-policy-divider" />
              <div class="composer-policy-session-row">
                <span class="muted">{t('desktop.bots.sessionGrants', { count: scopeList().length })}</span>
                <button type="button" class="text-link" disabled={action.pending()} onClick={clearSessionApprovals}>
                  {t('common.action.clear')}
                </button>
              </div>
            </Show>
          </div>
        </Show>
      </div>

      <Show when={canEditPolicy() ? pendingPolicy() : undefined}>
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
                  ? t('desktop.bots.trustedModeAllowsThisBot')
                  : t('desktop.execution.workspaceAutoElevationAllowsThisBot')}
              </p>
              <Show when={targetPolicy() === 'trusted' && activeScheduleCount() > 0}>
                <p class="muted">
                  {t('desktop.bots.trustedElevationScheduleImpact', { count: activeScheduleCount() })}
                </p>
              </Show>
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
                    commitPolicy(next);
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
