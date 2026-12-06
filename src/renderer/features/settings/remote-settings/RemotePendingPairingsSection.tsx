import { For, Show } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';
import { Action, ChoiceGroup } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { SelectMenu } from '../../../ui/SelectMenu';
import type { AclBotOption, PrincipalAclPolicyView } from '../PrincipalAclDrawer';
import { hasSensitivePairingBotSelected } from './preview-mutations';
import type { PairingRoleDraft, PendingPairingView } from './types';

export function RemotePendingPairingsSection(props: {
  pendingPairings: readonly PendingPairingView[];
  availableBots: readonly AclBotOption[];
  familyPrincipals: readonly PrincipalAclPolicyView[];
  pending: boolean;
  getPairingDraft: (requestId: string) => PairingRoleDraft;
  updatePairingDraft: (requestId: string, patch: Partial<PairingRoleDraft>) => void;
  togglePairingBot: (requestId: string, botId: string) => void;
  onDecidePairing: (requestId: string, approve: boolean) => void;
}) {
  const { t } = usePreferences();

  return (
    <Show when={props.pendingPairings.length > 0}>
      <section class="remote-section" data-setting-target="remote.pairing">
        <div class="remote-section-head">
          <h3>{t('desktop.settingsRemote.pendingPairingConfirmation')}</h3>
        </div>
        <ul class="live-rows">
          <For each={props.pendingPairings}>
            {(req) => {
              const draft = () => props.getPairingDraft(req.requestId);
              const hasSensitiveBotSelected = () => hasSensitivePairingBotSelected(draft(), props.availableBots);
              return (
                <li class="live-row remote-pending-row" data-testid={`pending-pairing-${req.requestId}`}>
                  <div class="remote-pending-main">
                    <div class="remote-device-title">
                      <strong>{req.deviceName}</strong>
                      <span class="status-chip">{req.platform.toUpperCase()}</span>
                      <Show when={req.replacesExisting}>
                        <span class="status-chip warn">{t('desktop.settingsRemote.rePairing')}</span>
                      </Show>
                    </div>
                    <div class="remote-verify-line">
                      <span class="muted">{t('desktop.settingsRemote.verifyCode')}</span>
                      <code class="remote-verify-code">{req.verifyCode}</code>
                    </div>

                    <div class="remote-pending-acl">
                      <ChoiceGroup
                        label={t('desktop.settingsRemote.accessRole')}
                        value={draft().role}
                        items={[
                          { value: 'owner' as const, label: t('desktop.settingsRemote.ownerDefault') },
                          { value: 'family' as const, label: t('desktop.nav.family') },
                          { value: 'viewer' as const, label: t('common.state.readOnly') },
                        ]}
                        onChange={(role) => props.updatePairingDraft(req.requestId, { role })}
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
                              onChange={(next) => props.updatePairingDraft(req.requestId, { targetPrincipalId: next })}
                            />
                            <Show when={draft().targetPrincipalId === '__new__'}>
                              <input
                                type="text"
                                class="setting-input"
                                maxlength={64}
                                placeholder={t('desktop.settingsRemote.memberNameEGMom')}
                                value={draft().newMemberName}
                                onInput={(e) =>
                                  props.updatePairingDraft(req.requestId, { newMemberName: e.currentTarget.value })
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
                                      onChange={() => props.togglePairingBot(req.requestId, bot.id)}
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
                  </div>
                  <div class="live-actions">
                    <Action disabled={props.pending} onClick={() => props.onDecidePairing(req.requestId, false)}>
                      {t('desktop.settingsCapabilities.decline')}
                    </Action>
                    <Action primary disabled={props.pending} onClick={() => props.onDecidePairing(req.requestId, true)}>
                      {t('desktop.settingsRemote.allow')}
                    </Action>
                  </div>
                </li>
              );
            }}
          </For>
        </ul>
      </section>
    </Show>
  );
}
