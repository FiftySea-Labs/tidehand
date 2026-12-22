import type { RemoteTopic } from '@tidehand/remote-protocol';
import type { AttachmentMeta, Data, Item, Run, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { isScheduleOwnedByPrincipal } from './delegated-management-policies';
import {
  canAccessGroupSession,
  canAccessSession,
  canApproveAttention,
  canWriteGroupSession,
  canWriteSession,
  filterAuthorizedGroupMembers,
  getBotGrantMode,
  getFlowGrantMode,
  getGroupGrantMode,
  getProjectGrantMode,
  isBotReadable,
  isBotWritable,
  isGroupReadable,
  isGroupWritable,
  isOwnerPolicy,
  isProjectReadable,
  resolveAttachmentUploaderPrincipalId,
  resolveRunAccess,
  resolveRunPrincipalId,
} from './grants';
import { canPolicyAccessRunMemory, isMemoryAttentionRecord } from './memory-step-redaction';
import { applyRpcResultFilter } from './result-filters';
import { evaluateRpcAclPolicy, type RpcAclContext } from './rpc-policies';
import { defaultReadUsageFromStore, type RemoteAclStore } from './store';
import {
  ACTIVE_RUN_STATUSES,
  type AclDecision,
  localDayKey,
  OWNER_PRINCIPAL_ID,
  type PrincipalAclPolicy,
  type PrincipalUsageReader,
} from './types';

/**
 * Authoritative Host-side ACL enforcer for Layer 2 (RPC Gateway) and Layer 3
 * (Event Bus topic authorization).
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
    const ruleOwner =
      typeof rule.ownerPrincipalId === 'string' && rule.ownerPrincipalId.trim()
        ? rule.ownerPrincipalId.trim()
        : OWNER_PRINCIPAL_ID;
    if (ruleOwner !== OWNER_PRINCIPAL_ID && ruleOwner !== policy.id) return false;
    const mode = rule.mode;
    const targetId = typeof rule.targetId === 'string' ? rule.targetId : '';
    if (!targetId) return false;
    if (mode === 'bot') {
      const botMode = getBotGrantMode(policy, targetId);
      if (!isBotReadable(botMode)) return false;
      if (typeof rule.sessionId === 'string' && rule.sessionId) {
        const session = params.store.get<
          Item & { botId?: string; projectId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
        >(STORE_TABLES.bot_sessions, rule.sessionId);
        if (session && !canAccessSession(policy, botMode, session, { store: params.store, botId: targetId })) {
          return false;
        }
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
    const isPersonalOwner =
      policy.flows.canManagePersonalSchedules === true && isScheduleOwnedByPrincipal(policy, rule);
    const hasDelegatedScheduleMgmt = policy.capabilities.entityManagement?.schedules === true;
    if (!policy.flows.canToggleSchedules && !isPersonalOwner && !hasDelegatedScheduleMgmt) return false;
    if (!isScheduleReadable(policy, rule)) return false;
    const targetId = typeof rule.targetId === 'string' ? rule.targetId : '';
    if (rule.mode === 'bot') {
      const botMode = getBotGrantMode(policy, targetId);
      if (!isBotWritable(botMode)) return false;
      if (typeof rule.sessionId === 'string' && rule.sessionId.trim()) {
        const session = params.store.get<
          Item & { botId?: string; projectId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
        >(STORE_TABLES.bot_sessions, rule.sessionId.trim());
        if (
          !session ||
          session.botId !== targetId ||
          !canWriteSession(policy, botMode, session, { store: params.store, botId: targetId })
        ) {
          return false;
        }
      }
      return true;
    }
    if (rule.mode === 'flow') return getFlowGrantMode(policy, targetId) === 'run';
    return false;
  }

  function readBotId(input: Data): string {
    return typeof input.botId === 'string' ? input.botId.trim() : typeof input.id === 'string' ? input.id.trim() : '';
  }

  function readFlowId(input: Data): string {
    return typeof input.flowId === 'string' ? input.flowId.trim() : typeof input.id === 'string' ? input.id.trim() : '';
  }

  function readGroupChatId(input: Data): string {
    return typeof input.groupChatId === 'string'
      ? input.groupChatId.trim()
      : typeof input.id === 'string'
        ? input.id.trim()
        : '';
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
      Item & { botId?: string; projectId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
    >('bot_sessions', sessionId);
    if (!session || session.botId !== botId) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
    const ok = requireWrite
      ? canWriteSession(policy, botMode, session, { store: params.store, botId })
      : canAccessSession(policy, botMode, session, { store: params.store, botId });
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
        const session = params.store.get<
          Item & { botId?: string; projectId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
        >('bot_sessions', meta.sessionId);
        if (!session || !canAccessSession(policy, botMode, session, { store: params.store, botId })) {
          return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
        }
      } else if (resolveAttachmentUploaderPrincipalId(meta) !== policy.id) {
        return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
      }
    }
    return { allowed: true };
  }

  function checkGroupAttachmentsOwnership(
    policy: PrincipalAclPolicy,
    groupChatId: string,
    groupSessionId: string | undefined,
    authorizedWritableMemberBotIds: readonly string[],
    rawIds: unknown,
  ): AclDecision {
    if (!Array.isArray(rawIds) || rawIds.length === 0) return { allowed: true };
    const groupMode = getGroupGrantMode(policy, groupChatId);
    const memberSet = new Set(authorizedWritableMemberBotIds);
    for (const rawId of rawIds) {
      if (typeof rawId !== 'string' || !rawId.trim()) continue;
      const meta = params.store.get<AttachmentMeta>(STORE_TABLES.attachments, rawId.trim());
      if (!meta) return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
      const uploader = resolveAttachmentUploaderPrincipalId(meta);

      // Format 1: explicitly scoped to a group chat (supports both groupChatId and owner.kind === 'group').
      const metaOwner = meta.owner as { kind?: string; id?: string } | undefined;
      if (meta.groupChatId || metaOwner?.kind === 'group') {
        const metaGroupId = meta.groupChatId || metaOwner?.id;
        if (metaGroupId !== groupChatId) return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
        if (meta.sessionId) {
          if (groupSessionId && meta.sessionId !== groupSessionId) {
            return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
          }
          const gSess = params.store.get<
            Item & {
              groupChatId?: string;
              projectId?: string;
              ownerPrincipalId?: string;
              visibility?: 'private' | 'shared';
            }
          >(STORE_TABLES.group_sessions, meta.sessionId);
          if (
            !gSess ||
            gSess.groupChatId !== groupChatId ||
            !canAccessGroupSession(policy, groupMode, gSess, { store: params.store, groupChatId })
          ) {
            return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
          }
        } else if (uploader !== policy.id) {
          return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
        }
        continue;
      }

      // Format 2: transitional unbound member-BOT upload (never allow smuggling 1:1 session-bound attachments).
      if (meta.sessionId) {
        return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
      }
      const targetBotId = meta.owner?.kind === 'bot' && meta.owner.id ? meta.owner.id : meta.botId;
      if (!targetBotId || !memberSet.has(targetBotId)) {
        return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
      }
      if (uploader !== policy.id) {
        return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
      }
    }
    return { allowed: true };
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
      Item & { groupChatId?: string; projectId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
    >('group_sessions', groupSessionId);
    if (!session || session.groupChatId !== groupChatId) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
    const ok = requireWrite
      ? canWriteGroupSession(policy, groupMode, session, { store: params.store, groupChatId })
      : canAccessGroupSession(policy, groupMode, session, { store: params.store, groupChatId });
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
    const projectMatch = /^project:([^:]+):fs$/.exec(topic);
    if (projectMatch) {
      return isProjectReadable(getProjectGrantMode(policy, projectMatch[1]!));
    }
    const runMatch = /^run:(.+)$/.exec(topic);
    if (runMatch) {
      const run = params.store.get<Run>('runs', runMatch[1]!);
      if (!run) return false;
      return resolveRunAccess(params.store, policy, run).readable;
    }
    return false;
  }

  const rpcAclContext: RpcAclContext = {
    store: params.store,
    checkQuota,
    isScheduleReadable,
    isScheduleWritable,
    readBotId,
    readFlowId,
    readGroupChatId,
    checkSessionAccess,
    checkAttachmentsOwnership,
    checkGroupAttachmentsOwnership,
    checkGroupChatReadable,
    checkGroupSessionAccess,
  };

  function authorizeRpc(policy: PrincipalAclPolicy, action: string, input: Data): AclDecision {
    return evaluateRpcAclPolicy(rpcAclContext, policy, action, input);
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

    // Defense-in-depth: memory tool attention cards carry BOT memory plaintext and must
    // fail closed for any principal lacking memory access on the target BOT/run.
    if (isMemoryAttentionRecord(record) && !canPolicyAccessRunMemory(policy, run)) {
      return undefined;
    }

    const requesterId = resolveRunPrincipalId(run);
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

  const resultFilterContext = {
    store: params.store,
    readBotId,
    readGroupChatId,
    isScheduleReadable,
    decorateAttentionForPolicy,
  };

  function filterRpcResult(policy: PrincipalAclPolicy, action: string, input: Data, value: unknown): unknown {
    return applyRpcResultFilter(resultFilterContext, policy, action, input, value);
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
