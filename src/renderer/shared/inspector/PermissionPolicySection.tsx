import { createSignal, Show } from 'solid-js';
import type { ExecutorPermissionPolicy } from '../../../shared/host';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Modal } from '../../ui/components';

/**
 * Three-tier F10 permission policy control shared by BOT and Flow inspectors.
 * Enabling `trusted` always prompts an explicit confirmation dialog while keeping
 * destructive tools and cross-model data handoffs gated by F10.
 */
export function PermissionPolicySection(props: {
  executorKind: 'bot' | 'flow';
  policy: ExecutorPermissionPolicy;
  archived?: boolean;
  onChange: (next: ExecutorPermissionPolicy) => void;
}) {
  const { t, i18nT } = usePreferences();
  const remote = useRemoteContext();
  const [confirmTrusted, setConfirmTrusted] = createSignal(false);

  const policyRank = (p: ExecutorPermissionPolicy) => (p === 'trusted' ? 2 : p === 'workspace_auto' ? 1 : 0);

  function selectPolicy(next: ExecutorPermissionPolicy) {
    if (props.archived || next === props.policy) return;
    if (remote.isRemote() && (next === 'trusted' || policyRank(next) > policyRank(props.policy))) {
      remote.notifyRemoteReadOnly(
        i18nT('desktop.execution.elevatingPermissionPolicyCanOnly'),
      );
      return;
    }
    if (next === 'trusted') {
      setConfirmTrusted(true);
      return;
    }
    props.onChange(next);
  }

  return (
    <>
      <section class="detail-section">
        <h3>{i18nT('desktop.bots.permissionPolicy')}</h3>
        <ChoiceGroup<ExecutorPermissionPolicy>
          label={i18nT('desktop.bots.permissionPolicy')}
          value={props.policy}
          items={[
            { value: 'ask', label: i18nT('desktop.bots.ask') },
            { value: 'workspace_auto', label: i18nT('desktop.bots.workspace') },
            { value: 'trusted', label: i18nT('desktop.bots.trusted') },
          ]}
          onChange={selectPolicy}
        />
      </section>

      <Show when={confirmTrusted()}>
        <Modal title={i18nT('desktop.bots.enableTrustedPolicy')} onClose={() => setConfirmTrusted(false)}>
          <div class="live-stack">
            <p>
              {props.executorKind === 'flow'
                ? i18nT('desktop.execution.trustedModeAllowsThisFlow')
                : i18nT('desktop.execution.trustedModeAllowsThisBot')}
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
                {i18nT('desktop.bots.enableTrusted')}
              </Action>
            </div>
          </div>
        </Modal>
      </Show>
    </>
  );
}
