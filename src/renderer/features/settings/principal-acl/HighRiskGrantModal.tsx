import { createSignal, Show } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Modal } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import type { PendingHighRiskConfirmation } from './acl-drawer-helpers';

/**
 * L3 Confirmation Modal for enabling Tier 1 (bounded high-risk) or Tier 2
 * (isolation-breaking) capabilities on a non-owner principal.
 * Follows AGENTS.md: calm L3 surface, 2px left semantic danger rule, zero nested cards.
 */
export function HighRiskGrantModal(props: { pending: PendingHighRiskConfirmation; onCancel: () => void }) {
  const { t } = usePreferences();
  const [acked, setAcked] = createSignal(false);
  const isTier2 = () => props.pending.tier === 2;
  const canConfirm = () => !isTier2() || acked();

  const titleText = () =>
    props.pending.tier === 2
      ? t('desktop.settingsRemote.highRiskModalTier2Title')
      : t('desktop.settingsRemote.highRiskModalTier1Title');

  const bodyText = () => {
    switch (props.pending.bodyKey) {
      case 'desktop.settingsRemote.highRiskShellSandboxedBody':
        return t('desktop.settingsRemote.highRiskShellSandboxedBody');
      case 'desktop.settingsRemote.highRiskShellUnsandboxedBody':
        return t('desktop.settingsRemote.highRiskShellUnsandboxedBody');
      case 'desktop.settingsRemote.highRiskTrustedBody':
        return t('desktop.settingsRemote.highRiskTrustedBody');
      case 'desktop.settingsRemote.highRiskApprovalBody':
        return t('desktop.settingsRemote.highRiskApprovalBody');
      case 'desktop.settingsRemote.highRiskMcpBody':
        return t('desktop.settingsRemote.highRiskMcpBody');
      case 'desktop.settingsRemote.highRiskOverlayBody':
        return t('desktop.settingsRemote.highRiskOverlayBody');
      case 'desktop.settingsRemote.highRiskHostUpdatesBody':
        return t('desktop.settingsRemote.highRiskHostUpdatesBody');
      case 'desktop.settingsRemote.highRiskSkillsAllBody':
        return t('desktop.settingsRemote.highRiskSkillsAllBody');
      case 'desktop.settingsRemote.highRiskMemoryFullBody':
        return t('desktop.settingsRemote.highRiskMemoryFullBody');
      case 'desktop.settingsRemote.highRiskEntityMgmtBody':
        return t('desktop.settingsRemote.highRiskEntityMgmtBody', {
          scope: props.pending.bodyParams?.scope ?? '',
        });
      default:
        return '';
    }
  };

  return (
    <Modal title={titleText()} class="remote-acl-highrisk-modal" onClose={props.onCancel}>
      <div class="remote-acl-highrisk-body" data-testid="high-risk-grant-modal" data-tier={props.pending.tier}>
        <div class="remote-acl-highrisk-rule">
          <div class="remote-acl-highrisk-lead">
            <Icon name="alertCircle" class="remote-acl-highrisk-icon" />
            <p class="remote-acl-highrisk-copy">{bodyText()}</p>
          </div>
        </div>

        <Show when={isTier2()}>
          <label class="remote-acl-highrisk-ack">
            <input
              type="checkbox"
              checked={acked()}
              onChange={(e) => setAcked(e.currentTarget.checked)}
              data-testid="high-risk-tier2-ack"
            />
            <span>{t('desktop.settingsRemote.highRiskModalTier2Ack')}</span>
          </label>
        </Show>

        <footer class="remote-acl-highrisk-footer">
          <Action onClick={props.onCancel}>{t('desktop.base.cancel')}</Action>
          <Action
            neutral={!isTier2()}
            danger={isTier2()}
            disabled={!canConfirm()}
            onClick={() => props.pending.onConfirm()}
            data-testid="high-risk-confirm-btn"
          >
            {isTier2()
              ? t('desktop.settingsRemote.highRiskModalTier2Confirm')
              : t('desktop.settingsRemote.highRiskModalConfirm')}
          </Action>
        </footer>
      </div>
    </Modal>
  );
}

/**
 * Confirmation modal shown when saving a non-owner principal's ACL grants access
 * to a `privacyIsolated` Project (Fence 7).
 */
export function PrivacyIsolatedShareModal(props: {
  projectName: string;
  pending?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = usePreferences();
  return (
    <Modal
      title={t('desktop.projects.privacyIsolatedShareConfirmTitle')}
      class="remote-acl-highrisk-modal"
      onClose={props.onCancel}
    >
      <div class="remote-acl-highrisk-body" data-testid="privacy-isolated-share-confirm-modal">
        <div class="remote-acl-highrisk-rule">
          <div class="remote-acl-highrisk-lead">
            <Icon name="alertCircle" class="remote-acl-highrisk-icon" />
            <p class="remote-acl-highrisk-copy">
              {t('desktop.projects.privacyIsolatedShareConfirmDesc', { name: props.projectName })}
            </p>
          </div>
        </div>
        <footer class="remote-acl-highrisk-footer">
          <Action onClick={props.onCancel}>{t('common.action.cancel')}</Action>
          <Action
            neutral
            disabled={props.pending}
            onClick={() => props.onConfirm()}
            data-testid="privacy-isolated-share-confirm-btn"
          >
            {t('desktop.projects.privacyIsolatedShareConfirmAction')}
          </Action>
        </footer>
      </div>
    </Modal>
  );
}
