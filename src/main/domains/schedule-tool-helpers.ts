/**
 * Cohesive read, projection, resolution, and authorization helpers for built-in
 * schedule tools (`schedule-tools.ts`).
 */

import {
  MAX_SCHEDULE_DELIVERY_CHANNELS,
  normalizeScheduleChannelDelivery,
  type ScheduleChannelDelivery,
} from '@tidehand/remote-protocol';
import {
  type Data,
  HostError,
  type Item,
  type ModelSelection,
  type ObjectRef,
  type Run,
  type Store,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { redactOutboundText } from '../diagnostics/redact';
import { hasFlowExternalDirectoryBinding } from '../policy/flow-directory-scope';
import { type CallerBotPrivilegeLike, inspectFlowStaticDelegationRisk } from '../policy/schedule-readiness';
import { isShellAllowed } from '../policy/shell-policy';
import { evaluateToolApprovalPolicy, fromApprovalDecision } from '../tools/approval-middleware';
import type { Flows } from './flows';
import type { BuiltinToolSpec } from './tool-registry';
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
import type {
  ScheduleArchivedReason,
  ScheduleEndedReason,
  ScheduleTerminalIssue,
} from '../../shared/schedule-lifecycle';
import { resolveValidatedScheduleEndAt, resolveValidatedScheduleMaxRuns } from '../schedules/end-time-and-cleanup';
import type { ScheduleOccurrence } from '../schedules/occurrence-history';
import { isRunVisibleToPrincipal } from './bot-observability';
import { type FlowPreRunGuard, normalizePreRunGuard } from './flow-guard';
import {
  isExternalGroupChannel,
  isNonOwnerChannelOrigin,
  isNonOwnerRun,
  isUnattendedFailClosedRun,
} from './trusted-policy';

const INSTRUCTION_LIST_PREVIEW_CHARS = 1_000;
const HEX_PREFIX_RE = /^[0-9a-f]{8}[0-9a-f-]*$/i;

export type ScheduleRuleRecord = Item &
  Timing & {
    version: number;
    owner: ObjectRef;
    ownerPrincipalId?: string;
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
    preRunGuard?: FlowPreRunGuard;
    silentByDefault?: boolean;
    urgent?: boolean;
    channelDelivery?: ScheduleChannelDelivery;
    modelOverride?: ModelSelection;
    nextAt?: number;
    point?: TimePoint;
    endAt?: number;
    endedAt?: number;
    endedReason?: ScheduleEndedReason;
    endNoticePostedAt?: number;
    archived?: boolean;
    archivedAt?: number;
    archivedReason?: ScheduleArchivedReason;
    maxRuns?: number;
    completedRuns?: number;
    endingPendingDrain?: boolean;
    terminalIssue?: ScheduleTerminalIssue;
  };

export type ScheduleOccurrenceRecord = ScheduleOccurrence;

export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function evaluateHighRiskScheduleTarget(params: {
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

export function resolveCallerBot(store: Store, botId: string) {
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

export function resolveScheduleMutationApproval(params: {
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

export function resolveScheduleToolBounds(params: {
  rawEndAt: unknown;
  rawMaxRuns: unknown;
  frequency: Frequency;
  previous?: Pick<ScheduleRuleRecord, 'endAt' | 'endedAt' | 'endedReason' | 'archived' | 'maxRuns' | 'frequency'>;
  nowMs: number;
}): { endAt?: number; maxRuns?: number } {
  const endAt = resolveValidatedScheduleEndAt({
    rawEndAt: params.rawEndAt,
    frequency: params.frequency,
    previous: params.previous,
    isAgentCaller: true,
    nowMs: params.nowMs,
  });
  const maxRuns = resolveValidatedScheduleMaxRuns({
    rawMaxRuns: params.rawMaxRuns,
    frequency: params.frequency,
    previous: params.previous,
    isAgentCaller: true,
  });
  return {
    ...(endAt !== undefined ? { endAt } : {}),
    ...(maxRuns !== undefined ? { maxRuns } : {}),
  };
}

export function resolveTimingWithDefaults(
  raw: Partial<Timing> & { frequency: Frequency },
  fallbackZone: string,
): Timing {
  return readTiming({ ...raw, timeZone: raw.timeZone ?? fallbackZone });
}

export function stripStaleTimingFields(existing: ScheduleRuleRecord, nextFrequency: Frequency): Data {
  if (existing.frequency === nextFrequency) {
    return {
      frequency: existing.frequency,
      time: existing.time,
      timeZone: existing.timeZone,
      ...optionalTimingFields(existing),
    };
  }
  return { frequency: nextFrequency, time: existing.time, timeZone: existing.timeZone };
}

export function previewNextRuns(
  timing: Timing,
  count = 3,
  after = Date.now(),
): Array<{ utcMs: number; local: string }> {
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

export function optionalTimingFields(rule: Partial<ScheduleRuleRecord>): Data {
  return {
    ...(rule.date ? { date: rule.date } : {}),
    ...(rule.weekday !== undefined ? { weekday: rule.weekday } : {}),
    ...(rule.minute !== undefined ? { minute: rule.minute } : {}),
    ...(rule.dayOfMonth !== undefined ? { dayOfMonth: rule.dayOfMonth } : {}),
    ...(rule.intervalMinutes !== undefined ? { intervalMinutes: rule.intervalMinutes } : {}),
    ...(rule.cronExpr ? { cronExpr: rule.cronExpr } : {}),
    ...(rule.historyScope ? { historyScope: rule.historyScope } : {}),
    ...(rule.catchUp ? { catchUp: true } : {}),
    ...(rule.silentByDefault ? { silentByDefault: true } : {}),
  };
}

export function resolveTargetMeta(
  store: Store,
  rule: Pick<ScheduleRuleRecord, 'mode' | 'targetId'>,
): { targetName?: string; targetArchived?: boolean } {
  const table = rule.mode === 'flow' ? STORE_TABLES.flows : STORE_TABLES.bots;
  const target = store.get<Item & { name?: string; archived?: boolean; deleted?: boolean }>(table, rule.targetId);
  if (!target) return {};
  const targetName = typeof target.name === 'string' && target.name.trim() ? target.name.trim() : undefined;
  const targetArchived = target.archived === true || target.deleted === true;
  return {
    ...(targetName ? { targetName } : {}),
    ...(targetArchived ? { targetArchived: true } : {}),
  };
}

export function formatOccurrenceWithRun(
  store: Store,
  occ: ScheduleOccurrenceRecord,
  principalPolicy?: PrincipalAclPolicy,
): Data {
  const linkedRun = occ.runId ? store.get<Run>(STORE_TABLES.runs, occ.runId) : undefined;
  const visibleRun =
    linkedRun &&
    (linkedRun.request.executor.kind !== 'bot' || isRunVisibleToPrincipal(store, linkedRun, principalPolicy))
      ? linkedRun
      : undefined;
  const durationMs =
    visibleRun?.timing?.durationMs ??
    (visibleRun && typeof visibleRun.endedAt === 'number'
      ? Math.max(0, visibleRun.endedAt - (visibleRun.startedAt ?? visibleRun.createdAt))
      : undefined);
  const runError =
    visibleRun && typeof visibleRun.error === 'string' && visibleRun.error.trim()
      ? redactOutboundText(visibleRun.error.trim()).slice(0, 160)
      : undefined;
  return {
    nominalLocal: occ.nominalLocal,
    status: occ.status,
    ...(occ.trigger === 'schedule_trial' ? { trigger: 'schedule_trial' } : {}),
    ...(occ.reason ? { reason: occ.reason } : {}),
    ...(occ.runId ? { runId: occ.runId } : {}),
    ...((!principalPolicy || isOwnerPolicy(principalPolicy)) && occ.channelDeliveries?.length
      ? { channelDeliveries: occ.channelDeliveries }
      : {}),
    ...(visibleRun
      ? {
          runStatus: visibleRun.status,
          ...(runError ? { runError } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(visibleRun.result?.noUpdate === true ? { noUpdate: true } : {}),
        }
      : {}),
  };
}

export function summarizeRule(
  store: Store,
  rule: ScheduleRuleRecord,
  latestOccurrence?: ScheduleOccurrenceRecord,
  principalPolicy?: PrincipalAclPolicy,
): Data {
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
  const targetMeta = resolveTargetMeta(store, rule);
  return {
    id: rule.id,
    version: rule.version,
    name: rule.name,
    mode: rule.mode,
    targetId: rule.targetId,
    ...targetMeta,
    ...(rule.sessionId ? { sessionId: rule.sessionId } : {}),
    enabled: rule.enabled,
    ...(rule.archived ? { archived: true } : {}),
    ...(rule.archivedAt !== undefined ? { archivedAt: rule.archivedAt } : {}),
    ...(rule.archivedReason ? { archivedReason: rule.archivedReason } : {}),
    ...(rule.endAt !== undefined ? { endAt: rule.endAt } : {}),
    ...(rule.endedAt !== undefined ? { endedAt: rule.endedAt } : {}),
    ...(rule.endedReason ? { endedReason: rule.endedReason } : {}),
    ...(rule.maxRuns !== undefined ? { maxRuns: rule.maxRuns } : {}),
    ...(rule.completedRuns !== undefined ? { completedRuns: rule.completedRuns } : {}),
    ...(rule.terminalIssue ? { terminalIssue: rule.terminalIssue } : {}),
    ...(rule.deleted ? { deleted: true } : {}),
    frequency: rule.frequency,
    time: rule.time,
    timeZone: rule.timeZone,
    ...optionalTimingFields(rule),
    ...(rule.preRunGuard ? { preRunGuard: rule.preRunGuard } : {}),
    ...((!principalPolicy || isOwnerPolicy(principalPolicy)) && rule.channelDelivery
      ? { channelDelivery: rule.channelDelivery }
      : {}),
    ...(rule.nextAt !== undefined ? { nextAt: rule.nextAt, nextLocal: rule.point?.nominalLocal } : {}),
    ...instructionPreview,
    ...(latestOccurrence ? { lastOccurrence: formatOccurrenceWithRun(store, latestOccurrence, principalPolicy) } : {}),
  };
}

export function ownsSchedule(run: Run, rule: ScheduleRuleRecord): boolean {
  const { kind, id } = run.request.executor;
  return (
    (rule.owner.kind === kind && rule.owner.id === id) ||
    (rule.mode === kind && rule.targetId === id) ||
    (rule.createdBy?.kind === kind && rule.createdBy?.id === id)
  );
}

/**
 * Returns true when mutating `rule` affects another BOT or a Flow (even if the
 * caller BOT originally created that rule via `schedule_create`). Cross-object
 * mutations always require non-bypassable privilege-escalation confirmation.
 */
export function isCrossObjectScheduleRule(run: Run, rule: ScheduleRuleRecord): boolean {
  const { kind, id } = run.request.executor;
  if (kind !== 'bot') return !ownsSchedule(run, rule);
  return !ownsSchedule(run, rule) || rule.mode === 'flow' || rule.targetId !== id;
}

export function isOwnerInteractiveBotTurn(run: Run, principalPolicy?: PrincipalAclPolicy): boolean {
  if (run.request.executor.kind !== 'bot') return false;
  if (run.request.trigger !== 'bot_message') return false;
  if (isNonOwnerRun(run, principalPolicy)) return false;
  if (isExternalGroupChannel(run) || isNonOwnerChannelOrigin(run.request.origin)) return false;
  const isNativeGroupChat = run.request.origin?.isGroupChat === true || Boolean(run.request.target.groupChatId);
  if (isNativeGroupChat) return false;
  if (isUnattendedFailClosedRun(run)) return false;
  return true;
}

export function isScheduleAccessibleToPrincipal(
  store: Store,
  rule: ScheduleRuleRecord,
  policy?: PrincipalAclPolicy,
): boolean {
  if (!policy || isOwnerPolicy(policy)) return true;
  const ruleOwner = rule.ownerPrincipalId?.trim() || 'owner';
  if (ruleOwner !== 'owner' && ruleOwner !== policy.id) return false;
  if (rule.mode === 'flow') {
    return getFlowGrantMode(policy, rule.targetId) !== 'none';
  }
  const botMode = getBotGrantMode(policy, rule.targetId);
  if (!isBotReadable(botMode)) return false;
  if (rule.sessionId) {
    const sess = store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
      STORE_TABLES.bot_sessions,
      rule.sessionId,
    );
    if (sess && !canAccessSession(policy, botMode, sess, { store, botId: rule.targetId })) return false;
  }
  return true;
}

export function resolveScheduleRule(
  store: Store,
  run: Run,
  rawScheduleId: string,
  mode: 'read' | 'mutate',
  principalPolicy?: PrincipalAclPolicy,
): { rule: ScheduleRuleRecord; matchedByPrefix: boolean; deleted: boolean } {
  const isSelfOnlyScope = run.request.executor.kind === 'flow' || run.request.trigger === 'object_call';
  const isVisible = (rule: ScheduleRuleRecord): boolean => {
    if (!isScheduleAccessibleToPrincipal(store, rule, principalPolicy)) return false;
    if (isSelfOnlyScope && !ownsSchedule(run, rule)) return false;
    return true;
  };

  const exact = store.get<ScheduleRuleRecord>(STORE_TABLES.schedules, rawScheduleId);
  if (exact) {
    if (!isScheduleAccessibleToPrincipal(store, exact, principalPolicy)) {
      throw new HostError('SCHEDULE_NOT_FOUND');
    }
    if (isSelfOnlyScope && !ownsSchedule(run, exact)) {
      throw new HostError('TOOL_PERMISSION_REQUIRED', {
        reason: 'This run may only inspect schedules owned by the current executor.',
      });
    }
    return { rule: exact, matchedByPrefix: false, deleted: exact.deleted === true };
  }

  if (HEX_PREFIX_RE.test(rawScheduleId)) {
    const needle = rawScheduleId.toLowerCase();
    const matches = store
      .list<ScheduleRuleRecord>(STORE_TABLES.schedules)
      .filter((rule) => rule.id.toLowerCase().startsWith(needle))
      .filter(isVisible);
    if (matches.length === 1) {
      const matched = matches[0]!;
      if (mode === 'mutate') {
        throw new HostError('SCHEDULE_PREFIX_NOT_ALLOWED_FOR_MUTATION', {
          resolvedScheduleId: matched.id,
          name: matched.name,
          mode: matched.mode,
          deleted: matched.deleted === true,
          hint: 'Pass the full UUID from resolvedScheduleId to mutate this schedule.',
        });
      }
      return { rule: matched, matchedByPrefix: true, deleted: matched.deleted === true };
    }
    if (matches.length > 1) {
      throw new HostError('SCHEDULE_ID_AMBIGUOUS', {
        prefix: rawScheduleId,
        candidates: matches.slice(0, 5).map((r) => ({
          id: r.id,
          name: r.name,
          mode: r.mode,
          enabled: r.enabled,
          ...(r.deleted ? { deleted: true } : {}),
        })),
      });
    }
  }

  throw new HostError('SCHEDULE_NOT_FOUND');
}

export function getActiveRule(store: Store, scheduleId: string): ScheduleRuleRecord {
  const rule = store.get<ScheduleRuleRecord>(STORE_TABLES.schedules, scheduleId);
  if (!rule) throw new HostError('SCHEDULE_NOT_FOUND');
  if (rule.deleted) {
    throw new HostError('SCHEDULE_DELETED', {
      scheduleId: rule.id,
      name: rule.name,
      mode: rule.mode,
    });
  }
  return rule;
}

export function assertWritableRule(
  run: Run,
  rule: ScheduleRuleRecord,
  toolName: string,
  principalPolicy?: PrincipalAclPolicy,
): void {
  if (run.request.executor.kind !== 'bot') {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName });
  }
  assertNonOwnerCanMutateRule(principalPolicy, rule, toolName);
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
  if (ownsSchedule(run, rule)) {
    return;
  }
  if (isOwnerInteractiveBotTurn(run, principalPolicy)) {
    return;
  }
  throw new HostError('TOOL_PERMISSION_REQUIRED', {
    toolName,
    reason: 'This schedule belongs to another BOT or Flow',
  });
}

/**
 * Validates `pushToChannelIds` passed to `schedule_create` / `schedule_update`, enforcing
 * owner 1:1 scope, channel cap, and active channel existence.
 */
export function resolveRequestedExternalChannels(params: {
  store: Store;
  run: Run;
  toolName: string;
  nonOwner: boolean;
  isExternalGroup: boolean;
  pushToChannelIds: readonly string[];
}): { delivery: ScheduleChannelDelivery; labels: string[] } {
  const { store, run, toolName, nonOwner, isExternalGroup, pushToChannelIds } = params;
  const isNativeGroupChat = run.request.origin?.isGroupChat === true || Boolean(run.request.target.groupChatId);
  if (nonOwner || isExternalGroup || isNativeGroupChat) {
    throw new HostError('TOOL_PERMISSION_REQUIRED', {
      toolName,
      reason: 'Configuring external IM channel delivery is only permitted in an owner 1:1 conversation.',
    });
  }
  if (pushToChannelIds.length > MAX_SCHEDULE_DELIVERY_CHANNELS) {
    throw new HostError('INVALID_INPUT', {
      field: 'pushToChannelIds',
      max: MAX_SCHEDULE_DELIVERY_CHANNELS,
    });
  }
  const normalized = normalizeScheduleChannelDelivery({ mode: 'selected', channelIds: pushToChannelIds });
  if (normalized?.mode !== 'selected') {
    return { delivery: { mode: 'none' }, labels: [] };
  }
  const validIds: string[] = [];
  const labels: string[] = [];
  for (const chId of normalized.channelIds) {
    const ch = store.get<Item & { name?: string; status?: string }>(STORE_TABLES.channels, chId);
    if (!ch || (ch.status === 'idle' && ch.name === '__removed__')) {
      throw new HostError('CHANNEL_NOT_FOUND', { channelId: chId });
    }
    validIds.push(ch.id);
    labels.push(typeof ch.name === 'string' && ch.name.trim() ? ch.name.trim() : ch.id);
  }
  return {
    delivery: validIds.length > 0 ? { mode: 'selected', channelIds: validIds } : { mode: 'none' },
    labels,
  };
}

/**
 * Validates and normalizes `preRunGuard` requested on `schedule_create` / `schedule_update`,
 * enforcing BOT-only scope and owner 1:1 authorization for `check_script` guards.
 */
export function resolveRequestedSchedulePreRunGuard(params: {
  mode: 'bot' | 'flow';
  rawPreRunGuard: unknown;
  run: Run;
  toolName: string;
  nonOwner: boolean;
  isExternalGroup: boolean;
}): { preRunGuard: FlowPreRunGuard | undefined; requiresHighRiskApproval: boolean } {
  const { mode, rawPreRunGuard, run, toolName, nonOwner, isExternalGroup } = params;
  if (rawPreRunGuard === undefined) {
    return { preRunGuard: undefined, requiresHighRiskApproval: false };
  }
  const normalized = normalizePreRunGuard(rawPreRunGuard);
  if (!normalized || normalized.mode === 'none') {
    return { preRunGuard: undefined, requiresHighRiskApproval: false };
  }
  if (mode !== 'bot') {
    throw new HostError('INVALID_FIELD', {
      field: 'preRunGuard',
      reason: 'Schedule preRunGuard is supported for BOT schedules only.',
    });
  }
  if (normalized.mode === 'check_script') {
    const isNativeGroupChat = run.request.origin?.isGroupChat === true || Boolean(run.request.target.groupChatId);
    if (nonOwner || isExternalGroup || isNativeGroupChat) {
      throw new HostError('TOOL_PERMISSION_REQUIRED', {
        toolName,
        reason: 'Configuring check_script pre-run guard is only permitted in an owner 1:1 conversation.',
      });
    }
    return { preRunGuard: normalized, requiresHighRiskApproval: true };
  }
  return { preRunGuard: normalized, requiresHighRiskApproval: false };
}

export function canNonOwnerMutateSchedules(policy: PrincipalAclPolicy | undefined): boolean {
  if (!policy || isOwnerPolicy(policy)) return true;
  return policy.flows.canManagePersonalSchedules === true || policy.capabilities.entityManagement?.schedules === true;
}

export function selectNonOwnerScheduleSpecs<T>(
  policy: PrincipalAclPolicy,
  isInteractive: boolean,
  specs: { list: T; get: T; create: T; update: T; setEnabled: T; del: T; runNow: T },
): T[] {
  if (canNonOwnerMutateSchedules(policy) && isInteractive) {
    return [specs.list, specs.get, specs.create, specs.update, specs.setEnabled, specs.del, specs.runNow];
  }
  return policy.flows.canToggleSchedules ? [specs.list, specs.get, specs.setEnabled] : [specs.list, specs.get];
}

export function assertNonOwnerPersonalScheduleQuota(store: Store, policy: PrincipalAclPolicy | undefined): void {
  if (!policy || isOwnerPolicy(policy)) return;
  if (policy.capabilities.entityManagement?.schedules === true) return;
  const limit = policy.flows.maxPersonalSchedules ?? 10;
  const count = store
    .list<ScheduleRuleRecord>(STORE_TABLES.schedules)
    .filter((r) => !r.deleted && r.ownerPrincipalId === policy.id).length;
  if (count >= limit) {
    throw new HostError('QUOTA_EXCEEDED', { kind: 'personal_schedules', limit, used: count });
  }
}

export function assertNonOwnerCanMutateRule(
  policy: PrincipalAclPolicy | undefined,
  rule: ScheduleRuleRecord,
  toolName: string,
): void {
  if (!policy || isOwnerPolicy(policy)) return;
  if (policy.capabilities.entityManagement?.schedules === true) return;
  const ruleOwner = rule.ownerPrincipalId?.trim() || 'owner';
  if (ruleOwner !== policy.id) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName, reason: 'SCHEDULE_OWNER_REQUIRED' });
  }
}

export function canNonOwnerToggleRule(policy: PrincipalAclPolicy, rule: ScheduleRuleRecord): boolean {
  const ruleOwner = rule.ownerPrincipalId?.trim() || 'owner';
  const isPersonalOwner = policy.flows.canManagePersonalSchedules === true && ruleOwner === policy.id;
  const hasDelegated = policy.capabilities.entityManagement?.schedules === true;
  if (!policy.flows.canToggleSchedules && !isPersonalOwner && !hasDelegated) return false;
  return rule.mode === 'flow'
    ? getFlowGrantMode(policy, rule.targetId) === 'run'
    : isBotWritable(getBotGrantMode(policy, rule.targetId));
}

export function assertNonOwnerFlowScheduleTarget(policy: PrincipalAclPolicy | undefined, flowId: string): void {
  if (!policy || isOwnerPolicy(policy)) return;
  const mode = getFlowGrantMode(policy, flowId);
  if (mode === 'none') throw new HostError('FLOW_NOT_FOUND', { flowId });
  if (mode !== 'run') throw new HostError('ACL_FORBIDDEN', { flowId });
}
