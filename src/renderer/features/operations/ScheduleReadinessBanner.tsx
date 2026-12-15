import { createSignal, For, Show } from 'solid-js';
import type { ExecutorPermissionPolicy, ObjectRef } from '../../../shared/host';
import { createHostAction, createHostQuery, refreshHostViews } from '../../app/host';
import { go } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice } from '../../ui/live';
import { upgradeExecutorToTrusted } from './upgrade-executor-trusted';
import '../../shared/execution/run-detail/run-detail.css';

export interface ScheduleReadinessBlockerView {
  code:
    | 'EXECUTOR_ASK_POLICY'
    | 'BOT_NOT_TRUSTED_FOR_SCHEDULE'
    | 'FLOW_NOT_TRUSTED_FOR_SCHEDULE'
    | 'FLOW_UNPINNED_DELEGATION_STEP'
    | 'FLOW_CHILD_BOT_NOT_TRUSTED'
    | 'FLOW_CHILD_FLOW_NOT_TRUSTED'
    | 'FLOW_APPROVAL_STEP_BLOCKED'
    | 'FLOW_MCP_GRANT_MISSING'
    | 'FLOW_MCP_SERVER_UNHEALTHY'
    | 'FLOW_MCP_DRIFT_DETECTED'
    | 'FLOW_MCP_IRREVERSIBLE_TOOL'
    | 'WORKSPACE_SKILLS_UNTRUSTED'
    | 'FLOW_NESTING_DEPTH_EXCEEDED'
    | 'FLOW_CHILD_PRIVILEGE_DRIFT';
  severity: 'blocking' | 'warning';
  executor: ObjectRef;
  executorName: string;
  currentPolicy: ExecutorPermissionPolicy;
  canUpgradeToTrusted: boolean;
  stepId?: string;
  stepTitle?: string;
  toolName?: string;
  serverId?: string;
  serverName?: string;
}

export interface ScheduleReadinessReportView {
  ready: boolean;
  target: ObjectRef;
  targetName: string;
  blockers: ScheduleReadinessBlockerView[];
}

/**
 * Calm inline schedule permission readiness strip with a confirmed Trusted-upgrade action.
 * Renders nothing when the target is ready for unattended scheduled runs or when a remote
 * client lacks host management permission.
 */
export function ScheduleReadinessBanner(props: {
  target: ObjectRef | undefined;
  active: boolean;
  onUpgraded?: () => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const action = createHostAction();
  const [confirmTarget, setConfirmTarget] = createSignal<ScheduleReadinessBlockerView>();

  const canInspectReadiness = () => !remote.isRemote() || remote.canManage();

  const readiness = createHostQuery<ScheduleReadinessReportView>(
    'schedules.readiness',
    () => (props.active && props.target && canInspectReadiness() ? { target: props.target } : undefined),
    true,
  );

  const blockers = () => {
    const report = readiness.data();
    if (!report || report.ready || !Array.isArray(report.blockers)) return [];
    // Deduplicate upgradeable policy blockers per executor while keeping distinct non-upgradeable blockers visible.
    const byKey = new Map<string, ScheduleReadinessBlockerView>();
    for (const item of report.blockers) {
      const key = item.canUpgradeToTrusted
        ? `${item.executor.kind}:${item.executor.id}`
        : `${item.executor.kind}:${item.executor.id}:${item.code}:${item.stepId ?? ''}:${item.toolName ?? ''}`;
      const existing = byKey.get(key);
      if (!existing || (existing.severity !== 'blocking' && item.severity === 'blocking')) {
        byKey.set(key, item);
      }
    }
    return [...byKey.values()];
  };

  function policyLabel(policy: ExecutorPermissionPolicy): string {
    if (policy === 'ask') return t('desktop.operations.policyLabelAsk');
    if (policy === 'trusted') return t('desktop.operations.policyLabelTrusted');
    return t('desktop.operations.policyLabelWorkspaceAuto');
  }

  function blockerMessage(item: ScheduleReadinessBlockerView): string {
    const policy = policyLabel(item.currentPolicy);
    switch (item.code) {
      case 'FLOW_UNPINNED_DELEGATION_STEP':
        return t('desktop.operations.scheduleReadinessUnpinnedStep', {
          name: item.executorName,
          step: item.stepTitle ?? item.stepId ?? '',
        });
      case 'FLOW_CHILD_BOT_NOT_TRUSTED':
        return t('desktop.operations.scheduleReadinessChildBot', { name: item.executorName, policy });
      case 'FLOW_CHILD_FLOW_NOT_TRUSTED':
        return t('desktop.operations.scheduleReadinessChildFlow', { name: item.executorName, policy });
      case 'FLOW_APPROVAL_STEP_BLOCKED':
        return t('desktop.operations.scheduleReadinessApprovalStep', {
          name: item.executorName,
          step: item.stepTitle ?? item.stepId ?? '',
        });
      case 'FLOW_MCP_GRANT_MISSING':
        return t('desktop.operations.scheduleReadinessMcpGrantMissing', {
          name: item.executorName,
          tool: item.toolName ?? '',
        });
      case 'FLOW_MCP_SERVER_UNHEALTHY':
        return t('desktop.operations.scheduleReadinessMcpUnhealthy', {
          name: item.executorName,
          server: item.serverName ?? item.toolName ?? '',
        });
      case 'FLOW_MCP_DRIFT_DETECTED':
        return t('desktop.operations.scheduleReadinessMcpDrift', {
          name: item.executorName,
          tool: item.toolName ?? '',
        });
      case 'FLOW_MCP_IRREVERSIBLE_TOOL':
        return t('desktop.operations.scheduleReadinessMcpIrreversible', {
          name: item.executorName,
          tool: item.toolName ?? '',
        });
      case 'WORKSPACE_SKILLS_UNTRUSTED':
        return t('desktop.operations.scheduleReadinessWorkspaceSkillsUntrusted', {
          name: item.executorName,
        });
      case 'FLOW_CHILD_PRIVILEGE_DRIFT':
        return t('desktop.operations.scheduleReadinessChildPrivilegeDrift', {
          name: item.executorName,
          step: item.stepTitle ?? item.stepId ?? '',
        });
      case 'FLOW_NESTING_DEPTH_EXCEEDED':
        return t('desktop.operations.scheduleReadinessNestingDepthExceeded', {
          name: item.executorName,
        });
      case 'EXECUTOR_ASK_POLICY':
        return t('desktop.operations.scheduleReadinessBlocking', { name: item.executorName, policy });
      default:
        return t('desktop.operations.scheduleReadinessWarning', { name: item.executorName, policy });
    }
  }

  function handleConfirmUpgrade() {
    const item = confirmTarget();
    if (!item || action.pending()) return;
    setConfirmTarget(undefined);
    void action.execute(
      () => upgradeExecutorToTrusted(item.executor, { isRemote: remote.isRemote() }),
      () => {
        readiness.refresh();
        refreshHostViews();
        props.onUpgraded?.();
      },
    );
  }

  return (
    <Show when={props.active && canInspectReadiness() && blockers().length > 0}>
      <div class="schedule-readiness-stack" role="status">
        <For each={blockers()}>
          {(item) => (
            <div class="run-quiet-banner is-warning is-actionable">
              <div class="run-quiet-banner-copy">
                <Icon name="shield" />
                <span>{blockerMessage(item)}</span>
              </div>
              <Show when={item.canUpgradeToTrusted && (!remote.isRemote() || remote.canElevatePrivilege())}>
                <button
                  type="button"
                  class="run-diag-pill-link"
                  disabled={action.pending()}
                  onClick={() => setConfirmTarget(item)}
                >
                  <Icon name="shield" />
                  <span>{t('desktop.operations.switchExecutorToTrusted', { name: item.executorName })}</span>
                </button>
              </Show>
              <Show when={item.code === 'WORKSPACE_SKILLS_UNTRUSTED'}>
                <button
                  type="button"
                  class="run-diag-pill-link"
                  onClick={() =>
                    go(
                      item.executor.kind === 'bot'
                        ? `/bots/${item.executor.id}?inspector=capabilities`
                        : `/flows/${item.executor.id}?inspector=capabilities`,
                    )
                  }
                >
                  <Icon name="shield" />
                  <span>{t('desktop.operations.openWorkspaceSkillTrust')}</span>
                </button>
              </Show>
            </div>
          )}
        </For>
        <ErrorNotice error={action.error()} />
      </div>
      <Show when={confirmTarget()}>
        {(target) => (
          <Modal
            title={t('desktop.operations.scheduleReadinessUpgradeConfirmTitle', { name: target().executorName })}
            onClose={() => setConfirmTarget(undefined)}
          >
            <div class="live-stack">
              <p>
                {target().executor.kind === 'flow'
                  ? t('attention.ui.switchFlowTrustedConfirmBody', { name: target().executorName })
                  : t('attention.ui.switchTrustedConfirmBody')}
              </p>
              <div class="dialog-footer-actions">
                <Action autoFocus onClick={() => setConfirmTarget(undefined)}>
                  {t('desktop.base.cancel')}
                </Action>
                <Action danger disabled={action.pending()} onClick={handleConfirmUpgrade}>
                  {t('desktop.operations.scheduleReadinessUpgradeConfirmAction')}
                </Action>
              </div>
            </div>
          </Modal>
        )}
      </Show>
    </Show>
  );
}
