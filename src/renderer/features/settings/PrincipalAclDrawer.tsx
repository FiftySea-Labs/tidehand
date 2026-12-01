import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type {
  ApprovalAuthority,
  BotGrantMode,
  GroupGrantMode,
  PrincipalRolePreset,
  FlowGrantMode,
} from '@tidehand/remote-protocol';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { SwitchField } from '../../ui/live';

export interface PrincipalAclPolicyView {
  id: string;
  version: number;
  displayName: string;
  preset: PrincipalRolePreset;
  bots: {
    defaultMode: BotGrantMode;
    grants: Record<string, BotGrantMode>;
    canCreateDedicatedBot: boolean;
    maxDedicatedBots?: number;
  };
  groups?: {
    defaultMode: GroupGrantMode;
    grants: Record<string, GroupGrantMode>;
  };
  flows: {
    defaultMode: FlowGrantMode;
    grants: Record<string, FlowGrantMode>;
    canToggleSchedules: boolean;
  };
  capabilities: {
    approvalAuthority: ApprovalAuthority;
    workspaceBrowseAndDiff: boolean;
    workspaceApplyUndo: boolean;
    artifactDownload: boolean;
    attachmentUpload: boolean;
    canSelectBotModel: boolean;
    memoryAccess: 'full' | 'dedicated_only' | 'none';
    allowHostMcpAndCua: boolean;
  };
  notifications: {
    receiveOwnRunResults: boolean;
    receiveAuthorizedFlowResults: boolean;
    receiveApprovals: boolean;
  };
  quota?: {
    dailyTokenLimit?: number;
    monthlyUsdSoftCap?: number;
    monthlyUsdHardCap?: number;
  };
  createdAt: number;
  updatedAt: number;
}

export interface AclBotOption {
  id: string;
  name: string;
  workspacePath?: string;
  permissionPolicy?: 'ask' | 'workspace_auto' | 'trusted';
}

export interface AclGroupChatOption {
  id: string;
  name: string;
  memberBotIds: string[];
}

export interface AclFlowOption {
  id: string;
  name: string;
}

export interface PrincipalSavePayload {
  id?: string;
  expectedVersion?: number;
  displayName: string;
  preset: PrincipalRolePreset;
  bots: {
    grants: Record<string, BotGrantMode>;
  };
  groups?: {
    grants: Record<string, GroupGrantMode>;
  };
  flows: {
    grants: Record<string, FlowGrantMode>;
    canToggleSchedules: boolean;
  };
  capabilities: PrincipalAclPolicyView['capabilities'];
  notifications: PrincipalAclPolicyView['notifications'];
  quota: PrincipalAclPolicyView['quota'] | null;
}

const NEW_MEMBER_SENTINEL = '__new__';

function isSensitiveSharedBot(bot: AclBotOption): boolean {
  return Boolean(bot.workspacePath) || bot.permissionPolicy === 'trusted' || bot.permissionPolicy === 'workspace_auto';
}

function defaultCapabilitiesForPreset(preset: PrincipalRolePreset): PrincipalAclPolicyView['capabilities'] {
  if (preset === 'viewer') {
    return {
      approvalAuthority: 'none',
      workspaceBrowseAndDiff: false,
      workspaceApplyUndo: false,
      artifactDownload: true,
      attachmentUpload: false,
      canSelectBotModel: false,
      memoryAccess: 'none',
      allowHostMcpAndCua: false,
    };
  }
  return {
    approvalAuthority: 'delegate_to_owner',
    workspaceBrowseAndDiff: false,
    workspaceApplyUndo: false,
    artifactDownload: true,
    attachmentUpload: true,
    canSelectBotModel: false,
    memoryAccess: 'dedicated_only',
    allowHostMcpAndCua: false,
  };
}

/**
 * Minimalist Host ACL configuration dialog for a paired remote device (M18 §5.1).
 * Follows AGENTS.md: no nested boxes/cards, 1px hairline rules, semantic tokens only.
 */
export function PrincipalAclDrawer(props: {
  deviceId: string;
  deviceName: string;
  currentPrincipalId: string;
  principals: PrincipalAclPolicyView[];
  bots: AclBotOption[];
  groupChats?: AclGroupChatOption[];
  flows: AclFlowOption[];
  pending?: boolean;
  onClose: () => void;
  onSave: (params: { assignPrincipalId?: string; savePrincipal?: PrincipalSavePayload }) => Promise<void>;
}) {
  const { t, i18nT } = usePreferences();

  const [selectedPrincipalId, setSelectedPrincipalId] = createSignal(props.currentPrincipalId || 'owner');
  const [displayName, setDisplayName] = createSignal('');
  const [preset, setPreset] = createSignal<PrincipalRolePreset>('family');
  const [botGrants, setBotGrants] = createSignal<Record<string, BotGrantMode>>({});
  const [groupGrants, setGroupGrants] = createSignal<Record<string, GroupGrantMode>>({});
  const [flowGrants, setFlowGrants] = createSignal<Record<string, FlowGrantMode>>({});
  const [canToggleSchedules, setCanToggleSchedules] = createSignal(false);
  const [capabilities, setCapabilities] = createSignal<PrincipalAclPolicyView['capabilities']>(
    defaultCapabilitiesForPreset('family'),
  );
  const [receiveAuthorizedFlowResults, setReceiveAuthorizedFlowResults] = createSignal(false);
  const [dailyTokenDraft, setDailyTokenDraft] = createSignal('');
  const [monthlyUsdDraft, setMonthlyUsdDraft] = createSignal('');

  const selectedPolicy = createMemo(() => props.principals.find((p) => p.id === selectedPrincipalId()));

  const isOwnerSelected = () => selectedPrincipalId() === 'owner';
  const isNewMember = () => selectedPrincipalId() === NEW_MEMBER_SENTINEL;

  createEffect(
    () => selectedPrincipalId(),
    (pid) => {
      if (pid === 'owner') return;
      if (pid === NEW_MEMBER_SENTINEL) {
        setDisplayName('');
        setPreset('family');
        setBotGrants({});
        setGroupGrants({});
        setFlowGrants({});
        setCanToggleSchedules(false);
        setCapabilities(defaultCapabilitiesForPreset('family'));
        setReceiveAuthorizedFlowResults(false);
        setDailyTokenDraft('');
        setMonthlyUsdDraft('');
        return;
      }
      const existing = props.principals.find((p) => p.id === pid);
      if (!existing) return;
      setDisplayName(existing.displayName);
      setPreset(existing.preset);
      setBotGrants({ ...existing.bots.grants });
      setGroupGrants({ ...(existing.groups?.grants ?? {}) });
      setFlowGrants({ ...existing.flows.grants });
      setCanToggleSchedules(existing.flows.canToggleSchedules);
      setCapabilities({ ...existing.capabilities });
      setReceiveAuthorizedFlowResults(existing.notifications.receiveAuthorizedFlowResults);
      setDailyTokenDraft(existing.quota?.dailyTokenLimit ? String(existing.quota.dailyTokenLimit) : '');
      setMonthlyUsdDraft(existing.quota?.monthlyUsdHardCap ? String(existing.quota.monthlyUsdHardCap) : '');
    },
  );

  function applyPreset(nextPreset: PrincipalRolePreset) {
    setPreset(nextPreset);
    if (nextPreset === 'viewer' || nextPreset === 'family') {
      setCapabilities(defaultCapabilitiesForPreset(nextPreset));
      if (nextPreset === 'viewer') {
        setCanToggleSchedules(false);
        setBotGrants((prev) => {
          const next: Record<string, BotGrantMode> = {};
          for (const [id, mode] of Object.entries(prev)) {
            if (mode !== 'none') next[id] = 'read_only';
          }
          return next;
        });
        setFlowGrants((prev) => {
          const next: Record<string, FlowGrantMode> = {};
          for (const [id, mode] of Object.entries(prev)) {
            if (mode !== 'none') next[id] = 'view_results';
          }
          return next;
        });
      }
    }
  }

  function setBotMode(botId: string, mode: BotGrantMode) {
    setBotGrants((prev) => {
      const next = { ...prev };
      if (mode === 'none') delete next[botId];
      else next[botId] = mode;
      return next;
    });
  }

  function setGroupMode(groupChatId: string, mode: GroupGrantMode) {
    setGroupGrants((prev) => {
      const next = { ...prev };
      if (mode === 'none') delete next[groupChatId];
      else next[groupChatId] = mode;
      return next;
    });
    // Automatically ensure member BOTs receive at least matching read/chat grant so the shared group works seamlessly.
    if (mode !== 'none') {
      const gc = (props.groupChats ?? []).find((g) => g.id === groupChatId);
      if (gc) {
        const minBotMode: BotGrantMode = mode === 'read_only' ? 'read_only' : 'chat_isolated';
        setBotGrants((prev) => {
          const next = { ...prev };
          for (const botId of gc.memberBotIds) {
            if (!next[botId] || next[botId] === 'none') {
              next[botId] = minBotMode;
            }
          }
          return next;
        });
      }
    }
  }

  function setFlowMode(flowId: string, mode: FlowGrantMode) {
    setFlowGrants((prev) => {
      const next = { ...prev };
      if (mode === 'none') delete next[flowId];
      else next[flowId] = mode;
      return next;
    });
  }

  const canSubmit = () => {
    if (props.pending) return false;
    if (isOwnerSelected()) return true;
    return displayName().trim().length > 0;
  };

  async function handleSave() {
    if (!canSubmit()) return;
    if (isOwnerSelected()) {
      await props.onSave({ assignPrincipalId: 'owner' });
      props.onClose();
      return;
    }

    const dailyTokens = Number.parseInt(dailyTokenDraft().trim(), 10);
    const monthlyUsd = Number.parseFloat(monthlyUsdDraft().trim());
    const quota: PrincipalAclPolicyView['quota'] = {};
    if (Number.isFinite(dailyTokens) && dailyTokens > 0) quota.dailyTokenLimit = dailyTokens;
    if (Number.isFinite(monthlyUsd) && monthlyUsd > 0) quota.monthlyUsdHardCap = monthlyUsd;

    const existing = selectedPolicy();
    await props.onSave({
      ...(existing && existing.id !== props.currentPrincipalId ? { assignPrincipalId: existing.id } : {}),
      savePrincipal: {
        ...(existing ? { id: existing.id, expectedVersion: existing.version } : {}),
        displayName: displayName().trim(),
        preset: preset(),
        bots: { grants: botGrants() },
        groups: { grants: groupGrants() },
        flows: {
          grants: flowGrants(),
          canToggleSchedules: canToggleSchedules(),
        },
        capabilities: capabilities(),
        notifications: {
          receiveOwnRunResults: true,
          receiveAuthorizedFlowResults: receiveAuthorizedFlowResults(),
          receiveApprovals: capabilities().approvalAuthority === 'low_risk_self_only',
        },
        quota: Object.keys(quota).length > 0 ? quota : null,
      },
    });
    props.onClose();
  }

  return (
    <Modal
      title={i18nT('desktop.settingsRemote.permissions', { deviceName: props.deviceName })}
      class="remote-acl-modal"
      onClose={props.onClose}
    >
      <div class="remote-acl-layout" data-testid="principal-acl-drawer">
        <div class="remote-acl-body">
          {/* Assignment target */}
          <div class="remote-acl-section">
            <div class="setting-row">
              <div class="setting-label">
                <span>{i18nT('desktop.settingsRemote.assignedMember')}</span>
                <small class="muted">
                  {i18nT('desktop.settingsRemote.devicesUnderTheSameMember')}
                </small>
              </div>
              <select
                class="setting-select"
                aria-label={i18nT('desktop.settingsRemote.assignedMember')}
                value={selectedPrincipalId()}
                onChange={(e) => setSelectedPrincipalId(e.currentTarget.value)}
              >
                <For each={props.principals}>
                  {(p) => (
                    <option value={p.id}>
                      {p.id === 'owner'
                        ? i18nT('desktop.settingsRemote.fullHostAccess', { displayName: p.displayName })
                        : `${p.displayName} (${p.preset})`}
                    </option>
                  )}
                </For>
                <option value={NEW_MEMBER_SENTINEL}>{i18nT('desktop.settingsRemote.newMember')}</option>
              </select>
            </div>

            <Show when={isOwnerSelected()}>
              <p class="muted remote-acl-note">
                {i18nT('desktop.settingsRemote.ownerDevicesHaveFullAccess')}
              </p>
            </Show>
          </div>

          <Show when={!isOwnerSelected()}>
            {/* Member identity & role preset */}
            <div class="remote-acl-section">
              <div class="setting-row">
                <div class="setting-label">
                  <span>{i18nT('desktop.settingsRemote.memberName')}</span>
                </div>
                <input
                  type="text"
                  class="setting-input"
                  maxlength={64}
                  placeholder={i18nT('desktop.settingsRemote.eGMomPartner')}
                  value={displayName()}
                  aria-label={i18nT('desktop.settingsRemote.memberName')}
                  onInput={(e) => setDisplayName(e.currentTarget.value)}
                />
              </div>

              <div class="setting-row">
                <div class="setting-label">
                  <span>{i18nT('desktop.settingsRemote.rolePreset')}</span>
                </div>
                <ChoiceGroup
                  label={i18nT('desktop.settingsRemote.rolePreset')}
                  value={preset()}
                  items={[
                    { value: 'family' as PrincipalRolePreset, label: i18nT('desktop.nav.family') },
                    { value: 'viewer' as PrincipalRolePreset, label: i18nT('common.state.readOnly') },
                    { value: 'custom' as PrincipalRolePreset, label: i18nT('desktop.settingsGeneral.custom') },
                  ]}
                  onChange={(next) => applyPreset(next)}
                />
              </div>
            </div>

            {/* Authorized BOTs */}
            <div class="remote-acl-section">
              <div class="remote-acl-section-head">
                <h4>{i18nT('desktop.settingsRemote.allowedBots')}</h4>
                <small class="muted">
                  {i18nT('desktop.settingsRemote.defaultDenyNewlyCreatedBots')}
                </small>
              </div>
              <Show
                when={props.bots.length > 0}
                fallback={
                  <p class="muted remote-acl-note">{i18nT('desktop.settingsRemote.noActiveBotsOnThis')}</p>
                }
              >
                <ul class="remote-acl-list">
                  <For each={props.bots}>
                    {(bot) => {
                      const mode = () => botGrants()[bot.id] ?? 'none';
                      const sensitive = () => mode() !== 'none' && isSensitiveSharedBot(bot);
                      return (
                        <li class="remote-acl-item">
                          <div class="remote-acl-item-top">
                            <span class="remote-acl-item-name">{bot.name}</span>
                            <select
                              class="setting-select remote-acl-mode-select"
                              aria-label={bot.name}
                              value={mode()}
                              onChange={(e) => setBotMode(bot.id, e.currentTarget.value as BotGrantMode)}
                            >
                              <option value="none">{i18nT('desktop.settingsRemote.noAccess')}</option>
                              <option value="read_only">{i18nT('desktop.settingsRemote.readOnly')}</option>
                              <option value="chat_isolated">
                                {i18nT('desktop.settingsRemote.chatPrivateSessions')}
                              </option>
                              <option value="chat_shared">{i18nT('desktop.settingsRemote.chatSharedSessions')}</option>
                              <option value="dedicated">{i18nT('desktop.settingsRemote.dedicatedBot')}</option>
                            </select>
                          </div>
                          <Show when={sensitive()}>
                            <p class="remote-acl-warn">
                              <Icon name="shield" />
                              <span>
                                {i18nT('desktop.settingsRemote.thisBotHasALocal')}
                              </span>
                            </p>
                          </Show>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </Show>
            </div>

            {/* Authorized Group Chats */}
            <Show when={(props.groupChats ?? []).length > 0}>
              <div class="remote-acl-section">
                <div class="remote-acl-section-head">
                  <h4>{i18nT('desktop.settingsRemote.allowedGroupChats')}</h4>
                  <small class="muted">
                    {i18nT('desktop.settingsRemote.onlyMemberBotsAlsoAuthorized')}
                  </small>
                </div>
                <ul class="remote-acl-list">
                  <For each={props.groupChats ?? []}>
                    {(gc) => {
                      const mode = () => groupGrants()[gc.id] ?? 'none';
                      return (
                        <li class="remote-acl-item">
                          <div class="remote-acl-item-top">
                            <span class="remote-acl-item-name">
                              {gc.name} ({gc.memberBotIds.length})
                            </span>
                            <select
                              class="setting-select remote-acl-mode-select"
                              aria-label={gc.name}
                              value={mode()}
                              onChange={(e) => setGroupMode(gc.id, e.currentTarget.value as GroupGrantMode)}
                            >
                              <option value="none">{i18nT('desktop.settingsRemote.noAccess')}</option>
                              <option value="read_only">{i18nT('desktop.settingsRemote.readOnly')}</option>
                              <option value="chat_isolated">
                                {i18nT('desktop.settingsRemote.chatPrivateSessions')}
                              </option>
                              <option value="chat_shared">{i18nT('desktop.settingsRemote.chatSharedSessions')}</option>
                            </select>
                          </div>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </div>
            </Show>

            {/* Authorized Flows */}
            <div class="remote-acl-section">
              <div class="remote-acl-section-head">
                <h4>{i18nT('desktop.settingsRemote.allowedFlows')}</h4>
              </div>
              <Show
                when={props.flows.length > 0}
                fallback={
                  <p class="muted remote-acl-note">{i18nT('desktop.settingsRemote.noActiveFlowsOnThis')}</p>
                }
              >
                <ul class="remote-acl-list">
                  <For each={props.flows}>
                    {(flow) => {
                      const mode = () => flowGrants()[flow.id] ?? 'none';
                      return (
                        <li class="remote-acl-item">
                          <div class="remote-acl-item-top">
                            <span class="remote-acl-item-name">{flow.name}</span>
                            <select
                              class="setting-select remote-acl-mode-select"
                              aria-label={flow.name}
                              value={mode()}
                              onChange={(e) => setFlowMode(flow.id, e.currentTarget.value as FlowGrantMode)}
                            >
                              <option value="none">{i18nT('desktop.settingsRemote.noAccess')}</option>
                              <option value="view_results">{i18nT('desktop.settingsRemote.viewResults')}</option>
                              <option value="run">{i18nT('desktop.settingsRemote.runView')}</option>
                            </select>
                          </div>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </Show>
            </div>

            {/* Capabilities & Approval Routing */}
            <div class="remote-acl-section">
              <div class="remote-acl-section-head">
                <h4>{i18nT('desktop.settingsRemote.approvalCapabilities')}</h4>
              </div>

              <div class="setting-row">
                <div class="setting-label">
                  <span>{i18nT('desktop.settingsRemote.toolApprovalAuthority')}</span>
                  <small class="muted">
                    {i18nT('desktop.settingsRemote.highRiskL1OperationsAre')}
                  </small>
                </div>
                <ChoiceGroup
                  label={i18nT('desktop.settingsRemote.toolApprovalAuthority')}
                  value={capabilities().approvalAuthority}
                  items={[
                    { value: 'delegate_to_owner' as ApprovalAuthority, label: i18nT('desktop.settingsRemote.ownerApproves') },
                    { value: 'low_risk_self_only' as ApprovalAuthority, label: i18nT('desktop.settingsRemote.lowRiskSelf') },
                    { value: 'none' as ApprovalAuthority, label: i18nT('desktop.settingsRemote.disabled2') },
                  ]}
                  onChange={(val) => setCapabilities((prev) => ({ ...prev, approvalAuthority: val }))}
                />
              </div>

              <div class="setting-row">
                <SwitchField
                  label={i18nT('desktop.settingsRemote.allowAttachmentUpload')}
                  checked={capabilities().attachmentUpload}
                  onChange={(checked) => setCapabilities((prev) => ({ ...prev, attachmentUpload: checked }))}
                />
              </div>

              <div class="setting-row">
                <SwitchField
                  label={i18nT('desktop.settingsRemote.allowArtifactDownload')}
                  checked={capabilities().artifactDownload}
                  onChange={(checked) => setCapabilities((prev) => ({ ...prev, artifactDownload: checked }))}
                />
              </div>

              <div class="setting-row">
                <SwitchField
                  label={i18nT('desktop.settingsRemote.allowSwitchingBotModel')}
                  checked={capabilities().canSelectBotModel}
                  onChange={(checked) => setCapabilities((prev) => ({ ...prev, canSelectBotModel: checked }))}
                />
              </div>

              <div class="setting-row">
                <SwitchField
                  label={i18nT('desktop.settingsRemote.allowTogglingSchedules')}
                  checked={canToggleSchedules()}
                  onChange={(checked) => setCanToggleSchedules(checked)}
                />
              </div>

              <div class="setting-row">
                <SwitchField
                  label={i18nT('desktop.settingsRemote.allowWorkspaceBrowseDiff')}
                  checked={capabilities().workspaceBrowseAndDiff}
                  onChange={(checked) => setCapabilities((prev) => ({ ...prev, workspaceBrowseAndDiff: checked }))}
                />
              </div>

              <div class="setting-row">
                <SwitchField
                  label={i18nT('desktop.settingsRemote.allowHostGlobalMcpBrowser')}
                  description={i18nT('desktop.settingsRemote.keepOffForFamilySharing')}
                  checked={capabilities().allowHostMcpAndCua}
                  onChange={(checked) => setCapabilities((prev) => ({ ...prev, allowHostMcpAndCua: checked }))}
                />
              </div>

              <div class="setting-row">
                <SwitchField
                  label={i18nT('desktop.settingsRemote.notifyOnAuthorizedFlowResults')}
                  checked={receiveAuthorizedFlowResults()}
                  onChange={(checked) => setReceiveAuthorizedFlowResults(checked)}
                />
              </div>
            </div>

            {/* Optional Usage Quota */}
            <div class="remote-acl-section">
              <div class="remote-acl-section-head">
                <h4>{i18nT('desktop.settingsRemote.usageQuotaOptional')}</h4>
              </div>
              <div class="remote-acl-quota-grid">
                <label class="field">
                  <span>{i18nT('desktop.settingsRemote.dailyTokenLimit')}</span>
                  <input
                    type="number"
                    min={0}
                    step={1000}
                    placeholder={i18nT('desktop.settingsRemote.unlimited')}
                    value={dailyTokenDraft()}
                    onInput={(e) => setDailyTokenDraft(e.currentTarget.value)}
                  />
                </label>
                <label class="field">
                  <span>{i18nT('desktop.settingsRemote.monthlyUsdHardCap')}</span>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    placeholder={i18nT('desktop.settingsRemote.unlimited')}
                    value={monthlyUsdDraft()}
                    onInput={(e) => setMonthlyUsdDraft(e.currentTarget.value)}
                  />
                </label>
              </div>
            </div>
          </Show>
        </div>

        <footer class="remote-acl-footer">
          <Action onClick={props.onClose}>{t('cancel')}</Action>
          <Action primary disabled={!canSubmit()} onClick={() => void handleSave()}>
            {isNewMember() ? i18nT('desktop.settingsRemote.createApply') : i18nT('desktop.settingsRemote.saveApplyImmediately')}
          </Action>
        </footer>
      </div>
    </Modal>
  );
}
