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

function readStringArray(val: unknown): string[] | undefined {
  if (!Array.isArray(val)) return undefined;
  return val.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim());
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

export const evalSkillListForExecutorPolicy: RpcAclEvaluator = (_ctx, policy, input) => {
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

export const evalMemoryRecordReadPolicy: RpcAclEvaluator = (ctx, policy, input, action) => {
  const botId = ctx.readBotId(input);
  if (!botId || !isBotReadable(getBotGrantMode(policy, botId))) {
    return { allowed: false, code: 'BOT_NOT_FOUND' };
  }
  if (!canAccessBotMemory(policy, botId)) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { capability: 'memoryAccess' } };
  }
  // Curation history & undo preview contain Owner BOT-wide memory text; never expose under `member_isolated`.
  if (
    policy.capabilities.memoryAccess === 'member_isolated' &&
    (action === 'memory.curationHistory' ||
      action === 'memory.previewUndoCurationBatch' ||
      action === 'memory.curationSettings')
  ) {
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
    if (!ctx.isScheduleReadable(policy, existing)) {
      return { allowed: false, code: 'SCHEDULE_NOT_FOUND' };
    }
    const existingOwner = readScheduleOwner(existing);
    if (!canManageAllAuthorized && existingOwner !== policy.id) {
      return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'SCHEDULE_OWNER_REQUIRED' } };
    }
    // Even with `entityManagement.schedules`, non-owners cannot rewrite Owner-owned schedule instructions/inputs
    // (which would execute with Owner privileges on the next cron tick).
    if (existingOwner === OWNER_PRINCIPAL_ID) {
      const nextInstr = typeof input.instruction === 'string' ? input.instruction.trim() : undefined;
      const prevInstr = typeof existing.instruction === 'string' ? existing.instruction.trim() : undefined;
      if (nextInstr !== undefined && nextInstr !== prevInstr) {
        return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'OWNER_SCHEDULE_PAYLOAD_LOCKED' } };
      }
      if (Object.hasOwn(input, 'input') && JSON.stringify(input.input ?? {}) !== JSON.stringify(existing.input ?? {})) {
        return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'OWNER_SCHEDULE_PAYLOAD_LOCKED' } };
      }
    }
  } else if (!canManageAllAuthorized) {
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
  if (action === 'flows.templates' || action === 'flows.importFile' || action === 'flowGroups.create') {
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
    if (!flowId) return { allowed: true };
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
      if (!flowId || getFlowGrantMode(policy, flowId) !== 'run') {
        return { allowed: false, code: 'FLOW_NOT_FOUND' };
      }
    }
    if (action === 'flows.retrospective.handoffToBot') {
      const targetBotId = readTrimmed(input.botId);
      if (!targetBotId || !isBotReadable(getBotGrantMode(policy, targetBotId))) {
        return { allowed: false, code: 'BOT_NOT_FOUND' };
      }
      if (!isBotWritable(getBotGrantMode(policy, targetBotId))) {
        return { allowed: false, code: 'ACL_FORBIDDEN' };
      }
      const targetSessionId = readTrimmed(input.sessionId);
      if (targetSessionId) {
        const sessCheck = ctx.checkSessionAccess(policy, targetBotId, targetSessionId, true);
        if (!sessCheck.allowed) return sessCheck;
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
  const rawMembers = readStringArray(input.memberBotIds);
  if (rawMembers?.some((botId) => !isBotWritable(getBotGrantMode(policy, botId)))) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'UNAUTHORIZED_MEMBER_BOT' } };
  }
  const addBotIds = readStringArray(input.addBotIds);
  if (addBotIds?.some((botId) => !isBotWritable(getBotGrantMode(policy, botId)))) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'UNAUTHORIZED_MEMBER_BOT' } };
  }
  const removeBotIds = readStringArray(input.removeBotIds);
  if (removeBotIds?.some((botId) => !isBotReadable(getBotGrantMode(policy, botId)))) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'UNAUTHORIZED_MEMBER_BOT' } };
  }
  const requestedLeadBotId = readTrimmed(input.leadBotId);
  if (requestedLeadBotId && !isBotReadable(getBotGrantMode(policy, requestedLeadBotId))) {
    return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'UNAUTHORIZED_MEMBER_BOT' } };
  }

  if (action === 'groupChats.createFromBot') {
    const sourceBotId = readTrimmed(input.sourceBotId);
    const aliasBotId = readTrimmed(input.botId);
    if (sourceBotId && aliasBotId && sourceBotId !== aliasBotId) {
      return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'CONFLICTING_BOT_IDS' } };
    }
    const targetBotId = sourceBotId || aliasBotId;
    if (!targetBotId || !isBotReadable(getBotGrantMode(policy, targetBotId))) {
      return { allowed: false, code: 'BOT_NOT_FOUND' };
    }
    if (!isBotWritable(getBotGrantMode(policy, targetBotId))) {
      return { allowed: false, code: 'ACL_FORBIDDEN' };
    }
    const sourceSessionId = readTrimmed(input.sourceSessionId);
    if (sourceSessionId) {
      const sessCheck = ctx.checkSessionAccess(policy, targetBotId, sourceSessionId, false);
      if (!sessCheck.allowed) return sessCheck;
    }
    return { allowed: true };
  }

  const groupChatId = ctx.readGroupChatId(input);
  if (action === 'groupChats.save' && !groupChatId) {
    if (!rawMembers || filterAuthorizedGroupMembers(policy, rawMembers, true).length === 0) {
      return { allowed: false, code: 'ACL_FORBIDDEN' };
    }
    return { allowed: true };
  }
  const base = ctx.checkGroupChatReadable(policy, groupChatId);
  if (!base.allowed) return base;
  const mode = getGroupGrantMode(policy, groupChatId);
  if (!isGroupWritable(mode)) return { allowed: false, code: 'ACL_FORBIDDEN' };

  // Prevent overwriting/removing hidden Owner BOTs when editing an existing group chat via `groupChats.save`.
  if (action === 'groupChats.save' && rawMembers) {
    const existingGroup = ctx.store.get<Item & { memberBotIds?: string[] }>(STORE_TABLES.group_chats, groupChatId);
    const hiddenExisting = (existingGroup?.memberBotIds ?? []).filter(
      (botId) => !isBotReadable(getBotGrantMode(policy, botId)),
    );
    if (hiddenExisting.length > 0) {
      return { allowed: false, code: 'ACL_FORBIDDEN', details: { reason: 'HIDDEN_GROUP_MEMBERS_PRESENT' } };
    }
  }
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

  if (action === 'projects.update') {
    const patch = (input.patch && typeof input.patch === 'object' ? input.patch : input) as Data;
    if (Object.hasOwn(patch, 'extraReadPaths') || Object.hasOwn(input, 'extraReadPaths')) {
      return { allowed: false, code: 'ACL_FORBIDDEN', details: { field: 'extraReadPaths' } };
    }
    if (Object.hasOwn(patch, 'immutableDirs') || Object.hasOwn(input, 'immutableDirs')) {
      return { allowed: false, code: 'ACL_FORBIDDEN', details: { field: 'immutableDirs' } };
    }
    const leadBotId = readTrimmed(patch.leadBotId) || readTrimmed(input.leadBotId);
    if (leadBotId && !isBotReadable(getBotGrantMode(policy, leadBotId))) {
      return { allowed: false, code: 'BOT_NOT_FOUND' };
    }
  }

  if (action === 'projects.linkEntity' || action === 'projects.unlinkEntity') {
    const primaryKind = readTrimmed(input.entityKind);
    const aliasKind = readTrimmed(input.kind);
    if (primaryKind && aliasKind && primaryKind !== aliasKind) {
      return { allowed: false, code: 'ACL_FORBIDDEN', details: { field: 'entityKind' } };
    }
    const entityKind = primaryKind || aliasKind;
    const entityId = readTrimmed(input.entityId);
    if (entityKind === 'bot') {
      if (!entityId || !isBotReadable(getBotGrantMode(policy, entityId))) {
        return { allowed: false, code: 'BOT_NOT_FOUND' };
      }
    } else if (entityKind === 'group') {
      if (!entityId || !isGroupReadable(getGroupGrantMode(policy, entityId))) {
        return { allowed: false, code: 'GROUP_NOT_FOUND' };
      }
    } else if (entityKind === 'flow') {
      if (!entityId || getFlowGrantMode(policy, entityId) === 'none') {
        return { allowed: false, code: 'FLOW_NOT_FOUND' };
      }
    } else {
      return { allowed: false, code: 'INVALID_INPUT', details: { field: 'entityKind' } };
    }
  }
  return { allowed: true };
};

export const DELEGATED_FLOW_MANAGE_ACTIONS = [
  'flowGroups.create',
  'flowGroups.assign',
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
  const ownerId = readScheduleOwner(rule);
  if (ownerId !== OWNER_PRINCIPAL_ID && ownerId !== policy.id) return false;
  void store;
  return true;
}

/**
 * Automatically grants the creating non-owner principal access to a newly created
 * Group Chat (`groupChats.save` / `groupChats.createFromBot`) or imported Flow
 * (`flows.importFile`) so the creator never loses access to their own new entity.
 */
export function autoGrantCreatedDelegatedEntity(params: {
  action: string;
  input: Data;
  value: unknown;
  policy: PrincipalAclPolicy;
  aclStore: {
    resolvePolicy(id: string): PrincipalAclPolicy;
    savePrincipal(input: {
      id: string;
      expectedVersion: number;
      displayName: string;
      preset: PrincipalAclPolicy['preset'];
      groups?: PrincipalAclPolicy['groups'];
      flows?: PrincipalAclPolicy['flows'];
    }): PrincipalAclPolicy;
  };
  notifyAclChanged: (principalId: string) => void;
}): void {
  const { action, input, value, policy, aclStore, notifyAclChanged } = params;
  if (policy.id === OWNER_PRINCIPAL_ID || policy.preset === 'owner') return;
  if (!value || typeof value !== 'object') return;
  const val = value as { id?: unknown; groupChat?: { id?: unknown }; flow?: { id?: unknown } };

  const grantGroup =
    (action === 'groupChats.save' && !readTrimmed(input.id) && !readTrimmed(input.groupChatId)) ||
    action === 'groupChats.createFromBot';
  if (grantGroup) {
    const newGroupId = readTrimmed(val.id) || readTrimmed(val.groupChat?.id);
    if (!newGroupId) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const latest = aclStore.resolvePolicy(policy.id);
        aclStore.savePrincipal({
          id: latest.id,
          expectedVersion: latest.version,
          displayName: latest.displayName,
          preset: latest.preset,
          groups: {
            defaultMode: latest.groups?.defaultMode ?? 'none',
            grants: { ...(latest.groups?.grants ?? {}), [newGroupId]: 'chat_shared' },
          },
        });
        notifyAclChanged(policy.id);
        return;
      } catch {
        // Retry optimistic version conflict up to 3 attempts.
      }
    }
    return;
  }

  if (action === 'flows.importFile') {
    const newFlowId = readTrimmed(val.id) || readTrimmed(val.flow?.id);
    if (!newFlowId) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const latest = aclStore.resolvePolicy(policy.id);
        aclStore.savePrincipal({
          id: latest.id,
          expectedVersion: latest.version,
          displayName: latest.displayName,
          preset: latest.preset,
          flows: {
            ...latest.flows,
            grants: { ...latest.flows.grants, [newFlowId]: 'run' },
          },
        });
        notifyAclChanged(policy.id);
        return;
      } catch {
        // Retry optimistic version conflict up to 3 attempts.
      }
    }
  }
}
