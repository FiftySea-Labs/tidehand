import { createHash } from 'node:crypto';
import type {
  BotGrantMode,
  EffectiveAclView,
  FlowGrantMode,
  GroupGrantMode,
  ProjectConversationMode,
  ProjectGrantMode,
} from '@tidehand/remote-protocol';
import type { Data, Item, Run, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { findProjectForExecutor, normalizeProjectRelPath } from '../../policy/project-scope';
import {
  isExternalGroupChannel,
  isNativeGroupChatRun,
  isNonOwnerChannelOrigin,
  isNonOwnerRun,
} from '../../policy/trusted-policy';
import { isHighRiskAttentionDetails, isRemotePrivilegeElevationAllowed } from '../guardrails';
import {
  buildFailClosedPolicy,
  DEFAULT_MAX_DEDICATED_BOTS,
  DEFAULT_MAX_PERSONAL_SCHEDULES,
  OWNER_PRINCIPAL_ID,
  type PrincipalAclPolicy,
  type ShellAccessMode,
  type SkillAccessMode,
  VALID_BOT_MODES,
  VALID_FLOW_MODES,
  VALID_GROUP_MODES,
  VALID_PROJECT_MODES,
} from './types';

export function isOwnerPolicy(policy: PrincipalAclPolicy): boolean {
  return policy.id === OWNER_PRINCIPAL_ID && policy.preset === 'owner';
}

function sortedEffectiveGrants<T extends string>(
  grants: Record<string, string> | undefined,
  defaultMode: T,
  validModes: ReadonlySet<T>,
): Array<[string, string]> {
  if (!grants) return [];
  return Object.entries(grants)
    .filter(([, mode]) => validModes.has(mode as T) && mode !== defaultMode)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

function normalizeQuotaForDigest(quota: PrincipalAclPolicy['quota'] | undefined) {
  if (!quota) return null;
  const dailyTokenLimit = quota.dailyTokenLimit ?? null;
  const monthlyUsdSoftCap = quota.monthlyUsdSoftCap ?? null;
  const monthlyUsdHardCap = quota.monthlyUsdHardCap ?? null;
  if (dailyTokenLimit === null && monthlyUsdSoftCap === null && monthlyUsdHardCap === null) {
    return null;
  }
  return { dailyTokenLimit, monthlyUsdSoftCap, monthlyUsdHardCap };
}

function sortedEffectiveProjectScopes(
  policy: PrincipalAclPolicy,
): Array<[string, { conversationMode: ProjectConversationMode; excludedSubdirs: string[] }]> {
  if (isOwnerPolicy(policy)) return [];
  const rawScopes = policy.projects?.scopes;
  if (!rawScopes || typeof rawScopes !== 'object') return [];
  const foldCase = process.platform === 'darwin' || process.platform === 'win32';
  const entries: Array<[string, { conversationMode: ProjectConversationMode; excludedSubdirs: string[] }]> = [];
  for (const [projectId, scope] of Object.entries(rawScopes)) {
    if (!projectId || !scope || typeof scope !== 'object') continue;
    if (getProjectGrantMode(policy, projectId) === 'none') continue;
    const conversationMode: ProjectConversationMode = scope.conversationMode === 'shared' ? 'shared' : 'isolated';
    const excludedSubdirs = [
      ...new Set(
        (Array.isArray(scope.excludedSubdirs) ? scope.excludedSubdirs : [])
          .filter((entry): entry is string => typeof entry === 'string')
          .map((entry) => normalizeProjectRelPath(entry))
          .filter((entry) => entry.length > 0 && !entry.split('/').includes('..'))
          .map((entry) => (foldCase ? entry.toLowerCase() : entry)),
      ),
    ].sort();
    // Omit default-equivalent scopes so omitting vs explicitly specifying `{ conversationMode: 'isolated', excludedSubdirs: [] }` hashes identically.
    if (conversationMode === 'isolated' && excludedSubdirs.length === 0) continue;
    entries.push([projectId, { conversationMode, excludedSubdirs }]);
  }
  return entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Computes a deterministic SHA-256 digest over only the authorization-effective
 * fields of a PrincipalAclPolicy, excluding cosmetic metadata (`version`,
 * `displayName`, `notifications`, `createdAt`, `updatedAt`).
 */
export function principalSecurityDigest(policy: PrincipalAclPolicy | undefined): string | undefined {
  if (!policy) return undefined;
  const effectiveGroupDefaultMode: GroupGrantMode =
    policy.groups?.defaultMode ?? (isOwnerPolicy(policy) ? 'chat_shared' : 'none');
  const effectiveProjectDefaultMode: ProjectGrantMode =
    policy.projects?.defaultMode ?? (isOwnerPolicy(policy) ? 'manage' : 'none');
  const canonicalProjectScopes = sortedEffectiveProjectScopes(policy);
  const canonical = {
    id: policy.id,
    preset: policy.preset,
    bots: {
      defaultMode: policy.bots.defaultMode,
      grants: sortedEffectiveGrants(policy.bots.grants, policy.bots.defaultMode, VALID_BOT_MODES),
      canCreateDedicatedBot: policy.bots.canCreateDedicatedBot === true,
      maxDedicatedBots: policy.bots.maxDedicatedBots ?? null,
    },
    groups: {
      defaultMode: effectiveGroupDefaultMode,
      grants: sortedEffectiveGrants(policy.groups?.grants, effectiveGroupDefaultMode, VALID_GROUP_MODES),
    },
    flows: {
      defaultMode: policy.flows.defaultMode,
      grants: sortedEffectiveGrants(policy.flows.grants, policy.flows.defaultMode, VALID_FLOW_MODES),
      canToggleSchedules: policy.flows.canToggleSchedules === true,
      ...(policy.flows.canManagePersonalSchedules === true
        ? {
            canManagePersonalSchedules: true,
            maxPersonalSchedules: policy.flows.maxPersonalSchedules ?? DEFAULT_MAX_PERSONAL_SCHEDULES,
          }
        : {}),
    },
    projects: {
      defaultMode: effectiveProjectDefaultMode,
      grants: sortedEffectiveGrants(policy.projects?.grants, effectiveProjectDefaultMode, VALID_PROJECT_MODES),
      ...(canonicalProjectScopes.length > 0 ? { scopes: canonicalProjectScopes } : {}),
    },
    capabilities: {
      approvalAuthority: policy.capabilities.approvalAuthority,
      workspaceBrowseAndDiff: policy.capabilities.workspaceBrowseAndDiff === true,
      workspaceApplyUndo: policy.capabilities.workspaceApplyUndo === true,
      artifactDownload: policy.capabilities.artifactDownload === true,
      attachmentUpload: policy.capabilities.attachmentUpload === true,
      canSelectBotModel: policy.capabilities.canSelectBotModel === true,
      memoryAccess: policy.capabilities.memoryAccess,
      allowHostMcpAndCua: policy.capabilities.allowHostMcpAndCua === true,
      ...(policy.capabilities.skillAccess && policy.capabilities.skillAccess !== 'none'
        ? { skillAccess: policy.capabilities.skillAccess }
        : {}),
      ...(policy.capabilities.shellAccess && policy.capabilities.shellAccess !== 'none'
        ? { shellAccess: policy.capabilities.shellAccess }
        : {}),
      ...(policy.capabilities.allowTrustedMode === true ? { allowTrustedMode: true } : {}),
      ...(policy.capabilities.allowOverlayDirect === true ? { allowOverlayDirect: true } : {}),
      ...(policy.capabilities.allowHostUpdates === true ? { allowHostUpdates: true } : {}),
      ...(policy.capabilities.entityManagement &&
      Object.values(policy.capabilities.entityManagement).some((v) => v === true)
        ? {
            entityManagement: {
              flows: policy.capabilities.entityManagement.flows === true,
              schedules: policy.capabilities.entityManagement.schedules === true,
              projects: policy.capabilities.entityManagement.projects === true,
              groups: policy.capabilities.entityManagement.groups === true,
            },
          }
        : {}),
    },
    quota: normalizeQuotaForDigest(policy.quota),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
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

export function resolveSessionProjectId(
  store: Store | undefined,
  kind: 'bot' | 'group',
  session: { projectId?: string; botId?: string; groupChatId?: string },
  entityId?: string,
): string | undefined {
  if (typeof session.projectId === 'string' && session.projectId.trim()) {
    return session.projectId.trim();
  }
  if (!store) return undefined;
  const targetId = entityId?.trim() || (kind === 'bot' ? session.botId?.trim() : session.groupChatId?.trim());
  if (!targetId) return undefined;
  return findProjectForExecutor(store, kind, targetId)?.id;
}

export function canAccessGroupSession(
  policy: PrincipalAclPolicy,
  groupMode: GroupGrantMode,
  session: { ownerPrincipalId?: string; visibility?: 'private' | 'shared'; projectId?: string; groupChatId?: string },
  options?: { store?: Store; groupChatId?: string; projectId?: string },
): boolean {
  if (isOwnerPolicy(policy)) return true;
  if (!isGroupReadable(groupMode)) return false;
  const sessionOwner = session.ownerPrincipalId || OWNER_PRINCIPAL_ID;
  if (sessionOwner === policy.id) return true;
  if (session.visibility !== 'shared') return false;
  const projectId =
    options?.projectId ?? resolveSessionProjectId(options?.store, 'group', session, options?.groupChatId);
  if (projectId) {
    return getProjectConversationMode(policy, projectId) === 'shared';
  }
  if (groupMode === 'chat_shared' || groupMode === 'read_only') {
    return true;
  }
  return false;
}

export function canWriteGroupSession(
  policy: PrincipalAclPolicy,
  groupMode: GroupGrantMode,
  session: { ownerPrincipalId?: string; visibility?: 'private' | 'shared'; projectId?: string; groupChatId?: string },
  options?: { store?: Store; groupChatId?: string; projectId?: string },
): boolean {
  return isGroupWritable(groupMode) && canAccessGroupSession(policy, groupMode, session, options);
}

/**
 * Enforces Confused-Deputy defense inside multi-BOT group chats:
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

export function getProjectGrantMode(policy: PrincipalAclPolicy, projectId: string): ProjectGrantMode {
  if (isOwnerPolicy(policy)) return 'manage';
  const allowManage = policy.capabilities.entityManagement?.projects === true;
  const explicit = policy.projects?.grants?.[projectId];
  if (explicit && VALID_PROJECT_MODES.has(explicit) && (explicit !== 'manage' || allowManage)) return explicit;
  const fallback = policy.projects?.defaultMode ?? 'none';
  return fallback === 'manage' && !allowManage ? 'none' : fallback;
}

export function isProjectReadable(mode: ProjectGrantMode): boolean {
  return mode !== 'none';
}

export function isProjectCollaborator(mode: ProjectGrantMode): boolean {
  return mode === 'collaborate' || mode === 'manage';
}

export function isProjectManager(mode: ProjectGrantMode): boolean {
  return mode === 'manage';
}

export function getProjectExcludedSubdirs(policy: PrincipalAclPolicy, projectId: string): string[] {
  if (isOwnerPolicy(policy)) return [];
  if (!projectId || !isProjectReadable(getProjectGrantMode(policy, projectId))) return [];
  const raw = policy.projects?.scopes?.[projectId]?.excludedSubdirs;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  return raw
    .filter((entry): entry is string => typeof entry === 'string')
    .map(normalizeProjectRelPath)
    .filter((entry) => entry.length > 0 && !entry.split('/').includes('..'));
}

export function getProjectConversationMode(policy: PrincipalAclPolicy, projectId: string): ProjectConversationMode {
  if (isOwnerPolicy(policy)) return 'shared';
  if (!projectId || !isProjectReadable(getProjectGrantMode(policy, projectId))) return 'isolated';
  return policy.projects?.scopes?.[projectId]?.conversationMode === 'shared' ? 'shared' : 'isolated';
}

export function canAccessSession(
  policy: PrincipalAclPolicy,
  botMode: BotGrantMode,
  session: { ownerPrincipalId?: string; visibility?: 'private' | 'shared'; projectId?: string; botId?: string },
  options?: { store?: Store; botId?: string; projectId?: string },
): boolean {
  if (isOwnerPolicy(policy)) return true;
  if (!isBotReadable(botMode)) return false;
  const sessionOwner = session.ownerPrincipalId || OWNER_PRINCIPAL_ID;
  if (sessionOwner === policy.id) return true;
  if (session.visibility !== 'shared') return false;
  const projectId = options?.projectId ?? resolveSessionProjectId(options?.store, 'bot', session, options?.botId);
  if (projectId) {
    return getProjectConversationMode(policy, projectId) === 'shared';
  }
  if (botMode === 'chat_shared' || botMode === 'read_only') {
    return true;
  }
  return false;
}

export function canWriteSession(
  policy: PrincipalAclPolicy,
  botMode: BotGrantMode,
  session: { ownerPrincipalId?: string; visibility?: 'private' | 'shared'; projectId?: string; botId?: string },
  options?: { store?: Store; botId?: string; projectId?: string },
): boolean {
  return isBotWritable(botMode) && canAccessSession(policy, botMode, session, options);
}

export function resolveEffectiveSkillAccess(policy: PrincipalAclPolicy | undefined): SkillAccessMode {
  if (!policy || isOwnerPolicy(policy)) return 'bound_all';
  return policy.capabilities.skillAccess ?? 'none';
}

export function resolveEffectiveShellAccess(policy: PrincipalAclPolicy | undefined): ShellAccessMode {
  if (!policy || isOwnerPolicy(policy)) return 'unsandboxed';
  return policy.capabilities.shellAccess ?? 'none';
}

export function isNonOwnerTrustedAllowed(policy: PrincipalAclPolicy | undefined): boolean {
  if (!policy || isOwnerPolicy(policy)) return true;
  return policy.capabilities.allowTrustedMode === true;
}

export function resolveMemoryRecordOwner(mem: { ownerPrincipalId?: string }): string {
  return typeof mem.ownerPrincipalId === 'string' && mem.ownerPrincipalId.trim()
    ? mem.ownerPrincipalId.trim()
    : OWNER_PRINCIPAL_ID;
}

export function canAccessBotMemory(policy: PrincipalAclPolicy, botId: string): boolean {
  if (isOwnerPolicy(policy)) return true;
  const mode = getBotGrantMode(policy, botId);
  if (!isBotReadable(mode)) return false;
  if (policy.capabilities.memoryAccess === 'none') return false;
  if (policy.capabilities.memoryAccess === 'dedicated_only') return mode === 'dedicated';
  // Both 'full' and 'member_isolated' permit reading scoped memories on readable BOTs.
  return true;
}

export function canReadMemoryRecord(
  policy: PrincipalAclPolicy | undefined,
  botId: string,
  mem: { ownerPrincipalId?: string; visibility?: 'private' | 'shared' },
): boolean {
  if (!policy || isOwnerPolicy(policy)) return true;
  if (!canAccessBotMemory(policy, botId)) return false;
  if (policy.capabilities.memoryAccess === 'full') return true;
  if (policy.capabilities.memoryAccess === 'dedicated_only') {
    return getBotGrantMode(policy, botId) === 'dedicated';
  }
  // 'member_isolated': own memories + Owner's explicitly shared household memories.
  const owner = resolveMemoryRecordOwner(mem);
  if (owner === policy.id) return true;
  return owner === OWNER_PRINCIPAL_ID && mem.visibility === 'shared';
}

export function canMutateMemoryRecord(
  policy: PrincipalAclPolicy | undefined,
  botId: string,
  mem: { ownerPrincipalId?: string; visibility?: 'private' | 'shared' },
): boolean {
  if (!policy || isOwnerPolicy(policy)) return true;
  const mode = getBotGrantMode(policy, botId);
  if (!isBotWritable(mode)) return false;
  if (policy.capabilities.memoryAccess === 'full') return true;
  if (policy.capabilities.memoryAccess === 'dedicated_only') {
    return mode === 'dedicated';
  }
  if (policy.capabilities.memoryAccess === 'member_isolated') {
    return resolveMemoryRecordOwner(mem) === policy.id;
  }
  return false;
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
  if (record.details?.hostOwnedConfirmation === true) return false;
  if (policy.capabilities.approvalAuthority === 'self_including_high_risk') {
    return true;
  }
  if (policy.capabilities.approvalAuthority === 'low_risk_self_only') {
    if (isHighRiskAttentionDetails(record.details)) return false;
    return true;
  }
  return false;
}

export const EXTERNAL_CHANNEL_GUEST_PREFIX = 'channel_guest:';

export function isExternalChannelGuestPolicy(policy?: { id?: string }): boolean {
  return typeof policy?.id === 'string' && policy.id.startsWith(EXTERNAL_CHANNEL_GUEST_PREFIX);
}

function buildExternalChannelGuestPrincipalIdFromOrigin(origin?: Data): string {
  const channelId =
    typeof origin?.channelId === 'string' && origin.channelId.trim() ? origin.channelId.trim() : 'unknown';
  const senderId = typeof origin?.senderId === 'string' && origin.senderId.trim() ? origin.senderId.trim() : 'anon';
  return `${EXTERNAL_CHANNEL_GUEST_PREFIX}${channelId}:${senderId}`;
}

export function buildExternalChannelGuestPrincipalId(run: Run): string {
  return buildExternalChannelGuestPrincipalIdFromOrigin(run.request.origin);
}

export function buildExternalChannelGuestPolicy(run: Run): PrincipalAclPolicy {
  const id = buildExternalChannelGuestPrincipalId(run);
  const platform = typeof run.request.origin?.platform === 'string' ? run.request.origin.platform : 'IM';
  const isGroup = run.request.origin?.chatType === 'group';
  const base = buildFailClosedPolicy(id);
  return {
    ...base,
    displayName: isGroup ? `${platform} Group Member` : `${platform} Guest`,
    capabilities: {
      ...base.capabilities,
      approvalAuthority: 'delegate_to_owner',
    },
  };
}

export const OUTBOUND_MCP_PRINCIPAL_PREFIX = 'outbound_mcp:';

export function isOutboundMcpOrigin(origin?: Data): boolean {
  return origin?.kind === 'outbound_mcp';
}

export function buildOutboundMcpPrincipalIdFromOrigin(origin?: Data): string {
  const grantId = typeof origin?.grantId === 'string' && origin.grantId.trim() ? origin.grantId.trim() : 'anon';
  return `${OUTBOUND_MCP_PRINCIPAL_PREFIX}${grantId}`;
}

export function buildOutboundMcpPolicy(run: Run): PrincipalAclPolicy {
  const origin = run.request.origin;
  const id = buildOutboundMcpPrincipalIdFromOrigin(origin);
  const base = buildFailClosedPolicy(id);
  const allowMemory = origin?.allowMemoryRead === true;
  const botId = run.request.executor.kind === 'bot' ? run.request.executor.id : undefined;
  const flowId = run.request.executor.kind === 'flow' ? run.request.executor.id : undefined;
  return {
    ...base,
    displayName:
      typeof origin?.grantName === 'string' && origin.grantName.trim()
        ? `MCP · ${origin.grantName.trim()}`
        : 'Outbound MCP',
    bots: {
      ...base.bots,
      ...(botId ? { grants: { [botId]: 'chat_isolated' } } : {}),
    },
    flows: {
      ...base.flows,
      ...(flowId ? { grants: { [flowId]: 'run' } } : {}),
    },
    capabilities: {
      ...base.capabilities,
      approvalAuthority: 'none',
      memoryAccess: allowMemory ? 'full' : 'none',
      allowHostMcpAndCua: false,
    },
  };
}

export function resolveOriginPrincipalId(origin?: Data): string {
  if (isOutboundMcpOrigin(origin)) {
    return buildOutboundMcpPrincipalIdFromOrigin(origin);
  }
  const fromOrigin = origin?.principalId;
  if (typeof fromOrigin === 'string' && fromOrigin.trim()) return fromOrigin.trim();
  if (isNonOwnerChannelOrigin(origin)) {
    return buildExternalChannelGuestPrincipalIdFromOrigin(origin);
  }
  return OWNER_PRINCIPAL_ID;
}

export function resolveRunPrincipalId(run: Run): string {
  return resolveOriginPrincipalId(run.request.origin);
}

/**
 * Single authoritative run policy resolver.
 * Never falls back to the host owner policy for non-owner external IM or outbound MCP turns.
 */
export function resolveEffectiveRunPolicy(
  aclStore: { resolvePolicy(principalId: string): PrincipalAclPolicy } | undefined,
  run: Run,
): PrincipalAclPolicy | undefined {
  if (isOutboundMcpOrigin(run.request.origin)) {
    return buildOutboundMcpPolicy(run);
  }
  const fromOrigin = run.request.origin?.principalId;
  if (typeof fromOrigin === 'string' && fromOrigin.trim() && fromOrigin.trim() !== OWNER_PRINCIPAL_ID) {
    return aclStore ? aclStore.resolvePolicy(fromOrigin.trim()) : buildFailClosedPolicy(fromOrigin.trim());
  }
  if (isNonOwnerChannelOrigin(run.request.origin)) {
    return buildExternalChannelGuestPolicy(run);
  }
  return aclStore?.resolvePolicy(OWNER_PRINCIPAL_ID);
}

/**
 * Single authoritative memory eligibility check (shared by run-lifecycle, group-chats,
 * evaluate-run, and memory-tools).
 */
export function isRunMemoryAllowed(run: Run, effectivePolicy?: PrincipalAclPolicy): boolean {
  if (run.request.executor.kind !== 'bot') return false;
  if (isExternalGroupChannel(run)) return false;
  if (isNonOwnerChannelOrigin(run.request.origin)) return false;
  if (isNativeGroupChatRun(run) && isNonOwnerRun(run, effectivePolicy)) return false;
  return !effectivePolicy || canAccessBotMemory(effectivePolicy, run.request.executor.id);
}

/**
 * Single authoritative session history search/read eligibility check.
 */
export function isRunSessionHistoryAllowed(run: Run, effectivePolicy?: PrincipalAclPolicy): boolean {
  if (run.request.executor.kind !== 'bot') return false;
  if (run.request.trigger === 'object_call') return false;
  if (isExternalGroupChannel(run)) return false;
  if (isNonOwnerChannelOrigin(run.request.origin)) return false;
  if (effectivePolicy && !isOwnerPolicy(effectivePolicy)) {
    return isBotReadable(getBotGrantMode(effectivePolicy, run.request.executor.id));
  }
  return true;
}

/**
 * Resolves the uploading principal of an attachment in fail-closed mode:
 * legacy desktop-local records without `uploadedByPrincipalId` belong to `'owner'`.
 */
export function resolveAttachmentUploaderPrincipalId(meta: { uploadedByPrincipalId?: string }): string {
  return typeof meta.uploadedByPrincipalId === 'string' && meta.uploadedByPrincipalId.trim()
    ? meta.uploadedByPrincipalId.trim()
    : OWNER_PRINCIPAL_ID;
}

/**
 * Returns whether the caller policy is allowed to mutate/invalidate long-term memories for `botId`.
 */
export function canCallerMutateBotMemory(policy: PrincipalAclPolicy | undefined, botId: string): boolean {
  if (!policy || isOwnerPolicy(policy)) return true;
  if (policy.capabilities.memoryAccess === 'full' || policy.capabilities.memoryAccess === 'member_isolated') {
    return isBotWritable(getBotGrantMode(policy, botId));
  }
  if (policy.capabilities.memoryAccess === 'dedicated_only') {
    return getBotGrantMode(policy, botId) === 'dedicated';
  }
  return false;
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
          Item & {
            groupChatId?: string;
            projectId?: string;
            ownerPrincipalId?: string;
            visibility?: 'private' | 'shared';
          }
        >(STORE_TABLES.group_sessions, gSessId);
        if (gSess && gSess.groupChatId === groupChatId) {
          const readable = canAccessGroupSession(policy, groupMode, gSess, { store, groupChatId });
          const writable =
            canWriteGroupSession(policy, groupMode, gSess, { store, groupChatId }) && isBotWritable(botMode);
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
        Item & {
          botId?: string;
          projectId?: string;
          purpose?: string;
          ownerPrincipalId?: string;
          visibility?: 'private' | 'shared';
        }
      >(STORE_TABLES.bot_sessions, sessionId);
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
              Item & {
                botId?: string;
                projectId?: string;
                ownerPrincipalId?: string;
                visibility?: 'private' | 'shared';
              }
            >(STORE_TABLES.bot_sessions, parentSessionId);
            if (!parentSession || parentSession.botId !== callerRef.id) {
              parentReadable = false;
              parentWritable = false;
            } else {
              parentReadable = canAccessSession(policy, parentBotMode, parentSession, {
                store,
                botId: callerRef.id,
              });
              parentWritable = canWriteSession(policy, parentBotMode, parentSession, {
                store,
                botId: callerRef.id,
              });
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
        const readable = canAccessSession(policy, botMode, session, { store, botId });
        const writable = canWriteSession(policy, botMode, session, { store, botId });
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
  const projectModes: Record<string, Exclude<ProjectGrantMode, 'none'>> = {};

  const bots = store.list<Item & { archived?: boolean }>(STORE_TABLES.bots).filter((b) => !b.archived);
  for (const bot of bots) {
    const mode = getBotGrantMode(policy, bot.id);
    if (mode !== 'none') botModes[bot.id] = mode;
  }

  const groupChats = store
    .list<Item & { archived?: boolean; memberBotIds?: string[] }>(STORE_TABLES.group_chats)
    .filter((g) => !g.archived);
  for (const gc of groupChats) {
    const mode = getGroupGrantMode(policy, gc.id);
    if (mode === 'none') continue;
    const visibleMembers = filterAuthorizedGroupMembers(policy, gc.memberBotIds ?? [], false);
    if (owner || visibleMembers.length > 0) {
      groupModes[gc.id] = mode;
    }
  }

  const flows = store.list<Item & { archived?: boolean }>(STORE_TABLES.flows).filter((t) => !t.archived);
  for (const flow of flows) {
    const mode = getFlowGrantMode(policy, flow.id);
    if (mode !== 'none') flowModes[flow.id] = mode;
  }

  const projects = store.list<Item & { archived?: boolean }>(STORE_TABLES.projects).filter((p) => !p.archived);
  const projectConversationModes: Record<string, ProjectConversationMode> = {};
  for (const project of projects) {
    const mode = getProjectGrantMode(policy, project.id);
    if (mode !== 'none') {
      projectModes[project.id] = mode;
      projectConversationModes[project.id] = getProjectConversationMode(policy, project.id);
    }
  }

  const canApproveTools: EffectiveAclView['capabilities']['canApproveTools'] =
    owner || policy.capabilities.approvalAuthority === 'owner_full'
      ? 'full'
      : policy.capabilities.approvalAuthority === 'self_including_high_risk'
        ? 'self_high_risk'
        : policy.capabilities.approvalAuthority === 'low_risk_self_only'
          ? 'low_risk_only'
          : policy.capabilities.approvalAuthority === 'delegate_to_owner'
            ? 'delegate_to_owner'
            : 'none';

  const activeDedicatedCount = owner
    ? 0
    : store
        .list<Item & { dedicatedPrincipalId?: string; archived?: boolean }>(STORE_TABLES.bots)
        .filter((b) => !b.archived && b.dedicatedPrincipalId === policy.id).length;
  const maxDedicated = policy.bots.maxDedicatedBots ?? DEFAULT_MAX_DEDICATED_BOTS;

  const activePersonalSchedules = owner
    ? 0
    : store
        .list<Item & { ownerPrincipalId?: string; deleted?: boolean }>(STORE_TABLES.schedules)
        .filter((s) => !s.deleted && s.ownerPrincipalId === policy.id).length;
  const maxPersonalSchedules = policy.flows.maxPersonalSchedules ?? DEFAULT_MAX_PERSONAL_SCHEDULES;
  const entityMgmt = policy.capabilities.entityManagement;

  return {
    principalId: policy.id,
    displayName: policy.displayName,
    preset: policy.preset,
    aclVersion: policy.version,
    isOwner: owner,
    allowRemotePrivilegeElevation: isRemotePrivilegeElevationAllowed(store),
    botModes,
    groupModes,
    flowModes,
    projectModes,
    projectConversationModes,
    capabilities: {
      canApproveTools,
      workspaceBrowseAndDiff: policy.capabilities.workspaceBrowseAndDiff,
      workspaceApplyUndo: policy.capabilities.workspaceApplyUndo,
      artifactDownload: policy.capabilities.artifactDownload,
      attachmentUpload: policy.capabilities.attachmentUpload,
      canSelectBotModel: policy.capabilities.canSelectBotModel,
      canToggleSchedules: policy.flows.canToggleSchedules,
      canManagePersonalSchedules: owner ? true : policy.flows.canManagePersonalSchedules === true,
      ...(!owner
        ? {
            remainingPersonalScheduleSlots:
              policy.flows.canManagePersonalSchedules === true
                ? Math.max(0, maxPersonalSchedules - activePersonalSchedules)
                : 0,
          }
        : {}),
      canCreateDedicatedBot: owner ? true : policy.bots.canCreateDedicatedBot,
      ...(!owner
        ? {
            remainingDedicatedBotSlots: policy.bots.canCreateDedicatedBot
              ? Math.max(0, maxDedicated - activeDedicatedCount)
              : 0,
          }
        : {}),
      canManageBots: owner,
      canManageFlows: owner || entityMgmt?.flows === true,
      canManageGroups: owner || entityMgmt?.groups === true,
      canManageProjects: owner || entityMgmt?.projects === true,
      canManageSchedules: owner || entityMgmt?.schedules === true,
      memoryAccess: policy.capabilities.memoryAccess,
      skillAccess: owner ? 'bound_all' : (policy.capabilities.skillAccess ?? 'none'),
      shellAccess: owner ? 'unsandboxed' : (policy.capabilities.shellAccess ?? 'none'),
      allowTrustedMode: owner ? true : policy.capabilities.allowTrustedMode === true,
      allowOverlayDirect: owner ? true : policy.capabilities.allowOverlayDirect === true,
      allowHostUpdates: owner ? true : policy.capabilities.allowHostUpdates === true,
      allowHostMcpAndCua: owner ? true : policy.capabilities.allowHostMcpAndCua === true,
      ...(entityMgmt ? { entityManagement: { ...entityMgmt } } : {}),
    },
  };
}

/**
 * Shared M18 ACL predicate enforcing owner/guest lane isolation and member BOT
 * readability for group `failed_bot_turn` and `switch_offer` Unified Inbox items
 * (used by both `inbox.snapshot` result filtering and `inbox-adapters` read checks).
 */
export function canPolicyReadGroupInboxRunItem(
  store: Pick<Store, 'get'>,
  policy: PrincipalAclPolicy,
  item: {
    kind: string;
    ref?: string;
    entity: { kind: string; id: string; runId?: string };
    payload?: Record<string, unknown>;
  },
): boolean {
  if (isOwnerPolicy(policy)) return true;
  if (item.entity.kind !== 'group') return true;
  if (item.kind !== 'failed_bot_turn' && item.kind !== 'switch_offer') return true;
  const runId =
    typeof item.payload?.runId === 'string' && item.payload.runId.trim()
      ? item.payload.runId.trim()
      : typeof item.entity.runId === 'string' && item.entity.runId.trim()
        ? item.entity.runId.trim()
        : item.kind === 'switch_offer' && typeof item.ref === 'string' && item.ref.trim()
          ? item.ref.trim()
          : '';
  const run = runId ? store.get<Run>(STORE_TABLES.runs, runId) : undefined;
  if (!run || resolveRunPrincipalId(run) !== policy.id) return false;
  const botId =
    typeof item.payload?.botId === 'string' && item.payload.botId.trim()
      ? item.payload.botId.trim()
      : run.request.executor.kind === 'bot'
        ? run.request.executor.id
        : undefined;
  if (botId && !isBotReadable(getBotGrantMode(policy, botId))) return false;
  return true;
}
