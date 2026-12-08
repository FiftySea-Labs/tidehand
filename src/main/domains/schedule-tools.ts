import { randomUUID } from 'node:crypto';
import type { ControlActionSummaryMeta } from '@tidehand/i18n';
import {
  type Data,
  type Execution,
  HostError,
  type Item,
  type ModelSelection,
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
import type { TrustedSafetyFloorCategory } from '../policy/trusted-policy';
import {
  canAccessSession,
  getBotGrantMode,
  getFlowGrantMode,
  isBotReadable,
  isBotWritable,
  isOwnerPolicy,
  type PrincipalAclPolicy,
} from '../remote/acl';
import { type Frequency, nextPoint, readTiming, type TimePoint, type Timing } from '../schedules/calendar';
import { evaluateToolApprovalPolicy, fromApprovalDecision } from '../tools/approval-middleware';
import type { Flows } from './flows';
import {
  ALL_SCHEDULE_SPECS,
  SCHEDULE_CREATE_SPEC,
  SCHEDULE_DELETE_SPEC,
  SCHEDULE_GET_SPEC,
  SCHEDULE_LIST_SPEC,
  SCHEDULE_RUN_NOW_SPEC,
  SCHEDULE_SET_ENABLED_SPEC,
  SCHEDULE_TOOL_NAMES,
  SCHEDULE_UPDATE_SPEC,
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

export {
  ALL_SCHEDULE_SPECS,
  SCHEDULE_CREATE_SPEC,
  SCHEDULE_DELETE_SPEC,
  SCHEDULE_GET_SPEC,
  SCHEDULE_LIST_SPEC,
  SCHEDULE_RUN_NOW_SPEC,
  SCHEDULE_SET_ENABLED_SPEC,
  SCHEDULE_TOOL_NAMES,
  SCHEDULE_UPDATE_SPEC,
  scheduleCreateSchema,
  scheduleDeleteSchema,
  scheduleGetSchema,
  scheduleListSchema,
  scheduleRunNowSchema,
  scheduleSetEnabledSchema,
  scheduleUpdateSchema,
};

const INSTRUCTION_LIST_PREVIEW_CHARS = 1_000;

export type ScheduleRuleRecord = Item &
  Timing & {
    version: number;
    owner: ObjectRef;
    createdBy?: ObjectRef;
    name: string;
    mode: 'bot' | 'flow';
    targetId: string;
    sessionId?: string;
    instruction?: string;
    historyScope?: 'recent' | 'none';
    input?: Data;
    enabled: boolean;
    deleted?: boolean;
    catchUp?: boolean;
    silentByDefault?: boolean;
    urgent?: boolean;
    modelOverride?: ModelSelection;
    nextAt?: number;
    point?: TimePoint;
  };

type ScheduleOccurrenceRecord = Item & {
  scheduleId: string;
  scheduleVersion: number;
  scheduledForUtc?: number;
  nominalLocal: string;
  status: 'claimed' | 'skipped' | 'missed' | 'blocked';
  actualStartedAt?: number;
  reason?: string;
  runId?: string;
};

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

function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function previewNextRuns(timing: Timing, count = 3, after = Date.now()): Array<{ utcMs: number; local: string }> {
  const results: Array<{ utcMs: number; local: string }> = [];
  let point = nextPoint(timing, after);
  for (let i = 0; i < 12 && point && results.length < count; i++) {
    if (point.scheduledForUtc !== undefined) {
      results.push({ utcMs: point.scheduledForUtc, local: point.nominalLocal });
    }
    point = nextPoint(timing, point.at);
  }
  return results;
}

function optionalTimingFields(rule: Partial<ScheduleRuleRecord>): Data {
  return {
    ...(rule.date ? { date: rule.date } : {}),
    ...(rule.weekday !== undefined ? { weekday: rule.weekday } : {}),
    ...(rule.minute !== undefined ? { minute: rule.minute } : {}),
    ...(rule.dayOfMonth !== undefined ? { dayOfMonth: rule.dayOfMonth } : {}),
    ...(rule.intervalMinutes !== undefined ? { intervalMinutes: rule.intervalMinutes } : {}),
    ...(rule.cronExpr ? { cronExpr: rule.cronExpr } : {}),
    ...(rule.historyScope ? { historyScope: rule.historyScope } : {}),
    ...(rule.catchUp ? { catchUp: true } : {}),
  };
}

function summarizeRule(rule: ScheduleRuleRecord, latestOccurrence?: ScheduleOccurrenceRecord): Data {
  const instructionPreview =
    rule.instruction && rule.instruction.length > INSTRUCTION_LIST_PREVIEW_CHARS
      ? {
          instruction: rule.instruction.slice(0, INSTRUCTION_LIST_PREVIEW_CHARS),
          instructionTruncated: true,
          instructionLength: rule.instruction.length,
        }
      : rule.instruction !== undefined
        ? { instruction: rule.instruction }
        : {};
  return {
    id: rule.id,
    version: rule.version,
    name: rule.name,
    mode: rule.mode,
    targetId: rule.targetId,
    ...(rule.sessionId ? { sessionId: rule.sessionId } : {}),
    enabled: rule.enabled,
    frequency: rule.frequency,
    time: rule.time,
    timeZone: rule.timeZone,
    ...optionalTimingFields(rule),
    ...(rule.nextAt !== undefined ? { nextAt: rule.nextAt, nextLocal: rule.point?.nominalLocal } : {}),
    ...instructionPreview,
    ...(latestOccurrence
      ? {
          lastOccurrence: {
            nominalLocal: latestOccurrence.nominalLocal,
            status: latestOccurrence.status,
            ...(latestOccurrence.reason ? { reason: latestOccurrence.reason } : {}),
          },
        }
      : {}),
  };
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
  if (principalPolicy && !isOwnerPolicy(principalPolicy)) {
    // SEC-01: Non-owner runs never get schedule_create / schedule_update / schedule_delete.
    const specs: BuiltinToolSpec[] = [SCHEDULE_LIST_SPEC, SCHEDULE_GET_SPEC];
    if (principalPolicy.flows.canToggleSchedules) {
      specs.push(SCHEDULE_SET_ENABLED_SPEC);
    }
    return specs;
  }
  if (run.request.executor.kind === 'bot') {
    if (isInteractiveBotMessage(run)) {
      return [...ALL_SCHEDULE_SPECS];
    }
    if (run.request.trigger === 'schedule' || run.request.trigger === 'schedule_trial') {
      return [SCHEDULE_LIST_SPEC, SCHEDULE_GET_SPEC, SCHEDULE_SET_ENABLED_SPEC, SCHEDULE_DELETE_SPEC];
    }
    return [];
  }
  // Flow runs may only read their own attached schedules.
  return [SCHEDULE_LIST_SPEC, SCHEDULE_GET_SPEC];
}

// ---------------------------------------------------------------------------
// Schedule Tool Execution
// ---------------------------------------------------------------------------

function ownsSchedule(run: Run, rule: ScheduleRuleRecord): boolean {
  const { kind, id } = run.request.executor;
  return (
    (rule.owner.kind === kind && rule.owner.id === id) ||
    (rule.mode === kind && rule.targetId === id) ||
    (rule.createdBy?.kind === kind && rule.createdBy?.id === id)
  );
}

function getActiveRule(store: Store, scheduleId: string): ScheduleRuleRecord {
  const rule = store.get<ScheduleRuleRecord>('schedules', scheduleId);
  if (!rule || rule.deleted) throw new HostError('SCHEDULE_NOT_FOUND');
  return rule;
}

function assertWritableRule(run: Run, rule: ScheduleRuleRecord, toolName: string): void {
  if (run.request.executor.kind !== 'bot') {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName });
  }
  const isScheduledTrigger = run.request.trigger === 'schedule' || run.request.trigger === 'schedule_trial';
  if (isScheduledTrigger) {
    const ownScheduleId =
      typeof run.request.origin?.scheduleId === 'string' ? run.request.origin.scheduleId : undefined;
    if (!ownScheduleId || ownScheduleId !== rule.id) {
      throw new HostError('TOOL_PERMISSION_REQUIRED', {
        toolName,
        reason: 'Scheduled runs may only pause or delete the schedule rule that triggered them',
      });
    }
    return;
  }
  if (!ownsSchedule(run, rule)) {
    throw new HostError('TOOL_PERMISSION_REQUIRED', {
      toolName,
      reason: 'This schedule belongs to another BOT or Flow',
    });
  }
}

function resolveTimingWithDefaults(raw: Partial<Timing> & { frequency: Frequency }, fallbackZone: string): Timing {
  return readTiming({ ...raw, timeZone: raw.timeZone ?? fallbackZone });
}

function stripStaleTimingFields(existing: ScheduleRuleRecord, nextFrequency: Frequency): Data {
  if (existing.frequency === nextFrequency) {
    return {
      frequency: existing.frequency,
      time: existing.time,
      timeZone: existing.timeZone,
      ...optionalTimingFields(existing),
    };
  }
  // When frequency changes, retain only clock time and timeZone so incompatible
  // fields (e.g. old weekday/cronExpr/date) do not leak across modes.
  return { frequency: nextFrequency, time: existing.time, timeZone: existing.timeZone };
}

function isScheduleAccessibleToPrincipal(store: Store, rule: ScheduleRuleRecord, policy?: PrincipalAclPolicy): boolean {
  if (!policy || isOwnerPolicy(policy)) return true;
  if (rule.mode === 'flow') {
    return getFlowGrantMode(policy, rule.targetId) !== 'none';
  }
  const botMode = getBotGrantMode(policy, rule.targetId);
  if (!isBotReadable(botMode)) return false;
  if (rule.sessionId) {
    const sess = store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
      'bot_sessions',
      rule.sessionId,
    );
    if (sess && !canAccessSession(policy, botMode, sess)) return false;
  }
  return true;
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
  return (
    flow.allowWorkspaceWrite === true ||
    flow.allowShell === true ||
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

  if (
    nonOwner &&
    (name === SCHEDULE_CREATE_SPEC.name ||
      name === SCHEDULE_UPDATE_SPEC.name ||
      name === SCHEDULE_DELETE_SPEC.name ||
      name === SCHEDULE_RUN_NOW_SPEC.name)
  ) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  }

  if (name === SCHEDULE_LIST_SPEC.name) {
    const input = parseToolArguments(name, scheduleListSchema, rawInput, SCHEDULE_LIST_SPEC.inputSchema);
    const filterBotId = run.request.executor.kind === 'bot' ? input.botId : undefined;
    const scope = run.request.executor.kind === 'bot' ? (input.scope ?? (filterBotId ? 'all' : 'self')) : 'self';
    const includeDisabled = input.includeDisabled !== false;
    const allOccurrences = store.list<ScheduleOccurrenceRecord>('schedule_occurrences');
    const latestBySchedule = new Map<string, ScheduleOccurrenceRecord>();
    for (const occ of allOccurrences) {
      const prev = latestBySchedule.get(occ.scheduleId);
      if (!prev || occ.nominalLocal > prev.nominalLocal) {
        latestBySchedule.set(occ.scheduleId, occ);
      }
    }
    const rules = store
      .list<ScheduleRuleRecord>('schedules')
      .filter((rule) => !rule.deleted)
      .filter((rule) => includeDisabled || rule.enabled)
      .filter((rule) => scope === 'all' || ownsSchedule(run, rule))
      .filter((rule) => !filterBotId || (rule.mode === 'bot' && rule.targetId === filterBotId))
      .filter((rule) => isScheduleAccessibleToPrincipal(store, rule, principalPolicy))
      .sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity))
      .slice(0, 50);

    intent();
    const items = rules.map((rule) => summarizeRule(rule, latestBySchedule.get(rule.id)));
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
    const rule = getActiveRule(store, input.scheduleId);
    if (!isScheduleAccessibleToPrincipal(store, rule, principalPolicy)) {
      throw new HostError('SCHEDULE_NOT_FOUND');
    }
    if (run.request.executor.kind === 'flow' && !ownsSchedule(run, rule)) {
      throw new HostError('TOOL_PERMISSION_REQUIRED', { toolName: name });
    }
    const recentOccurrences = store
      .list<ScheduleOccurrenceRecord>('schedule_occurrences')
      .filter((item) => item.scheduleId === rule.id)
      .sort((a, b) => b.nominalLocal.localeCompare(a.nominalLocal))
      .slice(0, 5)
      .map((item) => ({
        nominalLocal: item.nominalLocal,
        status: item.status,
        ...(item.reason ? { reason: item.reason } : {}),
        ...(item.runId ? { runId: item.runId } : {}),
      }));
    const nextRuns = rule.enabled ? previewNextRuns(rule, 3) : [];
    intent();
    return {
      schedule: {
        id: rule.id,
        version: rule.version,
        name: rule.name,
        mode: rule.mode,
        targetId: rule.targetId,
        ...(rule.sessionId ? { sessionId: rule.sessionId } : {}),
        enabled: rule.enabled,
        frequency: rule.frequency,
        time: rule.time,
        timeZone: rule.timeZone,
        ...optionalTimingFields(rule),
        ...(rule.instruction !== undefined ? { instruction: rule.instruction } : {}),
        ...(rule.input ? { input: rule.input } : {}),
        ...(rule.nextAt !== undefined ? { nextAt: rule.nextAt } : {}),
      },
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
        const targetBot = store.get<Item & { name?: string; archived?: boolean }>('bots', requestedBotId!);
        if (!targetBot) throw new HostError('BOT_NOT_FOUND', { botId: requestedBotId });
        if (targetBot.archived === true) throw new HostError('BOT_ARCHIVED', { botId: requestedBotId });
        targetId = targetBot.id;
        targetLabel = typeof targetBot.name === 'string' ? `BOT · ${targetBot.name}` : `BOT · ${targetBot.id}`;
      } else {
        if (input.bindToCurrentSession !== false && typeof run.request.target.sessionId === 'string') {
          const session = store.get('bot_sessions', run.request.target.sessionId);
          if (session && session.botId === botId && session.archived !== true && session.deleted !== true) {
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
      targetFlow = flows.active(input.flowId);
      validatedInput = flows.prepareInput(targetFlow, input.input ?? {});
      targetId = targetFlow.id;
      targetLabel = `Flow · ${targetFlow.name}`;
    }

    const highRiskScheduleTarget = evaluateHighRiskScheduleTarget({
      store,
      mode,
      callerBotId: botId,
      callerBotRecord,
      callerWorkspace,
      targetId,
      targetFlow,
      flowInput: validatedInput,
    });

    const nextRuns = enabled ? previewNextRuns(timing, 3, now) : [];
    const approvalPreview: Data = {
      name: input.name,
      mode,
      target: targetLabel,
      ...(sessionId ? { delivery: 'current_conversation' } : {}),
      frequency: timing.frequency,
      time: timing.time,
      timeZone: timing.timeZone,
      ...optionalTimingFields(timing),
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
    const point = enabled ? nextPoint(timing, commitNow) : undefined;
    if (enabled && timing.frequency === 'once' && !point) {
      throw new HostError('SCHEDULE_DATE_PASSED');
    }

    intent();
    const canonicalOwner: ObjectRef = { kind: mode, id: targetId };
    const createdByCaller = canonicalOwner.kind !== 'bot' || canonicalOwner.id !== botId;
    const rule: ScheduleRuleRecord = {
      id: randomUUID(),
      version: 1,
      owner: canonicalOwner,
      ...(createdByCaller ? { createdBy: { kind: 'bot', id: botId } } : {}),
      name: input.name,
      mode,
      targetId,
      ...(sessionId ? { sessionId } : {}),
      ...(mode === 'bot' ? { instruction: input.instruction!.trim() } : {}),
      ...(mode === 'flow' ? { input: validatedInput ?? {} } : {}),
      enabled,
      catchUp: input.catchUp === true && timing.frequency === 'once',
      ...(input.silentByDefault !== undefined ? { silentByDefault: input.silentByDefault } : {}),
      ...(input.urgent !== undefined ? { urgent: input.urgent } : {}),
      historyScope: input.historyScope === 'none' ? 'none' : 'recent',
      ...timing,
      point,
      nextAt: point?.at,
    };
    const saved = store.put<ScheduleRuleRecord>('schedules', rule);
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
    const existing = getActiveRule(store, input.scheduleId);
    assertWritableRule(run, existing, name);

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

    let nextSessionId = existing.sessionId;
    if (existing.mode === 'bot' && input.bindToCurrentSession !== undefined) {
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

    const callerBotId = run.request.executor.id;
    const { record: callerBotRecord, workspacePath: callerWorkspace } = resolveCallerBot(store, callerBotId);
    const highRiskScheduleTarget = evaluateHighRiskScheduleTarget({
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
          frequency: mergedTiming.frequency,
          time: mergedTiming.time,
          timeZone: mergedTiming.timeZone,
          nextRuns: nextRuns.map((item) => item.local),
          ...(input.instruction !== undefined ? { instruction: input.instruction.slice(0, 400) } : {}),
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
    const point = latest.enabled ? nextPoint(mergedTiming, commitNow) : undefined;
    if (latest.enabled && mergedTiming.frequency === 'once' && !point) {
      throw new HostError('SCHEDULE_DATE_PASSED');
    }

    intent();
    const updated: ScheduleRuleRecord = {
      id: latest.id,
      version: latest.version + 1,
      owner: latest.owner,
      name: nextName,
      mode: latest.mode,
      targetId: latest.targetId,
      ...(nextSessionId ? { sessionId: nextSessionId } : {}),
      ...(nextInstruction !== undefined ? { instruction: nextInstruction.trim() } : {}),
      ...(latest.mode === 'flow' ? { input: nextFlowInput ?? {} } : {}),
      enabled: latest.enabled,
      catchUp: (input.catchUp ?? latest.catchUp) === true && mergedTiming.frequency === 'once',
      historyScope: input.historyScope ?? latest.historyScope ?? 'recent',
      ...(latest.modelOverride ? { modelOverride: latest.modelOverride } : {}),
      ...mergedTiming,
      point,
      nextAt: point?.at,
    };
    const saved = store.put<ScheduleRuleRecord>('schedules', updated);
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
      nextRuns: saved.enabled ? previewNextRuns(saved, 3, commitNow) : [],
      ...(controlAction ? { controlActionId: controlAction.id, directApplied: true } : {}),
    };
  }

  if (name === SCHEDULE_SET_ENABLED_SPEC.name) {
    const input = parseToolArguments(name, scheduleSetEnabledSchema, rawInput, SCHEDULE_SET_ENABLED_SPEC.inputSchema);
    const existing = getActiveRule(store, input.scheduleId);
    if (principalPolicy && nonOwner) {
      if (
        !principalPolicy.flows.canToggleSchedules ||
        !isScheduleAccessibleToPrincipal(store, existing, principalPolicy)
      ) {
        throw new HostError('ACL_FORBIDDEN', { toolName: name });
      }
      const targetWritable =
        existing.mode === 'flow'
          ? getFlowGrantMode(principalPolicy, existing.targetId) === 'run'
          : isBotWritable(getBotGrantMode(principalPolicy, existing.targetId));
      if (!targetWritable) throw new HostError('ACL_FORBIDDEN', { toolName: name });
    }
    assertWritableRule(run, existing, name);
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

    let highRiskEnableTarget = false;
    if (input.enabled) {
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
      highRiskEnableTarget = evaluateHighRiskScheduleTarget({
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

    const toggleApproval = resolveScheduleMutationApproval({
      baseTier: SCHEDULE_SET_ENABLED_SPEC.approvalTier,
      highRisk: highRiskEnableTarget,
      trustedAutoApprove,
      directApply,
      nonOwner,
      isGroupChannel: isExternalGroupChannel(run),
      destinationOverride: `Schedule (${existing.name})`,
      sensitiveReason: input.enabled ? 'SCHEDULE_RESUME_APPROVAL' : 'SCHEDULE_PAUSE_APPROVAL',
    });
    const requiresToggleApproval = !isSelfPauseOwnSchedule && toggleApproval.requiresApproval;
    if (requiresToggleApproval) {
      await approveAction(
        name,
        {
          scheduleId: existing.id,
          name: existing.name,
          enabled: input.enabled,
          ...(input.enabled ? { nextRuns: nextRuns.map((item) => item.local) } : {}),
        },
        toggleApproval.options,
      );
    }

    const latest = getActiveRule(store, input.scheduleId);
    if (latest.version !== existing.version) throw new HostError('TOOL_TARGET_CHANGED');

    const point = input.enabled ? nextPoint(latest, Date.now()) : undefined;
    if (input.enabled && latest.frequency === 'once' && !point) {
      throw new HostError('SCHEDULE_DATE_PASSED');
    }
    const exemptRunId = run.request.origin?.scheduleId === latest.id ? run.id : undefined;

    intent();
    const saved = store.put<ScheduleRuleRecord>('schedules', {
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
    const existing = getActiveRule(store, input.scheduleId);
    assertWritableRule(run, existing, name);

    const deleteDecision = evaluateToolApprovalPolicy({
      approvalTier: SCHEDULE_DELETE_SPEC.approvalTier,
      ctx: {
        trustedAutoApprove,
        directApplyAllowed: directApply,
        nonOwnerRun: nonOwner,
        isGroupChannel: isExternalGroupChannel(run),
      },
      destructive: true,
      safetyFloorCategory: 'delete_schedule',
    });
    if (deleteDecision.requiresApproval) {
      await approveAction(
        name,
        {
          scheduleId: existing.id,
          name: existing.name,
          mode: existing.mode,
          frequency: existing.frequency,
          destructive: true,
        },
        {
          destinationOverride: `Schedule (${existing.name})`,
          sensitiveReason: 'SCHEDULE_DELETE_CONFIRMATION',
          destructive: true,
          riskLevel: 'high',
          approvalType: 'schedule_lifecycle',
          safetyFloorCategory: 'delete_schedule',
          nonBypassableOnTrustedUpgrade: true,
        },
      );
    }

    const latest = getActiveRule(store, input.scheduleId);
    if (latest.version !== existing.version) throw new HostError('TOOL_TARGET_CHANGED');
    const exemptRunId = run.request.origin?.scheduleId === latest.id ? run.id : undefined;

    intent();
    const saved = store.put<ScheduleRuleRecord>('schedules', {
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
    const existing = getActiveRule(store, input.scheduleId);
    assertWritableRule(run, existing, name);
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
    const highRiskRunNowTarget = evaluateHighRiskScheduleTarget({
      store,
      mode: existing.mode,
      callerBotId,
      callerBotRecord,
      callerWorkspace,
      targetId: existing.targetId,
      targetFlow,
      flowInput: existing.input,
    });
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

  throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
}
