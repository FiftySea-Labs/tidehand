import type { Data, Item, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import {
  canAccessBotMemory,
  canMutateMemoryRecord,
  canReadMemoryRecord,
  filterAuthorizedGroupMembers,
  getBotGrantMode,
  getFlowGrantMode,
  getGroupGrantMode,
  getProjectGrantMode,
  isBotReadable,
  isBotWritable,
  isGroupReadable,
  isGroupWritable,
  isProjectManager,
  resolveEffectiveShellAccess,
  resolveEffectiveSkillAccess,
} from './grants';
import type { RpcAclEvaluator, RpcAclRule } from './rpc-policies';
import { DEFAULT_MAX_PERSONAL_SCHEDULES, OWNER_PRINCIPAL_ID, type PrincipalAclPolicy } from './types';

function readTrimmed(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

function readScheduleOwner(rule: { ownerPrincipalId?: unknown } | undefined): string {
  return typeof rule?.ownerPrincipalId === 'string' && rule.ownerPrincipalId.trim()
    ? rule.ownerPrincipalId.trim()
    : OWNER_PRINCIPAL_ID;
}

export function isScheduleOwnedByPrincipal(
  policy: PrincipalAclPolicy,
  rule: { ownerPrincipalId?: unknown } | undefined,
): boolean {
  return Boolean(rule && readScheduleOwner(rule) === policy.id);
}

export const evalSkillListForExecutorPolicy: RpcAclEvaluator = (ctx, policy, input) => {
  if (resolveEffectiveSkillAccess(policy) === 'none') {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'skillAccess' } };
  }
  const exec =
    input.executor && typeof input.executor === 'object' && !Array.isArray(input.executor)
      ? (input.executor as { kind?: unknown; id?: unknown })
      : undefined;
  const kind = exec?.kind;
  const id = readTrimmed(exec?.id);
  if (kind === 'bot' && id) {
    return isBotReadable(getBotGrantMode(policy, id)) ? { allowed: true } : { allowed: false, code: 'BOT_NOT_FOUND' };
  }
  if (kind === 'flow' && id) {
    return getFlowGrantMode(policy, id) !== 'none' ? { allowed: true } : { allowed: false, code: 'FLOW_NOT_FOUND' };
  }
  return { allowed: false, code: 'ACL_FORBIDDEN' };
};

export const evalHostUpdatesPolicy: RpcAclEvaluator = (_ctx, policy) => {
  if (policy.capabilities.allowHostUpdates === true) return { allowed: true };
  return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'allowHostUpdates' } };
};

export const evalMemoryRecordReadPolicy: RpcAclEvaluator = (ctx, policy, input) => {
  const botId = ctx.readBotId(input);
  if (!botId || !isBotReadable(getBotGrantMode(policy, botId))) {
    return { allowed: false, code: 'BOT_NOT_FOUND' };
  }
  if (!canAccessBotMemory(policy, botId)) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'memoryAccess' } };
  }
  const memoryId = readTrimmed(input.memoryId) || readTrimmed(input.id);
  if (memoryId) {
    const row = ctx.store.get<Item & { botId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
      STORE_TABLES.memories,
      memoryId,
    );
    if (!row || row.botId !== botId || !canReadMemoryRecord(policy, botId, row)) {
      return { allowed: false, code: 'MEMORY_NOT_FOUND' };
    }
  }
  return { allowed: true };
};

export function createMemoryRecordWriteEvaluator(checkQuota = false): RpcAclEvaluator {
  return (ctx, policy, input, action) => {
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
    // Member-isolated principals may not curate/undo Owner curation batches.
    if (
      policy.capabilities.memoryAccess === 'member_isolated' &&
      (action === 'memory.undoCurationBatch' ||
        action === 'memory.saveCurationSettings' ||
        action === 'memory.curateNow')
    ) {
      return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'memoryAccess' } };
    }
    const memoryId = readTrimmed(input.memoryId) || readTrimmed(input.id);
    if (memoryId) {
      const row = ctx.store.get<
        Item & { botId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
      >(STORE_TABLES.memories, memoryId);
      if (row) {
        if (row.botId !== botId || !canMutateMemoryRecord(policy, botId, row)) {
          return { allowed: false, code: 'MEMORY_NOT_FOUND' };
        }
      }
    }
    return checkQuota ? ctx.checkQuota(policy) : { allowed: true };
  };
}

export const evalScheduleSavePolicy: RpcAclEvaluator = (ctx, policy, input) => {
  const canManageAllAuthorized = policy.capabilities.entityManagement?.schedules === true;
  const canManagePersonal = policy.flows.canManagePersonalSchedules === true;
  if (!canManageAllAuthorized && !canManagePersonal) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'canManagePersonalSchedules' } };
  }

  // Non-owners may never configure Owner external IM channel deliveries on schedules.
  if (
    Object.hasOwn(input, 'channelDelivery') &&
    input.channelDelivery !== undefined &&
    input.channelDelivery !== null
  ) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { field: 'channelDelivery' } };
  }

  // `check_script` pre-run guards require explicit Shell access.
  const rawGuard =
    input.preRunGuard && typeof input.preRunGuard === 'object' && !Array.isArray(input.preRunGuard)
      ? (input.preRunGuard as { mode?: unknown })
      : undefined;
  if (rawGuard?.mode === 'check_script' && resolveEffectiveShellAccess(policy) === 'none') {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'shellAccess' } };
  }

  const scheduleId = readTrimmed(input.id) || readTrimmed(input.scheduleId);
  const existing = scheduleId
    ? ctx.store.get<Item & Data & { ownerPrincipalId?: string }>(STORE_TABLES.schedules, scheduleId)
    : undefined;
  if (existing) {
    if (existing.deleted) return { allowed: false, code: 'SCHEDULE_NOT_FOUND' };
    if (!canManageAllAuthorized && !isScheduleOwnedByPrincipal(policy, existing)) {
      return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'SCHEDULE_OWNER_REQUIRED' } };
    }
    if (!ctx.isScheduleReadable(policy, existing)) {
      return { allowed: false, code: 'SCHEDULE_NOT_FOUND' };
    }
  } else if (!canManageAllAuthorized) {
    // Enforce personal schedule slot quota on creation.
    const limit = policy.flows.maxPersonalSchedules ?? DEFAULT_MAX_PERSONAL_SCHEDULES;
    const activeCount = ctx.store
      .list<Item & { ownerPrincipalId?: string; deleted?: boolean }>(STORE_TABLES.schedules)
      .filter((s) => !s.deleted && s.ownerPrincipalId === policy.id).length;
    if (activeCount >= limit) {
      return {
        allowed: false,
        code: 'QUOTA_EXCEEDED',
        details: { kind: 'personal_schedules', limit, used: activeCount },
      };
    }
  }

  const mode = readTrimmed(input.mode) || (typeof existing?.mode === 'string' ? existing.mode : '');
  const targetId = readTrimmed(input.targetId) || (typeof existing?.targetId === 'string' ? existing.targetId : '');
  if (mode === 'bot') {
    const botMode = getBotGrantMode(policy, targetId);
    if (!targetId || !isBotReadable(botMode)) return { allowed: false, code: 'BOT_NOT_FOUND' };
    if (!isBotWritable(botMode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
    const sessionId = readTrimmed(input.sessionId);
    if (sessionId) {
      const check = ctx.checkSessionAccess(policy, targetId, sessionId, true);
      if (!check.allowed) return check;
      if (!canManageAllAuthorized) {
        const sess = ctx.store.get<Item & { ownerPrincipalId?: string }>(STORE_TABLES.bot_sessions, sessionId);
        const sessOwner = sess?.ownerPrincipalId?.trim() || OWNER_PRINCIPAL_ID;
        if (sessOwner !== policy.id) {
          return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'SESSION_OWNER_REQUIRED' } };
        }
      }
    }
    return { allowed: true };
  }
  if (mode === 'flow') {
    const flowMode = getFlowGrantMode(policy, targetId);
    if (!targetId || flowMode === 'none') return { allowed: false, code: 'FLOW_NOT_FOUND' };
    if (flowMode !== 'run') return { allowed: false, code: 'ACL_FORBIDDEN' };
    return { allowed: true };
  }
  return { allowed: false, code: 'INVALID_INPUT', details: { field: 'mode' } };
};

export const evalScheduleDeletePolicy: RpcAclEvaluator = (ctx, policy, input) => {
  const canManageAllAuthorized = policy.capabilities.entityManagement?.schedules === true;
  const canManagePersonal = policy.flows.canManagePersonalSchedules === true;
  if (!canManageAllAuthorized && !canManagePersonal) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'canManagePersonalSchedules' } };
  }
  const scheduleId = readTrimmed(input.scheduleId) || readTrimmed(input.id);
  const existing = scheduleId
    ? ctx.store.get<Item & Data & { ownerPrincipalId?: string }>(STORE_TABLES.schedules, scheduleId)
    : undefined;
  if (!existing || existing.deleted || !ctx.isScheduleReadable(policy, existing)) {
    return { allowed: false, code: 'SCHEDULE_NOT_FOUND' };
  }
  if (!canManageAllAuthorized && !isScheduleOwnedByPrincipal(policy, existing)) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'SCHEDULE_OWNER_REQUIRED' } };
  }
  return { allowed: true };
};

export const evalDelegatedFlowManagePolicy: RpcAclEvaluator = (ctx, policy, input, action) => {
  if (policy.capabilities.entityManagement?.flows !== true) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'entityManagement.flows' } };
  }
  if (
    action === 'flows.templates' ||
    action === 'flows.importFile' ||
    action === 'flowGroups.create' ||
    action === 'flowGroups.rename' ||
    action === 'flowGroups.reorder' ||
    action === 'flowGroups.delete'
  ) {
    return { allowed: true };
  }
  if (action === 'flowGroups.assign') {
    const flowId = ctx.readFlowId(input);
    if (!flowId || getFlowGrantMode(policy, flowId) !== 'run') {
      return { allowed: false, code: 'FLOW_NOT_FOUND' };
    }
    return { allowed: true };
  }
  if (action === 'remote.flowSave') {
    const flowId = ctx.readFlowId(input);
    if (!flowId) return { allowed: true }; // Creating a new flow (auto-granted 'run' to creator).
    return getFlowGrantMode(policy, flowId) === 'run' ? { allowed: true } : { allowed: false, code: 'FLOW_NOT_FOUND' };
  }
  if (action.startsWith('flows.retrospective.')) {
    const suggestionId = readTrimmed(input.suggestionId) || readTrimmed(input.id);
    if (suggestionId) {
      const suggestion = ctx.store.get<Item & { flowId?: string }>(
        STORE_TABLES.flow_optimization_suggestions,
        suggestionId,
      );
      if (!suggestion?.flowId || getFlowGrantMode(policy, suggestion.flowId) !== 'run') {
        return { allowed: false, code: 'FLOW_NOT_FOUND' };
      }
    } else {
      const flowId = ctx.readFlowId(input);
      if (flowId && getFlowGrantMode(policy, flowId) !== 'run') {
        return { allowed: false, code: 'FLOW_NOT_FOUND' };
      }
    }
    if (action === 'flows.retrospective.trigger' || action === 'flows.retrospective.handoffToBot') {
      return ctx.checkQuota(policy);
    }
    return { allowed: true };
  }
  const flowId = ctx.readFlowId(input);
  if (!flowId || getFlowGrantMode(policy, flowId) !== 'run') {
    return { allowed: false, code: 'FLOW_NOT_FOUND' };
  }
  if (action === 'flows.builder.send') {
    return ctx.checkQuota(policy);
  }
  return { allowed: true };
};

export const evalDelegatedGroupManagePolicy: RpcAclEvaluator = (ctx, policy, input, action) => {
  if (policy.capabilities.entityManagement?.groups !== true) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'entityManagement.groups' } };
  }
  const rawMembers = Array.isArray(input.memberBotIds)
    ? input.memberBotIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : undefined;
  if (rawMembers && rawMembers.some((botId) => !isBotReadable(getBotGrantMode(policy, botId)))) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'UNAUTHORIZED_MEMBER_BOT' } };
  }
  if (action === 'groupChats.createFromBot') {
    const botId = ctx.readBotId(input);
    if (!botId || !isBotWritable(getBotGrantMode(policy, botId))) {
      return { allowed: false, code: 'BOT_NOT_FOUND' };
    }
    return { allowed: true };
  }
  const groupChatId = ctx.readGroupChatId(input);
  if (action === 'groupChats.save' && !groupChatId) {
    // Creating a new group chat: require at least one authorized member BOT.
    if (!rawMembers || filterAuthorizedGroupMembers(policy, rawMembers, true).length === 0) {
      return { allowed: false, code: 'ACL_FORBIDDEN' };
    }
    return { allowed: true };
  }
  const base = ctx.checkGroupChatReadable(policy, groupChatId);
  if (!base.allowed) return base;
  const mode = getGroupGrantMode(policy, groupChatId);
  if (!isGroupWritable(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
  return { allowed: true };
};

export const evalDelegatedProjectManagePolicy: RpcAclEvaluator = (ctx, policy, input, action) => {
  if (policy.capabilities.entityManagement?.projects !== true) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'entityManagement.projects' } };
  }
  const projectId = readTrimmed(input.projectId) || readTrimmed(input.id);
  const mode = projectId ? getProjectGrantMode(policy, projectId) : 'none';
  if (!projectId || mode === 'none') return { allowed: false, code: 'PROJECT_NOT_FOUND' };
  if (!isProjectManager(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };
  // Never allow binding unauthorized BOTs/Groups/Flows into a managed project.
  if (action === 'projects.linkEntity' || action === 'projects.unlinkEntity') {
    const entityKind = readTrimmed(input.entityKind);
    const entityId = readTrimmed(input.entityId);
    if (entityKind === 'bot' && (!entityId || !isBotReadable(getBotGrantMode(policy, entityId)))) {
      return { allowed: false, code: 'BOT_NOT_FOUND' };
    }
    if (entityKind === 'group' && (!entityId || !isGroupReadable(getGroupGrantMode(policy, entityId)))) {
      return { allowed: false, code: 'GROUP_NOT_FOUND' };
    }
    if (entityKind === 'flow' && (!entityId || getFlowGrantMode(policy, entityId) === 'none')) {
      return { allowed: false, code: 'FLOW_NOT_FOUND' };
    }
  }
  return { allowed: true };
};

export const DELEGATED_FLOW_MANAGE_ACTIONS = [
  'flowGroups.create',
  'flowGroups.rename',
  'flowGroups.reorder',
  'flowGroups.assign',
  'flowGroups.delete',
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
  'flows.builder.getState',
  'flows.builder.send',
  'flows.builder.clear',
  'flows.exportFile',
  'flows.importFile',
  'remote.flowSave',
  'remote.flowArchive',
  'remote.flowRestore',
  'remote.flowDelete',
] as const;

export const DELEGATED_GROUP_MANAGE_ACTIONS = [
  'groupChats.save',
  'groupChats.updateMembers',
  'groupChats.archive',
  'groupChats.restore',
  'groupChats.deletePreview',
  'groupChats.delete',
  'groupChats.createFromBot',
] as const;

export const DELEGATED_PROJECT_MANAGE_ACTIONS = [
  'projects.update',
  'projects.archive',
  'projects.linkEntity',
  'projects.unlinkEntity',
  'projects.automations.approve',
  'projects.memory.put',
  'projects.memory.delete',
  'projects.memory.proposals.apply',
  'projects.memory.proposals.reject',
  'projects.files.togglePin',
  'projects.index.rebuild',
] as const;

export const HOST_UPDATES_ACTIONS = [
  'hostUpdates.getState',
  'hostUpdates.check',
  'hostUpdates.download',
  'hostUpdates.install',
  'hostUpdates.cancelPendingRestart',
  'settings.getOverview',
] as const;

export const DELEGATED_MANAGEMENT_RPC_RULES: Readonly<Record<string, RpcAclRule>> = {
  ...Object.fromEntries(
    DELEGATED_FLOW_MANAGE_ACTIONS.map((a) => [a, { kind: 'custom' as const, evaluate: evalDelegatedFlowManagePolicy }]),
  ),
  ...Object.fromEntries(
    DELEGATED_GROUP_MANAGE_ACTIONS.map((a) => [
      a,
      { kind: 'custom' as const, evaluate: evalDelegatedGroupManagePolicy },
    ]),
  ),
  ...Object.fromEntries(
    DELEGATED_PROJECT_MANAGE_ACTIONS.map((a) => [
      a,
      { kind: 'custom' as const, evaluate: evalDelegatedProjectManagePolicy },
    ]),
  ),
  ...Object.fromEntries(
    HOST_UPDATES_ACTIONS.map((a) => [a, { kind: 'custom' as const, evaluate: evalHostUpdatesPolicy }]),
  ),
  'schedules.readiness': {
    kind: 'custom',
    evaluate: (_ctx, policy) =>
      policy.capabilities.entityManagement?.schedules === true || policy.flows.canManagePersonalSchedules === true
        ? { allowed: true }
        : { allowed: false, code: 'ACL_FORBIDDEN' },
  },
  'remote.scheduleSave': { kind: 'custom', evaluate: evalScheduleSavePolicy },
  'remote.scheduleDelete': { kind: 'custom', evaluate: evalScheduleDeletePolicy },
  'skills.listForExecutor': { kind: 'custom', evaluate: evalSkillListForExecutorPolicy },
};

export function isScheduleOwnedOrReadableByPolicy(store: Store, policy: PrincipalAclPolicy, rule: Data): boolean {
  if (isScheduleOwnedByPrincipal(policy, rule)) return true;
  // Shared schedules visibility still delegates to existing bot/flow grant checks.
  const ownerId = readScheduleOwner(rule);
  if (ownerId !== OWNER_PRINCIPAL_ID && ownerId !== policy.id) return false;
  void store;
  return true;
}
