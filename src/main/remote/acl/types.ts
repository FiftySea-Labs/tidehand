import {
  ACTIVE_RUN_STATUSES,
  type ApprovalAuthority,
  type BotGrantMode,
  type DelegatedEntityManagementGrants,
  type FlowGrantMode,
  type GroupGrantMode,
  type MemoryAccessMode,
  type PrincipalRolePreset,
  type ProjectConversationMode,
  type ProjectGrantMode,
  type ProjectGrantScope,
  type ShellAccessMode,
  type SkillAccessMode,
} from '@tidehand/remote-protocol';
import type { Data, Item } from '../../../shared/host';

export const REMOTE_PRINCIPALS_TABLE = 'remote_principals';
export const OWNER_PRINCIPAL_ID = 'owner';
export const DEFAULT_MAX_DEDICATED_BOTS = 3;
export const DEFAULT_MAX_PERSONAL_SCHEDULES = 10;

export interface PrincipalAclPolicy extends Item {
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

export interface SavePrincipalInput {
  id?: string;
  expectedVersion?: number;
  displayName: string;
  preset: PrincipalRolePreset;
  bots?: {
    defaultMode?: BotGrantMode;
    grants?: Record<string, BotGrantMode>;
    canCreateDedicatedBot?: boolean;
    maxDedicatedBots?: number;
  };
  groups?: {
    defaultMode?: GroupGrantMode;
    grants?: Record<string, GroupGrantMode>;
  };
  flows?: {
    defaultMode?: FlowGrantMode;
    grants?: Record<string, FlowGrantMode>;
    canToggleSchedules?: boolean;
    canManagePersonalSchedules?: boolean;
    maxPersonalSchedules?: number;
  };
  projects?: {
    defaultMode?: ProjectGrantMode;
    grants?: Record<string, ProjectGrantMode>;
    scopes?: Record<string, ProjectGrantScope>;
  };
  capabilities?: Partial<PrincipalAclPolicy['capabilities']>;
  notifications?: Partial<PrincipalAclPolicy['notifications']>;
  quota?: PrincipalAclPolicy['quota'] | null;
  /** Explicit Owner acknowledgement required to share any `privacyIsolated` Project with a non-owner principal. */
  confirmSharePrivacyIsolated?: boolean;
}

export interface PrincipalUsageSnapshot {
  dailyTokens: number;
  monthlyUsd: number;
}

export type PrincipalUsageReader = (
  principalId: string,
  localDay: string,
  monthPrefix: string,
) => PrincipalUsageSnapshot;

export type AclDecision = { allowed: true } | { allowed: false; code: string; details?: Data };

export const VALID_PRESETS = new Set<PrincipalRolePreset>(['owner', 'family', 'collaborator', 'viewer', 'custom']);
export const VALID_BOT_MODES = new Set<BotGrantMode>([
  'none',
  'read_only',
  'chat_isolated',
  'chat_shared',
  'dedicated',
]);
export const VALID_GROUP_MODES = new Set<GroupGrantMode>(['none', 'read_only', 'chat_isolated', 'chat_shared']);
export const VALID_FLOW_MODES = new Set<FlowGrantMode>(['none', 'view_results', 'run']);
export const VALID_PROJECT_MODES = new Set<ProjectGrantMode>(['none', 'view_only', 'collaborate', 'manage']);
export const VALID_PROJECT_CONVERSATION_MODES = new Set<ProjectConversationMode>(['isolated', 'shared']);
export const MAX_PROJECT_EXCLUDED_SUBDIRS = 64;
export type {
  DelegatedEntityManagementGrants,
  MemoryAccessMode,
  ProjectConversationMode,
  ProjectGrantScope,
  ShellAccessMode,
  SkillAccessMode,
};
export const VALID_APPROVAL_AUTHORITIES = new Set<ApprovalAuthority>([
  'owner_full',
  'self_including_high_risk',
  'low_risk_self_only',
  'delegate_to_owner',
  'none',
]);
export const VALID_MEMORY_ACCESS = new Set<MemoryAccessMode>(['full', 'member_isolated', 'dedicated_only', 'none']);
export const VALID_SKILL_ACCESS = new Set<SkillAccessMode>(['none', 'bound_safe', 'bound_all']);
export const VALID_SHELL_ACCESS = new Set<ShellAccessMode>(['none', 'sandboxed', 'unsandboxed']);

export { ACTIVE_RUN_STATUSES };

export function localDayKey(ts: number): string {
  const date = new Date(ts);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function buildPresetPrincipalPolicy(
  preset: PrincipalRolePreset,
  id: string,
  displayName: string,
  ts: number,
  version = 1,
): PrincipalAclPolicy {
  if (preset === 'owner') {
    return {
      id: OWNER_PRINCIPAL_ID,
      version,
      displayName: displayName || 'Owner',
      preset: 'owner',
      bots: {
        defaultMode: 'chat_shared',
        grants: {},
        canCreateDedicatedBot: true,
      },
      flows: {
        defaultMode: 'run',
        grants: {},
        canToggleSchedules: true,
        canManagePersonalSchedules: true,
      },
      capabilities: {
        approvalAuthority: 'owner_full',
        workspaceBrowseAndDiff: true,
        workspaceApplyUndo: true,
        artifactDownload: true,
        attachmentUpload: true,
        canSelectBotModel: true,
        memoryAccess: 'full',
        allowHostMcpAndCua: true,
        skillAccess: 'bound_all',
        shellAccess: 'unsandboxed',
        allowTrustedMode: true,
        allowOverlayDirect: true,
        allowHostUpdates: true,
        entityManagement: { flows: true, schedules: true, projects: true, groups: true },
      },
      notifications: {
        receiveOwnRunResults: true,
        receiveAuthorizedFlowResults: true,
        receiveApprovals: true,
      },
      createdAt: ts,
      updatedAt: ts,
    };
  }

  if (preset === 'viewer') {
    return {
      id,
      version,
      displayName,
      preset: 'viewer',
      bots: {
        defaultMode: 'none',
        grants: {},
        canCreateDedicatedBot: false,
      },
      flows: {
        defaultMode: 'none',
        grants: {},
        canToggleSchedules: false,
        canManagePersonalSchedules: false,
      },
      capabilities: {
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
      },
      notifications: {
        receiveOwnRunResults: true,
        receiveAuthorizedFlowResults: false,
        receiveApprovals: false,
      },
      createdAt: ts,
      updatedAt: ts,
    };
  }

  if (preset === 'collaborator') {
    return {
      id,
      version,
      displayName,
      preset: 'collaborator',
      bots: {
        defaultMode: 'none',
        grants: {},
        canCreateDedicatedBot: true,
        maxDedicatedBots: DEFAULT_MAX_DEDICATED_BOTS,
      },
      flows: {
        defaultMode: 'none',
        grants: {},
        canToggleSchedules: true,
        canManagePersonalSchedules: true,
        maxPersonalSchedules: DEFAULT_MAX_PERSONAL_SCHEDULES,
      },
      capabilities: {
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
      },
      notifications: {
        receiveOwnRunResults: true,
        receiveAuthorizedFlowResults: false,
        receiveApprovals: true,
      },
      createdAt: ts,
      updatedAt: ts,
    };
  }

  // 'family' and 'custom' share the conservative daily family baseline (Default-Deny, delegate_to_owner).
  return {
    id,
    version,
    displayName,
    preset,
    bots: {
      defaultMode: 'none',
      grants: {},
      canCreateDedicatedBot: false,
    },
    flows: {
      defaultMode: 'none',
      grants: {},
      canToggleSchedules: false,
      canManagePersonalSchedules: false,
    },
    capabilities: {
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
    },
    notifications: {
      receiveOwnRunResults: true,
      receiveAuthorizedFlowResults: false,
      receiveApprovals: false,
    },
    createdAt: ts,
    updatedAt: ts,
  };
}

/**
 * Fail-closed fallback used whenever a non-owner principal record is missing or
 * structurally corrupted.
 */
export function buildFailClosedPolicy(principalId: string): PrincipalAclPolicy {
  return {
    id: principalId,
    version: 0,
    displayName: 'Restricted',
    preset: 'viewer',
    bots: {
      defaultMode: 'none',
      grants: {},
      canCreateDedicatedBot: false,
    },
    flows: {
      defaultMode: 'none',
      grants: {},
      canToggleSchedules: false,
      canManagePersonalSchedules: false,
    },
    capabilities: {
      approvalAuthority: 'none',
      workspaceBrowseAndDiff: false,
      workspaceApplyUndo: false,
      artifactDownload: false,
      attachmentUpload: false,
      canSelectBotModel: false,
      memoryAccess: 'none',
      allowHostMcpAndCua: false,
      skillAccess: 'none',
      shellAccess: 'none',
      allowTrustedMode: false,
      allowOverlayDirect: false,
      allowHostUpdates: false,
    },
    notifications: {
      receiveOwnRunResults: false,
      receiveAuthorizedFlowResults: false,
      receiveApprovals: false,
    },
    createdAt: 0,
    updatedAt: 0,
  };
}

export interface HighRiskAclElevationNotice {
  tier: 1 | 2;
  capability: string;
  summary: string;
}

/**
 * Detects newly enabled Tier 1 / Tier 2 high-risk capabilities between a previous
 * and next non-owner policy so every grant is recorded in `remote_audit_logs`.
 */
export function detectHighRiskCapabilityElevations(
  prev: PrincipalAclPolicy | undefined,
  next: PrincipalAclPolicy,
): HighRiskAclElevationNotice[] {
  if (next.id === OWNER_PRINCIPAL_ID || next.preset === 'owner') return [];
  const out: HighRiskAclElevationNotice[] = [];
  const prevCaps = prev?.capabilities;
  const nextCaps = next.capabilities;

  if (
    nextCaps.shellAccess === 'sandboxed' &&
    prevCaps?.shellAccess !== 'sandboxed' &&
    prevCaps?.shellAccess !== 'unsandboxed'
  ) {
    out.push({ tier: 1, capability: 'shellAccess:sandboxed', summary: 'Enabled sandboxed Shell access' });
  }
  if (nextCaps.shellAccess === 'unsandboxed' && prevCaps?.shellAccess !== 'unsandboxed') {
    out.push({ tier: 2, capability: 'shellAccess:unsandboxed', summary: 'Enabled unsandboxed host Shell access' });
  }
  if (nextCaps.allowTrustedMode === true && prevCaps?.allowTrustedMode !== true) {
    out.push({ tier: 2, capability: 'allowTrustedMode', summary: 'Enabled Trusted auto-approval mode' });
  }
  if (
    nextCaps.approvalAuthority === 'self_including_high_risk' &&
    prevCaps?.approvalAuthority !== 'self_including_high_risk'
  ) {
    out.push({
      tier: 1,
      capability: 'approvalAuthority:self_including_high_risk',
      summary: 'Enabled self-approval for own high-risk operations',
    });
  }
  if (nextCaps.allowHostMcpAndCua === true && prevCaps?.allowHostMcpAndCua !== true) {
    out.push({ tier: 1, capability: 'allowHostMcpAndCua', summary: 'Enabled Host MCP, Browser, and Computer Use' });
  }
  if (nextCaps.allowOverlayDirect === true && prevCaps?.allowOverlayDirect !== true) {
    out.push({ tier: 1, capability: 'allowOverlayDirect', summary: 'Enabled virtual LAN / overlay direct endpoints' });
  }
  if (nextCaps.allowHostUpdates === true && prevCaps?.allowHostUpdates !== true) {
    out.push({ tier: 1, capability: 'allowHostUpdates', summary: 'Enabled remote Host update & restart control' });
  }
  if (nextCaps.skillAccess === 'bound_all' && prevCaps?.skillAccess !== 'bound_all') {
    out.push({ tier: 1, capability: 'skillAccess:bound_all', summary: 'Enabled script-bearing bound Skills access' });
  }
  if (nextCaps.memoryAccess === 'full' && prevCaps?.memoryAccess !== 'full') {
    out.push({ tier: 1, capability: 'memoryAccess:full', summary: 'Enabled full Owner BOT memory access' });
  }
  const mgmtKeys = ['flows', 'schedules', 'projects', 'groups'] as const;
  for (const key of mgmtKeys) {
    if (nextCaps.entityManagement?.[key] === true && prevCaps?.entityManagement?.[key] !== true) {
      out.push({
        tier: 1,
        capability: `entityManagement.${key}`,
        summary: `Enabled delegated ${key} management`,
      });
    }
  }
  return out;
}

export function isValidPrincipalPolicy(raw: unknown): raw is PrincipalAclPolicy {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'string' || !obj.id.trim()) return false;
  if (typeof obj.version !== 'number' || !Number.isInteger(obj.version) || obj.version < 0) return false;
  if (typeof obj.displayName !== 'string') return false;
  if (!VALID_PRESETS.has(obj.preset as PrincipalRolePreset)) return false;
  const bots = obj.bots as Record<string, unknown> | undefined;
  const flows = obj.flows as Record<string, unknown> | undefined;
  const caps = obj.capabilities as Record<string, unknown> | undefined;
  const notifs = obj.notifications as Record<string, unknown> | undefined;
  if (!bots || typeof bots !== 'object' || !VALID_BOT_MODES.has(bots.defaultMode as BotGrantMode)) return false;
  if (!bots.grants || typeof bots.grants !== 'object' || Array.isArray(bots.grants)) return false;
  if (!flows || typeof flows !== 'object' || !VALID_FLOW_MODES.has(flows.defaultMode as FlowGrantMode)) return false;
  if (!flows.grants || typeof flows.grants !== 'object' || Array.isArray(flows.grants)) return false;
  if (!caps || typeof caps !== 'object') return false;
  if (!VALID_APPROVAL_AUTHORITIES.has(caps.approvalAuthority as ApprovalAuthority)) return false;
  if (!VALID_MEMORY_ACCESS.has(caps.memoryAccess as MemoryAccessMode)) return false;
  if (caps.skillAccess !== undefined && !VALID_SKILL_ACCESS.has(caps.skillAccess as SkillAccessMode)) return false;
  if (caps.shellAccess !== undefined && !VALID_SHELL_ACCESS.has(caps.shellAccess as ShellAccessMode)) return false;
  if (!notifs || typeof notifs !== 'object') return false;
  return true;
}
