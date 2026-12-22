import type {
  ApprovalAuthority,
  BotGrantMode,
  DelegatedEntityManagementGrants,
  FlowGrantMode,
  GroupGrantMode,
  MemoryAccessMode,
  PrincipalRolePreset,
  ProjectGrantMode,
  ProjectGrantScope,
  ShellAccessMode,
  SkillAccessMode,
} from '@tidehand/remote-protocol';
import type { PrincipalAclPolicyView } from '../PrincipalAclDrawer';

export type WorkspaceAccessMode = 'off' | 'browse' | 'undo';

export interface PendingHighRiskConfirmation {
  tier: 1 | 2;
  titleKey: string;
  bodyKey: string;
  bodyParams?: Record<string, string>;
  onConfirm: () => void;
}

export function defaultCapabilitiesForPreset(preset: PrincipalRolePreset): PrincipalAclPolicyView['capabilities'] {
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
      skillAccess: 'none',
      shellAccess: 'none',
      allowTrustedMode: false,
      allowOverlayDirect: false,
      allowHostUpdates: false,
      entityManagement: undefined,
    };
  }
  if (preset === 'collaborator') {
    return {
      approvalAuthority: 'low_risk_self_only',
      workspaceBrowseAndDiff: true,
      workspaceApplyUndo: true,
      artifactDownload: true,
      attachmentUpload: true,
      canSelectBotModel: true,
      memoryAccess: 'member_isolated',
      allowHostMcpAndCua: false,
      skillAccess: 'bound_safe',
      shellAccess: 'none',
      allowTrustedMode: false,
      allowOverlayDirect: false,
      allowHostUpdates: false,
      entityManagement: undefined,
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
    skillAccess: 'bound_safe',
    shellAccess: 'none',
    allowTrustedMode: false,
    allowOverlayDirect: false,
    allowHostUpdates: false,
    entityManagement: undefined,
  };
}

export function workspaceModeFromCaps(
  caps: Pick<PrincipalAclPolicyView['capabilities'], 'workspaceBrowseAndDiff' | 'workspaceApplyUndo'>,
): WorkspaceAccessMode {
  if (caps.workspaceBrowseAndDiff && caps.workspaceApplyUndo) return 'undo';
  if (caps.workspaceBrowseAndDiff) return 'browse';
  return 'off';
}

export function countActiveHighRiskGrants(caps: PrincipalAclPolicyView['capabilities']): number {
  let count = 0;
  if (caps.shellAccess === 'sandboxed' || caps.shellAccess === 'unsandboxed') count += 1;
  if (caps.allowTrustedMode === true) count += 1;
  if (caps.allowHostMcpAndCua === true) count += 1;
  if (caps.allowOverlayDirect === true) count += 1;
  if (caps.allowHostUpdates === true) count += 1;
  if (caps.entityManagement) {
    if (caps.entityManagement.flows) count += 1;
    if (caps.entityManagement.schedules) count += 1;
    if (caps.entityManagement.projects) count += 1;
    if (caps.entityManagement.groups) count += 1;
  }
  return count;
}

export interface ClonedMemberDraft {
  preset: PrincipalRolePreset;
  botGrants: Record<string, BotGrantMode>;
  canCreateDedicatedBot: boolean;
  maxDedicatedBots: number;
  groupGrants: Record<string, GroupGrantMode>;
  flowGrants: Record<string, FlowGrantMode>;
  canToggleSchedules: boolean;
  canManagePersonalSchedules: boolean;
  maxPersonalSchedules: number;
  projectGrants: Record<string, ProjectGrantMode>;
  projectScopes: Record<string, ProjectGrantScope>;
  capabilities: PrincipalAclPolicyView['capabilities'];
  receiveAuthorizedFlowResults: boolean;
  dailyTokenDraft: string;
  monthlyUsdDraft: string;
}

/**
 * Clones an existing non-owner principal's grants & safe capabilities into a new-member draft,
 * intentionally stripping ALL Tier 1 & Tier 2 high-risk capabilities so dangerous flags are
 * never silently inherited across members.
 */
export function clonePrincipalWithoutHighRisk(source: PrincipalAclPolicyView): ClonedMemberDraft {
  const safeProjects: Record<string, ProjectGrantMode> = {};
  for (const [pid, mode] of Object.entries(source.projects?.grants ?? {})) {
    if (mode === 'none') continue;
    safeProjects[pid] = mode === 'manage' ? 'collaborate' : mode;
  }
  const copiedScopes: Record<string, ProjectGrantScope> = {};
  for (const [pid, scope] of Object.entries(source.projects?.scopes ?? {})) {
    if (!safeProjects[pid]) continue;
    copiedScopes[pid] = {
      ...(scope.conversationMode ? { conversationMode: scope.conversationMode } : {}),
      ...(Array.isArray(scope.excludedSubdirs) ? { excludedSubdirs: [...scope.excludedSubdirs] } : {}),
    };
  }
  const safeApproval: ApprovalAuthority =
    source.capabilities.approvalAuthority === 'self_including_high_risk' ||
    source.capabilities.approvalAuthority === 'owner_full'
      ? 'low_risk_self_only'
      : source.capabilities.approvalAuthority;
  const safeMemory: MemoryAccessMode =
    source.capabilities.memoryAccess === 'full' ? 'member_isolated' : source.capabilities.memoryAccess;
  const safeSkill: SkillAccessMode =
    source.capabilities.skillAccess === 'bound_all' ? 'bound_safe' : (source.capabilities.skillAccess ?? 'none');

  return {
    preset: source.preset === 'owner' ? 'family' : source.preset,
    botGrants: { ...source.bots.grants },
    canCreateDedicatedBot: source.bots.canCreateDedicatedBot === true,
    maxDedicatedBots: source.bots.maxDedicatedBots ?? 3,
    groupGrants: { ...(source.groups?.grants ?? {}) },
    flowGrants: { ...source.flows.grants },
    canToggleSchedules: source.flows.canToggleSchedules === true,
    canManagePersonalSchedules: source.flows.canManagePersonalSchedules === true,
    maxPersonalSchedules: source.flows.maxPersonalSchedules ?? 10,
    projectGrants: safeProjects,
    projectScopes: copiedScopes,
    capabilities: {
      approvalAuthority: safeApproval,
      workspaceBrowseAndDiff: source.capabilities.workspaceBrowseAndDiff === true,
      workspaceApplyUndo: source.capabilities.workspaceApplyUndo === true,
      artifactDownload: source.capabilities.artifactDownload === true,
      attachmentUpload: source.capabilities.attachmentUpload === true,
      canSelectBotModel: source.capabilities.canSelectBotModel === true,
      memoryAccess: safeMemory,
      allowHostMcpAndCua: false,
      skillAccess: safeSkill,
      shellAccess: 'none' as ShellAccessMode,
      allowTrustedMode: false,
      allowOverlayDirect: false,
      allowHostUpdates: false,
      entityManagement: undefined as DelegatedEntityManagementGrants | undefined,
    },
    receiveAuthorizedFlowResults: source.notifications.receiveAuthorizedFlowResults === true,
    dailyTokenDraft: source.quota?.dailyTokenLimit ? String(source.quota.dailyTokenLimit) : '',
    monthlyUsdDraft: source.quota?.monthlyUsdHardCap ? String(source.quota.monthlyUsdHardCap) : '',
  };
}
