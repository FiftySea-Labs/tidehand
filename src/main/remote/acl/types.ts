import {
  ACTIVE_RUN_STATUSES,
  type ApprovalAuthority,
  type BotGrantMode,
  type FlowGrantMode,
  type GroupGrantMode,
  type PrincipalRolePreset,
  type ProjectConversationMode,
  type ProjectGrantMode,
  type ProjectGrantScope,
} from '@tidehand/remote-protocol';
import type { Data, Item } from '../../../shared/host';

export const REMOTE_PRINCIPALS_TABLE = 'remote_principals';
export const OWNER_PRINCIPAL_ID = 'owner';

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
  };
  projects?: {
    defaultMode?: ProjectGrantMode;
    grants?: Record<string, ProjectGrantMode>;
    scopes?: Record<string, ProjectGrantScope>;
  };
  capabilities?: Partial<PrincipalAclPolicy['capabilities']>;
  notifications?: Partial<PrincipalAclPolicy['notifications']>;
  quota?: PrincipalAclPolicy['quota'] | null;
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

export const VALID_PRESETS = new Set<PrincipalRolePreset>(['owner', 'family', 'viewer', 'custom']);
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
export type { ProjectConversationMode, ProjectGrantScope };
export const VALID_APPROVAL_AUTHORITIES = new Set<ApprovalAuthority>([
  'owner_full',
  'delegate_to_owner',
  'low_risk_self_only',
  'none',
]);
export const VALID_MEMORY_ACCESS = new Set(['full', 'dedicated_only', 'none'] as const);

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

  // 'family' and 'custom' share the conservative family baseline (Default-Deny, delegate_to_owner).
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
  if (!VALID_MEMORY_ACCESS.has(caps.memoryAccess as 'full' | 'dedicated_only' | 'none')) return false;
  if (!notifs || typeof notifs !== 'object') return false;
  return true;
}
