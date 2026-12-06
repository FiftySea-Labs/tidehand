import type { Data, Item, Run, Store } from '../../../shared/host';
import {
  canAccessBotMemory,
  canAccessSession,
  canApproveAttention,
  canWriteGroupSession,
  filterAuthorizedGroupMembers,
  getBotGrantMode,
  getFlowGrantMode,
  getGroupGrantMode,
  isBotReadable,
  isBotWritable,
  isGroupReadable,
  isGroupWritable,
  isOwnerPolicy,
  resolveRunAccess,
} from './grants';
import type { AclDecision, PrincipalAclPolicy } from './types';

export interface RpcAclContext {
  store: Store;
  checkQuota: (policy: PrincipalAclPolicy) => AclDecision;
  isScheduleReadable: (policy: PrincipalAclPolicy, rule: Data) => boolean;
  isScheduleWritable: (policy: PrincipalAclPolicy, rule: Data) => boolean;
  readBotId: (input: Data) => string;
  readFlowId: (input: Data) => string;
  readGroupChatId: (input: Data) => string;
  checkSessionAccess: (
    policy: PrincipalAclPolicy,
    botId: string,
    sessionId: string,
    requireWrite: boolean,
  ) => AclDecision;
  checkAttachmentsOwnership: (policy: PrincipalAclPolicy, botId: string, rawIds: unknown) => AclDecision;
  checkGroupChatReadable: (policy: PrincipalAclPolicy, groupChatId: string) => AclDecision;
  checkGroupSessionAccess: (
    policy: PrincipalAclPolicy,
    groupChatId: string,
    groupSessionId: string,
    requireWrite: boolean,
  ) => AclDecision;
}

export type RpcAclEvaluator = (
  ctx: RpcAclContext,
  policy: PrincipalAclPolicy,
  input: Data,
  action: string,
) => AclDecision;

type BooleanCapabilityKey =
  | 'workspaceBrowseAndDiff'
  | 'workspaceApplyUndo'
  | 'artifactDownload'
  | 'attachmentUpload'
  | 'canSelectBotModel'
  | 'allowHostMcpAndCua';

export type RpcAclRule =
  | { kind: 'allow' }
  | { kind: 'owner_only'; code?: string; details?: Data }
  | { kind: 'capability'; capabilities: readonly BooleanCapabilityKey[] }
  | { kind: 'bot_read'; optionalSession?: boolean }
  | { kind: 'bot_write' }
  | { kind: 'session'; requireWrite: boolean; allowIdAlias?: boolean; requireNonEmptyIds?: boolean }
  | { kind: 'flow_read' }
  | { kind: 'flow_run' }
  | { kind: 'run_read' }
  | { kind: 'run_write' }
  | { kind: 'group_read' }
  | { kind: 'group_session'; requireWrite: boolean }
  | { kind: 'memory_read' }
  | { kind: 'memory_write'; checkQuota?: boolean }
  | { kind: 'workspace_bot_read' }
  | { kind: 'custom'; preOwner?: RpcAclEvaluator; evaluate: RpcAclEvaluator };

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

function checkAttentionRequesterOnly(ctx: RpcAclContext, policy: PrincipalAclPolicy, input: Data): AclDecision {
  const attentionId =
    typeof input.attentionId === 'string'
      ? input.attentionId.trim()
      : typeof input.id === 'string'
        ? input.id.trim()
        : '';
  const record = attentionId
    ? ctx.store.get<Item & { runId?: string; kind?: string; details?: Data }>('attention_requests', attentionId)
    : undefined;
  if (record?.details?.requesterOnly === true && record.runId) {
    const run = ctx.store.get<Run>('runs', record.runId);
    if (run) {
      const runAccess = resolveRunAccess(ctx.store, policy, run);
      if (policy.id !== runAccess.ownerPrincipalId) {
        return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'REQUESTER_ONLY' } };
      }
    }
  }
  return { allowed: true };
}

const evalAttentionRespond: RpcAclEvaluator = (ctx, policy, input) => {
  const attentionId =
    typeof input.attentionId === 'string'
      ? input.attentionId.trim()
      : typeof input.id === 'string'
        ? input.id.trim()
        : '';
  const record = attentionId
    ? ctx.store.get<Item & { runId?: string; kind?: string; details?: Data }>('attention_requests', attentionId)
    : undefined;
  if (!record?.runId) return { allowed: false, code: 'ATTENTION_NOT_FOUND' };
  const run = ctx.store.get<Run>('runs', record.runId);
  if (!run) return { allowed: false, code: 'ATTENTION_NOT_FOUND' };
  const access = resolveRunAccess(ctx.store, policy, run);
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

  if (!access.writable || !canApproveAttention(policy, record)) {
    return {
      allowed: false,
      code: 'APPROVAL_OWNER_REQUIRED',
      details: { attentionId, delegatedToOwner: true },
    };
  }
  return { allowed: true };
};

const evalDedicatedBotMutation: RpcAclEvaluator = (ctx, policy, input, action) => {
  const botId = ctx.readBotId(input);
  const mode = getBotGrantMode(policy, botId);
  if (!botId || !isBotReadable(mode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
  const bot = ctx.store.get<Item & { dedicatedPrincipalId?: string }>('bots', botId);
  if (!bot || bot.dedicatedPrincipalId !== policy.id) {
    return { allowed: false, code: 'ACL_FORBIDDEN' };
  }
  if (action === 'remote.botUpdate') {
    if (Object.hasOwn(input, 'groupId')) {
      return { allowed: false, code: 'ACL_FORBIDDEN', details: { field: 'groupId' } };
    }
    if (Object.hasOwn(input, 'selection') && input.selection !== undefined && !policy.capabilities.canSelectBotModel) {
      return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'canSelectBotModel' } };
    }
  }
  return { allowed: true };
};

const evalBotTasksCancel: RpcAclEvaluator = (ctx, policy, input) => {
  const taskId =
    typeof input.taskId === 'string' ? input.taskId.trim() : typeof input.id === 'string' ? input.id.trim() : '';
  const task = taskId
    ? ctx.store.get<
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
    const sessCheck = ctx.checkSessionAccess(policy, task.parentBotId, task.parentSessionId.trim(), true);
    if (!sessCheck.allowed) return sessCheck;
    verifiedOwnership = true;
  } else if (typeof task.parentRunId === 'string' && task.parentRunId.trim()) {
    const parentRun = ctx.store.get<Run>('runs', task.parentRunId.trim());
    if (!parentRun) return { allowed: false, code: 'RUN_NOT_FOUND' };
    const parentAccess = resolveRunAccess(ctx.store, policy, parentRun);
    if (!parentAccess.readable) return { allowed: false, code: 'RUN_NOT_FOUND' };
    if (!parentAccess.writable) return { allowed: false, code: 'ACL_FORBIDDEN' };
    verifiedOwnership = true;
  }
  if (typeof task.childRunId === 'string' && task.childRunId) {
    const childRun = ctx.store.get<Run>('runs', task.childRunId);
    if (childRun) {
      const runAccess = resolveRunAccess(ctx.store, policy, childRun);
      if (!runAccess.readable) return { allowed: false, code: 'RUN_NOT_FOUND' };
      if (!runAccess.writable) return { allowed: false, code: 'ACL_FORBIDDEN' };
      verifiedOwnership = true;
    }
  }
  if (!verifiedOwnership) {
    return { allowed: false, code: 'RUN_NOT_FOUND' };
  }
  return { allowed: true };
};

const evalFlowHandoffToBot: RpcAclEvaluator = (ctx, policy, input) => {
  const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
  const run = runId ? ctx.store.get<Run>('runs', runId) : undefined;
  const flowId = run?.request.executor.kind === 'flow' ? run.request.executor.id : ctx.readFlowId(input);
  if (!flowId || getFlowGrantMode(policy, flowId) === 'none') {
    return { allowed: false, code: 'FLOW_NOT_FOUND' };
  }
  if (input.targetKind === 'group') {
    const groupChatId = typeof input.groupChatId === 'string' ? input.groupChatId.trim() : '';
    const groupMode = getGroupGrantMode(policy, groupChatId);
    if (!groupChatId || !isGroupReadable(groupMode)) return { allowed: false, code: 'GROUP_CHAT_NOT_FOUND' };
    if (!isGroupWritable(groupMode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
    const gc = ctx.store.get<Item & { memberBotIds?: string[] }>('group_chats', groupChatId);
    if (!gc) return { allowed: false, code: 'GROUP_CHAT_NOT_FOUND' };
    if (filterAuthorizedGroupMembers(policy, gc.memberBotIds ?? [], true).length === 0) {
      return { allowed: false, code: 'ACL_FORBIDDEN' };
    }
    if (typeof input.sessionId === 'string' && input.sessionId.trim()) {
      const sess = ctx.store.get<
        Item & { groupChatId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
      >('group_sessions', input.sessionId.trim());
      if (!sess || sess.groupChatId !== groupChatId || !canWriteGroupSession(policy, groupMode, sess)) {
        return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
      }
    }
    return ctx.checkQuota(policy);
  }
  const botId = typeof input.botId === 'string' ? input.botId.trim() : '';
  const botMode = getBotGrantMode(policy, botId);
  if (!botId || !isBotReadable(botMode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
  if (!isBotWritable(botMode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
  if (typeof input.sessionId === 'string' && input.sessionId.trim()) {
    const check = ctx.checkSessionAccess(policy, botId, input.sessionId.trim(), true);
    if (!check.allowed) return check;
  }
  return ctx.checkQuota(policy);
};

const evalTransferInit: RpcAclEvaluator = (ctx, policy, input) => {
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
              sessionId?: string;
              runId?: string;
              owner?: { kind?: string; id?: string };
              uploadedByPrincipalId?: string;
            }
          >('attachments', attachmentId)
        : undefined;
      if (!meta) return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
      if (meta.runId) {
        const run = ctx.store.get<Run>('runs', meta.runId);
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
      const botId = meta.owner?.kind === 'bot' && meta.owner.id ? meta.owner.id : (meta.botId ?? '');
      const botMode = getBotGrantMode(policy, botId);
      if (!botId || !isBotReadable(botMode)) {
        return { allowed: false, code: 'ATTACHMENT_NOT_FOUND' };
      }
      if (meta.sessionId) {
        const session = ctx.store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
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
    const run = runId ? ctx.store.get<Run>('runs', runId) : undefined;
    if (!run || !resolveRunAccess(ctx.store, policy, run).readable) {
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
};

const evalRecordA2uiAction: RpcAclEvaluator = (ctx, policy, input) => {
  const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
  const botId = ctx.readBotId(input);
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
  const groupChatId = ctx.readGroupChatId(input);
  const groupSessionId = typeof input.groupSessionId === 'string' ? input.groupSessionId.trim() : '';
  const messageId = typeof input.messageId === 'string' ? input.messageId.trim() : '';

  // Reject mixed BOT + Group selectors or empty target requests.
  if (botId && groupChatId) return { allowed: false, code: 'ACL_FORBIDDEN' };
  if (!runId && !botId && !groupChatId) return { allowed: false, code: 'ACL_FORBIDDEN' };

  // Validate every non-empty target selector in the request (never early-return on the first match).
  if (runId) {
    const run = ctx.store.get<Run>('runs', runId);
    if (!run) return { allowed: false, code: 'RUN_NOT_FOUND' };
    const access = resolveRunAccess(ctx.store, policy, run);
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
    if (groupChatId && (run.request.trigger !== 'group_message' || run.request.target.groupChatId !== groupChatId)) {
      return { allowed: false, code: 'ACL_FORBIDDEN' };
    }
    if (groupSessionId && run.request.target.groupSessionId && run.request.target.groupSessionId !== groupSessionId) {
      return { allowed: false, code: 'ACL_FORBIDDEN' };
    }
    if (messageId && messageId !== `run:${run.id}`) {
      if (run.request.trigger === 'group_message') {
        const gm = ctx.store.get<Item & { groupChatId?: string; groupSessionId?: string; runId?: string }>(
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
        const msg = ctx.store.get<Item & { botId?: string; sessionId?: string; runId?: string }>('messages', messageId);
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
      const sessionCheck = ctx.checkSessionAccess(policy, botId, sessionId, true);
      if (!sessionCheck.allowed) return sessionCheck;
    }
    if (messageId) {
      const msg = ctx.store.get<Item & { botId?: string; sessionId?: string }>('messages', messageId);
      if (msg) {
        if (msg.botId !== botId || (sessionId && msg.sessionId !== sessionId)) {
          return { allowed: false, code: 'ACL_FORBIDDEN' };
        }
        if (msg.sessionId) {
          const msgSessionCheck = ctx.checkSessionAccess(policy, botId, msg.sessionId, true);
          if (!msgSessionCheck.allowed) return msgSessionCheck;
        }
      }
    }
  }

  if (groupChatId) {
    const base = ctx.checkGroupChatReadable(policy, groupChatId);
    if (!base.allowed) return base;
    if (!isGroupWritable(getGroupGrantMode(policy, groupChatId))) {
      return { allowed: false, code: 'ACL_FORBIDDEN' };
    }
    if (groupSessionId) {
      const sessionCheck = ctx.checkGroupSessionAccess(policy, groupChatId, groupSessionId, true);
      if (!sessionCheck.allowed) return sessionCheck;
    }
  }

  return { allowed: true };
};

const evalTurnChangesRead: RpcAclEvaluator = (ctx, policy, input) => {
  if (!policy.capabilities.workspaceBrowseAndDiff) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'workspaceBrowseAndDiff' } };
  }
  if (typeof input.botId === 'string' && input.botId.trim()) {
    const botId = input.botId.trim();
    if (typeof input.sessionId === 'string' && input.sessionId.trim()) {
      return ctx.checkSessionAccess(policy, botId, input.sessionId.trim(), false);
    }
    if (!isBotReadable(getBotGrantMode(policy, botId))) return { allowed: false, code: 'BOT_NOT_FOUND' };
    return { allowed: true };
  }
  if (typeof input.runId === 'string' && input.runId.trim()) {
    const run = ctx.store.get<Run>('runs', input.runId.trim());
    if (!run || !resolveRunAccess(ctx.store, policy, run).readable) {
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
    ? ctx.store.get<Item & { botId?: string; sessionId?: string; runId?: string }>('turn_change_sets', changeSetId)
    : undefined;
  if (!cs) return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };
  if (cs.botId && cs.sessionId) return ctx.checkSessionAccess(policy, cs.botId, cs.sessionId, false);
  if (cs.runId) {
    const run = ctx.store.get<Run>('runs', cs.runId);
    if (run && resolveRunAccess(ctx.store, policy, run).readable) return { allowed: true };
  }
  return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };
};

const evalFollowUpWrite: RpcAclEvaluator = (ctx, policy, input) => {
  const followUpId =
    typeof input.id === 'string'
      ? input.id.trim()
      : typeof input.followUpId === 'string'
        ? input.followUpId.trim()
        : '';
  const row = followUpId
    ? ctx.store.get<Item & { botId?: string; sessionId?: string }>('follow_ups', followUpId)
    : undefined;
  if (!row?.botId) return { allowed: false, code: 'FOLLOW_UP_NOT_FOUND' };
  if (row.sessionId) {
    return ctx.checkSessionAccess(policy, row.botId, row.sessionId, true);
  }
  const mode = getBotGrantMode(policy, row.botId);
  if (!isBotReadable(mode)) return { allowed: false, code: 'FOLLOW_UP_NOT_FOUND' };
  if (!isBotWritable(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
  return { allowed: true };
};

const evalScheduleWrite: RpcAclEvaluator = (ctx, policy, input, action) => {
  const scheduleId =
    typeof input.scheduleId === 'string'
      ? input.scheduleId.trim()
      : typeof input.id === 'string'
        ? input.id.trim()
        : '';
  const rule = scheduleId ? ctx.store.get<Item & Data>('schedules', scheduleId) : undefined;
  if (!rule || rule.deleted || !ctx.isScheduleReadable(policy, rule)) {
    return { allowed: false, code: 'SCHEDULE_NOT_FOUND' };
  }
  if (!ctx.isScheduleWritable(policy, rule)) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'canToggleSchedules' } };
  }
  return action === 'schedules.runNow' ? ctx.checkQuota(policy) : { allowed: true };
};

const evalGroupMemberRunWrite: RpcAclEvaluator = (ctx, policy, input, action) => {
  const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
  const run = runId ? ctx.store.get<Run>('runs', runId) : undefined;
  if (run?.request.trigger !== 'group_message') return { allowed: false, code: 'RUN_NOT_FOUND' };
  const access = resolveRunAccess(ctx.store, policy, run);
  if (!access.readable) return { allowed: false, code: 'RUN_NOT_FOUND' };
  if (!access.writable) return { allowed: false, code: 'ACL_FORBIDDEN' };
  return action === 'groupChats.retry' ? ctx.checkQuota(policy) : { allowed: true };
};

function mergeUniqueRecords<T>(...records: ReadonlyArray<Record<string, T>>): Readonly<Record<string, T>> {
  const merged: Record<string, T> = Object.create(null);
  for (const record of records) {
    for (const [key, value] of Object.entries(record)) {
      if (Object.hasOwn(merged, key)) {
        throw new Error(`Duplicate RPC ACL policy registration for action "${key}"`);
      }
      merged[key] = value;
    }
  }
  return merged;
}

function ruleEntries<T extends RpcAclRule>(actions: readonly string[], rule: T): Record<string, RpcAclRule> {
  const out: Record<string, RpcAclRule> = Object.create(null);
  for (const action of actions) {
    if (Object.hasOwn(out, action)) {
      throw new Error(`Duplicate RPC ACL policy action "${action}" in rule group`);
    }
    out[action] = rule;
  }
  return out;
}

const OWNER_ONLY: RpcAclRule = { kind: 'owner_only' };
const OWNER_ONLY_ROLE: RpcAclRule = { kind: 'owner_only', details: { role: 'owner' } };
const OWNER_ONLY_FLAG: RpcAclRule = { kind: 'owner_only', details: { ownerOnly: true } };
const ALLOW_AUTHENTICATED: RpcAclRule = { kind: 'allow' };

/**
 * Authoritative declarative ACL policy table covering every remote-allowlisted RPC action.
 * Enforced by `acl-completeness.test.ts` to have 100% coverage of `REMOTE_READ_ACTIONS`,
 * `REMOTE_WRITE_ACTIONS`, and `REMOTE_CAPABILITY_ACTIONS`.
 */
export const RPC_ACL_POLICIES: Readonly<Record<string, RpcAclRule>> = mergeUniqueRecords(
  // Authenticated read/list & per-principal state actions (scoped by gateway/result-filters)
  ruleEntries(
    [
      'bots.list',
      'botGroups.list',
      'flowGroups.list',
      'groupChats.list',
      'sidebarPrefs.get',
      'sidebarPrefs.togglePin',
      'sidebarPrefs.setSortMode',
      'sidebarPrefs.reorder',
      'flows.list',
      'schedules.list',
      'runs.list',
      'attention.list',
      'followUps.list',
      'inbox.snapshot',
      'inbox.dismiss',
      'inbox.undismiss',
      'inbox.markAllRead',
      'inbox.undo',
      'models.list',
      'models.readinessSummary',
      'onboarding.probe',
      'onboarding.templates',
      'appearance.get',
      'avatars.get',
      'remote.hostSummary',
      'remote.syncSnapshot',
      'remote.pushRegister',
      'remote.pushUnregister',
      'remote.transferCommit',
      'remote.transferCancel',
      'search.global',
      'library.list',
      'library.get',
      'usage.summary',
      'usage.breakdown',
      'usage.quotas',
    ],
    ALLOW_AUTHENTICATED,
  ),

  // Owner-only management actions (ACL_FORBIDDEN)
  ruleEntries(
    [
      'botGroups.create',
      'botGroups.rename',
      'botGroups.reorder',
      'botGroups.assign',
      'botGroups.delete',
      'flowGroups.create',
      'flowGroups.rename',
      'flowGroups.reorder',
      'flowGroups.assign',
      'flowGroups.delete',
      'groupChats.save',
      'groupChats.updateMembers',
      'groupChats.archive',
      'groupChats.restore',
      'groupChats.deletePreview',
      'groupChats.delete',
      'groupChats.createFromBot',
      'remote.botDeletePreview',
      'remote.botDelete',
      'remote.getPushPreferences',
      'remote.setPushNotificationLevel',
      'remote.testPush',
      'flows.templates',
      'flows.setPaused',
      'flows.saveLayout',
      'flows.applyOps',
      'flows.rollbackVersion',
      'flows.retrospective.list',
      'flows.retrospective.trigger',
      'flows.retrospective.apply',
      'flows.retrospective.rollback',
      'flows.retrospective.dismiss',
      'flows.retrospective.undo',
      'flows.retrospective.handoffToBot',
      'flows.exportFile',
      'flows.importFile',
      'remote.flowSave',
      'remote.flowArchive',
      'remote.flowRestore',
      'remote.flowDelete',
      'remote.scheduleSave',
      'remote.scheduleDelete',
      'memory.candidates',
      'memory.applyCandidate',
      'memory.rejectCandidate',
      'tools.list',
      'tools.listOptOuts',
      'tools.clearOptOuts',
      'tools.bindServer',
      'tools.unbindServer',
      'tools.setEnabled',
      'skills.list',
      'skills.listSystem',
      'skills.listForExecutor',
      'skills.inspect',
      'skills.listOptOuts',
      'skills.clearOptOuts',
      'skills.bind',
      'skills.unbind',
      'skills.setEnabled',
      'computer.listOptOuts',
      'channels.list',
    ],
    OWNER_ONLY,
  ),

  // Owner-only host automation, telemetry & onboarding actions (role: 'owner')
  ruleEntries(
    [
      'usage.dashboard',
      'proactive.getConfig',
      'proactive.saveConfig',
      'proactive.listAuditLogs',
      'proactive.listBriefings',
      'proactive.feedbackAction',
      'proactive.runCheckNow',
      'watchers.list',
      'watchers.setEnabled',
      'waits.list',
      'waits.close',
      'webhooks.list',
      'webhooks.getRelayStatus',
      'webhooks.listDeliveries',
      'webhooks.setEnabled',
      'webhooks.rotateUrl',
      'bots.setNotificationLevel',
      'settings.getQuietHours',
      'settings.setQuietHours',
      'settings.getOverview',
      'onboarding.planBlueprint',
      'onboarding.commitBlueprint',
      'models.connectFreeOpenCode',
      'remote.openDesktopSettings',
      'models.startRemoteDeviceOAuth',
      'models.oauthStatus',
      'models.cancelOAuth',
      'models.commitOAuthConnection',
    ],
    OWNER_ONLY_ROLE,
  ),
  {
    // Owner-only profile & control-plane undo
    'profile.get': OWNER_ONLY_FLAG,
    'profile.save': OWNER_ONLY_FLAG,
    'controlActions.undo': { kind: 'owner_only', code: 'APPROVAL_OWNER_REQUIRED' },

    // Simple capability checks
    'remote.transferPullChunk': { kind: 'capability', capabilities: ['artifactDownload'] },
    'library.preview': { kind: 'capability', capabilities: ['artifactDownload'] },
    'library.stageToTarget': { kind: 'capability', capabilities: ['artifactDownload', 'attachmentUpload'] },

    // BOT read / write & workspace read
    'bots.get': { kind: 'bot_read' },
    'runs.steerCapability': { kind: 'bot_read' },
    'conversations.list': { kind: 'bot_read' },
    'conversations.search': { kind: 'bot_read' },
    'conversations.openBot': { kind: 'bot_read', optionalSession: true },
    'conversations.context': { kind: 'bot_read', optionalSession: true },
    'botTasks.list': { kind: 'bot_read', optionalSession: true },
    'conversations.create': { kind: 'bot_write' },
    'workspace.listFiles': { kind: 'workspace_bot_read' },
    'remote.workspaceReadFile': { kind: 'workspace_bot_read' },
    'workspace.tree': { kind: 'workspace_bot_read' },

    // BOT session read / write
    'conversations.page': { kind: 'session', requireWrite: false, requireNonEmptyIds: true },
    'conversations.exportMarkdown': { kind: 'session', requireWrite: false, requireNonEmptyIds: true },
    'conversations.deletePreview': { kind: 'session', requireWrite: false, requireNonEmptyIds: true },
    'conversations.markRead': { kind: 'session', requireWrite: false },
    'conversations.delete': { kind: 'session', requireWrite: true },
    'conversations.deleteMessage': { kind: 'session', requireWrite: true },
    'conversations.setPinned': { kind: 'session', requireWrite: true },
    'conversations.rename': { kind: 'session', requireWrite: true, allowIdAlias: true },
    'conversations.archive': { kind: 'session', requireWrite: true, allowIdAlias: true },
    'conversations.restore': { kind: 'session', requireWrite: true, allowIdAlias: true },
    'conversations.compact': { kind: 'session', requireWrite: true, allowIdAlias: true },
    'conversations.setPlanMode': { kind: 'session', requireWrite: true, allowIdAlias: true },

    // Group chat read / session
    'groupChats.get': { kind: 'group_read' },
    'groupChats.sessions.list': { kind: 'group_read' },
    'groupChats.messages.page': { kind: 'group_session', requireWrite: false },
    'groupChats.sessions.markRead': { kind: 'group_session', requireWrite: false },
    'groupChats.sessions.rename': { kind: 'group_session', requireWrite: true },
    'groupChats.sessions.setPinned': { kind: 'group_session', requireWrite: true },
    'groupChats.sessions.archive': { kind: 'group_session', requireWrite: true },
    'groupChats.sessions.restore': { kind: 'group_session', requireWrite: true },
    'groupChats.sessions.delete': { kind: 'group_session', requireWrite: true },

    // Flows read / run
    'flows.get': { kind: 'flow_read' },
    'flows.history': { kind: 'flow_read' },
    'flows.version': { kind: 'flow_read' },
    'flows.start': { kind: 'flow_run' },

    // Runs read / write
    'runs.get': { kind: 'run_read' },
    'runs.events': { kind: 'run_read' },
    'runs.children': { kind: 'run_read' },
    'artifacts.list': { kind: 'run_read' },
    'flows.exportMarkdown': { kind: 'run_read' },
    'runs.cancel': { kind: 'run_write' },
    'runs.updateQueued': { kind: 'run_write' },
    'runs.lockQueuedEdit': { kind: 'run_write' },
    'runs.promoteQueuedToSteer': { kind: 'run_write' },
    'remote.switchOfferRespond': { kind: 'run_write' },
  },
  // Memory read / write
  ruleEntries(
    [
      'memory.list',
      'memory.search',
      'memory.budget',
      'memory.curationHistory',
      'memory.previewUndoCurationBatch',
      'memory.curationSettings',
    ],
    { kind: 'memory_read' },
  ),
  ruleEntries(
    [
      'memory.save',
      'memory.delete',
      'memory.setTier',
      'memory.setPinned',
      'memory.setExpiry',
      'memory.restoreRetired',
      'memory.undoCurationBatch',
      'memory.saveCurationSettings',
    ],
    { kind: 'memory_write' },
  ),
  {
    'memory.curateNow': { kind: 'memory_write', checkQuota: true },

    // Complex domain-specific rules
    'inbox.batchAction': {
      kind: 'custom',
      evaluate: (_ctx, _policy, input) => {
        const batchAction = typeof input.action === 'string' ? input.action : '';
        if (batchAction === 'apply_memory' || batchAction === 'reject_memory') {
          return {
            allowed: false,
            code: 'ACL_FORBIDDEN',
            details: { reason: 'Memory candidate triage requires owner privileges' },
          };
        }
        return { allowed: true };
      },
    },
    'avatars.upload': {
      kind: 'custom',
      evaluate: (ctx, policy) => {
        if (policy.bots.canCreateDedicatedBot) return { allowed: true };
        const hasDedicatedBot = ctx.store
          .list<Item & { dedicatedPrincipalId?: string; archived?: boolean }>('bots')
          .some((b) => !b.archived && b.dedicatedPrincipalId === policy.id);
        return hasDedicatedBot ? { allowed: true } : { allowed: false, code: 'ACL_FORBIDDEN' };
      },
    },
    'remote.botCreate': {
      kind: 'custom',
      evaluate: (ctx, policy) => {
        if (!policy.bots.canCreateDedicatedBot) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'canCreateDedicatedBot' } };
        }
        const limit = policy.bots.maxDedicatedBots ?? 3;
        const activeDedicated = ctx.store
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
      },
    },
    'remote.botUpdate': { kind: 'custom', evaluate: evalDedicatedBotMutation },
    'remote.botArchive': { kind: 'custom', evaluate: evalDedicatedBotMutation },
    'remote.botRestore': { kind: 'custom', evaluate: evalDedicatedBotMutation },
    'remote.botSelectModel': {
      kind: 'custom',
      evaluate: (ctx, policy, input) => {
        const botId = ctx.readBotId(input);
        const mode = getBotGrantMode(policy, botId);
        if (!botId || !isBotReadable(mode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
        if (!isBotWritable(mode) || !policy.capabilities.canSelectBotModel) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'canSelectBotModel' } };
        }
        return { allowed: true };
      },
    },
    'schedules.preview': {
      kind: 'custom',
      evaluate: (_ctx, policy) =>
        policy.flows.canToggleSchedules
          ? { allowed: true }
          : { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'canToggleSchedules' } },
    },
    'schedules.occurrences': {
      kind: 'custom',
      evaluate: (ctx, policy, input) => {
        const scheduleId = typeof input.scheduleId === 'string' ? input.scheduleId.trim() : '';
        const rule = scheduleId ? ctx.store.get<Item & Data>('schedules', scheduleId) : undefined;
        if (!rule || rule.deleted || !ctx.isScheduleReadable(policy, rule)) {
          return { allowed: false, code: 'SCHEDULE_NOT_FOUND' };
        }
        return { allowed: true };
      },
    },
    'schedules.setEnabled': { kind: 'custom', evaluate: evalScheduleWrite },
    'schedules.runNow': { kind: 'custom', evaluate: evalScheduleWrite },
    'conversations.askSideQuestion': {
      kind: 'custom',
      evaluate: (ctx, policy, input) => {
        const botId = ctx.readBotId(input);
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
        const mode = getBotGrantMode(policy, botId);
        if (!botId || !isBotReadable(mode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
        if (!isBotWritable(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
        if (sessionId) {
          const check = ctx.checkSessionAccess(policy, botId, sessionId, false);
          if (!check.allowed) return check;
        }
        return ctx.checkQuota(policy);
      },
    },
    'conversations.send': {
      kind: 'custom',
      evaluate: (ctx, policy, input) => {
        const botId = ctx.readBotId(input);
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
          const check = ctx.checkSessionAccess(policy, botId, input.sessionId.trim(), true);
          if (!check.allowed) return check;
        }
        const attachCheck = ctx.checkAttachmentsOwnership(policy, botId, input.attachmentIds);
        if (!attachCheck.allowed) return attachCheck;
        return ctx.checkQuota(policy);
      },
    },
    'conversations.retry': {
      kind: 'custom',
      evaluate: (ctx, policy, input) => {
        const botId = ctx.readBotId(input);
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
        const run = runId ? ctx.store.get<Run>('runs', runId) : undefined;
        if (!run || run.request.executor.id !== botId) return { allowed: false, code: 'RUN_NOT_FOUND' };
        const access = resolveRunAccess(ctx.store, policy, run);
        if (!access.readable) return { allowed: false, code: 'RUN_NOT_FOUND' };
        if (!access.writable) return { allowed: false, code: 'ACL_FORBIDDEN' };
        return ctx.checkQuota(policy);
      },
    },
    'conversations.editAndResend': {
      kind: 'custom',
      evaluate: (ctx, policy, input) => {
        const botId = ctx.readBotId(input);
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
        const check = ctx.checkSessionAccess(policy, botId, sessionId, true);
        if (!check.allowed) return check;
        const attachCheck = ctx.checkAttachmentsOwnership(policy, botId, input.attachmentIds);
        if (!attachCheck.allowed) return attachCheck;
        return ctx.checkQuota(policy);
      },
    },
    'conversations.fork': {
      kind: 'custom',
      evaluate: (ctx, policy, input) => {
        const botId = ctx.readBotId(input);
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
        const mode = getBotGrantMode(policy, botId);
        if (!botId || !isBotReadable(mode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
        if (!isBotWritable(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
        return ctx.checkSessionAccess(policy, botId, sessionId, false);
      },
    },
    'conversations.rewindPreview': {
      kind: 'custom',
      evaluate: (ctx, policy, input) => {
        if (!policy.capabilities.workspaceBrowseAndDiff) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'workspaceBrowseAndDiff' } };
        }
        const botId = ctx.readBotId(input);
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
        return ctx.checkSessionAccess(policy, botId, sessionId, false);
      },
    },
    'conversations.rewindCommit': {
      kind: 'custom',
      evaluate: (ctx, policy, input) => {
        if (!policy.capabilities.workspaceApplyUndo) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'workspaceApplyUndo' } };
        }
        const botId = ctx.readBotId(input);
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
        return ctx.checkSessionAccess(policy, botId, sessionId, true);
      },
    },
    'composer.mentionCatalog': {
      kind: 'custom',
      evaluate: (ctx, policy, input) => {
        const botId = ctx.readBotId(input);
        const groupChatId = ctx.readGroupChatId(input);
        if (groupChatId) return ctx.checkGroupChatReadable(policy, groupChatId);
        if (botId) {
          if (!isBotReadable(getBotGrantMode(policy, botId))) {
            return { allowed: false, code: 'BOT_NOT_FOUND' };
          }
          return { allowed: true };
        }
        return { allowed: true };
      },
    },
    'groupChats.rounds.get': {
      kind: 'custom',
      evaluate: (ctx, policy, input) => {
        const roundId =
          typeof input.roundId === 'string'
            ? input.roundId.trim()
            : typeof input.id === 'string'
              ? input.id.trim()
              : '';
        const round = roundId
          ? ctx.store.get<Item & { groupChatId?: string; groupSessionId?: string }>('group_rounds', roundId)
          : undefined;
        if (!round?.groupChatId || !round.groupSessionId) return { allowed: false, code: 'ROUND_NOT_FOUND' };
        return ctx.checkGroupSessionAccess(policy, round.groupChatId, round.groupSessionId, false);
      },
    },
    'groupChats.sessions.create': {
      kind: 'custom',
      evaluate: (ctx, policy, input) => {
        const groupChatId = ctx.readGroupChatId(input);
        const base = ctx.checkGroupChatReadable(policy, groupChatId);
        if (!base.allowed) return base;
        if (!isGroupWritable(getGroupGrantMode(policy, groupChatId))) return { allowed: false, code: 'ACL_FORBIDDEN' };
        return { allowed: true };
      },
    },
    'groupChats.send': {
      kind: 'custom',
      evaluate: (ctx, policy, input) => {
        const groupChatId = ctx.readGroupChatId(input);
        const base = ctx.checkGroupChatReadable(policy, groupChatId);
        if (!base.allowed) return base;
        if (!isGroupWritable(getGroupGrantMode(policy, groupChatId))) return { allowed: false, code: 'ACL_FORBIDDEN' };
        const groupChat = ctx.store.get<Item & { memberBotIds?: string[] }>('group_chats', groupChatId);
        if (!groupChat || filterAuthorizedGroupMembers(policy, groupChat.memberBotIds ?? [], true).length === 0) {
          return { allowed: false, code: 'ACL_FORBIDDEN' };
        }
        const groupSessionId = readGroupSessionId(input);
        if (groupSessionId) {
          const sessCheck = ctx.checkGroupSessionAccess(policy, groupChatId, groupSessionId, true);
          if (!sessCheck.allowed) return sessCheck;
        }
        return ctx.checkQuota(policy);
      },
    },
    'groupChats.cancelRound': {
      kind: 'custom',
      evaluate: (ctx, policy, input) => {
        const roundId = typeof input.roundId === 'string' ? input.roundId.trim() : '';
        const round = roundId
          ? ctx.store.get<Item & { groupChatId?: string; groupSessionId?: string }>('group_rounds', roundId)
          : undefined;
        if (!round?.groupChatId || !round.groupSessionId) return { allowed: false, code: 'ROUND_NOT_FOUND' };
        return ctx.checkGroupSessionAccess(policy, round.groupChatId, round.groupSessionId, true);
      },
    },
    'groupChats.cancelMemberRun': { kind: 'custom', evaluate: evalGroupMemberRunWrite },
    'groupChats.retry': { kind: 'custom', evaluate: evalGroupMemberRunWrite },
    'botTasks.cancel': { kind: 'custom', evaluate: evalBotTasksCancel },
    'flows.rerun': {
      kind: 'custom',
      evaluate: (ctx, policy, input) => {
        const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
        const run = runId ? ctx.store.get<Run>('runs', runId) : undefined;
        const flowId = run?.request.executor.kind === 'flow' ? run.request.executor.id : ctx.readFlowId(input);
        const mode = getFlowGrantMode(policy, flowId);
        if (!flowId || mode === 'none') return { allowed: false, code: 'FLOW_NOT_FOUND' };
        if (mode !== 'run') return { allowed: false, code: 'ACL_FORBIDDEN' };
        return ctx.checkQuota(policy);
      },
    },
    'flows.handoffToBot': { kind: 'custom', evaluate: evalFlowHandoffToBot },
    'runs.reorderQueued': {
      kind: 'custom',
      evaluate: (ctx, policy, input) => {
        const botId = ctx.readBotId(input);
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
        if (!botId || !sessionId) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
        const session = ctx.store.get<
          Item & { botId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
        >('bot_sessions', sessionId);
        if (!session || session.botId !== botId) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
        const sessionAccess = ctx.checkSessionAccess(policy, botId, sessionId, true);
        if (!sessionAccess.allowed) return sessionAccess;
        const rawIds = Array.isArray(input.runIds) ? input.runIds : [];
        if (rawIds.length === 0) return { allowed: false, code: 'INVALID_INPUT' };
        for (const rawId of rawIds) {
          if (typeof rawId !== 'string' || !rawId.trim()) return { allowed: false, code: 'INVALID_INPUT' };
          const queuedRun = ctx.store.get<Run>('runs', rawId.trim());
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
        }
        return { allowed: true };
      },
    },
    'runs.steerActive': {
      kind: 'custom',
      evaluate: (ctx, policy, input) => {
        const botId = ctx.readBotId(input);
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
        if (!botId || !sessionId) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
        const session = ctx.store.get<
          Item & { botId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
        >('bot_sessions', sessionId);
        if (!session || session.botId !== botId) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
        const sessionAccess = ctx.checkSessionAccess(policy, botId, sessionId, true);
        if (!sessionAccess.allowed) return sessionAccess;
        return ctx.checkQuota(policy);
      },
    },
    'attention.getFullPayload': {
      kind: 'custom',
      evaluate: (ctx, policy, input) => {
        const attentionId =
          typeof input.attentionId === 'string' && input.attentionId.trim() ? input.attentionId.trim() : '';
        const record = attentionId
          ? ctx.store.get<Item & { runId?: string }>('attention_requests', attentionId)
          : undefined;
        if (!record?.runId) return { allowed: false, code: 'ATTENTION_NOT_FOUND' };
        const run = ctx.store.get<Run>('runs', record.runId);
        if (!run) return { allowed: false, code: 'ATTENTION_NOT_FOUND' };
        const access = resolveRunAccess(ctx.store, policy, run);
        if (!access.readable) return { allowed: false, code: 'ATTENTION_NOT_FOUND' };
        return { allowed: true };
      },
    },
    'attention.respond': {
      kind: 'custom',
      preOwner: checkAttentionRequesterOnly,
      evaluate: evalAttentionRespond,
    },
    'followUps.respond': { kind: 'custom', evaluate: evalFollowUpWrite },
    'followUps.ignore': { kind: 'custom', evaluate: evalFollowUpWrite },
    'followUps.close': { kind: 'custom', evaluate: evalFollowUpWrite },
    'turnChanges.list': { kind: 'custom', evaluate: evalTurnChangesRead },
    'turnChanges.get': { kind: 'custom', evaluate: evalTurnChangesRead },
    'turnChanges.applyAction': {
      kind: 'custom',
      evaluate: (ctx, policy, input) => {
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
          ? ctx.store.get<Item & { botId?: string; sessionId?: string; runId?: string }>(
              'turn_change_sets',
              changeSetId,
            )
          : undefined;
        if (!cs) return { allowed: false, code: 'CHANGE_SET_NOT_FOUND' };
        if (cs.botId && cs.sessionId) return ctx.checkSessionAccess(policy, cs.botId, cs.sessionId, true);
        if (cs.runId) {
          const run = ctx.store.get<Run>('runs', cs.runId);
          if (run && resolveRunAccess(ctx.store, policy, run).writable) return { allowed: true };
        }
        return { allowed: false, code: 'ACL_FORBIDDEN' };
      },
    },
    'controlActions.list': {
      kind: 'custom',
      evaluate: (ctx, policy, input) => {
        const botId = ctx.readBotId(input);
        if (botId) {
          if (!isBotReadable(getBotGrantMode(policy, botId))) return { allowed: false, code: 'BOT_NOT_FOUND' };
          if (typeof input.sessionId === 'string' && input.sessionId.trim()) {
            return ctx.checkSessionAccess(policy, botId, input.sessionId.trim(), false);
          }
          return { allowed: true };
        }
        const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
        if (runId) {
          const run = ctx.store.get<Run>('runs', runId);
          if (!run || !resolveRunAccess(ctx.store, policy, run).readable) {
            return { allowed: false, code: 'RUN_NOT_FOUND' };
          }
          return { allowed: true };
        }
        return isOwnerPolicy(policy) ? { allowed: true } : { allowed: false, code: 'ACL_FORBIDDEN' };
      },
    },
    'attachments.list': {
      kind: 'custom',
      evaluate: (ctx, policy, input) => {
        const owner = input.owner as { kind?: string; id?: string } | undefined;
        if (owner?.kind === 'flow' && typeof owner.id === 'string') {
          if (getFlowGrantMode(policy, owner.id) === 'none') return { allowed: false, code: 'FLOW_NOT_FOUND' };
          return { allowed: true };
        }
        const botId = owner?.kind === 'bot' && typeof owner.id === 'string' ? owner.id.trim() : ctx.readBotId(input);
        if (!botId || !isBotReadable(getBotGrantMode(policy, botId))) {
          return { allowed: false, code: 'BOT_NOT_FOUND' };
        }
        if (typeof input.sessionId === 'string' && input.sessionId.trim()) {
          return ctx.checkSessionAccess(policy, botId, input.sessionId.trim(), false);
        }
        return { allowed: true };
      },
    },
    'remote.transferInit': { kind: 'custom', evaluate: evalTransferInit },
    'mcpApps.recordA2uiAction': { kind: 'custom', evaluate: evalRecordA2uiAction },
    'dictation.transcribe': {
      kind: 'custom',
      evaluate: (_ctx, policy) => {
        const hasAnyWritableBot = Object.values(policy.bots.grants).some(isBotWritable);
        return hasAnyWritableBot ? { allowed: true } : { allowed: false, code: 'ACL_FORBIDDEN' };
      },
    },
  },
);

export function evaluateRpcAclPolicy(
  ctx: RpcAclContext,
  policy: PrincipalAclPolicy,
  action: string,
  input: Data,
): AclDecision {
  const rule = Object.hasOwn(RPC_ACL_POLICIES, action) ? RPC_ACL_POLICIES[action] : undefined;
  if (rule?.kind === 'custom' && rule.preOwner) {
    const pre = rule.preOwner(ctx, policy, input, action);
    if (!pre.allowed) return pre;
  }

  if (isOwnerPolicy(policy)) return { allowed: true };
  if (!rule) return { allowed: false, code: 'ACL_FORBIDDEN', details: { action } };

  switch (rule.kind) {
    case 'allow':
      return { allowed: true };

    case 'owner_only':
      return {
        allowed: false,
        code: rule.code ?? 'ACL_FORBIDDEN',
        ...(rule.details ? { details: rule.details } : {}),
      };

    case 'capability': {
      for (const cap of rule.capabilities) {
        if (!policy.capabilities[cap]) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: cap } };
        }
      }
      return { allowed: true };
    }

    case 'bot_read': {
      const botId = ctx.readBotId(input);
      if (!botId || !isBotReadable(getBotGrantMode(policy, botId))) {
        return { allowed: false, code: 'BOT_NOT_FOUND' };
      }
      if (rule.optionalSession && typeof input.sessionId === 'string' && input.sessionId.trim()) {
        return ctx.checkSessionAccess(policy, botId, input.sessionId.trim(), false);
      }
      return { allowed: true };
    }

    case 'bot_write': {
      const botId = ctx.readBotId(input);
      const mode = getBotGrantMode(policy, botId);
      if (!botId || !isBotReadable(mode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
      if (!isBotWritable(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
      return { allowed: true };
    }

    case 'session': {
      const botId = ctx.readBotId(input);
      const sessionId =
        typeof input.sessionId === 'string'
          ? input.sessionId.trim()
          : rule.allowIdAlias && typeof input.id === 'string'
            ? input.id.trim()
            : '';
      if (rule.requireNonEmptyIds && (!botId || !sessionId)) {
        return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
      }
      return ctx.checkSessionAccess(policy, botId, sessionId, rule.requireWrite);
    }

    case 'flow_read': {
      const flowId = ctx.readFlowId(input);
      if (!flowId || getFlowGrantMode(policy, flowId) === 'none') {
        return { allowed: false, code: 'FLOW_NOT_FOUND' };
      }
      return { allowed: true };
    }

    case 'flow_run': {
      const flowId = ctx.readFlowId(input);
      const mode = getFlowGrantMode(policy, flowId);
      if (!flowId || mode === 'none') return { allowed: false, code: 'FLOW_NOT_FOUND' };
      if (mode !== 'run') return { allowed: false, code: 'ACL_FORBIDDEN' };
      return ctx.checkQuota(policy);
    }

    case 'run_read': {
      const runId = readRunId(input);
      const run = runId ? ctx.store.get<Run>('runs', runId) : undefined;
      if (!run || !resolveRunAccess(ctx.store, policy, run).readable) {
        return { allowed: false, code: 'RUN_NOT_FOUND' };
      }
      return { allowed: true };
    }

    case 'run_write': {
      const runId = readRunId(input);
      const run = runId ? ctx.store.get<Run>('runs', runId) : undefined;
      if (!run) return { allowed: false, code: 'RUN_NOT_FOUND' };
      const access = resolveRunAccess(ctx.store, policy, run);
      if (!access.readable) return { allowed: false, code: 'RUN_NOT_FOUND' };
      if (!access.writable) return { allowed: false, code: 'ACL_FORBIDDEN' };
      return { allowed: true };
    }

    case 'group_read':
      return ctx.checkGroupChatReadable(policy, ctx.readGroupChatId(input));

    case 'group_session': {
      const groupChatId = ctx.readGroupChatId(input);
      const groupSessionId = readGroupSessionId(input);
      if (!groupChatId || !groupSessionId) return { allowed: false, code: 'CONVERSATION_NOT_FOUND' };
      return ctx.checkGroupSessionAccess(policy, groupChatId, groupSessionId, rule.requireWrite);
    }

    case 'memory_read': {
      const botId = ctx.readBotId(input);
      if (!botId || !isBotReadable(getBotGrantMode(policy, botId))) {
        return { allowed: false, code: 'BOT_NOT_FOUND' };
      }
      if (!canAccessBotMemory(policy, botId)) {
        return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'memoryAccess' } };
      }
      return { allowed: true };
    }

    case 'memory_write': {
      const botId = ctx.readBotId(input);
      const mode = getBotGrantMode(policy, botId);
      if (!botId || !isBotReadable(mode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
      if (!isBotWritable(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
      if (!canAccessBotMemory(policy, botId)) {
        return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'memoryAccess' } };
      }
      if (policy.capabilities.memoryAccess === 'dedicated_only' && mode !== 'dedicated') {
        return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'memoryAccess' } };
      }
      return rule.checkQuota ? ctx.checkQuota(policy) : { allowed: true };
    }

    case 'workspace_bot_read': {
      if (!policy.capabilities.workspaceBrowseAndDiff) {
        return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'workspaceBrowseAndDiff' } };
      }
      const botId = ctx.readBotId(input);
      if (!botId || !isBotReadable(getBotGrantMode(policy, botId))) {
        return { allowed: false, code: 'BOT_NOT_FOUND' };
      }
      return { allowed: true };
    }

    case 'custom':
      return rule.evaluate(ctx, policy, input, action);
  }
}
