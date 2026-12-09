import { For, Show } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';
import { Action, ChoiceGroup, Modal } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { SelectMenu } from '../../../ui/SelectMenu';
import type { AclBotOption, PrincipalAclPolicyView } from '../PrincipalAclDrawer';
import { hasSensitivePairingBotSelected } from './preview-mutations';
import { formatCountdown, type ActiveQrModal, type PairingRoleDraft, type PendingPairingView } from './types';

export function RemoteQrPairingModal(props: {
  modal: ActiveQrModal;
  pendingPairing: PendingPairingView | undefined;
  remainingQrMs: number;
  copiedLink: boolean;
  copiedShortCode: boolean;
  pending: boolean;
  availableBots: AclBotOption[];
  familyPrincipals: PrincipalAclPolicyView[];
  getPairingDraft: (requestId: string) => PairingRoleDraft;
  updatePairingDraft: (requestId: string, patch: Partial<PairingRoleDraft>) => void;
  togglePairingBot: (requestId: string, botId: string) => void;
  onRefreshQr: () => Promise<void>;
  onCopyLink: () => Promise<void>;
  onCopyShortCode: () => Promise<void>;
  onDecidePairing: (requestId: string, approve: boolean) => Promise<void>;
  onClose: (skipCancel?: boolean) => Promise<void>;
}) {
  const { t } = usePreferences();

  return (
    <Modal
      title={
        props.pendingPairing ? t('desktop.settingsRemote.confirmPairing') : t('desktop.settingsRemote.connectNewPhone2')
      }
      class="remote-qr-modal"
      onClose={() => void props.onClose()}
    >
      <Show
        when={props.pendingPairing}
        fallback={
          <div class="remote-qr-body">
            <div class="remote-qr-frame" aria-label={t('desktop.settingsRemote.pairingQrCode')}>
              <div class="remote-qr-svg" innerHTML={props.modal.qrSvg} />
            </div>

            <Show when={props.modal.shortCode}>
              {(code) => (
                <div class="remote-short-code-panel" data-testid="remote-short-code-panel">
                  <div class="remote-short-code-row">
                    <span class="muted remote-short-code-label">{t('desktop.settingsRemote.pairingShortCode')}</span>
                    <code class="remote-short-code-value" data-testid="remote-short-code-value">
                      {code()}
                    </code>
                    <Action icon="copy" onClick={() => void props.onCopyShortCode()}>
                      {props.copiedShortCode ? t('common.action.copied') : t('desktop.settingsRemote.copyShortCode')}
                    </Action>
                  </div>
                  <Show when={props.modal.shortCodeScope === 'lan_only'}>
                    <p class="muted remote-short-code-scope">
                      {t('desktop.settingsRemote.shortCodeLanOnlyHint', {
                        endpoint: props.modal.shortCodeEndpointHint ?? '',
                      })}
                    </p>
                  </Show>
                  <Show when={props.modal.shortCodeScope === 'custom' && props.modal.shortCodeEndpointHint}>
                    <p class="muted remote-short-code-scope">
                      {t('desktop.settingsRemote.shortCodeCustomRelayHint', {
                        endpoint: props.modal.shortCodeEndpointHint ?? '',
                      })}
                    </p>
                  </Show>
                </div>
              )}
            </Show>

            <div class="remote-qr-meta">
              <span class="muted">
                {props.remainingQrMs > 0
                  ? t('desktop.settingsRemote.expiresIn', { p0: formatCountdown(props.remainingQrMs) })
                  : t('desktop.settingsRemote.qrCodeExpired')}
              </span>
              <div class="live-actions">
                <Action icon="refresh" disabled={props.pending} onClick={() => void props.onRefreshQr()}>
                  {t('common.action.refresh')}
                </Action>
                <Action icon="copy" onClick={() => void props.onCopyLink()}>
                  {props.copiedLink ? t('common.action.copied') : t('desktop.settingsRemote.copyLink')}
                </Action>
              </div>
            </div>
          </div>
        }
      >
        {(req) => {
          const draft = () => props.getPairingDraft(req().requestId);
          const hasSensitiveBotSelected = () => hasSensitivePairingBotSelected(draft(), props.availableBots);
          return (
            <div class="remote-qr-confirm" data-testid={`qr-inline-confirm-${req().requestId}`}>
              <div class="remote-device-title">
                <strong>{req().deviceName}</strong>
                <span class="status-chip">{req().platform.toUpperCase()}</span>
                <Show when={req().sourceMethod === 'short_code'}>
                  <span class="status-chip info">{t('desktop.settingsRemote.shortCodeRequestBadge')}</span>
                </Show>
                <Show when={req().replacesExisting}>
                  <span class="status-chip warn">{t('desktop.settingsRemote.rePairing')}</span>
                </Show>
              </div>

              <div class="remote-verify-line">
                <span class="muted">{t('desktop.settingsRemote.verifyCode')}</span>
                <code class="remote-verify-code">{req().verifyCode}</code>
              </div>
              <Show when={req().sourceMethod === 'short_code'}>
                <p class="muted remote-short-code-verify-hint">
                  {t('desktop.settingsRemote.shortCodeVerifyMatchHint')}
                </p>
              </Show>

              <div class="remote-pending-acl">
                <ChoiceGroup
                  label={t('desktop.settingsRemote.accessRole')}
                  value={draft().role}
                  items={[
                    { value: 'owner' as const, label: t('desktop.settingsRemote.ownerDefault') },
                    { value: 'family' as const, label: t('desktop.nav.family') },
                    { value: 'viewer' as const, label: t('common.state.readOnly') },
                  ]}
                  onChange={(role) => props.updatePairingDraft(req().requestId, { role })}
                />

                <Show when={draft().role !== 'owner'}>
                  <div class="remote-pending-acl-form">
                    <div class="remote-pending-acl-row">
                      <SelectMenu
                        variant="compact"
                        class="setting-select"
                        ariaLabel={t('desktop.settingsRemote.member')}
                        value={draft().targetPrincipalId}
                        options={[
                          { value: '__new__', label: t('desktop.settingsRemote.createNewMember') },
                          ...props.familyPrincipals.map((p) => ({ value: p.id, label: p.displayName })),
                        ]}
                        onChange={(next) => props.updatePairingDraft(req().requestId, { targetPrincipalId: next })}
                      />
                      <Show when={draft().targetPrincipalId === '__new__'}>
                        <input
                          type="text"
                          class="setting-input"
                          maxlength={64}
                          placeholder={t('desktop.settingsRemote.memberNameEGMom')}
                          value={draft().newMemberName}
                          onInput={(e) =>
                            props.updatePairingDraft(req().requestId, { newMemberName: e.currentTarget.value })
                          }
                        />
                      </Show>
                    </div>

                    <Show when={draft().targetPrincipalId === '__new__' && props.availableBots.length > 0}>
                      <div class="remote-pending-bot-checks">
                        <span class="muted">{t('desktop.settingsRemote.shareBots')}</span>
                        <For each={props.availableBots}>
                          {(bot) => (
                            <label class="remote-bot-check">
                              <input
                                type="checkbox"
                                checked={draft().grantedBotIds.includes(bot.id)}
                                onChange={() => props.togglePairingBot(req().requestId, bot.id)}
                              />
                              <span>{bot.name}</span>
                            </label>
                          )}
                        </For>
                      </div>
                    </Show>

                    <Show when={hasSensitiveBotSelected()}>
                      <p class="remote-acl-warn">
                        <Icon name="shield" />
                        <span>{t('desktop.settingsRemote.selectedBotBindsALocal')}</span>
                      </p>
                    </Show>
                  </div>
                </Show>
              </div>

              <div class="remote-qr-confirm-actions">
                <Action
                  disabled={props.pending}
                  onClick={async () => {
                    await props.onDecidePairing(req().requestId, false);
                    await props.onClose(true);
                  }}
                >
                  {t('desktop.settingsCapabilities.decline')}
                </Action>
                <Action
                  primary
                  disabled={props.pending}
                  onClick={async () => {
                    await props.onDecidePairing(req().requestId, true);
                    await props.onClose(true);
                  }}
                >
                  {t('desktop.settingsRemote.allow2')}
                </Action>
              </div>
            </div>
          );
        }}
      </Show>
    </Modal>
  );
}
