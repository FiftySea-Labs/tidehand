import type { Data, Item, Run } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import {
  canAccessGroupSession,
  canAccessSession,
  filterAuthorizedGroupMembers,
  getBotGrantMode,
  getFlowGrantMode,
  getGroupGrantMode,
  isBotReadable,
  isBotWritable,
  isGroupWritable,
  resolveAttachmentUploaderPrincipalId,
  resolveRunAccess,
} from './grants';
import type { RpcAclEvaluator } from './rpc-policies';
import { OWNER_PRINCIPAL_ID } from './types';

function readGroupSessionId(input: Data): string {
  return typeof input.groupSessionId === 'string'
    ? input.groupSessionId.trim()
    : typeof input.sessionId === 'string'
      ? input.sessionId.trim()
      : '';
}

function readRunId(input: Data): string {
  return typeof input.runId === 'string' ? input.runId.trim() : typeof input.id === 'string' ? input.id.trim() : '';
}

export const evalTransferInitPolicy: RpcAclEvaluator = (ctx, policy, input) => {
  if (input.direction === 'download') {
    if (!policy.capabilities.artifactDownload) {
      return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'artifactDownload' } };
    }
    if (input.kind === 'attachment') {
      const attachmentId = typeof input.attachmentId === 'string' ? input.attachmentId.trim() : '';
      const meta = attachmentId
        ? ctx.store.get<
            Item & {
              botId?: string;
              groupChatId?: string;
              sessionId?: string;
              runId?: string;
              owner?: { kind?: string; id?: string };
              uploadedByPrincipalId?: string;
            }
          >(STORE_TABLES.attachments, attachmentId)
        : undefined;
      if (!meta) return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
      if (meta.runId) {
        const run = ctx.store.get<Run>(STORE_TABLES.runs, meta.runId);
        if (!run || !resolveRunAccess(ctx.store, policy, run).readable) {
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
      if (meta.groupChatId || meta.owner?.kind === 'group') {
        const groupChatId = meta.groupChatId || meta.owner?.id || '';
        const groupReadable = ctx.checkGroupChatReadable(policy, groupChatId);
        if (!groupReadable.allowed) return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
        if (meta.sessionId) {
          const groupMode = getGroupGrantMode(policy, groupChatId);
          const gSess = ctx.store.get<
            Item & { groupChatId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
          >(STORE_TABLES.group_sessions, meta.sessionId);
          if (!gSess || gSess.groupChatId !== groupChatId || !canAccessGroupSession(policy, groupMode, gSess)) {
            return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
          }
          return { allowed: true };
        }
        if (resolveAttachmentUploaderPrincipalId(meta) !== policy.id) {
          return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
        }
        return { allowed: true };
      }
      const botId = meta.owner?.kind === 'bot' && meta.owner.id ? meta.owner.id : (meta.botId ?? '');
      const botMode = getBotGrantMode(policy, botId);
      if (!botId || !isBotReadable(botMode)) return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
      if (meta.sessionId) {
        const session = ctx.store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
          STORE_TABLES.bot_sessions,
          meta.sessionId,
        );
        if (!session || !canAccessSession(policy, botMode, session)) {
          return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
        }
        return { allowed: true };
      }
      if (resolveAttachmentUploaderPrincipalId(meta) !== policy.id) {
        return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
      }
      return { allowed: true };
    }
    const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
    const run = runId ? ctx.store.get<Run>(STORE_TABLES.runs, runId) : undefined;
    if (!run || !resolveRunAccess(ctx.store, policy, run).readable) {
      return { allowed: false, code: 'RUN_NOT_FOUND' };
    }
    return { allowed: true };
  }
  if (!policy.capabilities.attachmentUpload) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'attachmentUpload' } };
  }
  if (typeof input.transferId === 'string' && input.transferId.trim()) return { allowed: true };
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
  if (owner?.kind === 'group' && typeof owner.id === 'string') {
    const groupChatId = owner.id.trim();
    const base = ctx.checkGroupChatReadable(policy, groupChatId);
    if (!base.allowed) return base;
    if (!isGroupWritable(getGroupGrantMode(policy, groupChatId))) return { allowed: false, code: 'ACL_FORBIDDEN' };
    const groupChat = ctx.store.get<Item & { memberBotIds?: string[] }>(STORE_TABLES.group_chats, groupChatId);
    if (!groupChat || filterAuthorizedGroupMembers(policy, groupChat.memberBotIds ?? [], true).length === 0) {
      return { allowed: false, code: 'ACL_FORBIDDEN' };
    }
    return { allowed: true };
  }
  return { allowed: false, code: 'INVALID_INPUT' };
};

export const evalConversationCreatePolicy: RpcAclEvaluator = (ctx, policy, input) => {
  const botId = ctx.readBotId(input);
  const mode = getBotGrantMode(policy, botId);
  if (!botId || !isBotReadable(mode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
  if (!isBotWritable(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
  if (input.visibility === 'shared' && mode !== 'chat_shared') {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'SHARED_SESSION_NOT_ALLOWED' } };
  }
  return { allowed: true };
};

export const evalConversationDeletePolicy: RpcAclEvaluator = (ctx, policy, input) => {
  const botId = ctx.readBotId(input);
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
  const check = ctx.checkSessionAccess(policy, botId, sessionId, true);
  if (!check.allowed) return check;
  const session = ctx.store.get<Item & { ownerPrincipalId?: string }>(STORE_TABLES.bot_sessions, sessionId);
  const sessionOwner =
    typeof session?.ownerPrincipalId === 'string' && session.ownerPrincipalId.trim()
      ? session.ownerPrincipalId.trim()
      : OWNER_PRINCIPAL_ID;
  if (sessionOwner !== policy.id) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'SESSION_OWNER_REQUIRED' } };
  }
  return { allowed: true };
};

export const evalSwitchOfferRespondPolicy: RpcAclEvaluator = (ctx, policy, input) => {
  if (Object.hasOwn(input, 'modelOverride') && input.modelOverride !== undefined) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'canSelectBotModel' } };
  }
  const runId = readRunId(input);
  const run = runId ? ctx.store.get<Run>(STORE_TABLES.runs, runId) : undefined;
  if (!run) return { allowed: false, code: 'RUN_NOT_FOUND' };
  const access = resolveRunAccess(ctx.store, policy, run);
  if (!access.readable) return { allowed: false, code: 'RUN_NOT_FOUND' };
  if (!access.writable) return { allowed: false, code: 'ACL_FORBIDDEN' };
  if (input.accept === true) {
    if (!policy.capabilities.canSelectBotModel) {
      return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'canSelectBotModel' } };
    }
    return ctx.checkQuota(policy);
  }
  return { allowed: true };
};

export const evalGroupSessionCreatePolicy: RpcAclEvaluator = (ctx, policy, input) => {
  const groupChatId = ctx.readGroupChatId(input);
  const base = ctx.checkGroupChatReadable(policy, groupChatId);
  if (!base.allowed) return base;
  const groupMode = getGroupGrantMode(policy, groupChatId);
  if (!isGroupWritable(groupMode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
  if (input.visibility === 'shared' && groupMode !== 'chat_shared') {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'SHARED_SESSION_NOT_ALLOWED' } };
  }
  return { allowed: true };
};

export const evalGroupSessionDeletePolicy: RpcAclEvaluator = (ctx, policy, input) => {
  const groupChatId = ctx.readGroupChatId(input);
  const groupSessionId = readGroupSessionId(input);
  if (!groupChatId || !groupSessionId) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
  const check = ctx.checkGroupSessionAccess(policy, groupChatId, groupSessionId, true);
  if (!check.allowed) return check;
  const session = ctx.store.get<Item & { ownerPrincipalId?: string }>(STORE_TABLES.group_sessions, groupSessionId);
  const sessionOwner =
    typeof session?.ownerPrincipalId === 'string' && session.ownerPrincipalId.trim()
      ? session.ownerPrincipalId.trim()
      : OWNER_PRINCIPAL_ID;
  if (sessionOwner !== policy.id) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'SESSION_OWNER_REQUIRED' } };
  }
  return { allowed: true };
};

export const evalGroupSendPolicy: RpcAclEvaluator = (ctx, policy, input) => {
  const groupChatId = ctx.readGroupChatId(input);
  const base = ctx.checkGroupChatReadable(policy, groupChatId);
  if (!base.allowed) return base;
  const groupMode = getGroupGrantMode(policy, groupChatId);
  if (!isGroupWritable(groupMode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
  const groupChat = ctx.store.get<Item & { memberBotIds?: string[] }>(STORE_TABLES.group_chats, groupChatId);
  const writableMembers = groupChat ? filterAuthorizedGroupMembers(policy, groupChat.memberBotIds ?? [], true) : [];
  if (writableMembers.length === 0) return { allowed: false, code: 'ACL_FORBIDDEN' };
  const groupSessionId = readGroupSessionId(input);
  if (groupSessionId) {
    const sessCheck = ctx.checkGroupSessionAccess(policy, groupChatId, groupSessionId, true);
    if (!sessCheck.allowed) return sessCheck;
  } else if (input.visibility === 'shared' && groupMode !== 'chat_shared') {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'SHARED_SESSION_NOT_ALLOWED' } };
  }
  const attachCheck = ctx.checkGroupAttachmentsOwnership(
    policy,
    groupChatId,
    groupSessionId || undefined,
    writableMembers,
    input.attachmentIds,
  );
  if (!attachCheck.allowed) return attachCheck;
  return ctx.checkQuota(policy);
};

export const evalSteerActivePolicy: RpcAclEvaluator = (ctx, policy, input) => {
  const botId = ctx.readBotId(input);
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
  if (!botId || !sessionId) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
  const session = ctx.store.get<
    Item & { botId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
  >(STORE_TABLES.bot_sessions, sessionId);
  if (!session || session.botId !== botId) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
  const sessionAccess = ctx.checkSessionAccess(policy, botId, sessionId, true);
  if (!sessionAccess.allowed) return sessionAccess;
  const attachCheck = ctx.checkAttachmentsOwnership(policy, botId, input.attachmentIds);
  if (!attachCheck.allowed) return attachCheck;
  return ctx.checkQuota(policy);
};
