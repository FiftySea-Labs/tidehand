import { createSignal, For, Show } from 'solid-js';
import type { ExecutorPermissionPolicy, ObjectRef } from '../../../shared/host';
import { createHostAction, createHostQuery, refreshHostViews } from '../../app/host';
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
    | 'FLOW_CHILD_FLOW_NOT_TRUSTED';
  severity: 'blocking' | 'warning';
  executor: ObjectRef;
  executorName: string;
  currentPolicy: ExecutorPermissionPolicy;
  canUpgradeToTrusted: boolean;
  stepId?: string;
  stepTitle?: string;
}

export interface ScheduleReadinessReportView {
  ready: boolean;
  target: ObjectRef;
  targetName: string;
  blockers: ScheduleReadinessBlockerView[];
}

/**
 * Calm inline schedule permission readiness strip with a confirmed Trusted-upgrade action.
 * Renders nothing when the target is ready for unattended scheduled runs or in remote mode.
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

  const readiness = createHostQuery<ScheduleReadinessReportView>(
    'schedules.readiness',
    () => (props.active && props.target && !remote.isRemote() ? { target: props.target } : undefined),
    true,
  );

  const blockers = () => {
    const report = readiness.data();
    if (!report || report.ready || !Array.isArray(report.blockers)) return [];
    // Deduplicate by target executor so each non-trusted BOT/Flow appears once.
    const byExecutor = new Map<string, ScheduleReadinessBlockerView>();
    for (const item of report.blockers) {
      const key = `${item.executor.kind}:${item.executor.id}`;
      const existing = byExecutor.get(key);
      if (!existing || (existing.severity !== 'blocking' && item.severity === 'blocking')) {
        byExecutor.set(key, item);
      }
    }
    return [...byExecutor.values()];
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
      () => upgradeExecutorToTrusted(item.executor),
      () => {
        readiness.refresh();
        refreshHostViews();
        props.onUpgraded?.();
      },
    );
  }

  return (
    <Show when={props.active && !remote.isRemote() && blockers().length > 0}>
      <div class="schedule-readiness-stack" role="status">
        <For each={blockers()}>
          {(item) => (
            <div class="run-quiet-banner is-warning is-actionable">
              <div class="run-quiet-banner-copy">
                <Icon name="shield" />
                <span>{blockerMessage(item)}</span>
              </div>
              <Show when={item.canUpgradeToTrusted}>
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
                <Action onClick={() => setConfirmTarget(undefined)}>{t('desktop.base.cancel')}</Action>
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
