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
  const { t, tr } = usePreferences();
  const remote = useRemoteContext();
  const [confirmTrusted, setConfirmTrusted] = createSignal(false);

  const policyRank = (p: ExecutorPermissionPolicy) => (p === 'trusted' ? 2 : p === 'workspace_auto' ? 1 : 0);

  function selectPolicy(next: ExecutorPermissionPolicy) {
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

  return (
    <>
      <section class="detail-section">
        <h3>{tr('Permission policy', '权限策略')}</h3>
        <ChoiceGroup<ExecutorPermissionPolicy>
          label={tr('Permission policy', '权限策略')}
          value={props.policy}
          items={[
            { value: 'ask', label: tr('Ask', '谨慎询问') },
            { value: 'workspace_auto', label: tr('Workspace', '工作区自动') },
            { value: 'trusted', label: tr('Trusted', '高信任') },
          ]}
          onChange={selectPolicy}
        />
      </section>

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
