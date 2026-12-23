import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type {
  ApprovalAuthority,
  BotGrantMode,
  DelegatedEntityManagementGrants,
  FlowGrantMode,
  GroupGrantMode,
  MemoryAccessMode,
  PrincipalRolePreset,
  ProjectConversationMode,
  ProjectGrantMode,
  ProjectGrantScope,
  ShellAccessMode,
  SkillAccessMode,
} from '@tidehand/remote-protocol';
import { HostFailure } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { SwitchField } from '../../ui/live';
import { SelectMenu } from '../../ui/SelectMenu';
import { toast } from '../../ui/toast';
import {
  clonePrincipalWithoutHighRisk,
  defaultCapabilitiesForPreset,
  workspaceModeFromCaps,
  type PendingHighRiskConfirmation,
  type WorkspaceAccessMode,
} from './principal-acl/acl-drawer-helpers';
import { AdvancedHighRiskSection } from './principal-acl/AdvancedHighRiskSection';
import { HighRiskGrantModal, PrivacyIsolatedShareModal } from './principal-acl/HighRiskGrantModal';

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
    canManagePersonalSchedules?: boolean;
    maxPersonalSchedules?: number;
  };
  projects?: {
    defaultMode: ProjectGrantMode;
    grants: Record<string, ProjectGrantMode>;
    scopes?: Record<string, ProjectGrantScope>;
  };
  capabilities: {
    approvalAuthority: ApprovalAuthority;
    workspaceBrowseAndDiff: boolean;
    workspaceApplyUndo: boolean;
    artifactDownload: boolean;
    attachmentUpload: boolean;
    canSelectBotModel: boolean;
    memoryAccess: MemoryAccessMode;
    allowHostMcpAndCua: boolean;
    skillAccess?: SkillAccessMode;
    shellAccess?: ShellAccessMode;
    allowTrustedMode?: boolean;
    allowOverlayDirect?: boolean;
    allowHostUpdates?: boolean;
    entityManagement?: DelegatedEntityManagementGrants;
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

export interface AclProjectOption {
  id: string;
  name: string;
  leadBotId: string;
  memberBotIds: string[];
  groupChatIds: string[];
}

export interface PrincipalSavePayload {
  id?: string;
  expectedVersion?: number;
  displayName: string;
  preset: PrincipalRolePreset;
  bots: {
    grants: Record<string, BotGrantMode>;
    canCreateDedicatedBot?: boolean;
    maxDedicatedBots?: number;
  };
  groups?: {
    grants: Record<string, GroupGrantMode>;
  };
  flows: {
    grants: Record<string, FlowGrantMode>;
    canToggleSchedules: boolean;
    canManagePersonalSchedules?: boolean;
    maxPersonalSchedules?: number;
  };
  projects?: {
    grants: Record<string, ProjectGrantMode>;
    scopes?: Record<string, ProjectGrantScope>;
  };
  capabilities: PrincipalAclPolicyView['capabilities'];
  notifications: PrincipalAclPolicyView['notifications'];
  quota: PrincipalAclPolicyView['quota'] | null;
  confirmSharePrivacyIsolated?: boolean;
}

const NEW_MEMBER_SENTINEL = '__new__';

function isSensitiveSharedBot(bot: AclBotOption): boolean {
  return Boolean(bot.workspacePath) || bot.permissionPolicy === 'trusted' || bot.permissionPolicy === 'workspace_auto';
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
  projects?: AclProjectOption[];
  pending?: boolean;
  onClose: () => void;
  onSave: (params: { assignPrincipalId?: string; savePrincipal?: PrincipalSavePayload }) => Promise<void>;
}) {
  const { t } = usePreferences();

  const [selectedPrincipalId, setSelectedPrincipalId] = createSignal(props.currentPrincipalId || 'owner');
  const [displayName, setDisplayName] = createSignal('');
  const [preset, setPreset] = createSignal<PrincipalRolePreset>('family');
  const [botGrants, setBotGrants] = createSignal<Record<string, BotGrantMode>>({});
  const [canCreateDedicatedBot, setCanCreateDedicatedBot] = createSignal(false);
  const [maxDedicatedBotsDraft, setMaxDedicatedBotsDraft] = createSignal('3');
  const [groupGrants, setGroupGrants] = createSignal<Record<string, GroupGrantMode>>({});
  const [flowGrants, setFlowGrants] = createSignal<Record<string, FlowGrantMode>>({});
  const [projectGrants, setProjectGrants] = createSignal<Record<string, ProjectGrantMode>>({});
  const [projectScopes, setProjectScopes] = createSignal<Record<string, ProjectGrantScope>>({});
  const [excludedDraftByProject, setExcludedDraftByProject] = createSignal<Record<string, string>>({});
  const [canToggleSchedules, setCanToggleSchedules] = createSignal(false);
  const [canManagePersonalSchedules, setCanManagePersonalSchedules] = createSignal(false);
  const [maxPersonalSchedulesDraft, setMaxPersonalSchedulesDraft] = createSignal('10');
  const [capabilities, setCapabilities] = createSignal<PrincipalAclPolicyView['capabilities']>(
    defaultCapabilitiesForPreset('family'),
  );
  const [receiveAuthorizedFlowResults, setReceiveAuthorizedFlowResults] = createSignal(false);
  const [dailyTokenDraft, setDailyTokenDraft] = createSignal('');
  const [monthlyUsdDraft, setMonthlyUsdDraft] = createSignal('');
  const [pendingHighRisk, setPendingHighRisk] = createSignal<PendingHighRiskConfirmation | undefined>();
  const [pendingPrivacyShare, setPendingPrivacyShare] = createSignal<{ projectName: string } | undefined>();
  const [aclResetSeq, setAclResetSeq] = createSignal(0);

  const selectedPolicy = createMemo(() => props.principals.find((p) => p.id === selectedPrincipalId()));
  const cloneableMembers = createMemo(() => props.principals.filter((p) => p.id !== 'owner'));

  const isOwnerSelected = () => selectedPrincipalId() === 'owner';
  const isNewMember = () => selectedPrincipalId() === NEW_MEMBER_SENTINEL;
  const allowProjectManage = () => capabilities().entityManagement?.projects === true;

  createEffect(
    () => selectedPrincipalId(),
    (pid) => {
      if (pid === 'owner') return;
      if (pid === NEW_MEMBER_SENTINEL) {
        setDisplayName('');
        setPreset('family');
        setBotGrants({});
        setCanCreateDedicatedBot(false);
        setMaxDedicatedBotsDraft('3');
        setGroupGrants({});
        setFlowGrants({});
        setProjectGrants({});
        setProjectScopes({});
        setExcludedDraftByProject({});
        setCanToggleSchedules(false);
        setCanManagePersonalSchedules(false);
        setMaxPersonalSchedulesDraft('10');
        setCapabilities(defaultCapabilitiesForPreset('family'));
        setReceiveAuthorizedFlowResults(false);
        setDailyTokenDraft('');
        setMonthlyUsdDraft('');
        setAclResetSeq((n) => n + 1);
        return;
      }
      const existing = props.principals.find((p) => p.id === pid);
      if (!existing) return;
      setDisplayName(existing.displayName);
      setPreset(existing.preset);
      setBotGrants({ ...existing.bots.grants });
      setCanCreateDedicatedBot(existing.bots.canCreateDedicatedBot === true);
      setMaxDedicatedBotsDraft(String(existing.bots.maxDedicatedBots ?? 3));
      setGroupGrants({ ...(existing.groups?.grants ?? {}) });
      setFlowGrants({ ...existing.flows.grants });
      setProjectGrants({ ...(existing.projects?.grants ?? {}) });
      const copiedScopes: Record<string, ProjectGrantScope> = {};
      for (const [projectId, scope] of Object.entries(existing.projects?.scopes ?? {})) {
        copiedScopes[projectId] = {
          ...(scope.conversationMode ? { conversationMode: scope.conversationMode } : {}),
          ...(Array.isArray(scope.excludedSubdirs) ? { excludedSubdirs: [...scope.excludedSubdirs] } : {}),
        };
      }
      setProjectScopes(copiedScopes);
      setExcludedDraftByProject({});
      setCanToggleSchedules(existing.flows.canToggleSchedules);
      setCanManagePersonalSchedules(existing.flows.canManagePersonalSchedules === true);
      setMaxPersonalSchedulesDraft(String(existing.flows.maxPersonalSchedules ?? 10));
      setCapabilities({
        ...existing.capabilities,
        skillAccess: existing.capabilities.skillAccess ?? 'none',
        shellAccess: existing.capabilities.shellAccess ?? 'none',
        allowTrustedMode: existing.capabilities.allowTrustedMode === true,
        allowOverlayDirect: existing.capabilities.allowOverlayDirect === true,
        allowHostUpdates: existing.capabilities.allowHostUpdates === true,
        ...(existing.capabilities.entityManagement
          ? { entityManagement: { ...existing.capabilities.entityManagement } }
          : { entityManagement: undefined }),
      });
      setReceiveAuthorizedFlowResults(existing.notifications.receiveAuthorizedFlowResults);
      setDailyTokenDraft(existing.quota?.dailyTokenLimit ? String(existing.quota.dailyTokenLimit) : '');
      setMonthlyUsdDraft(existing.quota?.monthlyUsdHardCap ? String(existing.quota.monthlyUsdHardCap) : '');
      setAclResetSeq((n) => n + 1);
    },
  );

  function applyPreset(nextPreset: PrincipalRolePreset) {
    setPreset(nextPreset);
    if (nextPreset !== 'viewer' && nextPreset !== 'family' && nextPreset !== 'collaborator') return;
    const nextCaps = defaultCapabilitiesForPreset(nextPreset);
    setCapabilities(nextCaps);
    setCanCreateDedicatedBot(nextPreset === 'collaborator');
    setCanToggleSchedules(nextPreset === 'collaborator');
    setCanManagePersonalSchedules(nextPreset === 'collaborator');
    if (nextPreset === 'viewer') {
      const clamp = <T extends string>(prev: Record<string, T>, target: T) =>
        Object.fromEntries(
          Object.entries(prev)
            .filter(([, m]) => m !== 'none')
            .map(([id]) => [id, target]),
        );
      setBotGrants((prev) => clamp(prev, 'read_only'));
      setGroupGrants((prev) => clamp(prev, 'read_only'));
      setFlowGrants((prev) => clamp(prev, 'view_results'));
      setProjectGrants((prev) => clamp(prev, 'view_only'));
    } else if (nextCaps.entityManagement?.projects !== true) {
      // Never leave orphaned project 'manage' grants when preset disables delegated project management.
      setProjectGrants((prev) =>
        Object.fromEntries(Object.entries(prev).map(([id, m]) => [id, m === 'manage' ? 'collaborate' : m])),
      );
    }
  }

  function handleCopyFromMember(sourceId: string) {
    const source = cloneableMembers().find((p) => p.id === sourceId);
    if (!source) return;
    const cloned = clonePrincipalWithoutHighRisk(source);
    setPreset(cloned.preset);
    setBotGrants(cloned.botGrants);
    setCanCreateDedicatedBot(cloned.canCreateDedicatedBot);
    setMaxDedicatedBotsDraft(String(cloned.maxDedicatedBots));
    setGroupGrants(cloned.groupGrants);
    setFlowGrants(cloned.flowGrants);
    setCanToggleSchedules(cloned.canToggleSchedules);
    setCanManagePersonalSchedules(cloned.canManagePersonalSchedules);
    setMaxPersonalSchedulesDraft(String(cloned.maxPersonalSchedules));
    setProjectGrants(cloned.projectGrants);
    setProjectScopes(cloned.projectScopes);
    setCapabilities(cloned.capabilities);
    setReceiveAuthorizedFlowResults(cloned.receiveAuthorizedFlowResults);
    setDailyTokenDraft(cloned.dailyTokenDraft);
    setMonthlyUsdDraft(cloned.monthlyUsdDraft);
    setAclResetSeq((n) => n + 1);
    toast.info(t('desktop.settingsRemote.copyPermissionsHighRiskStripped', { name: source.displayName }));
  }

  function patchCapabilities(patch: Partial<PrincipalAclPolicyView['capabilities']>) {
    setCapabilities((prev) => ({ ...prev, ...patch }));
    if (patch.entityManagement !== undefined && patch.entityManagement?.projects !== true) {
      setProjectGrants((prev) => {
        let changed = false;
        const next: Record<string, ProjectGrantMode> = {};
        for (const [pid, mode] of Object.entries(prev)) {
          if (mode === 'manage') {
            next[pid] = 'collaborate';
            changed = true;
          } else {
            next[pid] = mode;
          }
        }
        return changed ? next : prev;
      });
    }
  }

  function handleApprovalChange(next: ApprovalAuthority) {
    if (next === capabilities().approvalAuthority) return;
    if (next === 'self_including_high_risk') {
      setPendingHighRisk({
        tier: 1,
        titleKey: 'desktop.settingsRemote.highRiskModalTier1Title',
        bodyKey: 'desktop.settingsRemote.highRiskApprovalBody',
        onConfirm: () => {
          patchCapabilities({ approvalAuthority: 'self_including_high_risk' });
          setPendingHighRisk(undefined);
        },
      });
      return;
    }
    patchCapabilities({ approvalAuthority: next });
  }

  function handleWorkspaceModeChange(mode: WorkspaceAccessMode) {
    patchCapabilities({
      workspaceBrowseAndDiff: mode !== 'off',
      workspaceApplyUndo: mode === 'undo',
    });
  }

  function handleMemoryAccessChange(next: MemoryAccessMode) {
    if (next === capabilities().memoryAccess) return;
    if (next === 'full') {
      setPendingHighRisk({
        tier: 1,
        titleKey: 'desktop.settingsRemote.highRiskModalTier1Title',
        bodyKey: 'desktop.settingsRemote.highRiskMemoryFullBody',
        onConfirm: () => {
          patchCapabilities({ memoryAccess: 'full' });
          setPendingHighRisk(undefined);
        },
      });
      return;
    }
    patchCapabilities({ memoryAccess: next });
  }

  function handleSkillAccessChange(next: SkillAccessMode) {
    if (next === (capabilities().skillAccess ?? 'none')) return;
    if (next === 'bound_all') {
      setPendingHighRisk({
        tier: 1,
        titleKey: 'desktop.settingsRemote.highRiskModalTier1Title',
        bodyKey: 'desktop.settingsRemote.highRiskSkillsAllBody',
        onConfirm: () => {
          patchCapabilities({ skillAccess: 'bound_all' });
          setPendingHighRisk(undefined);
        },
      });
      return;
    }
    patchCapabilities({ skillAccess: next });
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

  function setProjectMode(projectId: string, mode: ProjectGrantMode) {
    setProjectGrants((prev) => {
      const next = { ...prev };
      if (mode === 'none') delete next[projectId];
      else next[projectId] = mode;
      return next;
    });
    if (mode === 'none') {
      setProjectScopes((prev) => {
        if (!prev[projectId]) return prev;
        const next = { ...prev };
        delete next[projectId];
        return next;
      });
      return;
    }
    const prj = (props.projects ?? []).find((p) => p.id === projectId);
    if (!prj) return;
    const minBotMode: BotGrantMode = mode === 'view_only' ? 'read_only' : 'chat_isolated';
    const minGroupMode: GroupGrantMode = mode === 'view_only' ? 'read_only' : 'chat_isolated';
    const boundBotIds = [...new Set([prj.leadBotId, ...prj.memberBotIds].filter(Boolean))];
    if (boundBotIds.length > 0) {
      setBotGrants((prev) => {
        const next = { ...prev };
        for (const botId of boundBotIds) {
          if (!next[botId] || next[botId] === 'none') next[botId] = minBotMode;
        }
        return next;
      });
    }
    if (prj.groupChatIds.length > 0) {
      setGroupGrants((prev) => {
        const next = { ...prev };
        for (const groupChatId of prj.groupChatIds) {
          if (!next[groupChatId] || next[groupChatId] === 'none') next[groupChatId] = minGroupMode;
        }
        return next;
      });
    }
  }

  function setProjectConversationMode(projectId: string, mode: ProjectConversationMode) {
    setProjectScopes((prev) => ({ ...prev, [projectId]: { ...(prev[projectId] ?? {}), conversationMode: mode } }));
  }

  function addProjectExcludedSubdir(projectId: string) {
    const raw = (excludedDraftByProject()[projectId] ?? '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '');
    if (!raw || raw.split('/').some((s) => !s || s === '.' || s === '..')) return;
    setProjectScopes((prev) => {
      const existing = prev[projectId]?.excludedSubdirs ?? [];
      if (existing.some((item) => item.toLowerCase() === raw.toLowerCase()) || existing.length >= 64) return prev;
      return { ...prev, [projectId]: { ...(prev[projectId] ?? {}), excludedSubdirs: [...existing, raw] } };
    });
    setExcludedDraftByProject((prev) => ({ ...prev, [projectId]: '' }));
  }

  function removeProjectExcludedSubdir(projectId: string, relPath: string) {
    setProjectScopes((prev) => {
      const current = prev[projectId];
      if (!current) return prev;
      return {
        ...prev,
        [projectId]: {
          ...current,
          excludedSubdirs: (current.excludedSubdirs ?? []).filter((item) => item !== relPath),
        },
      };
    });
  }

  const canSubmit = () => {
    if (props.pending) return false;
    if (isOwnerSelected()) return true;
    return displayName().trim().length > 0;
  };

  async function handleSave(confirmSharePrivacyIsolated = false) {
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

    const parsedMaxBots = Number.parseInt(maxDedicatedBotsDraft().trim(), 10);
    const parsedMaxSchedules = Number.parseInt(maxPersonalSchedulesDraft().trim(), 10);
    const currentCaps = capabilities();
    const canSelfApprove =
      currentCaps.approvalAuthority === 'low_risk_self_only' ||
      currentCaps.approvalAuthority === 'self_including_high_risk';

    const existing = selectedPolicy();
    try {
      await props.onSave({
        ...(existing && existing.id !== props.currentPrincipalId ? { assignPrincipalId: existing.id } : {}),
        savePrincipal: {
          ...(existing ? { id: existing.id, expectedVersion: existing.version } : {}),
          displayName: displayName().trim(),
          preset: preset(),
          bots: {
            grants: botGrants(),
            canCreateDedicatedBot: canCreateDedicatedBot(),
            ...(Number.isFinite(parsedMaxBots) && parsedMaxBots > 0
              ? { maxDedicatedBots: Math.max(1, Math.min(20, parsedMaxBots)) }
              : {}),
          },
          groups: { grants: groupGrants() },
          flows: {
            grants: flowGrants(),
            canToggleSchedules: canToggleSchedules(),
            canManagePersonalSchedules: canManagePersonalSchedules(),
            ...(Number.isFinite(parsedMaxSchedules) && parsedMaxSchedules > 0
              ? { maxPersonalSchedules: Math.max(1, Math.min(50, parsedMaxSchedules)) }
              : {}),
          },
          projects: { grants: projectGrants(), scopes: projectScopes() },
          capabilities: currentCaps,
          notifications: {
            receiveOwnRunResults: true,
            receiveAuthorizedFlowResults: receiveAuthorizedFlowResults(),
            receiveApprovals: canSelfApprove,
          },
          quota: Object.keys(quota).length > 0 ? quota : null,
          ...(confirmSharePrivacyIsolated ? { confirmSharePrivacyIsolated: true } : {}),
        },
      });
      setPendingPrivacyShare(undefined);
      props.onClose();
    } catch (err) {
      if (err instanceof HostFailure && err.code === 'PROJECT_PRIVACY_ISOLATED_SHARING_BLOCKED') {
        const rawName = typeof err.details?.projectName === 'string' ? err.details.projectName : '';
        const fallbackName = (props.projects ?? []).find((p) => p.id === err.details?.projectId)?.name ?? '';
        setPendingPrivacyShare({ projectName: rawName || fallbackName });
        return;
      }
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  function presetLabel(p: PrincipalRolePreset): string {
    if (p === 'owner') return t('desktop.nav.owner');
    if (p === 'collaborator') return t('desktop.settingsRemote.presetCollaborator');
    if (p === 'viewer') return t('common.state.readOnly');
    if (p === 'custom') return t('desktop.settingsGeneral.custom');
    return t('desktop.nav.family');
  }

  return (
    <>
      <Modal
        title={t('desktop.settingsRemote.permissions', { deviceName: props.deviceName })}
        class="remote-acl-modal"
        onClose={props.onClose}
      >
        <div class="remote-acl-layout" data-testid="principal-acl-drawer">
          <div class="remote-acl-body">
            {/* Assignment target */}
            <div class="remote-acl-section">
              <div class="setting-row" data-testid="acl-assigned-member-row">
                <div class="setting-label">
                  <span>{t('desktop.settingsRemote.assignedMember')}</span>
                  <small class="muted">{t('desktop.settingsRemote.devicesUnderTheSameMember')}</small>
                </div>
                <SelectMenu
                  variant="compact"
                  align="end"
                  class="setting-select"
                  ariaLabel={t('desktop.settingsRemote.assignedMember')}
                  value={selectedPrincipalId()}
                  options={[
                    ...props.principals.map((p) => ({
                      value: p.id,
                      label:
                        p.id === 'owner'
                          ? t('desktop.settingsRemote.fullHostAccess', { displayName: p.displayName })
                          : `${p.displayName} (${presetLabel(p.preset)})`,
                    })),
                    { value: NEW_MEMBER_SENTINEL, label: t('desktop.settingsRemote.newMember') },
                  ]}
                  onChange={(next) => setSelectedPrincipalId(next)}
                />
              </div>

              <Show when={isOwnerSelected()}>
                <p class="muted remote-acl-note">{t('desktop.settingsRemote.ownerDevicesHaveFullAccess')}</p>
              </Show>
            </div>

            <Show when={!isOwnerSelected()}>
              {/* Member identity, copy-from-member, & role preset */}
              <div class="remote-acl-section">
                <div class="setting-row">
                  <div class="setting-label">
                    <span>{t('desktop.settingsRemote.memberName')}</span>
                  </div>
                  <input
                    type="text"
                    class="setting-input"
                    maxlength={64}
                    placeholder={t('desktop.settingsRemote.eGMomPartner')}
                    value={displayName()}
                    aria-label={t('desktop.settingsRemote.memberName')}
                    onInput={(e) => setDisplayName(e.currentTarget.value)}
                  />
                </div>

                <Show when={isNewMember() && cloneableMembers().length > 0}>
                  <div class="setting-row" data-testid="acl-copy-from-row">
                    <div class="setting-label">
                      <span>{t('desktop.settingsRemote.copyPermissionsFrom')}</span>
                    </div>
                    <SelectMenu
                      variant="compact"
                      align="end"
                      class="setting-select"
                      ariaLabel={t('desktop.settingsRemote.copyPermissionsFrom')}
                      value=""
                      options={[
                        { value: '', label: t('desktop.settingsRemote.copyPermissionsPlaceholder') },
                        ...cloneableMembers().map((p) => ({
                          value: p.id,
                          label: `${p.displayName} (${presetLabel(p.preset)})`,
                        })),
                      ]}
                      onChange={(next) => {
                        if (next) handleCopyFromMember(next);
                      }}
                    />
                  </div>
                </Show>

                <div class="setting-row">
                  <div class="setting-label">
                    <span>{t('desktop.settingsRemote.rolePreset')}</span>
                  </div>
                  <ChoiceGroup
                    label={t('desktop.settingsRemote.rolePreset')}
                    value={preset()}
                    items={[
                      { value: 'family' as PrincipalRolePreset, label: t('desktop.nav.family') },
                      {
                        value: 'collaborator' as PrincipalRolePreset,
                        label: t('desktop.settingsRemote.presetCollaborator'),
                      },
                      { value: 'viewer' as PrincipalRolePreset, label: t('common.state.readOnly') },
                      { value: 'custom' as PrincipalRolePreset, label: t('desktop.settingsGeneral.custom') },
                    ]}
                    onChange={(next) => applyPreset(next)}
                  />
                </div>
              </div>

              {/* Authorized BOTs + Dedicated BOT Creation */}
              <div class="remote-acl-section">
                <div class="remote-acl-section-head">
                  <h4>{t('desktop.settingsRemote.allowedBots')}</h4>
                  <small class="muted">{t('desktop.settingsRemote.defaultDenyNewlyCreatedBots')}</small>
                </div>
                <Show
                  when={props.bots.length > 0}
                  fallback={<p class="muted remote-acl-note">{t('desktop.settingsRemote.noActiveBotsOnThis')}</p>}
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
                              <SelectMenu
                                variant="compact"
                                align="end"
                                class="setting-select remote-acl-mode-select"
                                ariaLabel={bot.name}
                                value={mode()}
                                options={[
                                  { value: 'none', label: t('desktop.settingsRemote.noAccess') },
                                  { value: 'read_only', label: t('desktop.settingsRemote.readOnly') },
                                  { value: 'chat_isolated', label: t('desktop.settingsRemote.chatPrivateSessions') },
                                  { value: 'chat_shared', label: t('desktop.settingsRemote.chatSharedSessions') },
                                  { value: 'dedicated', label: t('desktop.settingsRemote.dedicatedBot') },
                                ]}
                                onChange={(next) => setBotMode(bot.id, next as BotGrantMode)}
                              />
                            </div>
                            <Show when={sensitive()}>
                              <p class="remote-acl-warn">
                                <Icon name="shield" />
                                <span>{t('desktop.settingsRemote.thisBotHasALocal')}</span>
                              </p>
                            </Show>
                          </li>
                        );
                      }}
                    </For>
                  </ul>
                </Show>

                <div class="setting-row">
                  <SwitchField
                    label={t('desktop.settingsRemote.allowCreateDedicatedBot')}
                    checked={canCreateDedicatedBot()}
                    onChange={(checked) => setCanCreateDedicatedBot(checked)}
                  />
                </div>
                <Show when={canCreateDedicatedBot()}>
                  <div class="setting-row remote-acl-subrow">
                    <div class="setting-label">
                      <span>{t('desktop.settingsRemote.maxDedicatedBotsLabel')}</span>
                    </div>
                    <input
                      type="number"
                      class="setting-input remote-acl-num-input"
                      min={1}
                      max={20}
                      value={maxDedicatedBotsDraft()}
                      aria-label={t('desktop.settingsRemote.maxDedicatedBotsLabel')}
                      onInput={(e) => setMaxDedicatedBotsDraft(e.currentTarget.value)}
                    />
                  </div>
                </Show>
              </div>

              {/* Authorized Group Chats */}
              <Show when={(props.groupChats ?? []).length > 0}>
                <div class="remote-acl-section">
                  <div class="remote-acl-section-head">
                    <h4>{t('desktop.settingsRemote.allowedGroupChats')}</h4>
                    <small class="muted">{t('desktop.settingsRemote.onlyMemberBotsAlsoAuthorized')}</small>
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
                              <SelectMenu
                                variant="compact"
                                align="end"
                                class="setting-select remote-acl-mode-select"
                                ariaLabel={gc.name}
                                value={mode()}
                                options={[
                                  { value: 'none', label: t('desktop.settingsRemote.noAccess') },
                                  { value: 'read_only', label: t('desktop.settingsRemote.readOnly') },
                                  { value: 'chat_isolated', label: t('desktop.settingsRemote.chatPrivateSessions') },
                                  { value: 'chat_shared', label: t('desktop.settingsRemote.chatSharedSessions') },
                                ]}
                                onChange={(next) => setGroupMode(gc.id, next as GroupGrantMode)}
                              />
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
                  <h4>{t('desktop.settingsRemote.allowedFlows')}</h4>
                </div>
                <Show
                  when={props.flows.length > 0}
                  fallback={<p class="muted remote-acl-note">{t('desktop.settingsRemote.noActiveFlowsOnThis')}</p>}
                >
                  <ul class="remote-acl-list">
                    <For each={props.flows}>
                      {(flow) => {
                        const mode = () => flowGrants()[flow.id] ?? 'none';
                        return (
                          <li class="remote-acl-item">
                            <div class="remote-acl-item-top">
                              <span class="remote-acl-item-name">{flow.name}</span>
                              <SelectMenu
                                variant="compact"
                                align="end"
                                class="setting-select remote-acl-mode-select"
                                ariaLabel={flow.name}
                                value={mode()}
                                options={[
                                  { value: 'none', label: t('desktop.settingsRemote.noAccess') },
                                  { value: 'view_results', label: t('desktop.settingsRemote.viewResults') },
                                  { value: 'run', label: t('desktop.settingsRemote.runView') },
                                ]}
                                onChange={(next) => setFlowMode(flow.id, next as FlowGrantMode)}
                              />
                            </div>
                          </li>
                        );
                      }}
                    </For>
                  </ul>
                </Show>
              </div>

              {/* Authorized Projects */}
              <Show when={(props.projects ?? []).length > 0}>
                <div class="remote-acl-section">
                  <div class="remote-acl-section-head">
                    <h4>{t('desktop.settingsRemote.allowedProjects')}</h4>
                    <small class="muted">{t('desktop.settingsRemote.allowedProjectsHint')}</small>
                  </div>
                  <ul class="remote-acl-list">
                    <For each={props.projects ?? []}>
                      {(prj) => {
                        const mode = () => projectGrants()[prj.id] ?? 'none';
                        const scope = () => projectScopes()[prj.id];
                        const convMode = (): ProjectConversationMode => scope()?.conversationMode ?? 'isolated';
                        const excluded = () => scope()?.excludedSubdirs ?? [];
                        const projectModeOptions = () => [
                          { value: 'none', label: t('desktop.settingsRemote.noAccess') },
                          { value: 'view_only', label: t('desktop.settingsRemote.projectViewOnly') },
                          { value: 'collaborate', label: t('desktop.settingsRemote.projectCollaborate') },
                          ...(allowProjectManage()
                            ? [{ value: 'manage', label: t('desktop.settingsRemote.projectManage') }]
                            : []),
                        ];
                        return (
                          <li class="remote-acl-item">
                            <div class="remote-acl-item-top">
                              <span class="remote-acl-item-name">{prj.name}</span>
                              <SelectMenu
                                variant="compact"
                                align="end"
                                class="setting-select remote-acl-mode-select"
                                ariaLabel={prj.name}
                                value={mode()}
                                options={projectModeOptions()}
                                onChange={(next) => setProjectMode(prj.id, next as ProjectGrantMode)}
                              />
                            </div>
                            <Show when={mode() !== 'none'}>
                              <div class="remote-acl-project-scope">
                                <div class="remote-acl-item-top">
                                  <span class="muted" style={{ 'font-size': '12.5px' }}>
                                    {t('desktop.projects.sharingConversationsLabel')}
                                  </span>
                                  <SelectMenu
                                    variant="compact"
                                    align="end"
                                    class="setting-select remote-acl-mode-select"
                                    ariaLabel={`${prj.name} ${t('desktop.projects.sharingConversationsLabel')}`}
                                    value={convMode()}
                                    options={[
                                      { value: 'isolated', label: t('desktop.settingsRemote.projectConvIsolated') },
                                      { value: 'shared', label: t('desktop.settingsRemote.projectConvShared') },
                                    ]}
                                    onChange={(next) =>
                                      setProjectConversationMode(prj.id, next as ProjectConversationMode)
                                    }
                                  />
                                </div>
                                <div class="remote-acl-excluded-row">
                                  <input
                                    type="text"
                                    class="setting-input"
                                    placeholder={t('desktop.settingsRemote.projectExcludedPlaceholder')}
                                    value={excludedDraftByProject()[prj.id] ?? ''}
                                    onInput={(e) =>
                                      setExcludedDraftByProject((prev) => ({
                                        ...prev,
                                        [prj.id]: e.currentTarget.value,
                                      }))
                                    }
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter') {
                                        e.preventDefault();
                                        addProjectExcludedSubdir(prj.id);
                                      }
                                    }}
                                  />
                                  <Action onClick={() => addProjectExcludedSubdir(prj.id)}>
                                    {t('desktop.settingsRemote.projectExcludedAdd')}
                                  </Action>
                                </div>
                                <Show when={excluded().length > 0}>
                                  <div class="remote-acl-chip-list">
                                    <For each={excluded()}>
                                      {(relPath) => (
                                        <span class="remote-acl-excluded-chip">
                                          <span>{relPath}</span>
                                          <button
                                            type="button"
                                            class="remote-acl-chip-remove"
                                            aria-label={t('desktop.projects.sharingRemoveExcluded', { path: relPath })}
                                            onClick={() => removeProjectExcludedSubdir(prj.id, relPath)}
                                          >
                                            <Icon name="close" size="xs" />
                                          </button>
                                        </span>
                                      )}
                                    </For>
                                  </div>
                                </Show>
                              </div>
                            </Show>
                          </li>
                        );
                      }}
                    </For>
                  </ul>
                </div>
              </Show>

              {/* Standard Capabilities & Approval Routing */}
              <div class="remote-acl-section">
                <div class="remote-acl-section-head">
                  <h4>{t('desktop.settingsRemote.approvalCapabilities')}</h4>
                </div>

                <div class="setting-row">
                  <div class="setting-label">
                    <span>{t('desktop.settingsRemote.toolApprovalAuthority')}</span>
                    <small class="muted">{t('desktop.settingsRemote.approvalAuthorityBoundaryHint')}</small>
                  </div>
                  <SelectMenu
                    variant="compact"
                    align="end"
                    class="setting-select remote-acl-mode-select"
                    ariaLabel={t('desktop.settingsRemote.toolApprovalAuthority')}
                    value={capabilities().approvalAuthority}
                    options={[
                      { value: 'delegate_to_owner', label: t('desktop.settingsRemote.ownerApproves') },
                      { value: 'low_risk_self_only', label: t('desktop.settingsRemote.lowRiskSelf') },
                      { value: 'self_including_high_risk', label: t('desktop.settingsRemote.ownHighRiskSelf') },
                      { value: 'none', label: t('desktop.settingsRemote.disabled2') },
                    ]}
                    onChange={(val) => handleApprovalChange(val as ApprovalAuthority)}
                  />
                </div>

                <div class="setting-row">
                  <div class="setting-label">
                    <span>{t('desktop.settingsRemote.workspaceAccessLabel')}</span>
                  </div>
                  <SelectMenu
                    variant="compact"
                    align="end"
                    class="setting-select remote-acl-mode-select"
                    ariaLabel={t('desktop.settingsRemote.workspaceAccessLabel')}
                    value={workspaceModeFromCaps(capabilities())}
                    options={[
                      { value: 'off', label: t('desktop.settingsRemote.workspaceAccessOff') },
                      { value: 'browse', label: t('desktop.settingsRemote.workspaceAccessBrowse') },
                      { value: 'undo', label: t('desktop.settingsRemote.workspaceAccessUndo') },
                    ]}
                    onChange={(val) => handleWorkspaceModeChange(val as WorkspaceAccessMode)}
                  />
                </div>

                <div class="setting-row">
                  <div class="setting-label">
                    <span>{t('desktop.settingsRemote.memoryAccessLabel')}</span>
                  </div>
                  <SelectMenu
                    variant="compact"
                    align="end"
                    class="setting-select remote-acl-mode-select"
                    ariaLabel={t('desktop.settingsRemote.memoryAccessLabel')}
                    value={capabilities().memoryAccess}
                    options={[
                      { value: 'none', label: t('desktop.settingsRemote.memoryAccessNone') },
                      { value: 'dedicated_only', label: t('desktop.settingsRemote.memoryAccessDedicated') },
                      { value: 'member_isolated', label: t('desktop.settingsRemote.memoryAccessIsolated') },
                      { value: 'full', label: t('desktop.settingsRemote.memoryAccessFull') },
                    ]}
                    onChange={(val) => handleMemoryAccessChange(val as MemoryAccessMode)}
                  />
                </div>

                <div class="setting-row">
                  <div class="setting-label">
                    <span>{t('desktop.settingsRemote.skillAccessLabel')}</span>
                  </div>
                  <SelectMenu
                    variant="compact"
                    align="end"
                    class="setting-select remote-acl-mode-select"
                    ariaLabel={t('desktop.settingsRemote.skillAccessLabel')}
                    value={capabilities().skillAccess ?? 'none'}
                    options={[
                      { value: 'none', label: t('desktop.settingsRemote.skillAccessNone') },
                      { value: 'bound_safe', label: t('desktop.settingsRemote.skillAccessBoundSafe') },
                      { value: 'bound_all', label: t('desktop.settingsRemote.skillAccessBoundAll') },
                    ]}
                    onChange={(val) => handleSkillAccessChange(val as SkillAccessMode)}
                  />
                </div>

                <div class="setting-row">
                  <SwitchField
                    label={t('desktop.settingsRemote.allowAttachmentUpload')}
                    checked={capabilities().attachmentUpload}
                    onChange={(checked) => patchCapabilities({ attachmentUpload: checked })}
                  />
                </div>

                <div class="setting-row">
                  <SwitchField
                    label={t('desktop.settingsRemote.allowArtifactDownload')}
                    checked={capabilities().artifactDownload}
                    onChange={(checked) => patchCapabilities({ artifactDownload: checked })}
                  />
                </div>

                <div class="setting-row">
                  <SwitchField
                    label={t('desktop.settingsRemote.allowSwitchingBotModel')}
                    checked={capabilities().canSelectBotModel}
                    onChange={(checked) => patchCapabilities({ canSelectBotModel: checked })}
                  />
                </div>

                <div class="setting-row">
                  <SwitchField
                    label={t('desktop.settingsRemote.allowTogglingSchedules')}
                    checked={canToggleSchedules()}
                    onChange={(checked) => setCanToggleSchedules(checked)}
                  />
                </div>

                <div class="setting-row">
                  <SwitchField
                    label={t('desktop.settingsRemote.allowPersonalSchedules')}
                    checked={canManagePersonalSchedules()}
                    onChange={(checked) => setCanManagePersonalSchedules(checked)}
                  />
                </div>

                <Show when={canManagePersonalSchedules()}>
                  <div class="setting-row remote-acl-subrow">
                    <div class="setting-label">
                      <span>{t('desktop.settingsRemote.maxPersonalSchedulesLabel')}</span>
                    </div>
                    <input
                      type="number"
                      class="setting-input remote-acl-num-input"
                      min={1}
                      max={50}
                      value={maxPersonalSchedulesDraft()}
                      aria-label={t('desktop.settingsRemote.maxPersonalSchedulesLabel')}
                      onInput={(e) => setMaxPersonalSchedulesDraft(e.currentTarget.value)}
                    />
                  </div>
                </Show>

                <div class="setting-row">
                  <SwitchField
                    label={t('desktop.settingsRemote.notifyOnAuthorizedFlowResults')}
                    checked={receiveAuthorizedFlowResults()}
                    onChange={(checked) => setReceiveAuthorizedFlowResults(checked)}
                  />
                </div>
              </div>

              {/* Optional Usage Quota */}
              <div class="remote-acl-section">
                <div class="remote-acl-section-head">
                  <h4>{t('desktop.settingsRemote.usageQuotaOptional')}</h4>
                  <small class="muted">{t('desktop.settingsRemote.quotaSoftCapAutoHint')}</small>
                </div>
                <div class="remote-acl-quota-grid">
                  <label class="field">
                    <span>{t('desktop.settingsRemote.dailyTokenLimit')}</span>
                    <input
                      type="number"
                      min={0}
                      step={1000}
                      placeholder={t('desktop.settingsRemote.unlimited')}
                      value={dailyTokenDraft()}
                      onInput={(e) => setDailyTokenDraft(e.currentTarget.value)}
                    />
                  </label>
                  <label class="field">
                    <span>{t('desktop.settingsRemote.monthlyUsdHardCap')}</span>
                    <input
                      type="number"
                      min={0}
                      step={1}
                      placeholder={t('desktop.settingsRemote.unlimited')}
                      value={monthlyUsdDraft()}
                      onInput={(e) => setMonthlyUsdDraft(e.currentTarget.value)}
                    />
                  </label>
                </div>
              </div>

              {/* Collapsible Advanced & High-Risk Permissions */}
              <AdvancedHighRiskSection
                principalKey={`${selectedPrincipalId()}:${aclResetSeq()}`}
                capabilities={capabilities()}
                onPatchCapabilities={patchCapabilities}
                onRequestConfirm={(req) =>
                  setPendingHighRisk({
                    ...req,
                    onConfirm: () => {
                      req.onConfirm();
                      setPendingHighRisk(undefined);
                    },
                  })
                }
              />
            </Show>
          </div>

          <footer class="remote-acl-footer">
            <Action onClick={props.onClose}>{t('desktop.base.cancel')}</Action>
            <Action primary disabled={!canSubmit()} onClick={() => void handleSave()}>
              {isNewMember()
                ? t('desktop.settingsRemote.createApply')
                : t('desktop.settingsRemote.saveApplyImmediately')}
            </Action>
          </footer>
        </div>
      </Modal>

      <Show when={pendingHighRisk()}>
        {(req) => <HighRiskGrantModal pending={req()} onCancel={() => setPendingHighRisk(undefined)} />}
      </Show>
      <Show when={pendingPrivacyShare()}>
        {(info) => (
          <PrivacyIsolatedShareModal
            projectName={info().projectName}
            pending={props.pending}
            onCancel={() => setPendingPrivacyShare(undefined)}
            onConfirm={() => void handleSave(true)}
          />
        )}
      </Show>
    </>
  );
}
