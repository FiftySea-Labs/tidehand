import type { ScheduleChannelDelivery } from '@tidehand/remote-protocol';
import { randomUUID } from 'node:crypto';
import type { ControlActionSummaryMeta } from '@tidehand/i18n';
import {
  type Data,
  type Execution,
  HostError,
  type Item,
  type ObjectRef,
  type Run,
  type Store,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { hasFlowExternalDirectoryBinding } from '../policy/flow-directory-scope';
import {
  type CallerBotPrivilegeLike,
  evaluateScheduleReadiness,
  inspectFlowStaticDelegationRisk,
} from '../policy/schedule-readiness';
import { isShellAllowed } from '../policy/shell-policy';
import type { TrustedSafetyFloorCategory } from '../policy/trusted-policy';
import { isOwnerPolicy, type PrincipalAclPolicy } from '../remote/acl';
import { nextPoint } from '../schedules/calendar';
import { resolveValidatedScheduleEndAt, resolveValidatedScheduleMaxRuns } from '../schedules/end-time-and-cleanup';
import { listUnifiedScheduleOccurrences } from '../schedules/occurrence-history';
import { evaluateToolApprovalPolicy, fromApprovalDecision } from '../tools/approval-middleware';
import type { Flows } from './flows';
import { executeScheduleComplete } from './schedule-complete-tool';
import {
  assertNonOwnerFlowScheduleTarget,
  assertNonOwnerPersonalScheduleQuota,
  assertWritableRule,
  canNonOwnerMutateSchedules,
  canNonOwnerToggleRule,
  formatOccurrenceWithRun,
  getActiveRule,
  isCrossObjectScheduleRule,
  isScheduleAccessibleToPrincipal,
  localTimeZone,
  optionalTimingFields,
  ownsSchedule,
  previewNextRuns,
  resolveRequestedExternalChannels,
  resolveRequestedSchedulePreRunGuard,
  resolveScheduleRule,
  resolveTargetMeta,
  resolveTimingWithDefaults,
  selectNonOwnerScheduleSpecs,
  stripStaleTimingFields,
  type ScheduleOccurrenceRecord,
  type ScheduleRuleRecord,
  summarizeRule,
} from './schedule-tool-helpers';
import {
  ALL_SCHEDULE_SPECS,
  SCHEDULE_COMPLETE_SPEC,
  SCHEDULE_CREATE_SPEC,
  SCHEDULE_DELETE_SPEC,
  SCHEDULE_GET_SPEC,
  SCHEDULE_LIST_SPEC,
  SCHEDULE_RUN_NOW_SPEC,
  SCHEDULE_SET_ENABLED_SPEC,
  SCHEDULE_UPDATE_SPEC,
  scheduleCompleteSchema,
  scheduleCreateSchema,
  scheduleDeleteSchema,
  scheduleGetSchema,
  scheduleListSchema,
  scheduleRunNowSchema,
  scheduleSetEnabledSchema,
  scheduleUpdateSchema,
} from './schedule-tool-specs';
import { type BuiltinToolSpec, parseToolArguments } from './tool-registry';
import {
  extractPreservedParentOrigin,
  isExternalGroupChannel,
  isInteractiveBotMessage,
  isNonOwnerChannelOrigin,
  isNonOwnerRun,
} from './trusted-policy';

export type { ScheduleRuleRecord };
export * from './schedule-tool-specs';

export interface ScheduleRunNowOptions {
  expectedVersion?: number;
  origin?: Data;
}

export interface ScheduleToolHooks {
  onScheduleChanged?(scheduleId: string, exemptRunId?: string): void;
  onRunNow?(scheduleId: string, requestId: string, options?: ScheduleRunNowOptions): { id?: string; runId?: string };
  recordControlAction?(entry: {
    runId: string;
    botId: string;
    sessionId?: string;
    kind: 'schedule_create' | 'schedule_update' | 'schedule_set_enabled';
    targetId: string;
    targetName: string;
    summary: string;
    summaryMeta?: ControlActionSummaryMeta;
    beforeSnapshot?: Data;
    afterVersion: number;
  }): { id: string };
}

// ---------------------------------------------------------------------------
// Schedule Tool Exposure
// ---------------------------------------------------------------------------

/**
 * Returns the schedule management tools permitted for the current run context.
 * Anti-recursion guard: schedule-triggered runs cannot create or mutate arbitrary
 * schedules; they can inspect schedules and pause/delete only their own rule.
 */
export function scheduleSpecsForRun(run: Run, principalPolicy?: PrincipalAclPolicy): BuiltinToolSpec[] {
  if (
    run.request.trigger === 'follow_up' ||
    run.request.trigger === 'memory_review' ||
    run.request.trigger === 'memory_curation'
  ) {
    return [];
  }
  // SEC-03: External IM non-owner guests and external IM group chats must not read or mutate schedules.
  if (isNonOwnerChannelOrigin(run.request.origin) || isExternalGroupChannel(run)) return [];
  // Read-only triggers (flow runs, delegated object calls, read-only proactive check-ins)
  // never receive mutating schedule tools, regardless of whether the caller is owner or shared member.
  if (
    run.request.executor.kind !== 'bot' ||
    run.request.trigger === 'object_call' ||
    run.request.origin?.readOnlyOnly === true
  ) {
    return [SCHEDULE_LIST_SPEC, SCHEDULE_GET_SPEC];
  }
  if (principalPolicy && !isOwnerPolicy(principalPolicy)) {
    return selectNonOwnerScheduleSpecs(principalPolicy, isInteractiveBotMessage(run), {
      list: SCHEDULE_LIST_SPEC,
      get: SCHEDULE_GET_SPEC,
      create: SCHEDULE_CREATE_SPEC,
      update: SCHEDULE_UPDATE_SPEC,
      setEnabled: SCHEDULE_SET_ENABLED_SPEC,
      del: SCHEDULE_DELETE_SPEC,
      runNow: SCHEDULE_RUN_NOW_SPEC,
    });
  }
  if (isInteractiveBotMessage(run)) {
    return [...ALL_SCHEDULE_SPECS];
  }
  if (run.request.trigger === 'schedule' || run.request.trigger === 'schedule_trial') {
    return [
      SCHEDULE_LIST_SPEC,
      SCHEDULE_GET_SPEC,
      SCHEDULE_SET_ENABLED_SPEC,
      SCHEDULE_COMPLETE_SPEC,
      SCHEDULE_DELETE_SPEC,
    ];
  }
  return [];
}

function evaluateHighRiskScheduleTarget(params: {
  store: Store;
  mode: 'bot' | 'flow';
  callerBotId: string;
  callerBotRecord?: CallerBotPrivilegeLike;
  callerWorkspace?: string;
  targetId: string;
  targetFlow?: ReturnType<Flows['active']>;
  flowInput?: Data;
}): boolean {
  if (params.mode === 'bot') return params.targetId !== params.callerBotId;
  const flow = params.targetFlow;
  if (!flow) return true;
  const flowDelegationRisk = inspectFlowStaticDelegationRisk(params.store, flow, params.callerBotRecord);
  const callerHasShell = isShellAllowed('bot', params.callerBotRecord);
  const flowHasShell = isShellAllowed('flow', flow);
  return (
    flow.allowWorkspaceWrite === true ||
    (flowHasShell && !callerHasShell) ||
    flow.permissionPolicy === 'trusted' ||
    hasFlowExternalDirectoryBinding(flow, params.callerWorkspace, params.flowInput) ||
    flowDelegationRisk.hasCrossObjectBinding ||
    flowDelegationRisk.escalatesPrivilege
  );
}

function resolveCallerBot(store: Store, botId: string) {
  const record = store.get<
    Item & {
      name?: string;
      workspacePath?: string;
      permissionPolicy?: 'ask' | 'workspace_auto' | 'trusted';
      allowShell?: boolean;
    }
  >(STORE_TABLES.bots, botId);
  const workspacePath =
    typeof record?.workspacePath === 'string' && record.workspacePath.trim() ? record.workspacePath.trim() : undefined;
  return { record, workspacePath };
}

function resolveScheduleMutationApproval(params: {
  baseTier: BuiltinToolSpec['approvalTier'];
  highRisk: boolean;
  trustedAutoApprove: boolean;
  directApply: boolean;
  nonOwner: boolean;
  isGroupChannel: boolean;
  destinationOverride: string;
  sensitiveReason: string;
}) {
  const decision = evaluateToolApprovalPolicy({
    approvalTier: params.highRisk ? 'L3_destructive' : params.baseTier,
    ctx: {
      trustedAutoApprove: params.trustedAutoApprove,
      directApplyAllowed: params.directApply,
      nonOwnerRun: params.nonOwner,
      isGroupChannel: params.isGroupChannel,
    },
    allowDirectApplyWithUndo: !params.highRisk,
    destructive: params.highRisk,
    ...(params.highRisk ? { safetyFloorCategory: 'privilege_escalation' as const } : {}),
  });
  return {
    requiresApproval: decision.requiresApproval,
    options: {
      destinationOverride: params.destinationOverride,
      sensitiveReason: params.sensitiveReason,
      ...(params.highRisk ? fromApprovalDecision(decision) : {}),
    },
  };
}

export async function executeScheduleTool(
  store: Store,
  flows: Flows,
  execution: Execution,
  name: string,
  rawInput: Data,
  intent: () => void,
  approveAction: (
    toolName: string,
    previewPayload: Data,
    options: {
      destinationOverride: string;
      sensitiveReason?: string;
      destructive?: boolean;
      riskLevel?: 'low' | 'medium' | 'high';
      approvalType?: string;
      safetyFloorCategory?: TrustedSafetyFloorCategory;
      nonBypassableOnTrustedUpgrade?: boolean;
    },
  ) => Promise<void>,
  hooks?: ScheduleToolHooks,
  principalPolicy?: PrincipalAclPolicy,
  directApply = false,
  trustedAutoApprove = false,
): Promise<Data> {
  const { run } = execution;
  const blockedExternalScheduleOrigin = isNonOwnerChannelOrigin(run.request.origin) || isExternalGroupChannel(run);
  const nonOwner = isNonOwnerRun(run, principalPolicy);

  // SEC-03: External IM non-owner guests and external IM group chats must never inspect or mutate schedules.
  if (blockedExternalScheduleOrigin) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  }

  // Defense-in-depth: read-only triggers must never invoke schedule mutation tools.
  const isReadOnlyScheduleTrigger =
    run.request.executor.kind !== 'bot' ||
    run.request.trigger === 'object_call' ||
    run.request.trigger === 'proactive' ||
    run.request.trigger === 'follow_up' ||
    run.request.trigger === 'memory_review' ||
    run.request.trigger === 'memory_curation';
  if (isReadOnlyScheduleTrigger && name !== SCHEDULE_LIST_SPEC.name && name !== SCHEDULE_GET_SPEC.name) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  }

  const isMutatingScheduleTool =
    name === SCHEDULE_CREATE_SPEC.name ||
    name === SCHEDULE_UPDATE_SPEC.name ||
    name === SCHEDULE_DELETE_SPEC.name ||
    name === SCHEDULE_RUN_NOW_SPEC.name;
  if (nonOwner && !canNonOwnerMutateSchedules(principalPolicy) && isMutatingScheduleTool) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  }

  if (name === SCHEDULE_LIST_SPEC.name) {
    const input = parseToolArguments(name, scheduleListSchema, rawInput, SCHEDULE_LIST_SPEC.inputSchema);
    const isSelfOnlyRun = run.request.executor.kind !== 'bot' || run.request.trigger === 'object_call';
    const filterBotId = !isSelfOnlyRun ? input.botId : undefined;
    const filterFlowId = !isSelfOnlyRun ? input.flowId : undefined;
    const modeFilter = input.mode ?? 'all';
    const scope = isSelfOnlyRun ? 'self' : (input.scope ?? (filterBotId || filterFlowId ? 'all' : 'self'));
    const includeDisabled = input.includeDisabled !== false;
    const includeArchived = input.includeArchived === true;
    const includeDeleted = input.includeDeleted === true;
    const allOccurrences = listUnifiedScheduleOccurrences(store, undefined, { principalPolicy });
    const latestBySchedule = new Map<string, ScheduleOccurrenceRecord>();
    for (const occ of allOccurrences) {
      if (!latestBySchedule.has(occ.scheduleId)) {
        latestBySchedule.set(occ.scheduleId, occ);
      }
    }
    const rules = store
      .list<ScheduleRuleRecord>(STORE_TABLES.schedules)
      .filter((rule) => includeDeleted || !rule.deleted)
      .filter((rule) => includeArchived || !rule.archived || (includeDeleted && rule.deleted))
      .filter(
        (rule) =>
          includeDisabled || rule.enabled || (includeArchived && rule.archived) || (includeDeleted && rule.deleted),
      )
      .filter((rule) => scope === 'all' || ownsSchedule(run, rule))
      .filter((rule) => modeFilter === 'all' || rule.mode === modeFilter)
      .filter((rule) => !filterBotId || (rule.mode === 'bot' && rule.targetId === filterBotId))
      .filter((rule) => !filterFlowId || (rule.mode === 'flow' && rule.targetId === filterFlowId))
      .filter((rule) => isScheduleAccessibleToPrincipal(store, rule, principalPolicy))
      .sort((a, b) => {
        const aDel = a.deleted ? 1 : 0;
        const bDel = b.deleted ? 1 : 0;
        if (aDel !== bDel) return aDel - bDel;
        return (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity);
      })
      .slice(0, 50);

    intent();
    const items = rules.map((rule) => summarizeRule(store, rule, latestBySchedule.get(rule.id), principalPolicy));
    const hasTruncated = items.some((item) => item.instructionTruncated === true);
    return {
      schedules: items,
      count: items.length,
      ...(hasTruncated
        ? { note: 'One or more instructions were truncated; call schedule_get before calling schedule_update.' }
        : {}),
    };
  }

  if (name === SCHEDULE_GET_SPEC.name) {
    const input = parseToolArguments(name, scheduleGetSchema, rawInput, SCHEDULE_GET_SPEC.inputSchema);
    const { rule, matchedByPrefix, deleted } = resolveScheduleRule(
      store,
      run,
      input.scheduleId,
      'read',
      principalPolicy,
    );
    const recentOccurrences = listUnifiedScheduleOccurrences(store, undefined, {
      scheduleId: rule.id,
      limit: 5,
      principalPolicy,
    }).map((item) => formatOccurrenceWithRun(store, item, principalPolicy));
    const nextRuns = !deleted && rule.enabled ? previewNextRuns(rule, 3) : [];
    const targetMeta = resolveTargetMeta(store, rule);
    intent();
    return {
      schedule: {
        id: rule.id,
        version: rule.version,
        name: rule.name,
        mode: rule.mode,
        targetId: rule.targetId,
        ...targetMeta,
        ...(rule.sessionId ? { sessionId: rule.sessionId } : {}),
        enabled: rule.enabled,
        ...(deleted ? { deleted: true } : {}),
        frequency: rule.frequency,
        time: rule.time,
        timeZone: rule.timeZone,
        ...optionalTimingFields(rule),
        ...(rule.preRunGuard ? { preRunGuard: rule.preRunGuard } : {}),
        ...(rule.instruction !== undefined ? { instruction: rule.instruction } : {}),
        ...(rule.input ? { input: rule.input } : {}),
        ...(rule.nextAt !== undefined ? { nextAt: rule.nextAt } : {}),
        ...(rule.channelDelivery && !nonOwner ? { channelDelivery: rule.channelDelivery } : {}),
      },
      ...(deleted ? { deleted: true } : {}),
      ...(matchedByPrefix ? { matchedByPrefix: true } : {}),
      nextRuns,
      recentOccurrences,
    };
  }

  if (name === SCHEDULE_CREATE_SPEC.name) {
    if (run.request.executor.kind !== 'bot' || !isInteractiveBotMessage(run)) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    }
    const input = parseToolArguments(name, scheduleCreateSchema, rawInput, SCHEDULE_CREATE_SPEC.inputSchema);
    const mode = input.mode ?? 'bot';
    const timing = resolveTimingWithDefaults(input, localTimeZone());
    const enabled = input.enabled !== false;
    const now = Date.now();
    const firstPoint = enabled ? nextPoint(timing, now) : undefined;
    if (enabled && timing.frequency === 'once' && !firstPoint) {
      throw new HostError('SCHEDULE_DATE_PASSED');
    }

    const botId = run.request.executor.id;
    const { record: callerBotRecord, workspacePath: callerWorkspace } = resolveCallerBot(store, botId);
    let targetId = botId;
    let targetLabel = 'Current BOT';
    let sessionId: string | undefined;
    let validatedInput: Data | undefined;
    let targetFlow: ReturnType<Flows['active']> | undefined;

    if (mode === 'bot') {
      if (!input.instruction?.trim()) {
        throw new HostError('MISSING_SCHEDULE_INSTRUCTION', {
          field: 'instruction',
          hint: 'Provide a self-contained instruction describing what this BOT should do on each run.',
        });
      }
      const requestedBotId = input.targetBotId?.trim();
      const targetingOtherBot = Boolean(requestedBotId && requestedBotId !== botId);
      if (targetingOtherBot) {
        const isGroupChannel = run.request.origin?.kind === 'channel' && run.request.origin?.chatType === 'group';
        const isNativeGroupChat = run.request.origin?.isGroupChat === true || Boolean(run.request.target.groupChatId);
        if (nonOwner || isGroupChannel || isNativeGroupChat) {
          throw new HostError('TOOL_PERMISSION_REQUIRED', {
            toolName: name,
            reason: 'Creating schedules for another BOT is only permitted in an owner 1:1 conversation.',
          });
        }
        const targetBot = store.get<Item & { name?: string; archived?: boolean }>(STORE_TABLES.bots, requestedBotId!);
        if (!targetBot) throw new HostError('BOT_NOT_FOUND', { botId: requestedBotId });
        if (targetBot.archived === true) throw new HostError('BOT_ARCHIVED', { botId: requestedBotId });
        targetId = targetBot.id;
        targetLabel = typeof targetBot.name === 'string' ? `BOT · ${targetBot.name}` : `BOT · ${targetBot.id}`;
      } else {
        if (input.bindToCurrentSession !== false && typeof run.request.target.sessionId === 'string') {
          const session = store.get<
            Item & { botId?: string; archived?: boolean; deleted?: boolean; ownerPrincipalId?: string }
          >(STORE_TABLES.bot_sessions, run.request.target.sessionId);
          const sessionOwner = session?.ownerPrincipalId?.trim() || 'owner';
          const canBind = !nonOwner || (Boolean(principalPolicy?.id) && sessionOwner === principalPolicy!.id);
          if (canBind && session && session.botId === botId && session.archived !== true && session.deleted !== true) {
            sessionId = run.request.target.sessionId;
          }
        }
        targetLabel = typeof callerBotRecord?.name === 'string' ? `BOT · ${callerBotRecord.name}` : 'Current BOT';
      }
    } else {
      if (!input.flowId) {
        throw new HostError('INVALID_TOOL_ARGUMENTS', {
          toolName: name,
          field: 'flowId',
          reason: 'mode="flow" requires an active flowId from list_flows',
        });
      }
      if (nonOwner) assertNonOwnerFlowScheduleTarget(principalPolicy, input.flowId);
      targetFlow = flows.active(input.flowId);
      validatedInput = flows.prepareInput(targetFlow, input.input ?? {});
      targetId = targetFlow.id;
      targetLabel = `Flow · ${targetFlow.name}`;
    }

    const requestedGuard = resolveRequestedSchedulePreRunGuard({
      mode,
      rawPreRunGuard: input.preRunGuard,
      run,
      toolName: name,
      nonOwner,
      isExternalGroup: isExternalGroupChannel(run),
    });
    const highRiskScheduleTarget =
      requestedGuard.requiresHighRiskApproval ||
      evaluateHighRiskScheduleTarget({
        store,
        mode,
        callerBotId: botId,
        callerBotRecord,
        callerWorkspace,
        targetId,
        targetFlow,
        flowInput: validatedInput,
      });

    const boundSessionRecord = sessionId
      ? store.get<Item & { purpose?: string }>(STORE_TABLES.bot_sessions, sessionId)
      : undefined;
    const isBoundChannelSession = mode === 'bot' && boundSessionRecord?.purpose === 'channel';
    let channelDelivery: ScheduleChannelDelivery = isBoundChannelSession ? { mode: 'bound_channel' } : { mode: 'none' };
    let externalChannelLabels: string[] | undefined;
    if (input.pushToChannelIds !== undefined) {
      const resolvedChannels = resolveRequestedExternalChannels({
        store,
        run,
        toolName: name,
        nonOwner,
        isExternalGroup: isExternalGroupChannel(run),
        pushToChannelIds: input.pushToChannelIds,
      });
      channelDelivery = resolvedChannels.delivery;
      if (resolvedChannels.labels.length > 0) externalChannelLabels = resolvedChannels.labels;
    } else if (isBoundChannelSession) {
      externalChannelLabels = ['Current IM channel'];
    }

    const nextRuns = enabled ? previewNextRuns(timing, 3, now) : [];
    const approvalPreview: Data = {
      name: input.name,
      mode,
      target: targetLabel,
      ...(sessionId ? { delivery: 'current_conversation' } : {}),
      ...(externalChannelLabels ? { externalChannels: externalChannelLabels } : {}),
      frequency: timing.frequency,
      time: timing.time,
      timeZone: timing.timeZone,
      ...optionalTimingFields(timing),
      ...(requestedGuard.preRunGuard ? { preRunGuard: requestedGuard.preRunGuard } : {}),
      enabled,
      nextRuns: nextRuns.map((item) => item.local),
      ...(mode === 'bot'
        ? { instruction: input.instruction!.slice(0, 400) }
        : { flowId: targetId, input: validatedInput }),
    };

    const createApproval = resolveScheduleMutationApproval({
      baseTier: SCHEDULE_CREATE_SPEC.approvalTier,
      highRisk: highRiskScheduleTarget,
      trustedAutoApprove,
      directApply,
      nonOwner,
      isGroupChannel: isExternalGroupChannel(run),
      destinationOverride: `Schedule (${input.name} · ${targetLabel})`,
      sensitiveReason: 'SCHEDULE_CREATE_APPROVAL',
    });
    const requiresCreateApproval = createApproval.requiresApproval;
    if (requiresCreateApproval) {
      await approveAction(name, approvalPreview, createApproval.options);
    }

    const commitNow = Date.now();
    const resolvedEndAt = resolveValidatedScheduleEndAt({
      rawEndAt: input.endAt,
      frequency: timing.frequency,
      isAgentCaller: true,
      nowMs: commitNow,
    });
    const resolvedMaxRuns = resolveValidatedScheduleMaxRuns({
      rawMaxRuns: input.maxRuns,
      frequency: timing.frequency,
      isAgentCaller: true,
    });
    const rawPoint = enabled ? nextPoint(timing, commitNow) : undefined;
    const point = typeof resolvedEndAt === 'number' && rawPoint && rawPoint.at >= resolvedEndAt ? undefined : rawPoint;
    if (enabled && timing.frequency === 'once' && !point) {
      throw new HostError('SCHEDULE_DATE_PASSED');
    }

    intent();
    const canonicalOwner: ObjectRef = { kind: mode, id: targetId };
    const createdByCaller = canonicalOwner.kind !== 'bot' || canonicalOwner.id !== botId;
    if (nonOwner) assertNonOwnerPersonalScheduleQuota(store, principalPolicy);
    const rule: ScheduleRuleRecord = {
      id: randomUUID(),
      version: 1,
      owner: canonicalOwner,
      ...(nonOwner && principalPolicy?.id ? { ownerPrincipalId: principalPolicy.id } : {}),
      ...(createdByCaller ? { createdBy: { kind: 'bot', id: botId } } : {}),
      name: input.name,
      mode,
      targetId,
      ...(sessionId ? { sessionId } : {}),
      ...(mode === 'bot' ? { instruction: input.instruction!.trim() } : {}),
      ...(mode === 'flow' ? { input: validatedInput ?? {} } : {}),
      enabled,
      catchUp: input.catchUp === true && timing.frequency === 'once',
      ...(mode === 'bot' && input.silentByDefault === true ? { silentByDefault: true } : {}),
      ...(requestedGuard.preRunGuard ? { preRunGuard: requestedGuard.preRunGuard } : {}),
      ...(input.urgent !== undefined ? { urgent: input.urgent } : {}),
      ...(resolvedEndAt !== undefined ? { endAt: resolvedEndAt } : {}),
      ...(resolvedMaxRuns !== undefined ? { maxRuns: resolvedMaxRuns } : {}),
      channelDelivery,
      historyScope: input.historyScope === 'none' ? 'none' : 'recent',
      ...timing,
      point,
      nextAt: point?.at,
    };
    const saved = store.put<ScheduleRuleRecord>(STORE_TABLES.schedules, rule);
    const controlAction = !requiresCreateApproval
      ? hooks?.recordControlAction?.({
          runId: run.id,
          botId,
          sessionId: typeof run.request.target.sessionId === 'string' ? run.request.target.sessionId : undefined,
          kind: 'schedule_create',
          targetId: saved.id,
          targetName: saved.name,
          summary: `Created schedule "${saved.name}" (${saved.frequency}${saved.time ? ` ${saved.time}` : ''})`,
          summaryMeta: {
            op: 'created',
            schedule: {
              frequency: saved.frequency,
              ...(saved.date ? { date: saved.date } : {}),
              ...(saved.time ? { time: saved.time } : {}),
              ...(typeof saved.weekday === 'number' ? { weekday: saved.weekday } : {}),
              ...(typeof saved.minute === 'number' ? { minute: saved.minute } : {}),
              ...(typeof saved.dayOfMonth === 'number' ? { dayOfMonth: saved.dayOfMonth } : {}),
              ...(typeof saved.intervalMinutes === 'number' ? { intervalMinutes: saved.intervalMinutes } : {}),
              ...(saved.cronExpr ? { cronExpr: saved.cronExpr } : {}),
            },
          },
          afterVersion: saved.version,
        })
      : undefined;
    hooks?.onScheduleChanged?.(saved.id);
    const readiness = saved.enabled
      ? evaluateScheduleReadiness(store, { kind: saved.mode, id: saved.targetId })
      : undefined;
    return {
      created: true,
      scheduleId: saved.id,
      version: saved.version,
      name: saved.name,
      mode: saved.mode,
      enabled: saved.enabled,
      boundToCurrentSession: Boolean(saved.sessionId),
      ...(saved.preRunGuard ? { preRunGuard: saved.preRunGuard } : {}),
      channelDelivery: saved.channelDelivery,
      nextRuns: enabled ? previewNextRuns(saved, 3, commitNow) : [],
      ...(readiness && !readiness.ready ? { readiness } : {}),
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: true } : {}),
    };
  }

  if (name === SCHEDULE_UPDATE_SPEC.name) {
    if (run.request.executor.kind !== 'bot' || run.request.trigger !== 'bot_message') {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    }
    const input = parseToolArguments(name, scheduleUpdateSchema, rawInput, SCHEDULE_UPDATE_SPEC.inputSchema);
    const resolved = resolveScheduleRule(store, run, input.scheduleId, 'mutate', principalPolicy);
    const existing = resolved.rule;
    assertWritableRule(run, existing, name, principalPolicy);
    if (resolved.deleted) {
      throw new HostError('SCHEDULE_DELETED', {
        scheduleId: existing.id,
        name: existing.name,
        mode: existing.mode,
      });
    }

    const nextFrequency = input.frequency ?? existing.frequency;
    const baseTiming = stripStaleTimingFields(existing, nextFrequency);
    const mergedTiming = resolveTimingWithDefaults(
      {
        frequency: nextFrequency,
        time: input.time ?? (typeof baseTiming.time === 'string' ? baseTiming.time : undefined),
        date: input.date ?? (typeof baseTiming.date === 'string' ? baseTiming.date : undefined),
        weekday: input.weekday ?? (typeof baseTiming.weekday === 'number' ? baseTiming.weekday : undefined),
        minute: input.minute ?? (typeof baseTiming.minute === 'number' ? baseTiming.minute : undefined),
        dayOfMonth: input.dayOfMonth ?? (typeof baseTiming.dayOfMonth === 'number' ? baseTiming.dayOfMonth : undefined),
        intervalMinutes:
          input.intervalMinutes ??
          (typeof baseTiming.intervalMinutes === 'number' ? baseTiming.intervalMinutes : undefined),
        cronExpr: input.cronExpr ?? (typeof baseTiming.cronExpr === 'string' ? baseTiming.cronExpr : undefined),
        timeZone: input.timeZone ?? existing.timeZone,
      },
      existing.timeZone,
    );

    const nextName = input.name ?? existing.name;
    const nextInstruction = existing.mode === 'bot' ? (input.instruction ?? existing.instruction) : undefined;
    if (existing.mode === 'bot' && !nextInstruction?.trim()) {
      throw new HostError('MISSING_SCHEDULE_INSTRUCTION', { field: 'instruction' });
    }

    const callerBotId = run.request.executor.id;
    let nextSessionId = existing.sessionId;
    if (existing.mode === 'bot' && input.bindToCurrentSession !== undefined) {
      if (existing.targetId !== callerBotId) {
        throw new HostError('INVALID_FIELD', {
          field: 'bindToCurrentSession',
          reason: 'Cannot change session binding on another BOT schedule.',
        });
      }
      if (input.bindToCurrentSession) {
        if (typeof run.request.target.sessionId === 'string') {
          nextSessionId = run.request.target.sessionId;
        }
      } else {
        nextSessionId = undefined;
      }
    }

    let nextFlowInput = existing.input;
    let targetFlow: ReturnType<Flows['active']> | undefined;
    if (existing.mode === 'flow') {
      if (input.input !== undefined) {
        targetFlow = flows.active(existing.targetId);
        nextFlowInput = flows.prepareInput(targetFlow, input.input);
      } else {
        try {
          targetFlow = flows.active(existing.targetId);
        } catch {
          targetFlow = undefined;
        }
      }
    }

    let nextChannelDelivery = existing.channelDelivery;
    let nextExternalChannelLabels: string[] | undefined;
    if (input.pushToChannelIds !== undefined) {
      const resolvedChannels = resolveRequestedExternalChannels({
        store,
        run,
        toolName: name,
        nonOwner,
        isExternalGroup: isExternalGroupChannel(run),
        pushToChannelIds: input.pushToChannelIds,
      });
      nextChannelDelivery = resolvedChannels.delivery;
      nextExternalChannelLabels = resolvedChannels.labels;
    } else if (nextChannelDelivery?.mode === 'bound_channel') {
      const boundSess = nextSessionId
        ? store.get<Item & { purpose?: string }>(STORE_TABLES.bot_sessions, nextSessionId)
        : undefined;
      if (existing.mode !== 'bot' || boundSess?.purpose !== 'channel') {
        nextChannelDelivery = { mode: 'none' };
      }
    }

    const requestedUpdateGuard =
      input.preRunGuard !== undefined
        ? resolveRequestedSchedulePreRunGuard({
            mode: existing.mode,
            rawPreRunGuard: input.preRunGuard,
            run,
            toolName: name,
            nonOwner,
            isExternalGroup: isExternalGroupChannel(run),
          })
        : undefined;
    const nextPreRunGuard = requestedUpdateGuard ? requestedUpdateGuard.preRunGuard : existing.preRunGuard;
    const { record: callerBotRecord, workspacePath: callerWorkspace } = resolveCallerBot(store, callerBotId);
    const isCrossObjectMutation = isCrossObjectScheduleRule(run, existing);
    const highRiskScheduleTarget =
      isCrossObjectMutation ||
      requestedUpdateGuard?.requiresHighRiskApproval === true ||
      evaluateHighRiskScheduleTarget({
        store,
        mode: existing.mode,
        callerBotId,
        callerBotRecord,
        callerWorkspace,
        targetId: existing.targetId,
        targetFlow,
        flowInput: nextFlowInput,
      });

    const now = Date.now();
    const previewPoint = existing.enabled ? nextPoint(mergedTiming, now) : undefined;
    if (existing.enabled && mergedTiming.frequency === 'once' && !previewPoint) {
      throw new HostError('SCHEDULE_DATE_PASSED');
    }
    const nextRuns = existing.enabled ? previewNextRuns(mergedTiming, 3, now) : [];
    const targetMeta = resolveTargetMeta(store, existing);

    const updateApproval = resolveScheduleMutationApproval({
      baseTier: SCHEDULE_UPDATE_SPEC.approvalTier,
      highRisk: highRiskScheduleTarget,
      trustedAutoApprove,
      directApply,
      nonOwner,
      isGroupChannel: isExternalGroupChannel(run),
      destinationOverride: `Schedule (${nextName})`,
      sensitiveReason: 'SCHEDULE_UPDATE_APPROVAL',
    });
    const requiresUpdateApproval = updateApproval.requiresApproval;
    if (requiresUpdateApproval) {
      await approveAction(
        name,
        {
          scheduleId: existing.id,
          name: nextName,
          targetMode: existing.mode,
          targetId: existing.targetId,
          ...(targetMeta.targetName ? { targetName: targetMeta.targetName } : {}),
          ...(isCrossObjectMutation ? { crossObject: true } : {}),
          frequency: mergedTiming.frequency,
          time: mergedTiming.time,
          timeZone: mergedTiming.timeZone,
          nextRuns: nextRuns.map((item) => item.local),
          ...(input.instruction !== undefined ? { instruction: input.instruction.slice(0, 400) } : {}),
          ...(existing.mode === 'bot' && input.silentByDefault !== undefined
            ? { silentByDefault: input.silentByDefault }
            : {}),
          ...(input.preRunGuard !== undefined ? { preRunGuard: nextPreRunGuard ?? { mode: 'none' } } : {}),
          ...(nextExternalChannelLabels !== undefined ? { externalChannels: nextExternalChannelLabels } : {}),
          ...(existing.mode === 'flow' && input.input !== undefined ? { input: nextFlowInput } : {}),
        },
        updateApproval.options,
      );
    }

    const latest = getActiveRule(store, input.scheduleId);
    if (latest.version !== existing.version) {
      throw new HostError('TOOL_TARGET_CHANGED');
    }

    const commitNow = Date.now();
    const nextEndAt = resolveValidatedScheduleEndAt({
      rawEndAt: input.endAt,
      frequency: mergedTiming.frequency,
      previous: latest,
      isAgentCaller: true,
      nowMs: commitNow,
    });
    const nextMaxRuns = resolveValidatedScheduleMaxRuns({
      rawMaxRuns: input.maxRuns,
      frequency: mergedTiming.frequency,
      previous: latest,
      isAgentCaller: true,
    });
    const rawPoint = latest.enabled ? nextPoint(mergedTiming, commitNow) : undefined;
    const point = typeof nextEndAt === 'number' && rawPoint && rawPoint.at >= nextEndAt ? undefined : rawPoint;
    if (latest.enabled && mergedTiming.frequency === 'once' && !point) {
      throw new HostError('SCHEDULE_DATE_PASSED');
    }

    intent();
    const updated: ScheduleRuleRecord = {
      id: latest.id,
      version: latest.version + 1,
      owner: latest.owner,
      ...(latest.ownerPrincipalId ? { ownerPrincipalId: latest.ownerPrincipalId } : {}),
      ...(latest.createdBy ? { createdBy: latest.createdBy } : {}),
      name: nextName,
      mode: latest.mode,
      targetId: latest.targetId,
      ...(nextSessionId ? { sessionId: nextSessionId } : {}),
      ...(nextInstruction !== undefined ? { instruction: nextInstruction.trim() } : {}),
      ...(latest.mode === 'flow' ? { input: nextFlowInput ?? {} } : {}),
      enabled: latest.enabled,
      catchUp: (input.catchUp ?? latest.catchUp) === true && mergedTiming.frequency === 'once',
      historyScope: input.historyScope ?? latest.historyScope ?? 'recent',
      ...(latest.mode === 'bot' && (input.silentByDefault ?? latest.silentByDefault) === true
        ? { silentByDefault: true }
        : {}),
      ...(nextPreRunGuard ? { preRunGuard: nextPreRunGuard } : {}),
      ...(latest.urgent !== undefined ? { urgent: latest.urgent } : {}),
      ...(nextChannelDelivery ? { channelDelivery: nextChannelDelivery } : {}),
      ...(latest.modelOverride ? { modelOverride: latest.modelOverride } : {}),
      ...(nextEndAt !== undefined ? { endAt: nextEndAt } : {}),
      ...(nextMaxRuns !== undefined ? { maxRuns: nextMaxRuns } : {}),
      ...(latest.completedRuns !== undefined && mergedTiming.frequency !== 'once'
        ? { completedRuns: latest.completedRuns }
        : {}),
      ...mergedTiming,
      point,
      nextAt: point?.at,
    };
    const saved = store.put<ScheduleRuleRecord>(STORE_TABLES.schedules, updated);
    const controlAction = !requiresUpdateApproval
      ? hooks?.recordControlAction?.({
          runId: run.id,
          botId: run.request.executor.id,
          sessionId: typeof run.request.target.sessionId === 'string' ? run.request.target.sessionId : undefined,
          kind: 'schedule_update',
          targetId: saved.id,
          targetName: saved.name,
          summary: `Updated schedule "${saved.name}" (${saved.frequency}${saved.time ? ` ${saved.time}` : ''})`,
          summaryMeta: {
            op: 'updated',
            schedule: {
              frequency: saved.frequency,
              ...(saved.date ? { date: saved.date } : {}),
              ...(saved.time ? { time: saved.time } : {}),
              ...(typeof saved.weekday === 'number' ? { weekday: saved.weekday } : {}),
              ...(typeof saved.minute === 'number' ? { minute: saved.minute } : {}),
              ...(typeof saved.dayOfMonth === 'number' ? { dayOfMonth: saved.dayOfMonth } : {}),
              ...(typeof saved.intervalMinutes === 'number' ? { intervalMinutes: saved.intervalMinutes } : {}),
              ...(saved.cronExpr ? { cronExpr: saved.cronExpr } : {}),
            },
          },
          beforeSnapshot: latest as unknown as Data,
          afterVersion: saved.version,
        })
      : undefined;
    hooks?.onScheduleChanged?.(saved.id);
    return {
      updated: true,
      scheduleId: saved.id,
      version: saved.version,
      name: saved.name,
      enabled: saved.enabled,
      ...(saved.preRunGuard ? { preRunGuard: saved.preRunGuard } : {}),
      ...(saved.channelDelivery && !nonOwner ? { channelDelivery: saved.channelDelivery } : {}),
      nextRuns: saved.enabled ? previewNextRuns(saved, 3, commitNow) : [],
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: true } : {}),
    };
  }

  if (name === SCHEDULE_SET_ENABLED_SPEC.name) {
    const input = parseToolArguments(name, scheduleSetEnabledSchema, rawInput, SCHEDULE_SET_ENABLED_SPEC.inputSchema);
    const resolved = resolveScheduleRule(store, run, input.scheduleId, 'mutate', principalPolicy);
    const existing = resolved.rule;
    if (principalPolicy && nonOwner) {
      if (
        !isScheduleAccessibleToPrincipal(store, existing, principalPolicy) ||
        !canNonOwnerToggleRule(principalPolicy, existing)
      ) {
        throw new HostError('ACL_FORBIDDEN', { toolName: name });
      }
    }
    assertWritableRule(run, existing, name, principalPolicy);
    if (resolved.deleted) {
      throw new HostError('SCHEDULE_DELETED', {
        scheduleId: existing.id,
        name: existing.name,
        mode: existing.mode,
      });
    }
    if (existing.enabled === input.enabled) {
      intent();
      return {
        scheduleId: existing.id,
        version: existing.version,
        enabled: existing.enabled,
        changed: false,
      };
    }
    const nextRuns = input.enabled ? previewNextRuns(existing, 3) : [];
    if (input.enabled && existing.frequency === 'once' && nextRuns.length === 0) {
      throw new HostError('SCHEDULE_DATE_PASSED');
    }

    const isSelfPauseOwnSchedule =
      !nonOwner &&
      !isExternalGroupChannel(run) &&
      run.request.trigger === 'schedule' &&
      run.request.origin?.scheduleId === existing.id &&
      input.enabled === false;

    const isCrossObjectMutation = isCrossObjectScheduleRule(run, existing);
    let highRiskToggleTarget = isCrossObjectMutation;
    if (input.enabled && !highRiskToggleTarget) {
      let targetFlow: ReturnType<Flows['active']> | undefined;
      if (existing.mode === 'flow') {
        try {
          targetFlow = flows.active(existing.targetId);
        } catch {
          targetFlow = undefined;
        }
      }
      const callerBotId = run.request.executor.id;
      const { record: callerBotRecord, workspacePath: callerWorkspace } = resolveCallerBot(store, callerBotId);
      highRiskToggleTarget =
        existing.preRunGuard?.mode === 'check_script' ||
        evaluateHighRiskScheduleTarget({
          store,
          mode: existing.mode,
          callerBotId,
          callerBotRecord,
          callerWorkspace,
          targetId: existing.targetId,
          targetFlow,
          flowInput: existing.input,
        });
    }

    const targetMeta = resolveTargetMeta(store, existing);
    const toggleApproval = resolveScheduleMutationApproval({
      baseTier: SCHEDULE_SET_ENABLED_SPEC.approvalTier,
      highRisk: highRiskToggleTarget,
      trustedAutoApprove,
      directApply,
      nonOwner,
      isGroupChannel: isExternalGroupChannel(run),
      destinationOverride: `Schedule (${existing.name})`,
      sensitiveReason: input.enabled
        ? 'SCHEDULE_RESUME_APPROVAL'
        : isCrossObjectMutation
          ? 'CROSS_BOT_SCHEDULE_PAUSE_APPROVAL'
          : 'SCHEDULE_PAUSE_APPROVAL',
    });
    const requiresToggleApproval = !isSelfPauseOwnSchedule && toggleApproval.requiresApproval;
    if (requiresToggleApproval) {
      await approveAction(
        name,
        {
          scheduleId: existing.id,
          name: existing.name,
          targetMode: existing.mode,
          targetId: existing.targetId,
          ...(targetMeta.targetName ? { targetName: targetMeta.targetName } : {}),
          ...(isCrossObjectMutation ? { crossObject: true } : {}),
          enabled: input.enabled,
          ...(input.enabled ? { nextRuns: nextRuns.map((item) => item.local) } : {}),
        },
        toggleApproval.options,
      );
    }

    const latest = getActiveRule(store, input.scheduleId);
    if (latest.version !== existing.version) throw new HostError('TOOL_TARGET_CHANGED');
    if (input.enabled && (latest.endedAt !== undefined || latest.archived === true)) {
      throw new HostError('SCHEDULE_ENDED_READONLY');
    }

    const point = input.enabled ? nextPoint(latest, Date.now()) : undefined;
    if (input.enabled && latest.frequency === 'once' && !point) {
      throw new HostError('SCHEDULE_DATE_PASSED');
    }
    const exemptRunId = run.request.origin?.scheduleId === latest.id ? run.id : undefined;

    intent();
    const saved = store.put<ScheduleRuleRecord>(STORE_TABLES.schedules, {
      ...latest,
      enabled: input.enabled,
      version: latest.version + 1,
      point,
      nextAt: point?.at,
    });
    const controlAction = !requiresToggleApproval
      ? hooks?.recordControlAction?.({
          runId: run.id,
          botId: run.request.executor.id,
          sessionId: typeof run.request.target.sessionId === 'string' ? run.request.target.sessionId : undefined,
          kind: 'schedule_set_enabled',
          targetId: saved.id,
          targetName: saved.name,
          summary: `${saved.enabled ? 'Resumed' : 'Paused'} schedule "${saved.name}"`,
          summaryMeta: {
            op: saved.enabled ? 'resumed' : 'paused',
            enabled: saved.enabled,
          },
          beforeSnapshot: { enabled: latest.enabled },
          afterVersion: saved.version,
        })
      : undefined;
    hooks?.onScheduleChanged?.(saved.id, exemptRunId);
    const readiness = saved.enabled
      ? evaluateScheduleReadiness(store, { kind: saved.mode, id: saved.targetId })
      : undefined;
    return {
      scheduleId: saved.id,
      version: saved.version,
      enabled: saved.enabled,
      changed: true,
      ...(saved.enabled ? { nextRuns: previewNextRuns(saved, 3) } : {}),
      ...(readiness && !readiness.ready ? { readiness } : {}),
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: true } : {}),
    };
  }

  if (name === SCHEDULE_DELETE_SPEC.name) {
    const input = parseToolArguments(name, scheduleDeleteSchema, rawInput, SCHEDULE_DELETE_SPEC.inputSchema);
    const resolved = resolveScheduleRule(store, run, input.scheduleId, 'mutate', principalPolicy);
    const existing = resolved.rule;
    assertWritableRule(run, existing, name, principalPolicy);
    if (resolved.deleted) {
      intent();
      return {
        deleted: true,
        alreadyDeleted: true,
        scheduleId: existing.id,
        version: existing.version,
        name: existing.name,
      };
    }

    const isCrossObjectMutation = isCrossObjectScheduleRule(run, existing);
    const targetMeta = resolveTargetMeta(store, existing);
    const deleteDecision = evaluateToolApprovalPolicy({
      approvalTier: SCHEDULE_DELETE_SPEC.approvalTier,
      ctx: {
        trustedAutoApprove,
        directApplyAllowed: directApply,
        nonOwnerRun: nonOwner,
        isGroupChannel: isExternalGroupChannel(run),
      },
      destructive: true,
      ...(isCrossObjectMutation ? { safetyFloorCategory: 'privilege_escalation' as const } : {}),
    });
    if (deleteDecision.requiresApproval) {
      await approveAction(
        name,
        {
          scheduleId: existing.id,
          name: existing.name,
          mode: existing.mode,
          targetMode: existing.mode,
          targetId: existing.targetId,
          ...(targetMeta.targetName ? { targetName: targetMeta.targetName } : {}),
          ...(isCrossObjectMutation ? { crossObject: true } : {}),
          frequency: existing.frequency,
          destructive: true,
        },
        {
          destinationOverride: `Schedule (${existing.name})`,
          sensitiveReason: 'SCHEDULE_DELETE_CONFIRMATION',
          destructive: true,
          riskLevel: 'high',
          approvalType: 'schedule_lifecycle',
          ...(isCrossObjectMutation ? fromApprovalDecision(deleteDecision) : {}),
        },
      );
    }

    const latest = getActiveRule(store, input.scheduleId);
    if (latest.version !== existing.version) throw new HostError('TOOL_TARGET_CHANGED');
    const exemptRunId = run.request.origin?.scheduleId === latest.id ? run.id : undefined;

    intent();
    const saved = store.put<ScheduleRuleRecord>(STORE_TABLES.schedules, {
      ...latest,
      enabled: false,
      deleted: true,
      version: latest.version + 1,
      point: undefined,
      nextAt: undefined,
    });
    hooks?.onScheduleChanged?.(saved.id, exemptRunId);
    return {
      deleted: true,
      scheduleId: saved.id,
      version: saved.version,
      name: saved.name,
    };
  }

  if (name === SCHEDULE_RUN_NOW_SPEC.name) {
    const input = parseToolArguments(name, scheduleRunNowSchema, rawInput, SCHEDULE_RUN_NOW_SPEC.inputSchema);
    const resolved = resolveScheduleRule(store, run, input.scheduleId, 'mutate', principalPolicy);
    const existing = resolved.rule;
    assertWritableRule(run, existing, name, principalPolicy);
    if (resolved.deleted) {
      throw new HostError('SCHEDULE_DELETED', {
        scheduleId: existing.id,
        name: existing.name,
        mode: existing.mode,
      });
    }
    if (!hooks?.onRunNow) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    }

    let targetFlow: ReturnType<Flows['active']> | undefined;
    if (existing.mode === 'flow') {
      try {
        targetFlow = flows.active(existing.targetId);
      } catch {
        targetFlow = undefined;
      }
    }
    const callerBotId = run.request.executor.id;
    const { record: callerBotRecord, workspacePath: callerWorkspace } = resolveCallerBot(store, callerBotId);
    const isCrossObjectMutation = isCrossObjectScheduleRule(run, existing);
    const highRiskRunNowTarget =
      isCrossObjectMutation ||
      evaluateHighRiskScheduleTarget({
        store,
        mode: existing.mode,
        callerBotId,
        callerBotRecord,
        callerWorkspace,
        targetId: existing.targetId,
        targetFlow,
        flowInput: existing.input,
      });
    const targetMeta = resolveTargetMeta(store, existing);
    const runNowApproval = resolveScheduleMutationApproval({
      baseTier: SCHEDULE_RUN_NOW_SPEC.approvalTier,
      highRisk: highRiskRunNowTarget,
      trustedAutoApprove,
      directApply,
      nonOwner,
      isGroupChannel: isExternalGroupChannel(run),
      destinationOverride: `Schedule (${existing.name})`,
      sensitiveReason: 'SCHEDULE_RUN_NOW_APPROVAL',
    });

    if (runNowApproval.requiresApproval) {
      await approveAction(
        name,
        {
          scheduleId: existing.id,
          name: existing.name,
          mode: existing.mode,
          targetMode: existing.mode,
          targetId: existing.targetId,
          ...(targetMeta.targetName ? { targetName: targetMeta.targetName } : {}),
          ...(isCrossObjectMutation ? { crossObject: true } : {}),
          frequency: existing.frequency,
        },
        runNowApproval.options,
      );
    }

    const latest = getActiveRule(store, input.scheduleId);
    if (latest.version !== existing.version) throw new HostError('TOOL_TARGET_CHANGED');
    intent();
    const requestId = `tool-run-now:${run.id}:${latest.id}:${randomUUID().slice(0, 8)}`;
    const preservedOrigin = extractPreservedParentOrigin(run.request.origin);
    const triggered = hooks.onRunNow(latest.id, requestId, {
      expectedVersion: latest.version,
      ...(Object.keys(preservedOrigin).length > 0 ? { origin: preservedOrigin } : {}),
    });
    return {
      started: true,
      scheduleId: latest.id,
      name: latest.name,
      runId: triggered.runId ?? triggered.id,
    };
  }

  if (name === SCHEDULE_COMPLETE_SPEC.name) {
    const input = parseToolArguments(name, scheduleCompleteSchema, rawInput, SCHEDULE_COMPLETE_SPEC.inputSchema);
    intent();
    return executeScheduleComplete({
      store,
      run,
      scheduleId: input.scheduleId,
      summary: input.summary,
      principalPolicy,
      onScheduleChanged: hooks?.onScheduleChanged,
    });
  }

  throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
}
