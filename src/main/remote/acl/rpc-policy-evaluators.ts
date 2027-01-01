import type { Data, Item, Run } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { queryAllSessionMessages } from '../../storage/indexed-queries';
import { isPathInExcludedSubdir, isPathInImmutableDir, readProjectImmutableDirsSync } from '../../policy/project-scope';
import {
  canAccessGroupSession,
  canAccessSession,
  filterAuthorizedGroupMembers,
  getBotGrantMode,
  getFlowGrantMode,
  getGroupGrantMode,
  getProjectConversationMode,
  getProjectExcludedSubdirs,
  getProjectGrantMode,
  isBotReadable,
  isBotWritable,
  isGroupWritable,
  isOwnerPolicy,
  isProjectCollaborator,
  isProjectReadable,
  resolveAttachmentUploaderPrincipalId,
  resolveRunAccess,
  resolveRunPrincipalId,
} from './grants';
import { resolveChangeSetTargetPath, resolveTurnChangeSetProject } from './project-result-filters';
import type { RpcAclEvaluator, RpcAclRule } from './rpc-policies';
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

function evalDownloadResourceAccess(
  ctx: Parameters<RpcAclEvaluator>[0],
  policy: Parameters<RpcAclEvaluator>[1],
  input: Data,
  defaultKind?: 'attachment' | 'artifact',
): ReturnType<RpcAclEvaluator> {
  if (!policy.capabilities.artifactDownload) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'artifactDownload' } };
  }
  const kind = input.kind ?? defaultKind;
  if (kind !== 'attachment' && kind !== 'artifact') {
    return { allowed: false, code: 'INVALID_INPUT', details: { field: 'kind' } };
  }
  if (kind === 'attachment') {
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
          !canAccessGroupSession(policy, groupMode, gSess, { store: ctx.store, groupChatId })
        ) {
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
      const session = ctx.store.get<
        Item & { botId?: string; projectId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
      >(STORE_TABLES.bot_sessions, meta.sessionId);
      if (!session || !canAccessSession(policy, botMode, session, { store: ctx.store, botId })) {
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

export const evalAttachmentPreviewPolicy: RpcAclEvaluator = (ctx, policy, input) => {
  const kind = typeof input.kind === 'string' ? input.kind.trim() : '';
  if (kind !== 'attachment' && kind !== 'artifact') {
    return { allowed: false, code: 'INVALID_INPUT', details: { field: 'kind' } };
  }
  return evalDownloadResourceAccess(ctx, policy, { ...input, kind });
};

export const evalTransferInitPolicy: RpcAclEvaluator = (ctx, policy, input) => {
  if (input.direction === 'download') {
    return evalDownloadResourceAccess(ctx, policy, input);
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
  if (owner?.kind === 'project' && typeof owner.id === 'string') {
    const projectId = owner.id.trim();
    const mode = projectId ? getProjectGrantMode(policy, projectId) : 'none';
    if (!projectId || !isProjectReadable(mode)) return { allowed: false, code: 'PROJECT_NOT_FOUND' };
    if (!isProjectCollaborator(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
    return { allowed: true };
  }
  return { allowed: false, code: 'INVALID_INPUT' };
};

export const evalProjectCommitUploadPolicy: RpcAclEvaluator = (ctx, policy, input) => {
  if (!policy.capabilities.attachmentUpload) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'attachmentUpload' } };
  }
  const projectId =
    typeof input.projectId === 'string' ? input.projectId.trim() : typeof input.id === 'string' ? input.id.trim() : '';
  const mode = projectId ? getProjectGrantMode(policy, projectId) : 'none';
  if (!projectId || !isProjectReadable(mode)) return { allowed: false, code: 'PROJECT_NOT_FOUND' };
  if (!isProjectCollaborator(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
  if (input.autoTriggerLeadBot === true) {
    return ctx.checkQuota(policy);
  }
  return { allowed: true };
};

export const evalProjectQuotaCollaboratePolicy: RpcAclEvaluator = (ctx, policy, input) => {
  const projectId =
    typeof input.projectId === 'string' ? input.projectId.trim() : typeof input.id === 'string' ? input.id.trim() : '';
  const mode = projectId ? getProjectGrantMode(policy, projectId) : 'none';
  if (!projectId || !isProjectReadable(mode)) return { allowed: false, code: 'PROJECT_NOT_FOUND' };
  if (!isProjectCollaborator(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
  return ctx.checkQuota(policy);
};

export const evalProjectCompileExportPolicy: RpcAclEvaluator = (_ctx, policy, input) => {
  const projectId =
    typeof input.projectId === 'string' ? input.projectId.trim() : typeof input.id === 'string' ? input.id.trim() : '';
  const mode = projectId ? getProjectGrantMode(policy, projectId) : 'none';
  if (!projectId || !isProjectReadable(mode)) return { allowed: false, code: 'PROJECT_NOT_FOUND' };
  const writesProjectFile = typeof input.outputRelPath === 'string' && input.outputRelPath.trim().length > 0;
  if (writesProjectFile && !isProjectCollaborator(mode)) {
    return { allowed: false, code: 'ACL_FORBIDDEN' };
  }
  return { allowed: true };
};

interface StoredProjectBindingRow extends Item {
  archived?: boolean;
  leadBotId?: string;
  memberBotIds?: string[];
  groupChatIds?: string[];
}

export function validateExplicitProjectBinding(
  ctx: Parameters<RpcAclEvaluator>[0],
  policy: Parameters<RpcAclEvaluator>[1],
  projectId: string,
  kind: 'bot' | 'group',
  entityId: string,
): { allowed: true } | { allowed: false; code: string } {
  const project = ctx.store.get<StoredProjectBindingRow>(STORE_TABLES.projects, projectId);
  if (!project || project.archived || !isProjectReadable(getProjectGrantMode(policy, projectId))) {
    return { allowed: false, code: 'PROJECT_NOT_FOUND' };
  }
  const bound =
    kind === 'bot'
      ? project.leadBotId === entityId ||
        (Array.isArray(project.memberBotIds) && project.memberBotIds.includes(entityId))
      : Array.isArray(project.groupChatIds) && project.groupChatIds.includes(entityId);
  if (!bound) {
    return { allowed: false, code: 'ACL_FORBIDDEN' };
  }
  return { allowed: true };
}

export const evalConversationCreatePolicy: RpcAclEvaluator = (ctx, policy, input) => {
  const botId = ctx.readBotId(input);
  const mode = getBotGrantMode(policy, botId);
  if (!botId || !isBotReadable(mode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
  if (!isBotWritable(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
  const explicitProjectId = typeof input.projectId === 'string' && input.projectId.trim() ? input.projectId.trim() : '';
  if (explicitProjectId) {
    const binding = validateExplicitProjectBinding(ctx, policy, explicitProjectId, 'bot', botId);
    if (!binding.allowed) return binding;
  }
  if (input.visibility === 'shared') {
    if (explicitProjectId) {
      if (getProjectConversationMode(policy, explicitProjectId) !== 'shared') {
        return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'SHARED_SESSION_NOT_ALLOWED' } };
      }
    } else if (mode !== 'chat_shared') {
      return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'SHARED_SESSION_NOT_ALLOWED' } };
    }
  }
  if (
    Object.hasOwn(input, 'modelOverride') &&
    input.modelOverride !== undefined &&
    input.modelOverride !== null &&
    !policy.capabilities.canSelectBotModel
  ) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'canSelectBotModel' } };
  }
  return { allowed: true };
};

export const evalConversationSendPolicy: RpcAclEvaluator = (ctx, policy, input) => {
  const botId = ctx.readBotId(input);
  const mode = getBotGrantMode(policy, botId);
  if (!botId || !isBotReadable(mode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
  if (!isBotWritable(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
  if (
    ((Object.hasOwn(input, 'modelOverride') && input.modelOverride !== undefined) ||
      (Object.hasOwn(input, 'sessionModelOverride') &&
        input.sessionModelOverride !== undefined &&
        input.sessionModelOverride !== null)) &&
    !policy.capabilities.canSelectBotModel
  ) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'canSelectBotModel' } };
  }
  if (typeof input.sessionId === 'string' && input.sessionId.trim()) {
    const check = ctx.checkSessionAccess(policy, botId, input.sessionId.trim(), true);
    if (!check.allowed) return check;
  } else {
    const explicitProjectId =
      typeof input.projectId === 'string' && input.projectId.trim() ? input.projectId.trim() : '';
    if (explicitProjectId) {
      const binding = validateExplicitProjectBinding(ctx, policy, explicitProjectId, 'bot', botId);
      if (!binding.allowed) return binding;
    }
    if (input.visibility === 'shared') {
      if (explicitProjectId) {
        if (getProjectConversationMode(policy, explicitProjectId) !== 'shared') {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'SHARED_SESSION_NOT_ALLOWED' } };
        }
      } else if (mode !== 'chat_shared') {
        return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'SHARED_SESSION_NOT_ALLOWED' } };
      }
    }
  }
  const attachCheck = ctx.checkAttachmentsOwnership(policy, botId, input.attachmentIds);
  if (!attachCheck.allowed) return attachCheck;
  return ctx.checkQuota(policy);
};

export function createSessionModelOverrideEvaluator(baseSessionWrite: RpcAclEvaluator): RpcAclEvaluator {
  return (ctx, policy, input, action) => {
    const base = baseSessionWrite(ctx, policy, input, action);
    if (!base.allowed) return base;
    if (!policy.capabilities.canSelectBotModel) {
      return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'canSelectBotModel' } };
    }
    return { allowed: true };
  };
}

function resolveSessionOwnerPrincipalId(session: { ownerPrincipalId?: string } | undefined): string {
  return typeof session?.ownerPrincipalId === 'string' && session.ownerPrincipalId.trim()
    ? session.ownerPrincipalId.trim()
    : OWNER_PRINCIPAL_ID;
}

function resolveMessagePrincipalId(
  store: { get<T extends Item>(table: string, id: string): T | undefined },
  session: { ownerPrincipalId?: string } | undefined,
  message: { role?: string; runId?: string; userMessageId?: string },
): string {
  if (message.role === 'system') return OWNER_PRINCIPAL_ID;
  if (typeof message.runId === 'string' && message.runId.trim()) {
    const run = store.get<Run>(STORE_TABLES.runs, message.runId.trim());
    return run ? resolveRunPrincipalId(run) : OWNER_PRINCIPAL_ID;
  }
  if (typeof message.userMessageId === 'string' && message.userMessageId.trim()) {
    const userMsg = store.get<Item & { role?: string; runId?: string }>(
      STORE_TABLES.messages,
      message.userMessageId.trim(),
    );
    if (!userMsg || userMsg.role === 'system') return OWNER_PRINCIPAL_ID;
    if (typeof userMsg.runId === 'string' && userMsg.runId.trim()) {
      const run = store.get<Run>(STORE_TABLES.runs, userMsg.runId.trim());
      return run ? resolveRunPrincipalId(run) : OWNER_PRINCIPAL_ID;
    }
  }
  return resolveSessionOwnerPrincipalId(session);
}

export function createSessionOwnerWriteEvaluator(options?: {
  allowIdAlias?: boolean;
  checkQuota?: boolean;
  requireWorkspaceApplyUndo?: boolean;
}): RpcAclEvaluator {
  return (ctx, policy, input) => {
    if (options?.requireWorkspaceApplyUndo && !policy.capabilities.workspaceApplyUndo) {
      return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'workspaceApplyUndo' } };
    }
    const botId = ctx.readBotId(input);
    const sessionId =
      typeof input.sessionId === 'string'
        ? input.sessionId.trim()
        : options?.allowIdAlias && typeof input.id === 'string'
          ? input.id.trim()
          : '';
    const check = ctx.checkSessionAccess(policy, botId, sessionId, true);
    if (!check.allowed) return check;
    const session = ctx.store.get<Item & { ownerPrincipalId?: string }>(STORE_TABLES.bot_sessions, sessionId);
    if (resolveSessionOwnerPrincipalId(session) !== policy.id) {
      return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'SESSION_OWNER_REQUIRED' } };
    }
    return options?.checkQuota ? ctx.checkQuota(policy) : { allowed: true };
  };
}

export const evalConversationDeletePolicy: RpcAclEvaluator = createSessionOwnerWriteEvaluator();

export const evalConversationDeleteMessagePolicy: RpcAclEvaluator = (ctx, policy, input) => {
  const botId = ctx.readBotId(input);
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
  const messageId = typeof input.messageId === 'string' ? input.messageId.trim() : '';
  const check = ctx.checkSessionAccess(policy, botId, sessionId, true);
  if (!check.allowed) return check;
  const session = ctx.store.get<Item & { ownerPrincipalId?: string }>(STORE_TABLES.bot_sessions, sessionId);
  const target = messageId
    ? ctx.store.get<
        Item & { botId?: string; sessionId?: string; role?: string; runId?: string; userMessageId?: string }
      >(STORE_TABLES.messages, messageId)
    : undefined;
  if (!target || target.botId !== botId || target.sessionId !== sessionId) {
    return { allowed: false, code: 'MESSAGE_NOT_FOUND' };
  }
  if (resolveMessagePrincipalId(ctx.store, session, target) !== policy.id) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'CROSS_PRINCIPAL_MESSAGE' } };
  }
  return { allowed: true };
};

export const evalConversationEditAndResendPolicy: RpcAclEvaluator = (ctx, policy, input) => {
  const botId = ctx.readBotId(input);
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
  const messageId = typeof input.messageId === 'string' ? input.messageId.trim() : '';
  const check = ctx.checkSessionAccess(policy, botId, sessionId, true);
  if (!check.allowed) return check;
  const session = ctx.store.get<Item & { ownerPrincipalId?: string }>(STORE_TABLES.bot_sessions, sessionId);
  const target = messageId
    ? ctx.store.get<
        Item & {
          botId?: string;
          sessionId?: string;
          seq?: number;
          role?: string;
          runId?: string;
          userMessageId?: string;
        }
      >(STORE_TABLES.messages, messageId)
    : undefined;
  if (!target || target.botId !== botId || target.sessionId !== sessionId) {
    return { allowed: false, code: 'MESSAGE_NOT_FOUND' };
  }
  if (resolveMessagePrincipalId(ctx.store, session, target) !== policy.id) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'CROSS_PRINCIPAL_MESSAGE' } };
  }
  const targetSeq = typeof target.seq === 'number' ? target.seq : -1;
  const subsequent = queryAllSessionMessages<
    Item & { botId: string; sessionId: string; seq: number; role?: string; runId?: string; userMessageId?: string }
  >(ctx.store, botId, sessionId).filter((m) => typeof m.seq === 'number' && m.seq > targetSeq);
  for (const msg of subsequent) {
    if (resolveMessagePrincipalId(ctx.store, session, msg) !== policy.id) {
      return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'CROSS_PRINCIPAL_MESSAGE' } };
    }
  }
  const attachCheck = ctx.checkAttachmentsOwnership(policy, botId, input.attachmentIds);
  if (!attachCheck.allowed) return attachCheck;
  return ctx.checkQuota(policy);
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
  if (resolveRunPrincipalId(run) !== policy.id) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'CROSS_PRINCIPAL_RUN' } };
  }
  if (input.accept === true) {
    if (!policy.capabilities.canSelectBotModel) {
      return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'canSelectBotModel' } };
    }
    if (run.request.trigger === 'schedule' || run.request.trigger === 'schedule_trial') {
      const scheduleId = typeof run.request.origin?.scheduleId === 'string' ? run.request.origin.scheduleId.trim() : '';
      const rule = scheduleId ? ctx.store.get<Item & Data>(STORE_TABLES.schedules, scheduleId) : undefined;
      if (!rule || rule.deleted || !ctx.isScheduleReadable(policy, rule)) {
        return { allowed: false, code: 'SCHEDULE_NOT_FOUND' };
      }
      if (!ctx.isScheduleWritable(policy, rule)) {
        return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'canToggleSchedules' } };
      }
    }
    return ctx.checkQuota(policy);
  }
  return { allowed: true };
};

export const evalTurnChangesReadPolicy: RpcAclEvaluator = (ctx, policy, input, action) => {
  if (!policy.capabilities.workspaceBrowseAndDiff) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'workspaceBrowseAndDiff' } };
  }
  const botId = typeof input.botId === 'string' ? input.botId.trim() : '';
  const flowId = typeof input.flowId === 'string' ? input.flowId.trim() : '';
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
  const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
  const changeSetId =
    typeof input.changeSetId === 'string'
      ? input.changeSetId.trim()
      : typeof input.id === 'string'
        ? input.id.trim()
        : '';

  if (botId && flowId) {
    return { allowed: false, code: 'ACL_FORBIDDEN' };
  }
  if (!botId && !flowId && !runId && !changeSetId) {
    return { allowed: false, code: 'ACL_FORBIDDEN' };
  }

  if (flowId) {
    if (getFlowGrantMode(policy, flowId) === 'none') {
      return { allowed: false, code: 'FLOW_NOT_FOUND' };
    }
  }

  if (botId) {
    if (!isBotReadable(getBotGrantMode(policy, botId))) {
      return { allowed: false, code: 'BOT_NOT_FOUND' };
    }
    if (sessionId) {
      const sessionCheck = ctx.checkSessionAccess(policy, botId, sessionId, false);
      if (!sessionCheck.allowed) return sessionCheck;
    } else if (!runId && !changeSetId) {
      return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
    }
  }

  if (runId) {
    const run = ctx.store.get<Run>(STORE_TABLES.runs, runId);
    if (!run || !resolveRunAccess(ctx.store, policy, run).readable) {
      return { allowed: false, code: 'RUN_NOT_FOUND' };
    }
    if (flowId && (run.request.executor.kind !== 'flow' || run.request.executor.id !== flowId)) {
      return { allowed: false, code: 'RUN_NOT_FOUND' };
    }
    if (botId && (run.request.executor.kind !== 'bot' || run.request.executor.id !== botId)) {
      return { allowed: false, code: 'RUN_NOT_FOUND' };
    }
    if (sessionId && run.request.target.sessionId !== sessionId) {
      return { allowed: false, code: 'RUN_NOT_FOUND' };
    }
  }

  if (action === 'turnChanges.get' || changeSetId) {
    if (!changeSetId) return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };
    const cs = ctx.store.get<Item & { botId?: string; sessionId?: string; runId?: string }>(
      STORE_TABLES.turn_change_sets,
      changeSetId,
    );
    if (!cs) return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };
    if (typeof cs.botId === 'string' && cs.botId.startsWith('flow:')) {
      const csFlowId = cs.botId.slice('flow:'.length);
      if (!csFlowId || getFlowGrantMode(policy, csFlowId) === 'none') {
        return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };
      }
      if (flowId && flowId !== csFlowId) return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };
      if (botId) return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };
      if (cs.runId) {
        const run = ctx.store.get<Run>(STORE_TABLES.runs, cs.runId);
        if (run && !resolveRunAccess(ctx.store, policy, run).readable) {
          return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };
        }
      }
      return { allowed: true };
    }
    if (flowId) return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };
    if (cs.botId && cs.sessionId) {
      if ((botId && botId !== cs.botId) || (sessionId && sessionId !== cs.sessionId)) {
        return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };
      }
      const sessCheck = ctx.checkSessionAccess(policy, cs.botId, cs.sessionId, false);
      if (!sessCheck.allowed) return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };
      return { allowed: true };
    }
    if (cs.runId) {
      const run = ctx.store.get<Run>(STORE_TABLES.runs, cs.runId);
      if (run && resolveRunAccess(ctx.store, policy, run).readable) return { allowed: true };
    }
    return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };
  }

  return { allowed: true };
};

type StoredTurnChangeSetRow = Item & {
  botId?: string;
  sessionId?: string;
  runId?: string;
  projectId?: string;
  cwd?: string;
  files?: Array<{ path?: string; relPath?: string }>;
};

function checkTurnChangeSetProjectGuards(
  ctx: Parameters<RpcAclEvaluator>[0],
  policy: Parameters<RpcAclEvaluator>[1],
  cs: StoredTurnChangeSetRow,
): ReturnType<RpcAclEvaluator> {
  if (isOwnerPolicy(policy)) return { allowed: true };
  const project = resolveTurnChangeSetProject(ctx.store, cs);
  if (!project?.rootPath) return { allowed: true };
  const files = Array.isArray(cs.files) ? cs.files : [];
  if (files.length === 0) return { allowed: true };

  const excludedSubdirs = getProjectExcludedSubdirs(policy, project.id);
  if (excludedSubdirs.length > 0) {
    for (const file of files) {
      const rel = typeof file?.path === 'string' ? file.path : typeof file?.relPath === 'string' ? file.relPath : '';
      if (!rel) continue;
      const target = resolveChangeSetTargetPath(project.rootPath, cs.cwd, rel);
      if (isPathInExcludedSubdir(project.rootPath, target, excludedSubdirs)) {
        return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };
      }
    }
  }

  const immutableDirs = readProjectImmutableDirsSync(project.rootPath);
  if (immutableDirs.length > 0) {
    for (const file of files) {
      const rel = typeof file?.path === 'string' ? file.path : typeof file?.relPath === 'string' ? file.relPath : '';
      if (!rel) continue;
      const target = resolveChangeSetTargetPath(project.rootPath, cs.cwd, rel);
      if (isPathInImmutableDir(project.rootPath, target, immutableDirs).blocked) {
        return { allowed: false, code: 'IMMUTABLE_SOURCE_DIR', details: { relPath: rel } };
      }
    }
  }

  return { allowed: true };
}

export const evalTurnChangesApplyPolicy: RpcAclEvaluator = (ctx, policy, input) => {
  if (!policy.capabilities.workspaceApplyUndo) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'workspaceApplyUndo' } };
  }
  const botId = typeof input.botId === 'string' ? input.botId.trim() : '';
  const flowId = typeof input.flowId === 'string' ? input.flowId.trim() : '';
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
  if (botId && flowId) {
    return { allowed: false, code: 'ACL_FORBIDDEN' };
  }
  const changeSetId =
    typeof input.changeSetId === 'string'
      ? input.changeSetId.trim()
      : typeof input.id === 'string'
        ? input.id.trim()
        : '';
  const cs = changeSetId
    ? ctx.store.get<StoredTurnChangeSetRow>(STORE_TABLES.turn_change_sets, changeSetId)
    : undefined;
  if (!cs) return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };

  if (typeof cs.botId === 'string' && cs.botId.startsWith('flow:')) {
    const csFlowId = cs.botId.slice('flow:'.length);
    const flowMode = csFlowId ? getFlowGrantMode(policy, csFlowId) : 'none';
    if (flowMode === 'none') return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };
    if (flowId && flowId !== csFlowId) return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };
    if (botId) return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };
    if (flowMode !== 'run') return { allowed: false, code: 'ACL_FORBIDDEN' };
    if (cs.runId) {
      const run = ctx.store.get<Run>(STORE_TABLES.runs, cs.runId);
      if (run && !resolveRunAccess(ctx.store, policy, run).writable) {
        return { allowed: false, code: 'ACL_FORBIDDEN' };
      }
    }
    return checkTurnChangeSetProjectGuards(ctx, policy, cs);
  }

  if (flowId) return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };
  if (cs.botId && cs.sessionId) {
    if ((botId && botId !== cs.botId) || (sessionId && sessionId !== cs.sessionId)) {
      return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };
    }
    const sessCheck = ctx.checkSessionAccess(policy, cs.botId, cs.sessionId, true);
    if (!sessCheck.allowed) return sessCheck;
    return checkTurnChangeSetProjectGuards(ctx, policy, cs);
  }
  if (cs.runId) {
    const run = ctx.store.get<Run>(STORE_TABLES.runs, cs.runId);
    if (run && resolveRunAccess(ctx.store, policy, run).writable) {
      return checkTurnChangeSetProjectGuards(ctx, policy, cs);
    }
  }
  return { allowed: false, code: 'ACL_FORBIDDEN' };
};

export const evalControlActionsListPolicy: RpcAclEvaluator = (ctx, policy, input) => {
  const botId = ctx.readBotId(input);
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
  const runId = typeof input.runId === 'string' ? input.runId.trim() : '';

  if (runId) {
    const run = ctx.store.get<Run>(STORE_TABLES.runs, runId);
    if (!run || !resolveRunAccess(ctx.store, policy, run).readable) {
      return { allowed: false, code: 'RUN_NOT_FOUND' };
    }
    if (botId && (run.request.executor.kind !== 'bot' || run.request.executor.id !== botId)) {
      return { allowed: false, code: 'RUN_NOT_FOUND' };
    }
    if (sessionId && run.request.target.sessionId !== sessionId) {
      return { allowed: false, code: 'RUN_NOT_FOUND' };
    }
  }

  if (botId) {
    if (!isBotReadable(getBotGrantMode(policy, botId))) {
      return { allowed: false, code: 'BOT_NOT_FOUND' };
    }
    if (sessionId) {
      const check = ctx.checkSessionAccess(policy, botId, sessionId, false);
      if (!check.allowed) return check;
    }
  }

  if (!runId && !(botId && sessionId)) {
    return { allowed: false, code: 'ACL_FORBIDDEN' };
  }
  return { allowed: true };
};

export const evalGroupSessionCreatePolicy: RpcAclEvaluator = (ctx, policy, input) => {
  const groupChatId = ctx.readGroupChatId(input);
  const base = ctx.checkGroupChatReadable(policy, groupChatId);
  if (!base.allowed) return base;
  const groupMode = getGroupGrantMode(policy, groupChatId);
  if (!isGroupWritable(groupMode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
  const explicitProjectId = typeof input.projectId === 'string' && input.projectId.trim() ? input.projectId.trim() : '';
  if (explicitProjectId) {
    const binding = validateExplicitProjectBinding(ctx, policy, explicitProjectId, 'group', groupChatId);
    if (!binding.allowed) return binding;
  }
  if (input.visibility === 'shared') {
    if (explicitProjectId) {
      if (getProjectConversationMode(policy, explicitProjectId) !== 'shared') {
        return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'SHARED_SESSION_NOT_ALLOWED' } };
      }
    } else if (groupMode !== 'chat_shared') {
      return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'SHARED_SESSION_NOT_ALLOWED' } };
    }
  }
  return { allowed: true };
};

export const evalGroupSessionOwnerWritePolicy: RpcAclEvaluator = (ctx, policy, input) => {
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

export const evalGroupSessionDeletePolicy: RpcAclEvaluator = evalGroupSessionOwnerWritePolicy;

export const evalGroupSessionQuotaWritePolicy: RpcAclEvaluator = (ctx, policy, input, action) => {
  const base = evalGroupSessionOwnerWritePolicy(ctx, policy, input, action);
  if (!base.allowed) return base;
  return ctx.checkQuota(policy);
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
  } else {
    const explicitProjectId =
      typeof input.projectId === 'string' && input.projectId.trim() ? input.projectId.trim() : '';
    if (explicitProjectId) {
      const binding = validateExplicitProjectBinding(ctx, policy, explicitProjectId, 'group', groupChatId);
      if (!binding.allowed) return binding;
    }
    if (input.visibility === 'shared') {
      if (explicitProjectId) {
        if (getProjectConversationMode(policy, explicitProjectId) !== 'shared') {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'SHARED_SESSION_NOT_ALLOWED' } };
        }
      } else if (groupMode !== 'chat_shared') {
        return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'SHARED_SESSION_NOT_ALLOWED' } };
      }
    }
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

export const evalConversationMarkUnreadPolicy: RpcAclEvaluator = (ctx, policy, input) => {
  const botId = ctx.readBotId(input);
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
  if (sessionId) {
    return ctx.checkSessionAccess(policy, botId, sessionId, false);
  }
  if (!botId || !isBotReadable(getBotGrantMode(policy, botId))) {
    return { allowed: false, code: 'BOT_NOT_FOUND' };
  }
  return { allowed: true };
};

export const evalGroupSessionMarkUnreadPolicy: RpcAclEvaluator = (ctx, policy, input) => {
  const groupChatId = ctx.readGroupChatId(input);
  const groupSessionId = readGroupSessionId(input);
  if (groupSessionId) {
    return ctx.checkGroupSessionAccess(policy, groupChatId, groupSessionId, false);
  }
  return ctx.checkGroupChatReadable(policy, groupChatId);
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

export const PROJECT_OWNER_ONLY_ACTIONS = [
  'projects.create',
  'projects.delete',
  'projects.inspectDirectory',
  'projects.config.exportBundle',
  'projects.config.importBundle',
  'projects.templates.apply',
  'projects.templates.exportPack',
  'projects.templates.importPack',
  'projects.templates.deletePack',
  'projects.hostDirs.list',
  'projects.hostDirs.create',
  'projects.sharing.list',
  'projects.sharing.update',
] as const;

export const PROJECT_READ_ACTIONS = [
  'projects.get',
  'projects.search',
  'projects.automations.status',
  'projects.memory.list',
  'projects.memory.get',
  'projects.memory.proposals.list',
  'projects.conversations.list',
  'projects.conversations.forFile',
  'projects.changes.list',
  'projects.changes.get',
  'projects.watchStart',
  'projects.watchStop',
  'projects.schedules.list',
  'projects.files.classify',
  'projects.files.listDir',
  'projects.files.resolve',
  'projects.files.read',
  'projects.files.pdfInfo',
  'projects.files.downloadInit',
  'projects.files.thumb',
  'projects.files.preview',
  'projects.files.renderHtml',
  'projects.files.backlinks',
  'projects.files.propertiesSummary',
  'projects.files.history.list',
  'projects.files.history.diff',
  'projects.files.wordCountSummary',
  'projects.files.listTimeline',
  'projects.files.pdfAnnotations.list',
  'projects.spreadsheet.readSheet',
  'projects.spreadsheet.readCell',
  'projects.reading.list',
  'projects.operations.status',
  'projects.operations.list',
  'projects.snippets.list',
  'projects.journal.neighbors',
  'projects.files.context',
  'projects.tasks.list',
] as const;

export const WORKSPACE_BOT_READ_ACTIONS = [
  'workspace.listFiles',
  'remote.workspaceReadFile',
  'remote.workspaceReadImage',
  'workspace.tree',
  'workspace.resolveFile',
  'workspace.previewFile',
  'workspace.listDir',
  'workspace.downloadInit',
] as const;

export const PROJECT_COLLABORATE_ACTIONS = [
  'projects.files.write',
  'projects.files.append',
  'projects.files.compileExport',
  'projects.files.patchFrontmatter',
  'projects.files.analyzeImage',
  'projects.files.ocrPdfPages',
  'projects.files.analyzeImagesBatch',
  'projects.files.transcribeAudio',
  'projects.files.createEntry',
  'projects.files.rename',
  'projects.files.move',
  'projects.files.trash',
  'projects.changes.undo',
  'projects.changes.reapply',
  'projects.changes.revertHunk',
  'projects.files.commitUpload',
  'projects.files.updateFrontmatter',
  'projects.files.saveAsset',
  'projects.files.aiInlineEdit',
  'projects.files.aiInlineEditCancel',
  'projects.files.history.restore',
  'projects.files.pdfAnnotations.upsert',
  'projects.files.pdfAnnotations.delete',
  'projects.spreadsheet.editCell',
  'projects.reading.update',
  'projects.operations.undo',
  'projects.snippets.save',
  'projects.snippets.update',
  'projects.snippets.delete',
  'projects.journal.openOrCreate',
  'projects.journal.rolloverTasks',
  'projects.files.linkMention',
  'projects.tasks.toggle',
] as const;

const PROJECT_CUSTOM_EVAL_ACTIONS = new Set<string>([
  'projects.files.commitUpload',
  'projects.files.analyzeImage',
  'projects.files.ocrPdfPages',
  'projects.files.analyzeImagesBatch',
  'projects.files.transcribeAudio',
  'projects.files.aiInlineEdit',
  'projects.files.compileExport',
]);

export const PROJECT_RPC_ACL_RULES: Readonly<Record<string, RpcAclRule>> = {
  ...Object.fromEntries(PROJECT_READ_ACTIONS.map((action) => [action, { kind: 'project_read' as const }])),
  ...Object.fromEntries(
    PROJECT_COLLABORATE_ACTIONS.filter((action) => !PROJECT_CUSTOM_EVAL_ACTIONS.has(action)).map((action) => [
      action,
      { kind: 'project_collaborate' as const },
    ]),
  ),
  'projects.files.commitUpload': { kind: 'custom', evaluate: evalProjectCommitUploadPolicy },
  'projects.files.analyzeImage': { kind: 'custom', evaluate: evalProjectQuotaCollaboratePolicy },
  'projects.files.ocrPdfPages': { kind: 'custom', evaluate: evalProjectQuotaCollaboratePolicy },
  'projects.files.analyzeImagesBatch': { kind: 'custom', evaluate: evalProjectQuotaCollaboratePolicy },
  'projects.files.transcribeAudio': { kind: 'custom', evaluate: evalProjectQuotaCollaboratePolicy },
  'projects.files.aiInlineEdit': { kind: 'custom', evaluate: evalProjectQuotaCollaboratePolicy },
  'projects.files.compileExport': { kind: 'custom', evaluate: evalProjectCompileExportPolicy },
};

export const evalConversationSetFocusedPolicy: RpcAclEvaluator = (ctx, policy, input) => {
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
  if (!sessionId) return { allowed: true };
  const session = ctx.store.get<Item & { botId?: string }>(STORE_TABLES.bot_sessions, sessionId);
  if (!session || typeof session.botId !== 'string') {
    return { allowed: false, code: 'ACL_DENIED', reason: 'Session not accessible' };
  }
  return ctx.checkSessionAccess(policy, session.botId, sessionId, false);
};

export const evalRunsQueueMergePolicy: RpcAclEvaluator = (ctx, policy, input) => {
  const botId = ctx.readBotId(input);
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
  if (!botId || !sessionId) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
  const session = ctx.store.get<
    Item & { botId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
  >(STORE_TABLES.bot_sessions, sessionId);
  if (!session || session.botId !== botId) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
  const sessionAccess = ctx.checkSessionAccess(policy, botId, sessionId, true);
  if (!sessionAccess.allowed) return sessionAccess;
  const rawIds = Array.isArray(input.runIds) ? input.runIds : [];
  if (rawIds.length < 2) return { allowed: false, code: 'INVALID_INPUT' };
  for (const rawId of rawIds) {
    if (typeof rawId !== 'string' || !rawId.trim()) return { allowed: false, code: 'INVALID_INPUT' };
    const queuedRun = ctx.store.get<Run>(STORE_TABLES.runs, rawId.trim());
    if (
      queuedRun?.request.executor.kind !== 'bot' ||
      queuedRun.request.executor.id !== botId ||
      queuedRun.request.target.sessionId !== sessionId
    ) {
      return { allowed: false, code: 'RUN_NOT_FOUND' };
    }
    const runAccess = resolveRunAccess(ctx.store, policy, queuedRun);
    if (!runAccess.readable) return { allowed: false, code: 'RUN_NOT_FOUND' };
    if (!runAccess.writable) return { allowed: false, code: 'ACL_FORBIDDEN' };
    if (resolveRunPrincipalId(queuedRun) !== policy.id) {
      return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'CROSS_PRINCIPAL_QUEUED_RUN' } };
    }
  }
  return { allowed: true };
};
