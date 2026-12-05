import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  computeUnifiedInboxCounts,
  type ApprovalAuthority,
  type BotGrantMode,
  type EffectiveAclView,
  type FlowGrantMode,
  type GroupGrantMode,
  type PrincipalRolePreset,
  type RemoteTopic,
  type UnifiedInboxItem,
  type UnifiedInboxSnapshot,
  type UnreadConversationItem,
} from '@tidehand/remote-protocol';
import { HostError, type Data, type Item, type Run, type Store } from '../../shared/host';
import { isHighRiskAttentionDetails } from './guardrails';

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

const VALID_PRESETS = new Set<PrincipalRolePreset>(['owner', 'family', 'viewer', 'custom']);
const VALID_BOT_MODES = new Set<BotGrantMode>(['none', 'read_only', 'chat_isolated', 'chat_shared', 'dedicated']);
const VALID_GROUP_MODES = new Set<GroupGrantMode>(['none', 'read_only', 'chat_isolated', 'chat_shared']);
const VALID_FLOW_MODES = new Set<FlowGrantMode>(['none', 'view_results', 'run']);
const VALID_APPROVAL_AUTHORITIES = new Set<ApprovalAuthority>([
  'owner_full',
  'delegate_to_owner',
  'low_risk_self_only',
  'none',
]);
const VALID_MEMORY_ACCESS = new Set(['full', 'dedicated_only', 'none'] as const);

const ACTIVE_RUN_STATUSES = new Set([
  'queued',
  'preparing',
  'dispatching',
  'running',
  'waiting_input',
  'waiting_approval',
  'cancelling',
]);

function localDayKey(ts: number): string {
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
 * structurally corrupted (M18 §1 Invariant 3).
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

function isValidPrincipalPolicy(raw: unknown): raw is PrincipalAclPolicy {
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

export function isOwnerPolicy(policy: PrincipalAclPolicy): boolean {
  return policy.id === OWNER_PRINCIPAL_ID && policy.preset === 'owner';
}

export function getBotGrantMode(policy: PrincipalAclPolicy, botId: string): BotGrantMode {
  if (isOwnerPolicy(policy)) return 'chat_shared';
  const explicit = policy.bots.grants[botId];
  if (explicit && VALID_BOT_MODES.has(explicit)) return explicit;
  return policy.bots.defaultMode;
}

export function isBotReadable(mode: BotGrantMode): boolean {
  return mode !== 'none';
}

export function isBotWritable(mode: BotGrantMode): boolean {
  return mode === 'chat_isolated' || mode === 'chat_shared' || mode === 'dedicated';
}

export function getGroupGrantMode(policy: PrincipalAclPolicy, groupChatId: string): GroupGrantMode {
  if (isOwnerPolicy(policy)) return 'chat_shared';
  const explicit = policy.groups?.grants?.[groupChatId];
  if (explicit && VALID_GROUP_MODES.has(explicit)) return explicit;
  return policy.groups?.defaultMode ?? 'none';
}

export function isGroupReadable(mode: GroupGrantMode): boolean {
  return mode !== 'none';
}

export function isGroupWritable(mode: GroupGrantMode): boolean {
  return mode === 'chat_isolated' || mode === 'chat_shared';
}

export function canAccessGroupSession(
  policy: PrincipalAclPolicy,
  groupMode: GroupGrantMode,
  session: { ownerPrincipalId?: string; visibility?: 'private' | 'shared' },
): boolean {
  if (isOwnerPolicy(policy)) return true;
  if (!isGroupReadable(groupMode)) return false;
  const sessionOwner = session.ownerPrincipalId || OWNER_PRINCIPAL_ID;
  if (sessionOwner === policy.id) return true;
  if ((groupMode === 'chat_shared' || groupMode === 'read_only') && session.visibility === 'shared') {
    return true;
  }
  return false;
}

export function canWriteGroupSession(
  policy: PrincipalAclPolicy,
  groupMode: GroupGrantMode,
  session: { ownerPrincipalId?: string; visibility?: 'private' | 'shared' },
): boolean {
  return isGroupWritable(groupMode) && canAccessGroupSession(policy, groupMode, session);
}

/**
 * Enforces M18 Confused-Deputy defense inside multi-BOT group chats:
 * filters member BOTs strictly to those the principal is independently authorized to read/chat with.
 */
export function filterAuthorizedGroupMembers(
  policy: PrincipalAclPolicy,
  memberBotIds: readonly string[],
  requireWrite = false,
): string[] {
  if (isOwnerPolicy(policy)) return [...memberBotIds];
  return memberBotIds.filter((botId) => {
    const mode = getBotGrantMode(policy, botId);
    return requireWrite ? isBotWritable(mode) : isBotReadable(mode);
  });
}

export function getFlowGrantMode(policy: PrincipalAclPolicy, flowId: string): FlowGrantMode {
  if (isOwnerPolicy(policy)) return 'run';
  const explicit = policy.flows.grants[flowId];
  if (explicit && VALID_FLOW_MODES.has(explicit)) return explicit;
  return policy.flows.defaultMode;
}

export function canAccessSession(
  policy: PrincipalAclPolicy,
  botMode: BotGrantMode,
  session: { ownerPrincipalId?: string; visibility?: 'private' | 'shared' },
): boolean {
  if (isOwnerPolicy(policy)) return true;
  if (!isBotReadable(botMode)) return false;
  const sessionOwner = session.ownerPrincipalId || OWNER_PRINCIPAL_ID;
  if (sessionOwner === policy.id) return true;
  if ((botMode === 'chat_shared' || botMode === 'read_only') && session.visibility === 'shared') {
    return true;
  }
  return false;
}

export function canWriteSession(
  policy: PrincipalAclPolicy,
  botMode: BotGrantMode,
  session: { ownerPrincipalId?: string; visibility?: 'private' | 'shared' },
): boolean {
  return isBotWritable(botMode) && canAccessSession(policy, botMode, session);
}

export function canAccessBotMemory(policy: PrincipalAclPolicy, botId: string): boolean {
  if (isOwnerPolicy(policy)) return true;
  const mode = getBotGrantMode(policy, botId);
  if (!isBotReadable(mode)) return false;
  if (policy.capabilities.memoryAccess === 'none') return false;
  if (policy.capabilities.memoryAccess === 'dedicated_only') return mode === 'dedicated';
  return true;
}

export function canApproveAttention(policy: PrincipalAclPolicy, record: { kind?: string; details?: Data }): boolean {
  if (record.kind !== 'approval') return true;
  if (isOwnerPolicy(policy) || policy.capabilities.approvalAuthority === 'owner_full') return true;
  if (
    policy.capabilities.approvalAuthority === 'none' ||
    policy.capabilities.approvalAuthority === 'delegate_to_owner'
  ) {
    return false;
  }
  if (policy.capabilities.approvalAuthority === 'low_risk_self_only') {
    if (isHighRiskAttentionDetails(record.details)) return false;
    if (record.details?.hostOwnedConfirmation === true) return false;
    return true;
  }
  return false;
}

export function resolveRunPrincipalId(run: Run): string {
  const fromOrigin = run.request.origin?.principalId;
  if (typeof fromOrigin === 'string' && fromOrigin.trim()) return fromOrigin.trim();
  return OWNER_PRINCIPAL_ID;
}

export function resolveRunAccess(
  store: Store,
  policy: PrincipalAclPolicy,
  run: Run,
): { readable: boolean; writable: boolean; ownerPrincipalId: string } {
  const originPrincipal = resolveRunPrincipalId(run);
  if (isOwnerPolicy(policy)) {
    return { readable: true, writable: true, ownerPrincipalId: originPrincipal };
  }

  if (run.request.executor.kind === 'bot') {
    const botId = run.request.executor.id;
    const botMode = getBotGrantMode(policy, botId);
    if (!isBotReadable(botMode)) {
      return { readable: false, writable: false, ownerPrincipalId: originPrincipal };
    }
    if (run.request.trigger === 'group_message' && run.request.target.groupChatId) {
      const groupChatId = run.request.target.groupChatId;
      const groupMode = getGroupGrantMode(policy, groupChatId);
      if (!isGroupReadable(groupMode)) {
        return { readable: false, writable: false, ownerPrincipalId: originPrincipal };
      }
      const gSessId = run.request.target.groupSessionId ?? run.request.target.sessionId;
      if (typeof gSessId === 'string' && gSessId) {
        const gSess = store.get<
          Item & { groupChatId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
        >('group_sessions', gSessId);
        if (gSess && gSess.groupChatId === groupChatId) {
          const readable = canAccessGroupSession(policy, groupMode, gSess);
          const writable = canWriteGroupSession(policy, groupMode, gSess) && isBotWritable(botMode);
          return {
            readable,
            writable,
            ownerPrincipalId: gSess.ownerPrincipalId || originPrincipal,
          };
        }
      }
      const readable = originPrincipal === policy.id;
      return {
        readable,
        writable: readable && isGroupWritable(groupMode) && isBotWritable(botMode),
        ownerPrincipalId: originPrincipal,
      };
    }
    const sessionId = run.request.target.sessionId;
    if (typeof sessionId === 'string' && sessionId) {
      const session = store.get<
        Item & { botId?: string; purpose?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
      >('bot_sessions', sessionId);
      if (session && session.botId === botId) {
        // Delegated object_call runs execute inside a shared system `purpose: 'call'` session whose
        // ownerPrincipalId defaults to 'owner'; authorize by caller principal + target BOT + parent session.
        if (run.request.trigger === 'object_call' && session.purpose === 'call') {
          if (originPrincipal !== policy.id) {
            return { readable: false, writable: false, ownerPrincipalId: originPrincipal };
          }
          let parentReadable = true;
          let parentWritable = true;
          const callerRef = run.request.origin?.caller as { kind?: unknown; id?: unknown } | undefined;
          const parentSessionId =
            typeof run.request.origin?.parentSessionId === 'string' && run.request.origin.parentSessionId.trim()
              ? run.request.origin.parentSessionId.trim()
              : undefined;
          if (parentSessionId && callerRef?.kind === 'bot' && typeof callerRef.id === 'string' && callerRef.id) {
            const parentBotMode = getBotGrantMode(policy, callerRef.id);
            const parentSession = store.get<
              Item & { botId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
            >('bot_sessions', parentSessionId);
            if (!parentSession || parentSession.botId !== callerRef.id) {
              parentReadable = false;
              parentWritable = false;
            } else {
              parentReadable = canAccessSession(policy, parentBotMode, parentSession);
              parentWritable = canWriteSession(policy, parentBotMode, parentSession);
            }
          }
          const readable = isBotReadable(botMode) && parentReadable;
          const writable = readable && isBotWritable(botMode) && parentWritable;
          return {
            readable,
            writable,
            ownerPrincipalId: originPrincipal,
          };
        }
        const readable = canAccessSession(policy, botMode, session);
        const writable = canWriteSession(policy, botMode, session);
        return {
          readable,
          writable,
          ownerPrincipalId: session.ownerPrincipalId || originPrincipal,
        };
      }
    }
    const readable = originPrincipal === policy.id;
    return { readable, writable: readable && isBotWritable(botMode), ownerPrincipalId: originPrincipal };
  }

  // Flow run
  const flowMode = getFlowGrantMode(policy, run.request.executor.id);
  if (flowMode === 'none') {
    return { readable: false, writable: false, ownerPrincipalId: originPrincipal };
  }
  return {
    readable: true,
    writable: flowMode === 'run' && originPrincipal === policy.id,
    ownerPrincipalId: originPrincipal,
  };
}

export function projectEffectiveAcl(policy: PrincipalAclPolicy, store: Store): EffectiveAclView {
  const owner = isOwnerPolicy(policy);
  const botModes: Record<string, Exclude<BotGrantMode, 'none'>> = {};
  const groupModes: Record<string, Exclude<GroupGrantMode, 'none'>> = {};
  const flowModes: Record<string, Exclude<FlowGrantMode, 'none'>> = {};

  const bots = store.list<Item & { archived?: boolean }>('bots').filter((b) => !b.archived);
  for (const bot of bots) {
    const mode = getBotGrantMode(policy, bot.id);
    if (mode !== 'none') botModes[bot.id] = mode;
  }

  const groupChats = store
    .list<Item & { archived?: boolean; memberBotIds?: string[] }>('group_chats')
    .filter((g) => !g.archived);
  for (const gc of groupChats) {
    const mode = getGroupGrantMode(policy, gc.id);
    if (mode === 'none') continue;
    const visibleMembers = filterAuthorizedGroupMembers(policy, gc.memberBotIds ?? [], false);
    if (owner || visibleMembers.length > 0) {
      groupModes[gc.id] = mode;
    }
  }

  const flows = store.list<Item & { archived?: boolean }>('flows').filter((t) => !t.archived);
  for (const flow of flows) {
    const mode = getFlowGrantMode(policy, flow.id);
    if (mode !== 'none') flowModes[flow.id] = mode;
  }

  const canApproveTools: EffectiveAclView['capabilities']['canApproveTools'] =
    owner || policy.capabilities.approvalAuthority === 'owner_full'
      ? 'full'
      : policy.capabilities.approvalAuthority === 'low_risk_self_only'
        ? 'low_risk_only'
        : policy.capabilities.approvalAuthority === 'delegate_to_owner'
          ? 'delegate_to_owner'
          : 'none';

  const activeDedicatedCount = owner
    ? 0
    : store
        .list<Item & { dedicatedPrincipalId?: string; archived?: boolean }>('bots')
        .filter((b) => !b.archived && b.dedicatedPrincipalId === policy.id).length;
  const maxDedicated = policy.bots.maxDedicatedBots ?? 3;

  return {
    principalId: policy.id,
    displayName: policy.displayName,
    preset: policy.preset,
    aclVersion: policy.version,
    isOwner: owner,
    botModes,
    groupModes,
    flowModes,
    capabilities: {
      canApproveTools,
      workspaceBrowseAndDiff: policy.capabilities.workspaceBrowseAndDiff,
      workspaceApplyUndo: policy.capabilities.workspaceApplyUndo,
      artifactDownload: policy.capabilities.artifactDownload,
      attachmentUpload: policy.capabilities.attachmentUpload,
      canSelectBotModel: policy.capabilities.canSelectBotModel,
      canToggleSchedules: policy.flows.canToggleSchedules,
      canCreateDedicatedBot: owner ? true : policy.bots.canCreateDedicatedBot,
      ...(!owner
        ? {
            remainingDedicatedBotSlots: policy.bots.canCreateDedicatedBot
              ? Math.max(0, maxDedicated - activeDedicatedCount)
              : 0,
          }
        : {}),
      canManageBots: owner,
      canManageFlows: owner,
      canManageGroups: owner,
      canManageSchedules: owner,
      memoryAccess: policy.capabilities.memoryAccess,
    },
  };
}

function defaultReadUsageFromStore(
  store: Store,
  principalId: string,
  localDay: string,
  monthPrefix: string,
): PrincipalUsageSnapshot {
  const db = (store as Store & { db?: DatabaseSync }).db;
  if (!db) return { dailyTokens: 0, monthlyUsd: 0 };
  try {
    const dayRow = db
      .prepare(
        'SELECT COALESCE(SUM(total_tokens), 0) AS total FROM usage_ledger WHERE principal_id = ? AND local_day = ?',
      )
      .get(principalId, localDay) as { total?: number } | undefined;
    const monthRow = db
      .prepare(
        "SELECT COALESCE(SUM(cost_usd), 0) AS total FROM usage_ledger WHERE principal_id = ? AND local_day LIKE ? AND cost_kind = 'actual_estimate'",
      )
      .get(principalId, `${monthPrefix}%`) as { total?: number } | undefined;
    return {
      dailyTokens: Number(dayRow?.total ?? 0),
      monthlyUsd: Number(monthRow?.total ?? 0),
    };
  } catch {
    return { dailyTokens: 0, monthlyUsd: 0 };
  }
}

/**
 * Persistent Host ACL policy store (`remote_principals`) with optimistic locking
 * and strict Fail-Closed resolution for non-owner principals (M18 §2.1).
 */
export function createRemoteAclStore(store: Store, now: () => number = Date.now) {
  function ensureOwnerPrincipal(): PrincipalAclPolicy {
    const existing = store.get<PrincipalAclPolicy>(REMOTE_PRINCIPALS_TABLE, OWNER_PRINCIPAL_ID);
    if (existing && isValidPrincipalPolicy(existing) && existing.preset === 'owner') {
      return existing;
    }
    const created = buildPresetPrincipalPolicy('owner', OWNER_PRINCIPAL_ID, 'Owner', now(), 1);
    return store.put<PrincipalAclPolicy>(REMOTE_PRINCIPALS_TABLE, created);
  }

  function resolvePolicy(principalId?: string): PrincipalAclPolicy {
    if (!principalId || principalId === OWNER_PRINCIPAL_ID) {
      const existing = store.get<PrincipalAclPolicy>(REMOTE_PRINCIPALS_TABLE, OWNER_PRINCIPAL_ID);
      if (existing && isValidPrincipalPolicy(existing) && existing.preset === 'owner') {
        return existing;
      }
      return buildPresetPrincipalPolicy('owner', OWNER_PRINCIPAL_ID, 'Owner', 0, 1);
    }
    const raw = store.get<Item>(REMOTE_PRINCIPALS_TABLE, principalId);
    if (!isValidPrincipalPolicy(raw)) {
      return buildFailClosedPolicy(principalId);
    }
    // Non-owner IDs may never elevate themselves to 'owner' preset even if DB row was edited.
    if (raw.preset === 'owner') {
      return buildFailClosedPolicy(principalId);
    }
    return raw;
  }

  function getPrincipal(principalId: string): PrincipalAclPolicy | undefined {
    const raw = store.get<Item>(REMOTE_PRINCIPALS_TABLE, principalId);
    if (!isValidPrincipalPolicy(raw)) return undefined;
    return raw;
  }

  function listPrincipals(): PrincipalAclPolicy[] {
    const owner = ensureOwnerPrincipal();
    const rows = store
      .list<Item>(REMOTE_PRINCIPALS_TABLE)
      .filter(isValidPrincipalPolicy)
      .filter((row) => row.id !== OWNER_PRINCIPAL_ID)
      .sort((a, b) => a.createdAt - b.createdAt);
    return [owner, ...rows];
  }

  function savePrincipal(input: SavePrincipalInput): PrincipalAclPolicy {
    const displayName = typeof input.displayName === 'string' ? input.displayName.trim().slice(0, 64) : '';
    if (!displayName) throw new HostError('INVALID_INPUT', { field: 'displayName' });
    if (!VALID_PRESETS.has(input.preset)) throw new HostError('INVALID_INPUT', { field: 'preset' });

    return store.transaction(() => {
      const requestedId = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : undefined;
      if (requestedId === OWNER_PRINCIPAL_ID || input.preset === 'owner') {
        if (requestedId && requestedId !== OWNER_PRINCIPAL_ID) {
          throw new HostError('INVALID_INPUT', { field: 'preset' });
        }
        const existing = ensureOwnerPrincipal();
        if (input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
          throw new HostError('VERSION_CONFLICT');
        }
        const next: PrincipalAclPolicy = {
          ...existing,
          displayName,
          version: existing.version + 1,
          updatedAt: now(),
        };
        return store.put<PrincipalAclPolicy>(REMOTE_PRINCIPALS_TABLE, next);
      }

      const existing = requestedId ? store.get<PrincipalAclPolicy>(REMOTE_PRINCIPALS_TABLE, requestedId) : undefined;
      if (requestedId && existing && !isValidPrincipalPolicy(existing)) {
        throw new HostError('INVALID_INPUT');
      }
      if (existing && input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
        throw new HostError('VERSION_CONFLICT');
      }

      const ts = now();
      const targetId = existing?.id ?? requestedId ?? `member:${randomUUID()}`;
      const base = buildPresetPrincipalPolicy(input.preset, targetId, displayName, existing?.createdAt ?? ts);

      const botGrants: Record<string, BotGrantMode> = {};
      const rawBotGrants = input.bots?.grants ?? existing?.bots.grants ?? {};
      for (const [botId, mode] of Object.entries(rawBotGrants)) {
        if (typeof botId === 'string' && botId.trim() && VALID_BOT_MODES.has(mode) && mode !== 'none') {
          botGrants[botId.trim()] = mode;
        }
      }

      const flowGrants: Record<string, FlowGrantMode> = {};
      const rawFlowGrants = input.flows?.grants ?? existing?.flows.grants ?? {};
      for (const [flowId, mode] of Object.entries(rawFlowGrants)) {
        if (typeof flowId === 'string' && flowId.trim() && VALID_FLOW_MODES.has(mode) && mode !== 'none') {
          flowGrants[flowId.trim()] = mode;
        }
      }

      const groupGrants: Record<string, GroupGrantMode> = {};
      const rawGroupGrants = input.groups?.grants ?? existing?.groups?.grants ?? {};
      for (const [groupChatId, mode] of Object.entries(rawGroupGrants)) {
        if (typeof groupChatId === 'string' && groupChatId.trim() && VALID_GROUP_MODES.has(mode) && mode !== 'none') {
          groupGrants[groupChatId.trim()] = mode;
        }
      }

      const rawCaps = input.capabilities ?? {};
      const approvalAuthority: ApprovalAuthority =
        rawCaps.approvalAuthority &&
        VALID_APPROVAL_AUTHORITIES.has(rawCaps.approvalAuthority) &&
        rawCaps.approvalAuthority !== 'owner_full'
          ? rawCaps.approvalAuthority
          : existing && input.preset === existing.preset && !input.capabilities
            ? existing.capabilities.approvalAuthority
            : base.capabilities.approvalAuthority;

      const memoryAccess: PrincipalAclPolicy['capabilities']['memoryAccess'] =
        rawCaps.memoryAccess && VALID_MEMORY_ACCESS.has(rawCaps.memoryAccess)
          ? rawCaps.memoryAccess
          : existing && input.preset === existing.preset && !input.capabilities
            ? existing.capabilities.memoryAccess
            : base.capabilities.memoryAccess;

      const capabilities: PrincipalAclPolicy['capabilities'] = {
        approvalAuthority,
        workspaceBrowseAndDiff:
          rawCaps.workspaceBrowseAndDiff ??
          (input.capabilities
            ? base.capabilities.workspaceBrowseAndDiff
            : (existing?.capabilities.workspaceBrowseAndDiff ?? base.capabilities.workspaceBrowseAndDiff)),
        workspaceApplyUndo:
          rawCaps.workspaceApplyUndo ??
          (input.capabilities
            ? base.capabilities.workspaceApplyUndo
            : (existing?.capabilities.workspaceApplyUndo ?? base.capabilities.workspaceApplyUndo)),
        artifactDownload:
          rawCaps.artifactDownload ??
          (input.capabilities
            ? base.capabilities.artifactDownload
            : (existing?.capabilities.artifactDownload ?? base.capabilities.artifactDownload)),
        attachmentUpload:
          rawCaps.attachmentUpload ??
          (input.capabilities
            ? base.capabilities.attachmentUpload
            : (existing?.capabilities.attachmentUpload ?? base.capabilities.attachmentUpload)),
        canSelectBotModel:
          rawCaps.canSelectBotModel ??
          (input.capabilities
            ? base.capabilities.canSelectBotModel
            : (existing?.capabilities.canSelectBotModel ?? base.capabilities.canSelectBotModel)),
        memoryAccess,
        allowHostMcpAndCua:
          rawCaps.allowHostMcpAndCua ??
          (input.capabilities
            ? base.capabilities.allowHostMcpAndCua
            : (existing?.capabilities.allowHostMcpAndCua ?? base.capabilities.allowHostMcpAndCua)),
      };

      const rawNotifs = input.notifications ?? {};
      const notifications: PrincipalAclPolicy['notifications'] = {
        receiveOwnRunResults:
          rawNotifs.receiveOwnRunResults ??
          existing?.notifications.receiveOwnRunResults ??
          base.notifications.receiveOwnRunResults,
        receiveAuthorizedFlowResults:
          rawNotifs.receiveAuthorizedFlowResults ??
          existing?.notifications.receiveAuthorizedFlowResults ??
          base.notifications.receiveAuthorizedFlowResults,
        receiveApprovals:
          (rawNotifs.receiveApprovals ??
            existing?.notifications.receiveApprovals ??
            base.notifications.receiveApprovals) &&
          approvalAuthority === 'low_risk_self_only',
      };

      let quota: PrincipalAclPolicy['quota'] | undefined = existing?.quota;
      if (input.quota === null) {
        quota = undefined;
      } else if (input.quota !== undefined) {
        const cleaned: NonNullable<PrincipalAclPolicy['quota']> = {};
        if (
          typeof input.quota.dailyTokenLimit === 'number' &&
          Number.isFinite(input.quota.dailyTokenLimit) &&
          input.quota.dailyTokenLimit > 0
        ) {
          cleaned.dailyTokenLimit = Math.trunc(input.quota.dailyTokenLimit);
        }
        if (
          typeof input.quota.monthlyUsdSoftCap === 'number' &&
          Number.isFinite(input.quota.monthlyUsdSoftCap) &&
          input.quota.monthlyUsdSoftCap > 0
        ) {
          cleaned.monthlyUsdSoftCap = Math.round(input.quota.monthlyUsdSoftCap * 100) / 100;
        }
        if (
          typeof input.quota.monthlyUsdHardCap === 'number' &&
          Number.isFinite(input.quota.monthlyUsdHardCap) &&
          input.quota.monthlyUsdHardCap > 0
        ) {
          cleaned.monthlyUsdHardCap = Math.round(input.quota.monthlyUsdHardCap * 100) / 100;
        }
        quota = Object.keys(cleaned).length > 0 ? cleaned : undefined;
      }

      const next: PrincipalAclPolicy = {
        id: targetId,
        version: (existing?.version ?? 0) + 1,
        displayName,
        preset: input.preset,
        bots: {
          // Non-owner principals ALWAYS stay strictly Default-Deny (`defaultMode = 'none'`).
          defaultMode: 'none',
          grants: botGrants,
          canCreateDedicatedBot: input.bots?.canCreateDedicatedBot ?? existing?.bots.canCreateDedicatedBot ?? false,
          ...(typeof (input.bots?.maxDedicatedBots ?? existing?.bots.maxDedicatedBots) === 'number'
            ? { maxDedicatedBots: input.bots?.maxDedicatedBots ?? existing?.bots.maxDedicatedBots }
            : {}),
        },
        groups: {
          defaultMode: 'none',
          grants: groupGrants,
        },
        flows: {
          defaultMode: 'none',
          grants: flowGrants,
          canToggleSchedules: input.flows?.canToggleSchedules ?? existing?.flows.canToggleSchedules ?? false,
        },
        capabilities,
        notifications,
        ...(quota ? { quota } : {}),
        createdAt: existing?.createdAt ?? ts,
        updatedAt: ts,
      };

      return store.put<PrincipalAclPolicy>(REMOTE_PRINCIPALS_TABLE, next);
    });
  }

  function deletePrincipal(principalId: string): { deleted: true; id: string } {
    if (principalId === OWNER_PRINCIPAL_ID) {
      throw new HostError('OWNER_CANNOT_DELETE');
    }
    return store.transaction(() => {
      const existing = store.get<PrincipalAclPolicy>(REMOTE_PRINCIPALS_TABLE, principalId);
      if (!existing) throw new HostError('PRINCIPAL_NOT_FOUND');
      const boundDevices = store
        .list<Item & { status?: string; principalId?: string }>('remote_devices')
        .filter((d) => d.status !== 'revoked' && d.principalId === principalId);
      if (boundDevices.length > 0) {
        throw new HostError('PRINCIPAL_IN_USE', { deviceCount: boundDevices.length });
      }
      store.remove(REMOTE_PRINCIPALS_TABLE, principalId);
      return { deleted: true, id: principalId };
    });
  }

  return {
    ensureOwnerPrincipal,
    resolvePolicy,
    getPrincipal,
    listPrincipals,
    savePrincipal,
    deletePrincipal,
  };
}

export type RemoteAclStore = ReturnType<typeof createRemoteAclStore>;

export type AclDecision = { allowed: true } | { allowed: false; code: string; details?: Data };

/**
 * Authoritative Host-side ACL enforcer for Layer 2 (RPC Gateway) and Layer 3
 * (Event Bus topic authorization) (M18 §4).
 */
export function createRemoteAclEnforcer(params: {
  store: Store;
  aclStore: RemoteAclStore;
  readUsage?: PrincipalUsageReader;
  now?: () => number;
}) {
  const now = params.now ?? Date.now;
  const readUsage: PrincipalUsageReader =
    params.readUsage ??
    ((principalId, localDay, monthPrefix) =>
      defaultReadUsageFromStore(params.store, principalId, localDay, monthPrefix));

  function checkQuota(policy: PrincipalAclPolicy): AclDecision {
    if (isOwnerPolicy(policy) || !policy.quota) return { allowed: true };
    const { dailyTokenLimit, monthlyUsdHardCap } = policy.quota;
    if (dailyTokenLimit === undefined && monthlyUsdHardCap === undefined) return { allowed: true };
    const day = localDayKey(now());
    const monthPrefix = day.slice(0, 7);
    const usage = readUsage(policy.id, day, monthPrefix);
    if (dailyTokenLimit !== undefined && usage.dailyTokens >= dailyTokenLimit) {
      return {
        allowed: false,
        code: 'QUOTA_EXCEEDED',
        details: { kind: 'daily_tokens', limit: dailyTokenLimit, used: usage.dailyTokens },
      };
    }
    if (monthlyUsdHardCap !== undefined && usage.monthlyUsd >= monthlyUsdHardCap) {
      return {
        allowed: false,
        code: 'QUOTA_EXCEEDED',
        details: { kind: 'monthly_usd', limit: monthlyUsdHardCap, used: usage.monthlyUsd },
      };
    }
    return { allowed: true };
  }

  function isScheduleReadable(policy: PrincipalAclPolicy, rule: Data): boolean {
    if (isOwnerPolicy(policy)) return true;
    const mode = rule.mode;
    const targetId = typeof rule.targetId === 'string' ? rule.targetId : '';
    if (!targetId) return false;
    if (mode === 'bot') {
      const botMode = getBotGrantMode(policy, targetId);
      if (!isBotReadable(botMode)) return false;
      if (typeof rule.sessionId === 'string' && rule.sessionId) {
        const session = params.store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
          'bot_sessions',
          rule.sessionId,
        );
        if (session && !canAccessSession(policy, botMode, session)) return false;
      }
      return true;
    }
    if (mode === 'flow') {
      return getFlowGrantMode(policy, targetId) !== 'none';
    }
    return false;
  }

  function isScheduleWritable(policy: PrincipalAclPolicy, rule: Data): boolean {
    if (isOwnerPolicy(policy)) return true;
    if (!policy.flows.canToggleSchedules) return false;
    if (!isScheduleReadable(policy, rule)) return false;
    const targetId = typeof rule.targetId === 'string' ? rule.targetId : '';
    if (rule.mode === 'bot') return isBotWritable(getBotGrantMode(policy, targetId));
    if (rule.mode === 'flow') return getFlowGrantMode(policy, targetId) === 'run';
    return false;
  }

  function readBotId(input: Data): string {
    return typeof input.botId === 'string' ? input.botId.trim() : typeof input.id === 'string' ? input.id.trim() : '';
  }

  function readFlowId(input: Data): string {
    return typeof input.flowId === 'string' ? input.flowId.trim() : typeof input.id === 'string' ? input.id.trim() : '';
  }

  function checkSessionAccess(
    policy: PrincipalAclPolicy,
    botId: string,
    sessionId: string,
    requireWrite: boolean,
  ): AclDecision {
    const botMode = getBotGrantMode(policy, botId);
    if (!isBotReadable(botMode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
    if (requireWrite && !isBotWritable(botMode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
    const session = params.store.get<
      Item & { botId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
    >('bot_sessions', sessionId);
    if (!session || session.botId !== botId) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
    const ok = requireWrite ? canWriteSession(policy, botMode, session) : canAccessSession(policy, botMode, session);
    if (!ok) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
    return { allowed: true };
  }

  function checkAttachmentsOwnership(policy: PrincipalAclPolicy, botId: string, rawIds: unknown): AclDecision {
    if (!Array.isArray(rawIds) || rawIds.length === 0) return { allowed: true };
    const botMode = getBotGrantMode(policy, botId);
    for (const rawId of rawIds) {
      if (typeof rawId !== 'string' || !rawId.trim()) continue;
      const meta = params.store.get<
        Item & {
          botId?: string;
          sessionId?: string;
          owner?: { kind?: string; id?: string };
          uploadedByPrincipalId?: string;
        }
      >('attachments', rawId.trim());
      if (!meta) return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
      const ownerMatches = meta.botId === botId || (meta.owner?.kind === 'bot' && meta.owner?.id === botId);
      if (!ownerMatches) return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
      if (meta.sessionId) {
        const session = params.store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
          'bot_sessions',
          meta.sessionId,
        );
        if (!session || !canAccessSession(policy, botMode, session)) {
          return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
        }
      } else if (meta.uploadedByPrincipalId && meta.uploadedByPrincipalId !== policy.id) {
        return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
      }
    }
    return { allowed: true };
  }

  function readGroupChatId(input: Data): string {
    return typeof input.groupChatId === 'string'
      ? input.groupChatId.trim()
      : typeof input.id === 'string'
        ? input.id.trim()
        : '';
  }

  function checkGroupChatReadable(policy: PrincipalAclPolicy, groupChatId: string): AclDecision {
    if (!groupChatId) return { allowed: false, code: 'GROUP_NOT_FOUND' };
    const mode = getGroupGrantMode(policy, groupChatId);
    if (!isGroupReadable(mode)) return { allowed: false, code: 'GROUP_NOT_FOUND' };
    const groupChat = params.store.get<Item & { archived?: boolean; memberBotIds?: string[] }>(
      'group_chats',
      groupChatId,
    );
    if (!groupChat || groupChat.archived) return { allowed: false, code: 'GROUP_NOT_FOUND' };
    const visibleMembers = filterAuthorizedGroupMembers(policy, groupChat.memberBotIds ?? [], false);
    if (visibleMembers.length === 0) return { allowed: false, code: 'GROUP_NOT_FOUND' };
    return { allowed: true };
  }

  function checkGroupSessionAccess(
    policy: PrincipalAclPolicy,
    groupChatId: string,
    groupSessionId: string,
    requireWrite: boolean,
  ): AclDecision {
    const base = checkGroupChatReadable(policy, groupChatId);
    if (!base.allowed) return base;
    const groupMode = getGroupGrantMode(policy, groupChatId);
    if (requireWrite && !isGroupWritable(groupMode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
    const session = params.store.get<
      Item & { groupChatId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
    >('group_sessions', groupSessionId);
    if (!session || session.groupChatId !== groupChatId) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
    const ok = requireWrite
      ? canWriteGroupSession(policy, groupMode, session)
      : canAccessGroupSession(policy, groupMode, session);
    if (!ok) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
    return { allowed: true };
  }

  function authorizeTopic(policy: PrincipalAclPolicy, topic: RemoteTopic): boolean {
    if (isOwnerPolicy(policy)) return true;
    if (topic === 'host:status' || topic === 'attention:inbox' || topic === 'flows:overview') {
      return true;
    }
    const botMatch = /^bot:([^:]+):sessions$/.exec(topic);
    if (botMatch) {
      return isBotReadable(getBotGrantMode(policy, botMatch[1]!));
    }
    const groupMatch = /^group:([^:]+):sessions$/.exec(topic);
    if (groupMatch) {
      return checkGroupChatReadable(policy, groupMatch[1]!).allowed;
    }
    const runMatch = /^run:(.+)$/.exec(topic);
    if (runMatch) {
      const run = params.store.get<Run>('runs', runMatch[1]!);
      if (!run) return false;
      return resolveRunAccess(params.store, policy, run).readable;
    }
    return false;
  }

  function authorizeRpc(policy: PrincipalAclPolicy, action: string, input: Data): AclDecision {
    if (action === 'attention.respond') {
      const attentionId =
        typeof input.attentionId === 'string'
          ? input.attentionId.trim()
          : typeof input.id === 'string'
            ? input.id.trim()
            : '';
      const record = attentionId
        ? params.store.get<Item & { runId?: string; kind?: string; details?: Data }>('attention_requests', attentionId)
        : undefined;
      if (record?.details?.requesterOnly === true && record.runId) {
        const run = params.store.get<Run>('runs', record.runId);
        if (run) {
          const runAccess = resolveRunAccess(params.store, policy, run);
          if (policy.id !== runAccess.ownerPrincipalId) {
            return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'REQUESTER_ONLY' } };
          }
        }
      }
    }

    if (isOwnerPolicy(policy)) return { allowed: true };

    switch (action) {
      case 'bots.list':
      case 'botGroups.list':
      case 'flowGroups.list':
      case 'groupChats.list':
      case 'sidebarPrefs.get':
      case 'sidebarPrefs.togglePin':
      case 'sidebarPrefs.setSortMode':
      case 'sidebarPrefs.reorder':
      case 'flows.list':
      case 'schedules.list':
      case 'runs.list':
      case 'attention.list':
      case 'followUps.list':
      case 'inbox.snapshot':
      case 'inbox.dismiss':
      case 'inbox.undismiss':
      case 'inbox.markAllRead':
      case 'inbox.undo':
      case 'models.list':
      case 'appearance.get':
      case 'avatars.get':
      case 'remote.hostSummary':
      case 'remote.syncSnapshot':
      case 'remote.pushRegister':
      case 'remote.pushUnregister':
      case 'remote.transferCommit':
      case 'remote.transferCancel':
        return { allowed: true };

      case 'inbox.batchAction': {
        const batchAction = typeof input.action === 'string' ? input.action : '';
        if (batchAction === 'apply_memory' || batchAction === 'reject_memory') {
          return {
            allowed: false,
            code: 'ACL_FORBIDDEN',
            details: { reason: 'Memory candidate triage requires owner privileges' },
          };
        }
        return { allowed: true };
      }

      case 'botGroups.create':
      case 'botGroups.rename':
      case 'botGroups.reorder':
      case 'botGroups.assign':
      case 'botGroups.delete':
      case 'flowGroups.create':
      case 'flowGroups.rename':
      case 'flowGroups.reorder':
      case 'flowGroups.assign':
      case 'flowGroups.delete':
      case 'groupChats.save':
      case 'groupChats.updateMembers':
      case 'groupChats.archive':
      case 'groupChats.restore':
      case 'groupChats.deletePreview':
      case 'groupChats.delete':
      case 'groupChats.createFromBot':
      case 'remote.botDeletePreview':
      case 'remote.botDelete':
      case 'remote.getPushPreferences':
      case 'remote.setPushNotificationLevel':
      case 'remote.testPush':
      case 'flows.templates':
      case 'flows.setPaused':
      case 'flows.saveLayout':
      case 'flows.applyOps':
      case 'flows.rollbackVersion':
      case 'flows.retrospective.list':
      case 'flows.retrospective.trigger':
      case 'flows.retrospective.apply':
      case 'flows.retrospective.rollback':
      case 'flows.retrospective.dismiss':
      case 'flows.retrospective.undo':
      case 'flows.retrospective.handoffToBot':
      case 'flows.exportFile':
      case 'flows.importFile':
      case 'remote.flowSave':
      case 'remote.flowArchive':
      case 'remote.flowRestore':
      case 'remote.flowDelete':
      case 'remote.scheduleSave':
      case 'remote.scheduleDelete':
      case 'memory.candidates':
      case 'memory.applyCandidate':
      case 'memory.rejectCandidate':
        return { allowed: false, code: 'ACL_FORBIDDEN' };

      case 'avatars.upload': {
        if (policy.bots.canCreateDedicatedBot) {
          return { allowed: true };
        }
        const hasDedicatedBot = params.store
          .list<Item & { dedicatedPrincipalId?: string; archived?: boolean }>('bots')
          .some((b) => !b.archived && b.dedicatedPrincipalId === policy.id);
        return hasDedicatedBot ? { allowed: true } : { allowed: false, code: 'ACL_FORBIDDEN' };
      }

      case 'remote.botCreate': {
        if (!policy.bots.canCreateDedicatedBot) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'canCreateDedicatedBot' } };
        }
        const limit = policy.bots.maxDedicatedBots ?? 3;
        const activeDedicated = params.store
          .list<Item & { dedicatedPrincipalId?: string; archived?: boolean }>('bots')
          .filter((b) => !b.archived && b.dedicatedPrincipalId === policy.id).length;
        if (activeDedicated >= limit) {
          return {
            allowed: false,
            code: 'QUOTA_EXCEEDED',
            details: { kind: 'dedicated_bots', limit, used: activeDedicated },
          };
        }
        return { allowed: true };
      }

      case 'remote.botUpdate':
      case 'remote.botArchive':
      case 'remote.botRestore': {
        const botId = readBotId(input);
        const mode = getBotGrantMode(policy, botId);
        if (!botId || !isBotReadable(mode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
        const bot = params.store.get<Item & { dedicatedPrincipalId?: string }>('bots', botId);
        if (!bot || bot.dedicatedPrincipalId !== policy.id) {
          return { allowed: false, code: 'ACL_FORBIDDEN' };
        }
        if (action === 'remote.botUpdate') {
          if (Object.hasOwn(input, 'groupId')) {
            return { allowed: false, code: 'ACL_FORBIDDEN', details: { field: 'groupId' } };
          }
          if (
            Object.hasOwn(input, 'selection') &&
            input.selection !== undefined &&
            !policy.capabilities.canSelectBotModel
          ) {
            return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'canSelectBotModel' } };
          }
        }
        return { allowed: true };
      }

      case 'schedules.preview': {
        if (!policy.flows.canToggleSchedules) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'canToggleSchedules' } };
        }
        return { allowed: true };
      }

      case 'memory.save':
      case 'memory.delete':
      case 'memory.setTier':
      case 'memory.setPinned':
      case 'memory.setExpiry':
      case 'memory.restoreRetired':
      case 'memory.curateNow':
      case 'memory.undoCurationBatch':
      case 'memory.saveCurationSettings': {
        const botId = readBotId(input);
        const mode = getBotGrantMode(policy, botId);
        if (!botId || !isBotReadable(mode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
        if (!isBotWritable(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
        if (!canAccessBotMemory(policy, botId)) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'memoryAccess' } };
        }
        if (policy.capabilities.memoryAccess === 'dedicated_only' && mode !== 'dedicated') {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'memoryAccess' } };
        }
        if (action === 'memory.curateNow') {
          return checkQuota(policy);
        }
        return { allowed: true };
      }

      case 'conversations.askSideQuestion': {
        const botId = readBotId(input);
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
        const mode = getBotGrantMode(policy, botId);
        if (!botId || !isBotReadable(mode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
        if (!isBotWritable(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
        if (sessionId) {
          const check = checkSessionAccess(policy, botId, sessionId, false);
          if (!check.allowed) return check;
        }
        return checkQuota(policy);
      }

      case 'conversations.delete':
      case 'conversations.deleteMessage':
      case 'conversations.setPinned':
      case 'conversations.markRead': {
        const botId = readBotId(input);
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
        return checkSessionAccess(policy, botId, sessionId, action !== 'conversations.markRead');
      }

      case 'composer.mentionCatalog': {
        const botId = readBotId(input);
        const groupChatId = readGroupChatId(input);
        if (groupChatId) {
          return checkGroupChatReadable(policy, groupChatId);
        }
        if (botId) {
          if (!isBotReadable(getBotGrantMode(policy, botId))) {
            return { allowed: false, code: 'BOT_NOT_FOUND' };
          }
          return { allowed: true };
        }
        return { allowed: true };
      }

      case 'groupChats.sessions.rename':
      case 'groupChats.sessions.setPinned':
      case 'groupChats.sessions.markRead':
      case 'groupChats.sessions.archive':
      case 'groupChats.sessions.restore':
      case 'groupChats.sessions.delete': {
        const groupChatId = readGroupChatId(input);
        const groupSessionId =
          typeof input.groupSessionId === 'string'
            ? input.groupSessionId.trim()
            : typeof input.sessionId === 'string'
              ? input.sessionId.trim()
              : '';
        if (!groupChatId || !groupSessionId) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
        return checkGroupSessionAccess(policy, groupChatId, groupSessionId, action !== 'groupChats.sessions.markRead');
      }

      case 'groupChats.get':
      case 'groupChats.sessions.list': {
        return checkGroupChatReadable(policy, readGroupChatId(input));
      }

      case 'groupChats.messages.page': {
        const groupChatId = readGroupChatId(input);
        const groupSessionId =
          typeof input.groupSessionId === 'string'
            ? input.groupSessionId.trim()
            : typeof input.sessionId === 'string'
              ? input.sessionId.trim()
              : '';
        if (!groupChatId || !groupSessionId) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
        return checkGroupSessionAccess(policy, groupChatId, groupSessionId, false);
      }

      case 'groupChats.rounds.get': {
        const roundId =
          typeof input.roundId === 'string'
            ? input.roundId.trim()
            : typeof input.id === 'string'
              ? input.id.trim()
              : '';
        const round = roundId
          ? params.store.get<Item & { groupChatId?: string; groupSessionId?: string }>('group_rounds', roundId)
          : undefined;
        if (!round?.groupChatId || !round.groupSessionId) return { allowed: false, code: 'ROUND_NOT_FOUND' };
        return checkGroupSessionAccess(policy, round.groupChatId, round.groupSessionId, false);
      }

      case 'groupChats.sessions.create': {
        const groupChatId = readGroupChatId(input);
        const base = checkGroupChatReadable(policy, groupChatId);
        if (!base.allowed) return base;
        if (!isGroupWritable(getGroupGrantMode(policy, groupChatId))) return { allowed: false, code: 'ACL_FORBIDDEN' };
        return { allowed: true };
      }

      case 'groupChats.send': {
        const groupChatId = readGroupChatId(input);
        const base = checkGroupChatReadable(policy, groupChatId);
        if (!base.allowed) return base;
        if (!isGroupWritable(getGroupGrantMode(policy, groupChatId))) return { allowed: false, code: 'ACL_FORBIDDEN' };
        const groupChat = params.store.get<Item & { memberBotIds?: string[] }>('group_chats', groupChatId);
        if (!groupChat || filterAuthorizedGroupMembers(policy, groupChat.memberBotIds ?? [], true).length === 0) {
          return { allowed: false, code: 'ACL_FORBIDDEN' };
        }
        const groupSessionId =
          typeof input.groupSessionId === 'string'
            ? input.groupSessionId.trim()
            : typeof input.sessionId === 'string'
              ? input.sessionId.trim()
              : '';
        if (groupSessionId) {
          const sessCheck = checkGroupSessionAccess(policy, groupChatId, groupSessionId, true);
          if (!sessCheck.allowed) return sessCheck;
        }
        return checkQuota(policy);
      }

      case 'groupChats.cancelRound': {
        const roundId = typeof input.roundId === 'string' ? input.roundId.trim() : '';
        const round = roundId
          ? params.store.get<Item & { groupChatId?: string; groupSessionId?: string }>('group_rounds', roundId)
          : undefined;
        if (!round?.groupChatId || !round.groupSessionId) return { allowed: false, code: 'ROUND_NOT_FOUND' };
        return checkGroupSessionAccess(policy, round.groupChatId, round.groupSessionId, true);
      }

      case 'groupChats.cancelMemberRun':
      case 'groupChats.retry': {
        const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
        const run = runId ? params.store.get<Run>('runs', runId) : undefined;
        if (run?.request.trigger !== 'group_message') return { allowed: false, code: 'RUN_NOT_FOUND' };
        const access = resolveRunAccess(params.store, policy, run);
        if (!access.readable) return { allowed: false, code: 'RUN_NOT_FOUND' };
        if (!access.writable) return { allowed: false, code: 'ACL_FORBIDDEN' };
        return action === 'groupChats.retry' ? checkQuota(policy) : { allowed: true };
      }

      case 'bots.get': {
        const botId = readBotId(input);
        if (!botId || !isBotReadable(getBotGrantMode(policy, botId))) {
          return { allowed: false, code: 'BOT_NOT_FOUND' };
        }
        return { allowed: true };
      }

      case 'conversations.list':
      case 'conversations.search':
      case 'conversations.openBot': {
        const botId = readBotId(input);
        if (!botId || !isBotReadable(getBotGrantMode(policy, botId))) {
          return { allowed: false, code: 'BOT_NOT_FOUND' };
        }
        if (action === 'conversations.openBot' && typeof input.sessionId === 'string' && input.sessionId.trim()) {
          return checkSessionAccess(policy, botId, input.sessionId.trim(), false);
        }
        return { allowed: true };
      }

      case 'conversations.page':
      case 'conversations.exportMarkdown':
      case 'conversations.deletePreview': {
        const botId = readBotId(input);
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
        if (!botId || !sessionId) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
        return checkSessionAccess(policy, botId, sessionId, false);
      }

      case 'conversations.context':
      case 'botTasks.list': {
        const botId = readBotId(input);
        if (!botId || !isBotReadable(getBotGrantMode(policy, botId))) {
          return { allowed: false, code: 'BOT_NOT_FOUND' };
        }
        if (typeof input.sessionId === 'string' && input.sessionId.trim()) {
          return checkSessionAccess(policy, botId, input.sessionId.trim(), false);
        }
        return { allowed: true };
      }

      case 'botTasks.cancel': {
        const taskId =
          typeof input.taskId === 'string' ? input.taskId.trim() : typeof input.id === 'string' ? input.id.trim() : '';
        const task = taskId
          ? params.store.get<
              Item & { parentBotId?: string; parentSessionId?: string; parentRunId?: string; childRunId?: string }
            >('async_bot_tasks', taskId)
          : undefined;
        if (!task || typeof task.parentBotId !== 'string') {
          return { allowed: false, code: 'RUN_NOT_FOUND' };
        }
        const mode = getBotGrantMode(policy, task.parentBotId);
        if (!isBotReadable(mode)) return { allowed: false, code: 'RUN_NOT_FOUND' };
        if (!isBotWritable(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
        let verifiedOwnership = false;
        if (typeof task.parentSessionId === 'string' && task.parentSessionId.trim()) {
          const sessCheck = checkSessionAccess(policy, task.parentBotId, task.parentSessionId.trim(), true);
          if (!sessCheck.allowed) return sessCheck;
          verifiedOwnership = true;
        } else if (typeof task.parentRunId === 'string' && task.parentRunId.trim()) {
          const parentRun = params.store.get<Run>('runs', task.parentRunId.trim());
          if (!parentRun) return { allowed: false, code: 'RUN_NOT_FOUND' };
          const parentAccess = resolveRunAccess(params.store, policy, parentRun);
          if (!parentAccess.readable) return { allowed: false, code: 'RUN_NOT_FOUND' };
          if (!parentAccess.writable) return { allowed: false, code: 'ACL_FORBIDDEN' };
          verifiedOwnership = true;
        }
        if (typeof task.childRunId === 'string' && task.childRunId) {
          const childRun = params.store.get<Run>('runs', task.childRunId);
          if (childRun) {
            const runAccess = resolveRunAccess(params.store, policy, childRun);
            if (!runAccess.readable) return { allowed: false, code: 'RUN_NOT_FOUND' };
            if (!runAccess.writable) return { allowed: false, code: 'ACL_FORBIDDEN' };
            verifiedOwnership = true;
          }
        }
        if (!verifiedOwnership) {
          return { allowed: false, code: 'RUN_NOT_FOUND' };
        }
        return { allowed: true };
      }

      case 'conversations.create': {
        const botId = readBotId(input);
        const mode = getBotGrantMode(policy, botId);
        if (!botId || !isBotReadable(mode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
        if (!isBotWritable(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
        return { allowed: true };
      }

      case 'conversations.send': {
        const botId = readBotId(input);
        const mode = getBotGrantMode(policy, botId);
        if (!botId || !isBotReadable(mode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
        if (!isBotWritable(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
        if (
          Object.hasOwn(input, 'modelOverride') &&
          input.modelOverride !== undefined &&
          !policy.capabilities.canSelectBotModel
        ) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'canSelectBotModel' } };
        }
        if (typeof input.sessionId === 'string' && input.sessionId.trim()) {
          const check = checkSessionAccess(policy, botId, input.sessionId.trim(), true);
          if (!check.allowed) return check;
        }
        const attachCheck = checkAttachmentsOwnership(policy, botId, input.attachmentIds);
        if (!attachCheck.allowed) return attachCheck;
        return checkQuota(policy);
      }

      case 'conversations.retry': {
        const botId = readBotId(input);
        const mode = getBotGrantMode(policy, botId);
        if (!botId || !isBotReadable(mode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
        if (!isBotWritable(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
        if (
          Object.hasOwn(input, 'modelOverride') &&
          input.modelOverride !== undefined &&
          !policy.capabilities.canSelectBotModel
        ) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'canSelectBotModel' } };
        }
        const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
        const run = runId ? params.store.get<Run>('runs', runId) : undefined;
        if (!run || run.request.executor.id !== botId) return { allowed: false, code: 'RUN_NOT_FOUND' };
        const access = resolveRunAccess(params.store, policy, run);
        if (!access.readable) return { allowed: false, code: 'RUN_NOT_FOUND' };
        if (!access.writable) return { allowed: false, code: 'ACL_FORBIDDEN' };
        return checkQuota(policy);
      }

      case 'conversations.editAndResend': {
        const botId = readBotId(input);
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
        const check = checkSessionAccess(policy, botId, sessionId, true);
        if (!check.allowed) return check;
        const attachCheck = checkAttachmentsOwnership(policy, botId, input.attachmentIds);
        if (!attachCheck.allowed) return attachCheck;
        return checkQuota(policy);
      }

      case 'profile.get':
      case 'profile.save': {
        if (!isOwnerPolicy(policy)) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { ownerOnly: true } };
        }
        return { allowed: true };
      }

      case 'conversations.rename':
      case 'conversations.archive':
      case 'conversations.restore':
      case 'conversations.compact':
      case 'conversations.setPlanMode': {
        const botId = readBotId(input);
        const sessionId =
          typeof input.sessionId === 'string'
            ? input.sessionId.trim()
            : typeof input.id === 'string'
              ? input.id.trim()
              : '';
        return checkSessionAccess(policy, botId, sessionId, true);
      }

      case 'conversations.fork': {
        const botId = readBotId(input);
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
        const mode = getBotGrantMode(policy, botId);
        if (!botId || !isBotReadable(mode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
        if (!isBotWritable(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
        return checkSessionAccess(policy, botId, sessionId, false);
      }

      case 'conversations.rewindPreview': {
        if (!policy.capabilities.workspaceBrowseAndDiff) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'workspaceBrowseAndDiff' } };
        }
        const botId = readBotId(input);
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
        return checkSessionAccess(policy, botId, sessionId, false);
      }

      case 'conversations.rewindCommit': {
        if (!policy.capabilities.workspaceApplyUndo) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'workspaceApplyUndo' } };
        }
        const botId = readBotId(input);
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
        return checkSessionAccess(policy, botId, sessionId, true);
      }

      case 'flows.get':
      case 'flows.history':
      case 'flows.version': {
        const flowId = readFlowId(input);
        if (!flowId || getFlowGrantMode(policy, flowId) === 'none') {
          return { allowed: false, code: 'FLOW_NOT_FOUND' };
        }
        return { allowed: true };
      }

      case 'flows.start': {
        const flowId = readFlowId(input);
        const mode = getFlowGrantMode(policy, flowId);
        if (!flowId || mode === 'none') return { allowed: false, code: 'FLOW_NOT_FOUND' };
        if (mode !== 'run') return { allowed: false, code: 'ACL_FORBIDDEN' };
        return checkQuota(policy);
      }

      case 'flows.rerun': {
        const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
        const run = runId ? params.store.get<Run>('runs', runId) : undefined;
        const flowId = run?.request.executor.kind === 'flow' ? run.request.executor.id : readFlowId(input);
        const mode = getFlowGrantMode(policy, flowId);
        if (!flowId || mode === 'none') return { allowed: false, code: 'FLOW_NOT_FOUND' };
        if (mode !== 'run') return { allowed: false, code: 'ACL_FORBIDDEN' };
        return checkQuota(policy);
      }

      case 'flows.handoffToBot': {
        const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
        const run = runId ? params.store.get<Run>('runs', runId) : undefined;
        const flowId = run?.request.executor.kind === 'flow' ? run.request.executor.id : readFlowId(input);
        if (!flowId || getFlowGrantMode(policy, flowId) === 'none') {
          return { allowed: false, code: 'FLOW_NOT_FOUND' };
        }
        if (input.targetKind === 'group') {
          const groupChatId = typeof input.groupChatId === 'string' ? input.groupChatId.trim() : '';
          const groupMode = getGroupGrantMode(policy, groupChatId);
          if (!groupChatId || !isGroupReadable(groupMode)) return { allowed: false, code: 'GROUP_CHAT_NOT_FOUND' };
          if (!isGroupWritable(groupMode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
          const gc = params.store.get<Item & { memberBotIds?: string[] }>('group_chats', groupChatId);
          if (!gc) return { allowed: false, code: 'GROUP_CHAT_NOT_FOUND' };
          if (filterAuthorizedGroupMembers(policy, gc.memberBotIds ?? [], true).length === 0) {
            return { allowed: false, code: 'ACL_FORBIDDEN' };
          }
          if (typeof input.sessionId === 'string' && input.sessionId.trim()) {
            const sess = params.store.get<
              Item & { groupChatId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
            >('group_sessions', input.sessionId.trim());
            if (!sess || sess.groupChatId !== groupChatId || !canWriteGroupSession(policy, groupMode, sess)) {
              return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
            }
          }
          return checkQuota(policy);
        }
        const botId = typeof input.botId === 'string' ? input.botId.trim() : '';
        const botMode = getBotGrantMode(policy, botId);
        if (!botId || !isBotReadable(botMode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
        if (!isBotWritable(botMode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
        if (typeof input.sessionId === 'string' && input.sessionId.trim()) {
          const check = checkSessionAccess(policy, botId, input.sessionId.trim(), true);
          if (!check.allowed) return check;
        }
        return checkQuota(policy);
      }

      case 'schedules.occurrences': {
        const scheduleId = typeof input.scheduleId === 'string' ? input.scheduleId.trim() : '';
        const rule = scheduleId ? params.store.get<Item & Data>('schedules', scheduleId) : undefined;
        if (!rule || rule.deleted || !isScheduleReadable(policy, rule)) {
          return { allowed: false, code: 'SCHEDULE_NOT_FOUND' };
        }
        return { allowed: true };
      }

      case 'schedules.setEnabled':
      case 'schedules.runNow': {
        const scheduleId =
          typeof input.scheduleId === 'string'
            ? input.scheduleId.trim()
            : typeof input.id === 'string'
              ? input.id.trim()
              : '';
        const rule = scheduleId ? params.store.get<Item & Data>('schedules', scheduleId) : undefined;
        if (!rule || rule.deleted || !isScheduleReadable(policy, rule)) {
          return { allowed: false, code: 'SCHEDULE_NOT_FOUND' };
        }
        if (!isScheduleWritable(policy, rule)) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'canToggleSchedules' } };
        }
        return action === 'schedules.runNow' ? checkQuota(policy) : { allowed: true };
      }

      case 'runs.steerCapability': {
        const botId = readBotId(input);
        if (!botId || !isBotReadable(getBotGrantMode(policy, botId))) {
          return { allowed: false, code: 'BOT_NOT_FOUND' };
        }
        return { allowed: true };
      }

      case 'runs.get':
      case 'runs.events':
      case 'runs.children':
      case 'artifacts.list':
      case 'flows.exportMarkdown': {
        const runId =
          typeof input.runId === 'string' ? input.runId.trim() : typeof input.id === 'string' ? input.id.trim() : '';
        const run = runId ? params.store.get<Run>('runs', runId) : undefined;
        if (!run || !resolveRunAccess(params.store, policy, run).readable) {
          return { allowed: false, code: 'RUN_NOT_FOUND' };
        }
        return { allowed: true };
      }

      case 'runs.reorderQueued': {
        const botId = readBotId(input);
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
        if (!botId || !sessionId) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
        const session = params.store.get<
          Item & { botId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
        >('bot_sessions', sessionId);
        if (!session || session.botId !== botId) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
        const sessionAccess = checkSessionAccess(policy, botId, sessionId, true);
        if (!sessionAccess.allowed) return sessionAccess;
        const rawIds = Array.isArray(input.runIds) ? input.runIds : [];
        if (rawIds.length === 0) return { allowed: false, code: 'INVALID_INPUT' };
        for (const rawId of rawIds) {
          if (typeof rawId !== 'string' || !rawId.trim()) return { allowed: false, code: 'INVALID_INPUT' };
          const queuedRun = params.store.get<Run>('runs', rawId.trim());
          if (
            queuedRun?.request.executor.kind !== 'bot' ||
            queuedRun.request.executor.id !== botId ||
            queuedRun.request.target.sessionId !== sessionId
          ) {
            return { allowed: false, code: 'RUN_NOT_FOUND' };
          }
          const runAccess = resolveRunAccess(params.store, policy, queuedRun);
          if (!runAccess.readable) return { allowed: false, code: 'RUN_NOT_FOUND' };
          if (!runAccess.writable) return { allowed: false, code: 'ACL_FORBIDDEN' };
        }
        return { allowed: true };
      }

      case 'runs.steerActive': {
        const botId = readBotId(input);
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
        if (!botId || !sessionId) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
        const session = params.store.get<
          Item & { botId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
        >('bot_sessions', sessionId);
        if (!session || session.botId !== botId) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
        const sessionAccess = checkSessionAccess(policy, botId, sessionId, true);
        if (!sessionAccess.allowed) return sessionAccess;
        return checkQuota(policy);
      }

      case 'runs.cancel':
      case 'runs.updateQueued':
      case 'runs.lockQueuedEdit':
      case 'runs.promoteQueuedToSteer':
      case 'remote.switchOfferRespond': {
        const runId =
          typeof input.runId === 'string' ? input.runId.trim() : typeof input.id === 'string' ? input.id.trim() : '';
        const run = runId ? params.store.get<Run>('runs', runId) : undefined;
        if (!run) return { allowed: false, code: 'RUN_NOT_FOUND' };
        const access = resolveRunAccess(params.store, policy, run);
        if (!access.readable) return { allowed: false, code: 'RUN_NOT_FOUND' };
        if (!access.writable) return { allowed: false, code: 'ACL_FORBIDDEN' };
        return { allowed: true };
      }

      case 'attention.getFullPayload': {
        const attentionId =
          typeof input.attentionId === 'string' && input.attentionId.trim() ? input.attentionId.trim() : '';
        const record = attentionId
          ? params.store.get<Item & { runId?: string }>('attention_requests', attentionId)
          : undefined;
        if (!record?.runId) return { allowed: false, code: 'ATTENTION_NOT_FOUND' };
        const run = params.store.get<Run>('runs', record.runId);
        if (!run) return { allowed: false, code: 'ATTENTION_NOT_FOUND' };
        const access = resolveRunAccess(params.store, policy, run);
        if (!access.readable) return { allowed: false, code: 'ATTENTION_NOT_FOUND' };
        return { allowed: true };
      }

      case 'attention.respond': {
        const attentionId =
          typeof input.attentionId === 'string'
            ? input.attentionId.trim()
            : typeof input.id === 'string'
              ? input.id.trim()
              : '';
        const record = attentionId
          ? params.store.get<Item & { runId?: string; kind?: string; details?: Data }>(
              'attention_requests',
              attentionId,
            )
          : undefined;
        if (!record?.runId) return { allowed: false, code: 'ATTENTION_NOT_FOUND' };
        const run = params.store.get<Run>('runs', record.runId);
        if (!run) return { allowed: false, code: 'ATTENTION_NOT_FOUND' };
        const access = resolveRunAccess(params.store, policy, run);
        if (!access.readable) return { allowed: false, code: 'ATTENTION_NOT_FOUND' };

        // Strict shared-dispatch discipline: non-owners may NEVER mutate tool inputs or grant rules.
        if (
          Object.hasOwn(input, 'updatedInput') ||
          Object.hasOwn(input, 'permissionUpdates') ||
          Object.hasOwn(input, 'rememberRule') ||
          (!isOwnerPolicy(policy) && input.rememberForSession === true)
        ) {
          return { allowed: false, code: 'APPROVAL_OWNER_REQUIRED', details: { reason: 'MUTATION_NOT_ALLOWED' } };
        }

        if (record.kind === 'input') {
          if (!access.writable) return { allowed: false, code: 'ACL_FORBIDDEN' };
          return { allowed: true };
        }

        // Tool approval (kind === 'approval'): enforce DEC-03 strictly.
        if (!access.writable || !canApproveAttention(policy, record)) {
          return {
            allowed: false,
            code: 'APPROVAL_OWNER_REQUIRED',
            details: { attentionId, delegatedToOwner: true },
          };
        }
        return { allowed: true };
      }

      case 'memory.list':
      case 'memory.search':
      case 'memory.budget':
      case 'memory.curationHistory':
      case 'memory.previewUndoCurationBatch':
      case 'memory.curationSettings': {
        const botId = readBotId(input);
        if (!botId || !isBotReadable(getBotGrantMode(policy, botId))) {
          return { allowed: false, code: 'BOT_NOT_FOUND' };
        }
        if (!canAccessBotMemory(policy, botId)) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'memoryAccess' } };
        }
        return { allowed: true };
      }

      case 'followUps.respond':
      case 'followUps.ignore':
      case 'followUps.close': {
        const followUpId =
          typeof input.id === 'string'
            ? input.id.trim()
            : typeof input.followUpId === 'string'
              ? input.followUpId.trim()
              : '';
        const row = followUpId
          ? params.store.get<Item & { botId?: string; sessionId?: string }>('follow_ups', followUpId)
          : undefined;
        if (!row?.botId) return { allowed: false, code: 'FOLLOW_UP_NOT_FOUND' };
        if (row.sessionId) {
          return checkSessionAccess(policy, row.botId, row.sessionId, true);
        }
        const mode = getBotGrantMode(policy, row.botId);
        if (!isBotReadable(mode)) return { allowed: false, code: 'FOLLOW_UP_NOT_FOUND' };
        if (!isBotWritable(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
        return { allowed: true };
      }

      case 'workspace.listFiles':
      case 'remote.workspaceReadFile': {
        if (!policy.capabilities.workspaceBrowseAndDiff) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'workspaceBrowseAndDiff' } };
        }
        const botId = readBotId(input);
        if (!botId || !isBotReadable(getBotGrantMode(policy, botId))) {
          return { allowed: false, code: 'BOT_NOT_FOUND' };
        }
        return { allowed: true };
      }

      case 'turnChanges.list':
      case 'turnChanges.get': {
        if (!policy.capabilities.workspaceBrowseAndDiff) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'workspaceBrowseAndDiff' } };
        }
        if (typeof input.botId === 'string' && input.botId.trim()) {
          const botId = input.botId.trim();
          if (typeof input.sessionId === 'string' && input.sessionId.trim()) {
            return checkSessionAccess(policy, botId, input.sessionId.trim(), false);
          }
          if (!isBotReadable(getBotGrantMode(policy, botId))) return { allowed: false, code: 'BOT_NOT_FOUND' };
          return { allowed: true };
        }
        if (typeof input.runId === 'string' && input.runId.trim()) {
          const run = params.store.get<Run>('runs', input.runId.trim());
          if (!run || !resolveRunAccess(params.store, policy, run).readable) {
            return { allowed: false, code: 'RUN_NOT_FOUND' };
          }
          return { allowed: true };
        }
        const changeSetId =
          typeof input.changeSetId === 'string'
            ? input.changeSetId.trim()
            : typeof input.id === 'string'
              ? input.id.trim()
              : '';
        const cs = changeSetId
          ? params.store.get<Item & { botId?: string; sessionId?: string; runId?: string }>(
              'turn_change_sets',
              changeSetId,
            )
          : undefined;
        if (!cs) return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };
        if (cs.botId && cs.sessionId) return checkSessionAccess(policy, cs.botId, cs.sessionId, false);
        if (cs.runId) {
          const run = params.store.get<Run>('runs', cs.runId);
          if (run && resolveRunAccess(params.store, policy, run).readable) return { allowed: true };
        }
        return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };
      }

      case 'controlActions.list': {
        const botId = readBotId(input);
        if (botId) {
          if (!isBotReadable(getBotGrantMode(policy, botId))) return { allowed: false, code: 'BOT_NOT_FOUND' };
          if (typeof input.sessionId === 'string' && input.sessionId.trim()) {
            return checkSessionAccess(policy, botId, input.sessionId.trim(), false);
          }
          return { allowed: true };
        }
        const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
        if (runId) {
          const run = params.store.get<Run>('runs', runId);
          if (!run || !resolveRunAccess(params.store, policy, run).readable)
            return { allowed: false, code: 'RUN_NOT_FOUND' };
          return { allowed: true };
        }
        return isOwnerPolicy(policy) ? { allowed: true } : { allowed: false, code: 'ACL_FORBIDDEN' };
      }

      case 'controlActions.undo': {
        // Control-plane mutations (schedules, flows, memories) may only be undone by the host owner.
        if (!isOwnerPolicy(policy)) {
          return { allowed: false, code: 'APPROVAL_OWNER_REQUIRED' };
        }
        return { allowed: true };
      }

      case 'turnChanges.applyAction': {
        if (!policy.capabilities.workspaceApplyUndo) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'workspaceApplyUndo' } };
        }
        const changeSetId =
          typeof input.changeSetId === 'string'
            ? input.changeSetId.trim()
            : typeof input.id === 'string'
              ? input.id.trim()
              : '';
        const cs = changeSetId
          ? params.store.get<Item & { botId?: string; sessionId?: string; runId?: string }>(
              'turn_change_sets',
              changeSetId,
            )
          : undefined;
        if (!cs) return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };
        if (cs.botId && cs.sessionId) return checkSessionAccess(policy, cs.botId, cs.sessionId, true);
        if (cs.runId) {
          const run = params.store.get<Run>('runs', cs.runId);
          if (run && resolveRunAccess(params.store, policy, run).writable) return { allowed: true };
        }
        return { allowed: false, code: 'ACL_FORBIDDEN' };
      }

      case 'attachments.list': {
        const owner = input.owner as { kind?: string; id?: string } | undefined;
        if (owner?.kind === 'flow' && typeof owner.id === 'string') {
          if (getFlowGrantMode(policy, owner.id) === 'none') return { allowed: false, code: 'FLOW_NOT_FOUND' };
          return { allowed: true };
        }
        const botId = owner?.kind === 'bot' && typeof owner.id === 'string' ? owner.id.trim() : readBotId(input);
        if (!botId || !isBotReadable(getBotGrantMode(policy, botId))) {
          return { allowed: false, code: 'BOT_NOT_FOUND' };
        }
        if (typeof input.sessionId === 'string' && input.sessionId.trim()) {
          return checkSessionAccess(policy, botId, input.sessionId.trim(), false);
        }
        return { allowed: true };
      }

      case 'remote.transferInit': {
        if (input.direction === 'download') {
          if (!policy.capabilities.artifactDownload) {
            return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'artifactDownload' } };
          }
          if (input.kind === 'attachment') {
            const attachmentId = typeof input.attachmentId === 'string' ? input.attachmentId.trim() : '';
            const meta = attachmentId
              ? params.store.get<
                  Item & {
                    botId?: string;
                    sessionId?: string;
                    runId?: string;
                    owner?: { kind?: string; id?: string };
                    uploadedByPrincipalId?: string;
                  }
                >('attachments', attachmentId)
              : undefined;
            if (!meta) return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
            if (meta.runId) {
              const run = params.store.get<Run>('runs', meta.runId);
              if (!run || !resolveRunAccess(params.store, policy, run).readable) {
                return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
              }
              return { allowed: true };
            }
            if (meta.owner?.kind === 'flow' && meta.owner.id) {
              if (getFlowGrantMode(policy, meta.owner.id) === 'none') {
                return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
              }
              return { allowed: true };
            }
            const botId = meta.owner?.kind === 'bot' && meta.owner.id ? meta.owner.id : (meta.botId ?? '');
            const botMode = getBotGrantMode(policy, botId);
            if (!botId || !isBotReadable(botMode)) {
              return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
            }
            if (meta.sessionId) {
              const session = params.store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
                'bot_sessions',
                meta.sessionId,
              );
              if (!session || !canAccessSession(policy, botMode, session)) {
                return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
              }
              return { allowed: true };
            }
            if (meta.uploadedByPrincipalId && meta.uploadedByPrincipalId !== policy.id) {
              return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
            }
            return { allowed: true };
          }
          const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
          const run = runId ? params.store.get<Run>('runs', runId) : undefined;
          if (!run || !resolveRunAccess(params.store, policy, run).readable) {
            return { allowed: false, code: 'RUN_NOT_FOUND' };
          }
          return { allowed: true };
        }
        // Upload or resume
        if (!policy.capabilities.attachmentUpload) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'attachmentUpload' } };
        }
        if (typeof input.transferId === 'string' && input.transferId.trim()) {
          return { allowed: true };
        }
        const owner = input.owner as { kind?: string; id?: string } | undefined;
        if (owner?.kind === 'bot' && typeof owner.id === 'string') {
          const mode = getBotGrantMode(policy, owner.id.trim());
          if (!isBotReadable(mode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
          if (!isBotWritable(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
          return { allowed: true };
        }
        if (owner?.kind === 'flow' && typeof owner.id === 'string') {
          const mode = getFlowGrantMode(policy, owner.id.trim());
          if (mode === 'none') return { allowed: false, code: 'FLOW_NOT_FOUND' };
          if (mode !== 'run') return { allowed: false, code: 'ACL_FORBIDDEN' };
          return { allowed: true };
        }
        return { allowed: false, code: 'INVALID_INPUT' };
      }

      case 'remote.transferPullChunk': {
        if (!policy.capabilities.artifactDownload) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'artifactDownload' } };
        }
        return { allowed: true };
      }

      case 'remote.botSelectModel': {
        const botId = readBotId(input);
        const mode = getBotGrantMode(policy, botId);
        if (!botId || !isBotReadable(mode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
        if (!isBotWritable(mode) || !policy.capabilities.canSelectBotModel) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'canSelectBotModel' } };
        }
        return { allowed: true };
      }

      case 'mcpApps.recordA2uiAction': {
        const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
        const botId = readBotId(input);
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
        const groupChatId = readGroupChatId(input);
        const groupSessionId = typeof input.groupSessionId === 'string' ? input.groupSessionId.trim() : '';
        const messageId = typeof input.messageId === 'string' ? input.messageId.trim() : '';

        // Reject mixed BOT + Group selectors or empty target requests.
        if (botId && groupChatId) {
          return { allowed: false, code: 'ACL_FORBIDDEN' };
        }
        if (!runId && !botId && !groupChatId) {
          return { allowed: false, code: 'ACL_FORBIDDEN' };
        }

        // Validate every non-empty target selector in the request (never early-return on the first match).
        if (runId) {
          const run = params.store.get<Run>('runs', runId);
          if (!run) return { allowed: false, code: 'RUN_NOT_FOUND' };
          const access = resolveRunAccess(params.store, policy, run);
          if (!access.readable) return { allowed: false, code: 'RUN_NOT_FOUND' };
          if (!access.writable) return { allowed: false, code: 'ACL_FORBIDDEN' };

          if (
            botId &&
            (run.request.trigger === 'group_message' ||
              run.request.executor.kind !== 'bot' ||
              run.request.executor.id !== botId)
          ) {
            return { allowed: false, code: 'ACL_FORBIDDEN' };
          }
          if (sessionId && run.request.target.sessionId && run.request.target.sessionId !== sessionId) {
            return { allowed: false, code: 'ACL_FORBIDDEN' };
          }
          if (
            groupChatId &&
            (run.request.trigger !== 'group_message' || run.request.target.groupChatId !== groupChatId)
          ) {
            return { allowed: false, code: 'ACL_FORBIDDEN' };
          }
          if (
            groupSessionId &&
            run.request.target.groupSessionId &&
            run.request.target.groupSessionId !== groupSessionId
          ) {
            return { allowed: false, code: 'ACL_FORBIDDEN' };
          }
          if (messageId && messageId !== `run:${run.id}`) {
            if (run.request.trigger === 'group_message') {
              const gm = params.store.get<Item & { groupChatId?: string; groupSessionId?: string; runId?: string }>(
                'group_messages',
                messageId,
              );
              if (
                !gm ||
                gm.runId !== run.id ||
                (run.request.target.groupChatId && gm.groupChatId !== run.request.target.groupChatId) ||
                (run.request.target.groupSessionId && gm.groupSessionId !== run.request.target.groupSessionId)
              ) {
                return { allowed: false, code: 'ACL_FORBIDDEN' };
              }
            } else if (run.request.executor.kind === 'bot') {
              const msg = params.store.get<Item & { botId?: string; sessionId?: string; runId?: string }>(
                'messages',
                messageId,
              );
              if (
                !msg ||
                msg.runId !== run.id ||
                msg.botId !== run.request.executor.id ||
                (run.request.target.sessionId && msg.sessionId !== run.request.target.sessionId)
              ) {
                return { allowed: false, code: 'ACL_FORBIDDEN' };
              }
            } else {
              return { allowed: false, code: 'ACL_FORBIDDEN' };
            }
          }
        }

        if (botId) {
          const mode = getBotGrantMode(policy, botId);
          if (!isBotReadable(mode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
          if (!isBotWritable(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
          if (sessionId) {
            const sessionCheck = checkSessionAccess(policy, botId, sessionId, true);
            if (!sessionCheck.allowed) return sessionCheck;
          }
          if (messageId) {
            const msg = params.store.get<Item & { botId?: string; sessionId?: string }>('messages', messageId);
            if (msg) {
              if (msg.botId !== botId || (sessionId && msg.sessionId !== sessionId)) {
                return { allowed: false, code: 'ACL_FORBIDDEN' };
              }
              if (msg.sessionId) {
                const msgSessionCheck = checkSessionAccess(policy, botId, msg.sessionId, true);
                if (!msgSessionCheck.allowed) return msgSessionCheck;
              }
            }
          }
        }

        if (groupChatId) {
          const base = checkGroupChatReadable(policy, groupChatId);
          if (!base.allowed) return base;
          if (!isGroupWritable(getGroupGrantMode(policy, groupChatId))) {
            return { allowed: false, code: 'ACL_FORBIDDEN' };
          }
          if (groupSessionId) {
            const sessionCheck = checkGroupSessionAccess(policy, groupChatId, groupSessionId, true);
            if (!sessionCheck.allowed) return sessionCheck;
          }
        }

        return { allowed: true };
      }

      case 'dictation.transcribe': {
        const hasAnyWritableBot = Object.values(policy.bots.grants).some(isBotWritable);
        if (!hasAnyWritableBot) return { allowed: false, code: 'ACL_FORBIDDEN' };
        return { allowed: true };
      }

      case 'usage.dashboard': {
        if (!isOwnerPolicy(policy)) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { role: 'owner' } };
        }
        return { allowed: true };
      }

      case 'proactive.getConfig':
      case 'proactive.saveConfig':
      case 'proactive.listAuditLogs':
      case 'proactive.listBriefings':
      case 'proactive.feedbackAction':
      case 'proactive.runCheckNow':
      case 'watchers.list':
      case 'watchers.setEnabled':
      case 'waits.list':
      case 'waits.close':
      case 'webhooks.list':
      case 'webhooks.getRelayStatus':
      case 'webhooks.listDeliveries':
      case 'webhooks.setEnabled':
      case 'webhooks.rotateUrl':
      case 'bots.setNotificationLevel':
      case 'settings.getQuietHours':
      case 'settings.setQuietHours':
      case 'settings.getOverview':
      case 'onboarding.planBlueprint':
      case 'onboarding.commitBlueprint':
      case 'models.connectFreeOpenCode':
      case 'remote.openDesktopSettings':
      case 'models.startRemoteDeviceOAuth':
      case 'models.oauthStatus':
      case 'models.cancelOAuth':
      case 'models.commitOAuthConnection': {
        if (!isOwnerPolicy(policy)) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { role: 'owner' } };
        }
        return { allowed: true };
      }

      case 'models.readinessSummary':
      case 'onboarding.probe':
      case 'onboarding.templates': {
        return { allowed: true };
      }

      case 'search.global':
      case 'library.list':
      case 'library.get':
      case 'usage.summary':
      case 'usage.breakdown':
      case 'usage.quotas': {
        // Non-owner calls are strictly isolated to `policy.id` by the gateway & result filter.
        return { allowed: true };
      }

      case 'library.preview': {
        if (!policy.capabilities.artifactDownload) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'artifactDownload' } };
        }
        return { allowed: true };
      }

      case 'library.stageToTarget': {
        if (!policy.capabilities.artifactDownload) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'artifactDownload' } };
        }
        if (!policy.capabilities.attachmentUpload) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'attachmentUpload' } };
        }
        return { allowed: true };
      }

      case 'workspace.tree': {
        if (!policy.capabilities.workspaceBrowseAndDiff) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'workspaceBrowseAndDiff' } };
        }
        const botId = readBotId(input);
        if (!botId || !isBotReadable(getBotGrantMode(policy, botId))) {
          return { allowed: false, code: 'BOT_NOT_FOUND' };
        }
        return { allowed: true };
      }

      case 'tools.list':
      case 'tools.listOptOuts':
      case 'tools.clearOptOuts':
      case 'skills.list':
      case 'skills.listSystem':
      case 'skills.listForExecutor':
      case 'skills.inspect':
      case 'skills.listOptOuts':
      case 'skills.clearOptOuts':
      case 'computer.listOptOuts':
      case 'channels.list':
      case 'tools.bindServer':
      case 'tools.unbindServer':
      case 'tools.setEnabled':
      case 'skills.bind':
      case 'skills.unbind':
      case 'skills.setEnabled': {
        // Host MCP/Skill inventory & binding management is strictly Owner-only to prevent cross-entity enumeration.
        if (!isOwnerPolicy(policy)) {
          return { allowed: false, code: 'ACL_FORBIDDEN' };
        }
        return { allowed: true };
      }

      default:
        return { allowed: false, code: 'ACL_FORBIDDEN', details: { action } };
    }
  }

  function decorateAttentionForPolicy(
    policy: PrincipalAclPolicy,
    record: Record<string, unknown>,
  ): Record<string, unknown> | undefined {
    const runId = typeof record.runId === 'string' ? record.runId : '';
    const run = runId ? params.store.get<Run>('runs', runId) : undefined;
    const owner = isOwnerPolicy(policy);
    if (!run) return owner ? record : undefined;

    const access = resolveRunAccess(params.store, policy, run);
    if (!access.readable) return undefined;

    const requesterId = access.ownerPrincipalId;
    // Privacy-bound device capability requests (e.g. location) are strictly visible only to the initiating principal.
    if (record.details && typeof record.details === 'object' && (record.details as Data).requesterOnly === true) {
      if (policy.id !== requesterId) return undefined;
      return record;
    }

    if (owner) {
      if (requesterId !== OWNER_PRINCIPAL_ID) {
        const requester = params.aclStore.resolvePolicy(requesterId);
        return {
          ...record,
          requestedByPrincipalId: requesterId,
          requestedByDisplayName: requester.displayName,
        };
      }
      return record;
    }

    const approvalBlocked =
      record.kind === 'approval' &&
      (!access.writable ||
        !canApproveAttention(policy, { kind: 'approval', details: record.details as Data | undefined }));
    return approvalBlocked ? { ...record, delegatedToOwner: true } : record;
  }

  function filterRpcResult(policy: PrincipalAclPolicy, action: string, input: Data, value: unknown): unknown {
    if (action === 'attention.list' && Array.isArray(value)) {
      const out: unknown[] = [];
      for (const item of value) {
        if (!item || typeof item !== 'object') continue;
        const decorated = decorateAttentionForPolicy(policy, item as Record<string, unknown>);
        if (decorated) out.push(decorated);
      }
      return out;
    }

    if (action === 'inbox.snapshot' && value && typeof value === 'object' && !Array.isArray(value)) {
      const snapshot = value as UnifiedInboxSnapshot;
      const owner = isOwnerPolicy(policy);
      const isEntityVisible = (entity: { kind: string; id: string; sessionId?: string }): boolean => {
        if (entity.kind === 'system') return owner;
        if (entity.kind === 'bot') {
          if (owner) return true;
          const mode = getBotGrantMode(policy, entity.id);
          if (!isBotReadable(mode)) return false;
          if (entity.sessionId) {
            const sess = params.store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
              'bot_sessions',
              entity.sessionId,
            );
            return Boolean(sess && canAccessSession(policy, mode, sess));
          }
          return true;
        }
        if (entity.kind === 'flow') return owner || getFlowGrantMode(policy, entity.id) !== 'none';
        if (entity.kind === 'group') {
          if (owner) return true;
          const mode = getGroupGrantMode(policy, entity.id);
          if (!isGroupReadable(mode)) return false;
          const gc = params.store.get<Item & { memberBotIds?: string[] }>('group_chats', entity.id);
          if (gc && filterAuthorizedGroupMembers(policy, gc.memberBotIds ?? [], false).length === 0) return false;
          if (entity.sessionId) {
            const sess = params.store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
              'group_sessions',
              entity.sessionId,
            );
            return Boolean(sess && canAccessGroupSession(policy, mode, sess));
          }
          return true;
        }
        return false;
      };

      const filteredItems: UnifiedInboxItem[] = [];
      for (const item of Array.isArray(snapshot.items) ? snapshot.items : []) {
        // Tier D invariant: host-local-only items (pairing, local browser locks, macOS TCC) never leave the host.
        if (item.availability === 'host_local_only') continue;
        if (!isEntityVisible(item.entity)) continue;
        if (!owner && (item.kind === 'memory_candidate' || item.kind === 'flow_optimization')) continue;
        if (
          !owner &&
          item.kind === 'failed_flow_run' &&
          item.payload &&
          ('optimizationSuggestionId' in item.payload || 'optimizationTitle' in item.payload)
        ) {
          const { optimizationSuggestionId: _dropId, optimizationTitle: _dropTitle, ...safePayload } = item.payload;
          filteredItems.push({ ...item, payload: safePayload });
          continue;
        }
        if (
          (item.kind === 'attention_approval' || item.kind === 'attention_input' || item.kind === 'browser_handoff') &&
          item.payload?.attention &&
          typeof item.payload.attention === 'object'
        ) {
          const decorated = decorateAttentionForPolicy(policy, item.payload.attention as Record<string, unknown>);
          if (!decorated) continue;
          filteredItems.push({
            ...item,
            payload: { ...item.payload, attention: decorated },
          });
          continue;
        }
        filteredItems.push(item);
      }

      const filteredUnread: UnreadConversationItem[] = (
        Array.isArray(snapshot.unreadConversations) ? snapshot.unreadConversations : []
      ).filter((entry) =>
        isEntityVisible({
          kind: entry.entityKind,
          id: entry.entityId,
          sessionId: entry.sessionId,
        }),
      );

      const filteredResolved = (Array.isArray(snapshot.resolved) ? snapshot.resolved : []).filter((entry) => {
        if (!owner && (entry.kind === 'memory_candidate' || entry.kind === 'flow_optimization')) return false;
        return isEntityVisible(entry.entity);
      });

      return {
        ...snapshot,
        items: filteredItems,
        unreadConversations: filteredUnread,
        resolved: filteredResolved,
        counts: computeUnifiedInboxCounts(filteredItems, filteredUnread),
      };
    }

    if (isOwnerPolicy(policy)) return value;

    if (action === 'bots.list' && Array.isArray(value)) {
      return value
        .filter((item): item is Record<string, unknown> => {
          if (!item || typeof item !== 'object') return false;
          const id = (item as { id?: unknown }).id;
          return typeof id === 'string' && isBotReadable(getBotGrantMode(policy, id));
        })
        .map((item) => ({
          ...item,
          remoteGrantMode: getBotGrantMode(policy, String(item.id)),
        }));
    }

    if (action === 'bots.get' && value && typeof value === 'object' && !Array.isArray(value)) {
      const bot = value as Record<string, unknown>;
      return {
        ...bot,
        remoteGrantMode: typeof bot.id === 'string' ? getBotGrantMode(policy, bot.id) : 'none',
      };
    }

    if (action === 'botGroups.list' && Array.isArray(value)) {
      // M18 Invariant 2: never expose empty groups that would leak private owner BOTs or groups.
      const visibleGroupIds = new Set<string>();
      for (const bot of params.store.list<Item & { archived?: boolean; groupId?: string }>('bots')) {
        if (!bot.archived && bot.groupId && isBotReadable(getBotGrantMode(policy, bot.id))) {
          visibleGroupIds.add(bot.groupId);
        }
      }
      for (const gc of params.store.list<Item & { archived?: boolean; groupId?: string; memberBotIds?: string[] }>(
        'group_chats',
      )) {
        if (
          !gc.archived &&
          gc.groupId &&
          isGroupReadable(getGroupGrantMode(policy, gc.id)) &&
          filterAuthorizedGroupMembers(policy, gc.memberBotIds ?? [], false).length > 0
        ) {
          visibleGroupIds.add(gc.groupId);
        }
      }
      return value.filter((item) => {
        if (!item || typeof item !== 'object') return false;
        const id = (item as { id?: unknown }).id;
        return typeof id === 'string' && visibleGroupIds.has(id);
      });
    }

    if (action === 'flowGroups.list' && Array.isArray(value)) {
      const visibleFlowGroupIds = new Set<string>();
      for (const flow of params.store.list<Item & { archived?: boolean; groupId?: string }>('flows')) {
        if (!flow.archived && flow.groupId && getFlowGrantMode(policy, flow.id) !== 'none') {
          visibleFlowGroupIds.add(flow.groupId);
        }
      }
      return value.filter((item) => {
        if (!item || typeof item !== 'object') return false;
        const id = (item as { id?: unknown }).id;
        return typeof id === 'string' && visibleFlowGroupIds.has(id);
      });
    }

    if (action === 'groupChats.list' && Array.isArray(value)) {
      const out: Record<string, unknown>[] = [];
      for (const item of value) {
        if (!item || typeof item !== 'object') continue;
        const gc = item as Record<string, unknown> & { id?: string; memberBotIds?: string[]; leadBotId?: string };
        if (typeof gc.id !== 'string') continue;
        const mode = getGroupGrantMode(policy, gc.id);
        if (!isGroupReadable(mode)) continue;
        const visibleMembers = filterAuthorizedGroupMembers(
          policy,
          Array.isArray(gc.memberBotIds) ? gc.memberBotIds : [],
          false,
        );
        if (visibleMembers.length === 0) continue;
        const leadBotId =
          typeof gc.leadBotId === 'string' && visibleMembers.includes(gc.leadBotId) ? gc.leadBotId : visibleMembers[0];
        out.push({
          ...gc,
          memberBotIds: visibleMembers,
          leadBotId,
          remoteGrantMode: mode,
        });
      }
      return out;
    }

    if (action === 'groupChats.get' && value && typeof value === 'object' && !Array.isArray(value)) {
      const gc = value as Record<string, unknown> & { id?: string; memberBotIds?: string[]; leadBotId?: string };
      const mode = typeof gc.id === 'string' ? getGroupGrantMode(policy, gc.id) : 'none';
      const visibleMembers = filterAuthorizedGroupMembers(
        policy,
        Array.isArray(gc.memberBotIds) ? gc.memberBotIds : [],
        false,
      );
      const leadBotId =
        typeof gc.leadBotId === 'string' && visibleMembers.includes(gc.leadBotId) ? gc.leadBotId : visibleMembers[0];
      return {
        ...gc,
        memberBotIds: visibleMembers,
        leadBotId,
        remoteGrantMode: mode,
      };
    }

    if (action === 'groupChats.sessions.list' && Array.isArray(value)) {
      const groupChatId = readGroupChatId(input);
      const groupMode = getGroupGrantMode(policy, groupChatId);
      return value.filter((item) => {
        if (!item || typeof item !== 'object') return false;
        const sess = item as { ownerPrincipalId?: string; visibility?: 'private' | 'shared' };
        return canAccessGroupSession(policy, groupMode, sess);
      });
    }

    if (action === 'groupChats.messages.page' && value && typeof value === 'object' && !Array.isArray(value)) {
      const page = value as { items?: unknown[]; nextBeforeSeq?: number };
      const filteredItems = Array.isArray(page.items)
        ? page.items.filter((entry) => {
            if (!entry || typeof entry !== 'object') return false;
            const sender = (entry as { sender?: { kind?: string; botId?: string } }).sender;
            if (sender?.kind === 'bot' && sender.botId && !isBotReadable(getBotGrantMode(policy, sender.botId))) {
              return false;
            }
            return true;
          })
        : [];
      return { ...page, items: filteredItems };
    }

    if (action === 'conversations.list' && Array.isArray(value)) {
      const botId = readBotId(input);
      const botMode = getBotGrantMode(policy, botId);
      return value.filter((item) => {
        if (!item || typeof item !== 'object') return false;
        const sess = item as { ownerPrincipalId?: string; visibility?: 'private' | 'shared' };
        return canAccessSession(policy, botMode, sess);
      });
    }

    if (action === 'conversations.search' && Array.isArray(value)) {
      const botId = readBotId(input);
      const botMode = getBotGrantMode(policy, botId);
      return value.filter((entry) => {
        if (!entry || typeof entry !== 'object') return false;
        const sess = (entry as { session?: { ownerPrincipalId?: string; visibility?: 'private' | 'shared' } }).session;
        return Boolean(sess && canAccessSession(policy, botMode, sess));
      });
    }

    if (action === 'flows.list' && Array.isArray(value)) {
      return value
        .filter((item): item is Record<string, unknown> => {
          if (!item || typeof item !== 'object') return false;
          const id = (item as { id?: unknown }).id;
          return typeof id === 'string' && getFlowGrantMode(policy, id) !== 'none';
        })
        .map((item) => ({
          ...item,
          remoteGrantMode: getFlowGrantMode(policy, String(item.id)),
        }));
    }

    if (action === 'schedules.list') {
      if (Array.isArray(value)) {
        return value.filter((item) => item && typeof item === 'object' && isScheduleReadable(policy, item as Data));
      }
      if (value && typeof value === 'object' && Array.isArray((value as { rules?: unknown }).rules)) {
        const obj = value as { rules: unknown[]; occurrences?: unknown[] };
        const readableRules = obj.rules.filter(
          (item) => item && typeof item === 'object' && isScheduleReadable(policy, item as Data),
        );
        const readableIds = new Set(
          readableRules
            .map((item) => (item as { id?: unknown }).id)
            .filter((id): id is string => typeof id === 'string'),
        );
        const readableOccurrences = Array.isArray(obj.occurrences)
          ? obj.occurrences.filter((occ) => {
              if (!occ || typeof occ !== 'object') return false;
              const sid = (occ as { scheduleId?: unknown }).scheduleId;
              return typeof sid === 'string' && readableIds.has(sid);
            })
          : [];
        return {
          ...obj,
          rules: readableRules,
          occurrences: readableOccurrences,
        };
      }
    }

    if (action === 'runs.list' && Array.isArray(value)) {
      return value.filter((item) => {
        if (!item || typeof item !== 'object') return false;
        return resolveRunAccess(params.store, policy, item as Run).readable;
      });
    }

    if (action === 'runs.children' && Array.isArray(value)) {
      return value.filter((item) => {
        if (!item || typeof item !== 'object') return false;
        const row = item as { childRunId?: string; target?: { kind?: string; id?: string } };
        if (row.target?.kind === 'bot' && typeof row.target.id === 'string') {
          if (!isBotReadable(getBotGrantMode(policy, row.target.id))) return false;
        } else if (row.target?.kind === 'flow' && typeof row.target.id === 'string') {
          if (getFlowGrantMode(policy, row.target.id) === 'none') return false;
        } else {
          return false;
        }
        if (typeof row.childRunId === 'string' && row.childRunId) {
          const childRun = params.store.get<Run>('runs', row.childRunId);
          if (childRun && !resolveRunAccess(params.store, policy, childRun).readable) return false;
        }
        return true;
      });
    }

    if (action === 'followUps.list' && Array.isArray(value)) {
      return value.filter((item) => {
        if (!item || typeof item !== 'object') return false;
        const row = item as { botId?: string; sessionId?: string };
        if (!row.botId) return false;
        const mode = getBotGrantMode(policy, row.botId);
        if (!isBotReadable(mode)) return false;
        if (row.sessionId) {
          const sess = params.store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
            'bot_sessions',
            row.sessionId,
          );
          return Boolean(sess && canAccessSession(policy, mode, sess));
        }
        return true;
      });
    }

    if (action === 'botTasks.list' && Array.isArray(value)) {
      return value.filter((item) => {
        if (!item || typeof item !== 'object') return false;
        const row = item as {
          parentBotId?: string;
          parentSessionId?: string;
          parentRunId?: string;
          childRunId?: string;
        };
        if (!row.parentBotId) return false;
        const mode = getBotGrantMode(policy, row.parentBotId);
        if (!isBotReadable(mode)) return false;
        if (row.parentSessionId) {
          const sess = params.store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
            'bot_sessions',
            row.parentSessionId,
          );
          return Boolean(sess && canAccessSession(policy, mode, sess));
        }
        // Fail-closed when parentSessionId is absent: verify ownership via parentRunId or childRunId.
        if (row.parentRunId) {
          const parentRun = params.store.get<Run>('runs', row.parentRunId);
          if (parentRun) return resolveRunAccess(params.store, policy, parentRun).readable;
        }
        if (row.childRunId) {
          const childRun = params.store.get<Run>('runs', row.childRunId);
          if (childRun) return resolveRunAccess(params.store, policy, childRun).readable;
        }
        return false;
      });
    }

    if (action === 'attachments.list' && Array.isArray(value)) {
      const botId = readBotId(input);
      const mode = botId ? getBotGrantMode(policy, botId) : 'none';
      return value.filter((item) => {
        if (!item || typeof item !== 'object') return false;
        const meta = item as { sessionId?: string; uploadedByPrincipalId?: string };
        if (meta.sessionId) {
          const sess = params.store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
            'bot_sessions',
            meta.sessionId,
          );
          return Boolean(sess && canAccessSession(policy, mode, sess));
        }
        return !meta.uploadedByPrincipalId || meta.uploadedByPrincipalId === policy.id;
      });
    }

    if (action === 'models.list' && value && typeof value === 'object' && !Array.isArray(value)) {
      // Never expose owner provider connections, credentials, or subscription quotas to non-owners (M18 §4 Layer 2).
      const raw = value as Record<string, unknown>;
      const rawConnections = Array.isArray(raw.connections) ? raw.connections : [];
      const activeConnectionIds = new Set<string>();
      const stepCommittedConnectionIds = new Set<string>();
      for (const conn of rawConnections) {
        if (!conn || typeof conn !== 'object') continue;
        const item = conn as Record<string, unknown>;
        if (item.removed === true || item.disconnected === true || item.enabled === false) continue;
        if (typeof item.id === 'string' && item.id) {
          activeConnectionIds.add(item.id);
          const caps =
            item.pluginCapabilities && typeof item.pluginCapabilities === 'object'
              ? (item.pluginCapabilities as Record<string, unknown>)
              : undefined;
          if (caps?.streamingMode === 'step-committed') {
            stepCommittedConnectionIds.add(item.id);
          }
        }
      }
      const authorizedBots = params.store
        .list<Item & { archived?: boolean; selection?: { modelId?: string; connectionId?: string } }>('bots')
        .filter((b) => !b.archived && isBotReadable(getBotGrantMode(policy, b.id)));
      const usedModelIds = new Set(
        authorizedBots.map((b) => b.selection?.modelId).filter((id): id is string => typeof id === 'string'),
      );
      const rawModels = (Array.isArray(raw.models) ? raw.models : []).filter((m) => {
        if (!m || typeof m !== 'object') return false;
        const item = m as Record<string, unknown>;
        if (item.disabled === true || item.hidden === true || item.available === false) return false;
        if (
          rawConnections.length > 0 &&
          (typeof item.connectionId !== 'string' || !activeConnectionIds.has(item.connectionId))
        ) {
          return false;
        }
        return true;
      });
      const stepModeFor = (item: Record<string, unknown>) =>
        typeof item.connectionId === 'string' && stepCommittedConnectionIds.has(item.connectionId)
          ? { streamingMode: 'step-committed' as const }
          : {};
      const filteredModels = policy.capabilities.canSelectBotModel
        ? rawModels.map((m) => {
            const item = m as Record<string, unknown>;
            return {
              id: item.id,
              name: item.name,
              modelId: item.modelId,
              connectionId: item.connectionId,
              ...stepModeFor(item),
            };
          })
        : rawModels
            .filter((m) =>
              usedModelIds.has(
                String((m as Record<string, unknown>).modelId ?? (m as Record<string, unknown>).id ?? ''),
              ),
            )
            .map((m) => {
              const item = m as Record<string, unknown>;
              return { id: item.id, name: item.name, modelId: item.modelId, ...stepModeFor(item) };
            });
      return {
        connections: [],
        models: filteredModels,
        routes: [],
      };
    }

    if (action === 'usage.summary' && value && typeof value === 'object' && !Array.isArray(value)) {
      // Strip owner host-wide budget thresholds and internal pricing catalog details for non-owners.
      const raw = value as Record<string, unknown>;
      const prefs =
        raw.preferences && typeof raw.preferences === 'object' ? (raw.preferences as Record<string, unknown>) : {};
      return {
        todayKey: raw.todayKey,
        generatedAt: raw.generatedAt,
        range: raw.range,
        metric: raw.metric,
        groupBy: raw.groupBy,
        bucketKind: raw.bucketKind,
        totals: raw.totals,
        heatmap: raw.heatmap,
        series: raw.series,
        preferences: { currency: prefs.currency === 'CNY' ? 'CNY' : 'USD' },
      };
    }

    if (action === 'usage.breakdown') {
      const sanitizeModelRows = (rows: unknown) =>
        Array.isArray(rows)
          ? rows.map((row) => {
              if (!row || typeof row !== 'object') return row;
              const { secondary: _privateConnName, ...safe } = row as Record<string, unknown>;
              return safe;
            })
          : [];
      const filterExecutorRows = (rows: unknown) =>
        Array.isArray(rows)
          ? rows.filter((row) => {
              if (!row || typeof row !== 'object') return false;
              const key = String((row as { key?: unknown }).key ?? '');
              if (key.startsWith('bot:')) return isBotReadable(getBotGrantMode(policy, key.slice(4)));
              if (key.startsWith('flow:')) return getFlowGrantMode(policy, key.slice(5)) !== 'none';
              return false;
            })
          : [];
      if (Array.isArray(value)) {
        const dim = typeof input.dimension === 'string' ? input.dimension : '';
        if (dim === 'executor') return filterExecutorRows(value);
        if (dim === 'model') return sanitizeModelRows(value);
        return [];
      }
      if (value && typeof value === 'object') {
        const raw = value as Record<string, unknown>;
        return {
          model: sanitizeModelRows(raw.model),
          executor: filterExecutorRows(raw.executor),
        };
      }
      return { model: [], executor: [] };
    }

    return value;
  }

  function buildScopedHostSummary(policy: PrincipalAclPolicy): Record<string, unknown> {
    const bots = params.store
      .list<Item & { archived?: boolean }>('bots')
      .filter((b) => !b.archived && isBotReadable(getBotGrantMode(policy, b.id)));
    const flows = params.store
      .list<Item & { archived?: boolean }>('flows')
      .filter((t) => !t.archived && getFlowGrantMode(policy, t.id) !== 'none');
    const runs = params.store
      .list<Run>('runs')
      .filter((r) => ACTIVE_RUN_STATUSES.has(r.status) && resolveRunAccess(params.store, policy, r).readable);
    const pendingAttentions = params.store
      .list<Item & { status?: string; runId?: string; kind?: string; details?: Data }>('attention_requests')
      .filter(
        (a) =>
          a.status === 'pending' &&
          Boolean(decorateAttentionForPolicy(policy, a as unknown as Record<string, unknown>)),
      );

    return {
      botCount: bots.length,
      flowCount: flows.length,
      activeRunCount: runs.length,
      pendingAttentionCount: pendingAttentions.length,
      activeRunIds: runs.slice(0, 50).map((r) => r.id),
      aclVersion: policy.version,
      serverTime: now(),
    };
  }

  return {
    authorizeTopic,
    authorizeRpc,
    filterRpcResult,
    decorateAttentionForPolicy,
    buildScopedHostSummary,
    checkQuota,
  };
}

export type RemoteAclEnforcer = ReturnType<typeof createRemoteAclEnforcer>;
