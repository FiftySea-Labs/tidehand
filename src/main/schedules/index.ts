import { randomUUID } from 'node:crypto';
import {
  normalizeScheduleChannelDelivery,
  resolveScheduleAutoSessionTitle,
  type ScheduleChannelDelivery,
} from '@tidehand/remote-protocol';
import { STORE_TABLES } from '../../shared/store-tables';
import { hasActiveScheduleRun } from '../storage/indexed-queries';
import {
  HostError,
  type Data,
  type Domains,
  type Handlers,
  type Item,
  type ModelSelection,
  type ObjectRef,
  type Run,
  type RunRequest,
  type Store,
} from '../../shared/host';
import type { Runtime } from '../runtime/runs';
import {
  evaluateCheckScriptGuard,
  evaluatePreRunGuard,
  normalizePreRunGuard,
  type FlowPreRunGuard,
} from '../domains/flow-guard';
import { isProjectAutomationConsentApproved } from '../domains/projects/manifest';
import { evaluateScheduleReadiness } from '../policy/schedule-readiness';
import { extractPreservedParentOrigin } from '../policy/trusted-policy';
import {
  OWNER_PRINCIPAL_ID,
  type PrincipalAclPolicy,
  type RemoteAclStore,
  resolveOriginPrincipalId,
  resolveRunPrincipalId,
} from '../remote/acl';
import { nextPoint, readTiming, type TimePoint, type Timing } from './calendar';
import {
  archiveOrDrainScheduleRule,
  canAutoArchiveScheduleRule,
  cleanupExpiredSchedules,
  collapseOfflineMissedSlots,
  hasOtherActiveScheduleRun,
  hasScheduleReachedEnd,
  hasScheduleReachedMaxRuns,
  migrateLegacySchedulesToArchive,
  resolveValidatedScheduleEndAt,
  resolveValidatedScheduleMaxRuns,
  STARTUP_MISFIRE_GRACE_MS,
  type ExpiredScheduleCleanupResult,
  type ScheduleArchivedReason,
  type ScheduleEndedReason,
  type ScheduleTerminalIssue,
} from './end-time-and-cleanup';

export { collapseOfflineMissedSlots, STARTUP_MISFIRE_GRACE_MS };
import {
  buildManualScheduleOccurrence,
  isScheduleRuleVisibleToPrincipal,
  listUnifiedScheduleOccurrences,
  type ScheduleOccurrence,
  type ScheduleOccurrenceTrigger,
} from './occurrence-history';

type Rule = Item &
  Timing & {
    version: number;
    owner: ObjectRef;
    createdBy?: ObjectRef;
    name: string;
    mode: 'bot' | 'flow';
    targetId: string;
    projectId?: string;
    sessionId?: string;
    instruction?: string;
    historyScope?: 'recent' | 'none';
    preRunGuard?: FlowPreRunGuard;
    silentByDefault?: boolean;
    urgent?: boolean;
    channelDelivery?: ScheduleChannelDelivery;
    input?: Data;
    enabled: boolean;
    deleted?: boolean;
    catchUp?: boolean;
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
    consecutiveUnattendedBlocks?: number;
    autoPausedAt?: number;
    autoPausedReason?: string;
  };

type Occurrence = ScheduleOccurrence;

const tolerance = 90_000;
const UNATTENDED_BLOCK_AUTO_PAUSE_THRESHOLD = 2;
const oneDay = 86_400_000;
const object = (value: unknown): Data | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Data) : undefined;

function detectUnattendedBlockReason(run: Run): string | undefined {
  const blocked = run.result?.unattendedBlocked;
  if (blocked && typeof blocked === 'object') {
    const rec = blocked as Record<string, unknown>;
    const reason = typeof rec.reason === 'string' && rec.reason.trim() ? rec.reason.trim() : 'UNATTENDED_BLOCKED';
    const toolName = typeof rec.toolName === 'string' && rec.toolName.trim() ? rec.toolName.trim() : undefined;
    return toolName ? `${reason} (${toolName})` : reason;
  }
  if (blocked === true) return 'UNATTENDED_BLOCKED';
  if (run.result?.mcpAuthRequired) return 'MCP_AUTH_REQUIRED';
  if (run.result?.browserAuthRequired) return 'BROWSER_AUTH_REQUIRED';
  if (
    run.status === 'failed' &&
    (run.error === 'MODEL_AUTH_REQUIRED' ||
      run.error === 'MODEL_AUTH_FAILED' ||
      run.error === 'UNATTENDED_APPROVAL_REQUIRED')
  ) {
    return run.error;
  }
  return undefined;
}

function identifier(value: unknown) {
  if (typeof value !== 'string' || !value || value.length > 180) throw new HostError('INVALID_INPUT');
  return value;
}

export interface SchedulerOptions {
  onSelfHealSession?: (info: { scheduleId: string; botId: string; sessionId: string; version: number }) => void;
  emitScheduleSelfHealed?: (info: { scheduleId: string; botId: string; sessionId: string; version: number }) => void;
  onScheduleAutoPaused?: (info: {
    scheduleId: string;
    scheduleName: string;
    executor: ObjectRef;
    sessionId?: string;
    reason: string;
    consecutiveBlocks: number;
    autoPausedAt: number;
  }) => void;
  onScheduleRenamed?: (scheduleId: string, nextTitle: string) => void;
  aclStore?: Pick<RemoteAclStore, 'resolvePolicy'>;
  dataRoot?: string;
}

export function createScheduler(
  store: Store,
  runtime: Runtime,
  domains: Domains,
  now = Date.now,
  options?: SchedulerOptions,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let enabled = false;
  const inFlightCheckScripts = new Set<string>();
  const pendingCheckTasks = new Set<Promise<void>>();
  const activeCheckControllers = new Set<AbortController>();
  let cleanupBarrierActive = false;
  function assertNotInCleanupBarrier() {
    if (cleanupBarrierActive) throw new HostError('RESOURCE_BUSY', { reason: 'SCHEDULE_CLEANUP_IN_PROGRESS' });
  }
  function archiveOrDrainRule(
    rule: Rule,
    timestamp: number,
    reason: ScheduleEndedReason,
    opts?: { exemptRunId?: string; summary?: string },
  ) {
    return archiveOrDrainScheduleRule(
      store,
      (id, exempt) => runtime.invalidateSchedule(id, exempt),
      rule,
      timestamp,
      reason,
      { inFlightCheckScripts, ...opts },
    );
  }
  function markRuleTerminalIssue(rule: Rule, issue: ScheduleTerminalIssue): Rule {
    return store.put<Rule>(STORE_TABLES.schedules, {
      ...rule,
      enabled: false,
      archived: false,
      point: undefined,
      nextAt: undefined,
      endingPendingDrain: undefined,
      terminalIssue: issue,
      version: rule.version + 1,
    });
  }
  function requireObject(ref: ObjectRef) {
    const resource = store.get(ref.kind === 'bot' ? 'bots' : 'flows', ref.id);
    if (!resource || resource.archived === true) throw new HostError('SCHEDULE_TARGET_UNAVAILABLE');
    return resource;
  }
  function isSessionAvailable(botId: string, id: string): boolean {
    const session = store.get(STORE_TABLES.bot_sessions, id);
    return Boolean(session && session.botId === botId && session.archived !== true && session.deleted !== true);
  }
  function requireSession(botId: string, id: string) {
    if (!isSessionAvailable(botId, id)) {
      throw new HostError('SCHEDULE_SESSION_UNAVAILABLE');
    }
  }
  function createAutoChatSession(botId: string, title?: string, projectId?: string, ownerOrigin?: Data): string {
    const cleanTitle = resolveScheduleAutoSessionTitle(title);
    if (!projectId && !ownerOrigin && domains.createChatSession) {
      return domains.createChatSession(botId, cleanTitle);
    }
    const createHandler = domains.handlers?.['conversations.create'];
    if (createHandler) {
      const created = createHandler({
        botId,
        title: cleanTitle,
        ...(projectId ? { projectId } : {}),
        ...(ownerOrigin ? { origin: ownerOrigin, visibility: 'private' } : {}),
      }) as { id?: string } | undefined;
      if (typeof created?.id === 'string' && created.id) {
        return created.id;
      }
    }
    if (domains.createChatSession) {
      return domains.createChatSession(botId, cleanTitle);
    }
    throw new HostError('SCHEDULE_SESSION_UNAVAILABLE');
  }
  function current(input: Data): Rule {
    const rule = store.get<Rule>(STORE_TABLES.schedules, identifier(input.id));
    if (!rule || rule.deleted) throw new HostError('NOT_FOUND');
    if (input.expectedVersion !== rule.version) throw new HostError('VERSION_CONFLICT');
    return rule;
  }
  function savePoint(rule: Rule, point: TimePoint | undefined) {
    return store.put<Rule>(STORE_TABLES.schedules, { ...rule, point, nextAt: point?.at });
  }
  function draft(input: Data, id: string, version: number, previous?: Rule): Rule {
    const timing = readTiming(input);
    if (input.mode !== 'bot' && input.mode !== 'flow') throw new HostError('INVALID_INPUT');
    const targetId = identifier(input.targetId);
    const canonicalOwner: ObjectRef = { kind: input.mode, id: targetId };
    requireObject(canonicalOwner);

    // Enforce owner === target invariant while gracefully normalizing legacy cross-entity rules.
    const rawOwner = object(input.owner);
    let createdBy: ObjectRef | undefined = previous?.createdBy;
    if (rawOwner) {
      if (rawOwner.kind !== 'bot' && rawOwner.kind !== 'flow') throw new HostError('INVALID_INPUT');
      const suppliedOwner: ObjectRef = { kind: rawOwner.kind, id: identifier(rawOwner.id) };
      const matchesTarget = suppliedOwner.kind === canonicalOwner.kind && suppliedOwner.id === canonicalOwner.id;
      if (!matchesTarget) {
        const legacyUpdate =
          Boolean(previous) && previous!.owner.kind === suppliedOwner.kind && previous!.owner.id === suppliedOwner.id;
        const legacyBotOwnsFlow = input.mode === 'flow' && suppliedOwner.kind === 'bot';
        if (!legacyUpdate && !legacyBotOwnsFlow) {
          throw new HostError('INVALID_SCHEDULE_TARGET');
        }
        createdBy = createdBy ?? suppliedOwner;
      }
    }
    const rawCreatedBy = object(input.createdBy);
    if (rawCreatedBy && (rawCreatedBy.kind === 'bot' || rawCreatedBy.kind === 'flow')) {
      createdBy = { kind: rawCreatedBy.kind, id: identifier(rawCreatedBy.id) };
    }

    const sessionId = input.mode === 'bot' && input.sessionId ? identifier(input.sessionId) : undefined;
    if (sessionId) requireSession(targetId, sessionId);
    const name = typeof input.name === 'string' ? input.name.trim().slice(0, 160) : '';
    if (!name) throw new HostError('INVALID_INPUT');
    const instruction = typeof input.instruction === 'string' ? input.instruction.trim() : undefined;
    if (input.mode === 'bot' && (!instruction || instruction.length > 16_000))
      throw new HostError('MISSING_SCHEDULE_INSTRUCTION');
    let selection = object(input.modelOverride) as ModelSelection | undefined;
    if (selection && !['direct', 'modelRoute', 'providerRoute'].includes(String(selection.kind))) {
      throw new HostError('INVALID_MODEL_SELECTION');
    }
    if (selection?.effort?.trim().toLowerCase() === 'persistent') {
      selection = { ...selection, effort: 'xhigh' };
    }
    const preRunGuard =
      input.mode === 'bot' && input.preRunGuard !== undefined
        ? normalizePreRunGuard(input.preRunGuard)
        : input.mode === 'bot'
          ? previous?.preRunGuard
          : undefined;
    const silentByDefault =
      input.mode === 'bot'
        ? input.silentByDefault === undefined
          ? previous?.silentByDefault
          : input.silentByDefault === true
        : undefined;
    const urgent = input.urgent === undefined ? previous?.urgent : input.urgent === true;
    const boundSession = sessionId
      ? store.get<Item & { purpose?: string }>(STORE_TABLES.bot_sessions, sessionId)
      : undefined;
    const isBoundChannelSession = input.mode === 'bot' && boundSession?.purpose === 'channel';
    const callerPrincipalId = resolveOriginPrincipalId(object(input.origin));
    const isNonOwnerCaller = callerPrincipalId !== OWNER_PRINCIPAL_ID;
    if (isNonOwnerCaller && input.channelDelivery !== undefined) {
      throw new HostError('FORBIDDEN', { field: 'channelDelivery' });
    }
    if (isNonOwnerCaller && preRunGuard?.mode === 'check_script') {
      throw new HostError('FORBIDDEN', { field: 'preRunGuard' });
    }
    let channelDelivery: ScheduleChannelDelivery | undefined;
    if (input.channelDelivery === null) {
      channelDelivery = { mode: 'none' };
    } else if (input.channelDelivery !== undefined) {
      const normalized = normalizeScheduleChannelDelivery(input.channelDelivery);
      if (!normalized) throw new HostError('INVALID_INPUT', { field: 'channelDelivery' });
      channelDelivery = normalized;
    } else if (previous) {
      channelDelivery = previous.channelDelivery;
    } else {
      channelDelivery = isBoundChannelSession ? { mode: 'bound_channel' } : { mode: 'none' };
    }
    if (channelDelivery?.mode === 'bound_channel' && !isBoundChannelSession) {
      channelDelivery = { mode: 'none' };
    }
    if (channelDelivery?.mode === 'selected') {
      const validIds = channelDelivery.channelIds.filter((channelId) => {
        const ch = store.get<Item & { name?: string; status?: string }>(STORE_TABLES.channels, channelId);
        return Boolean(ch && !(ch.status === 'idle' && ch.name === '__removed__'));
      });
      channelDelivery = validIds.length > 0 ? { mode: 'selected', channelIds: validIds } : { mode: 'none' };
    }
    const enabled = input.enabled !== false;
    const endAt = resolveValidatedScheduleEndAt({
      rawEndAt: input.endAt,
      frequency: timing.frequency,
      previous,
      isAgentCaller: false,
      nowMs: now(),
    });
    const maxRuns = resolveValidatedScheduleMaxRuns({
      rawMaxRuns: input.maxRuns,
      frequency: timing.frequency,
      previous,
      isAgentCaller: false,
    });
    // Reset completedRuns when explicitly reactivating an archived max_runs_reached schedule
    // or converting to/from `once`.
    let completedRuns: number | undefined;
    if (timing.frequency !== 'once') {
      if (
        enabled &&
        previous?.archived === true &&
        previous.archivedReason === 'max_runs_reached' &&
        typeof maxRuns === 'number' &&
        (previous.completedRuns ?? 0) >= maxRuns
      ) {
        completedRuns = 0;
      } else if (typeof previous?.completedRuns === 'number' && previous.completedRuns > 0) {
        completedRuns = previous.completedRuns;
      }
    }
    const projectId =
      typeof input.projectId === 'string' && input.projectId.trim()
        ? input.projectId.trim().slice(0, 128)
        : input.projectId === null
          ? undefined
          : previous?.projectId;
    if (projectId && typeof input.projectId === 'string') {
      const project = store.get<
        Item & { archived?: boolean; leadBotId?: string; memberBotIds?: string[]; flowIds?: string[] }
      >(STORE_TABLES.projects, projectId);
      if (!project || project.archived) {
        throw new HostError('PROJECT_NOT_FOUND', { projectId });
      }
      const boundTarget =
        input.mode === 'bot'
          ? project.leadBotId === targetId ||
            (Array.isArray(project.memberBotIds) && project.memberBotIds.includes(targetId))
          : Array.isArray(project.flowIds) && project.flowIds.includes(targetId);
      if (!boundTarget) {
        throw new HostError('FORBIDDEN', { reason: 'SCHEDULE_TARGET_NOT_BOUND_TO_PROJECT', projectId, targetId });
      }
    }
    return {
      id,
      name,
      version,
      owner: canonicalOwner,
      ...(createdBy && (createdBy.kind !== canonicalOwner.kind || createdBy.id !== canonicalOwner.id)
        ? { createdBy }
        : {}),
      mode: input.mode,
      targetId,
      ...(projectId ? { projectId } : {}),
      sessionId,
      instruction,
      input: input.mode === 'flow' ? (object(input.input) ?? {}) : undefined,
      enabled,
      ...(!enabled && previous?.autoPausedAt !== undefined
        ? {
            autoPausedAt: previous.autoPausedAt,
            ...(previous.autoPausedReason ? { autoPausedReason: previous.autoPausedReason } : {}),
            ...(previous.consecutiveUnattendedBlocks !== undefined
              ? { consecutiveUnattendedBlocks: previous.consecutiveUnattendedBlocks }
              : {}),
          }
        : {}),
      catchUp: input.catchUp === true && timing.frequency === 'once',
      historyScope: input.historyScope === 'none' ? 'none' : 'recent',
      ...(preRunGuard && preRunGuard.mode !== 'none' ? { preRunGuard } : {}),
      ...(silentByDefault ? { silentByDefault: true } : {}),
      ...(urgent ? { urgent: true } : {}),
      ...(channelDelivery ? { channelDelivery } : {}),
      ...(endAt !== undefined ? { endAt } : {}),
      ...(maxRuns !== undefined ? { maxRuns } : {}),
      ...(completedRuns !== undefined ? { completedRuns } : {}),
      ...(previous
        ? previous.ownerPrincipalId
          ? { ownerPrincipalId: previous.ownerPrincipalId }
          : {}
        : typeof (input.origin as { principalId?: unknown } | undefined)?.principalId === 'string' &&
            String((input.origin as { principalId: string }).principalId).trim() &&
            String((input.origin as { principalId: string }).principalId).trim() !== OWNER_PRINCIPAL_ID
          ? { ownerPrincipalId: String((input.origin as { principalId: string }).principalId).trim() }
          : {}),
      ...(!enabled && previous?.endedAt !== undefined
        ? {
            endedAt: previous.endedAt,
            ...(previous.endedReason ? { endedReason: previous.endedReason } : {}),
            ...(previous.endNoticePostedAt !== undefined ? { endNoticePostedAt: previous.endNoticePostedAt } : {}),
          }
        : {}),
      ...(!enabled && previous?.archived === true
        ? {
            archived: true,
            ...(previous.archivedAt !== undefined ? { archivedAt: previous.archivedAt } : {}),
            ...(previous.archivedReason ? { archivedReason: previous.archivedReason } : {}),
          }
        : {}),
      ...(!enabled && !previous?.archived && previous?.terminalIssue ? { terminalIssue: previous.terminalIssue } : {}),
      modelOverride: selection,
      ...timing,
    };
  }
  function request(
    rule: Rule,
    requestId: string,
    occurrence?: Occurrence,
    readOnlyCatchUp = false,
    preRunGuardFingerprint?: string,
    callerOrigin?: Data,
    overrideModel?: ModelSelection,
    explicitTrigger?: ScheduleOccurrenceTrigger,
    checkScriptOutput?: { context?: string; diagnostic?: string },
  ): RunRequest {
    const targetRef: ObjectRef = { kind: rule.mode, id: rule.targetId };
    requireObject(targetRef);
    const trigger: ScheduleOccurrenceTrigger = explicitTrigger ?? (occurrence ? 'schedule' : 'schedule_trial');
    const preservedCallerOrigin = extractPreservedParentOrigin(callerOrigin);
    const ruleOwnerPrincipalId =
      typeof (rule as Rule & { ownerPrincipalId?: unknown }).ownerPrincipalId === 'string' &&
      String((rule as Rule & { ownerPrincipalId: string }).ownerPrincipalId).trim() &&
      String((rule as Rule & { ownerPrincipalId: string }).ownerPrincipalId).trim() !== OWNER_PRINCIPAL_ID
        ? String((rule as Rule & { ownerPrincipalId: string }).ownerPrincipalId).trim()
        : undefined;
    const callerPrincipalId =
      typeof preservedCallerOrigin.principalId === 'string' && preservedCallerOrigin.principalId.trim()
        ? preservedCallerOrigin.principalId.trim()
        : ruleOwnerPrincipalId;
    const isNonOwnerCaller = Boolean(callerPrincipalId && callerPrincipalId !== OWNER_PRINCIPAL_ID);
    const base = {
      requestId,
      trigger,
      executor: targetRef,
      origin: {
        ...preservedCallerOrigin,
        ...(isNonOwnerCaller ? { principalId: callerPrincipalId } : {}),
        // Authoritative schedule fields always take precedence over callerOrigin.
        scheduleId: rule.id,
        scheduleVersion: rule.version,
        occurrenceId: occurrence?.id,
        ...(occurrence?.scheduledForUtc !== undefined ? { scheduledForUtc: occurrence.scheduledForUtc } : {}),
        creator: rule.createdBy ?? targetRef,
        readOnlyCatchUp,
        sourceLabel: rule.name,
        ...(rule.urgent ? { urgent: true } : {}),
        ...(preRunGuardFingerprint ? { preRunGuardFingerprint } : {}),
        ...(overrideModel ? { switchOnce: true } : {}),
      },
      modelOverride: overrideModel ?? rule.modelOverride,
    } satisfies Omit<RunRequest, 'target'>;
    if (rule.mode === 'flow') return { ...base, target: { flowId: rule.targetId }, input: rule.input };
    const trimmedName = rule.name.trim();
    const schedulePurposeRef = isNonOwnerCaller ? `${rule.id}:p:${callerPrincipalId}` : rule.id;
    const scheduleOwnership = isNonOwnerCaller
      ? { ownerPrincipalId: callerPrincipalId, visibility: 'private' as const }
      : undefined;
    let sessionId: string;
    let effectiveVersion = rule.version;
    if (rule.sessionId) {
      if (isSessionAvailable(rule.targetId, rule.sessionId)) {
        sessionId = rule.sessionId;
      } else if (isNonOwnerCaller) {
        throw new HostError('SCHEDULE_SESSION_UNAVAILABLE');
      } else {
        // Self-heal a deleted or archived bound conversation for owner/automated triggers,
        // bump schedule version, persist the new binding, and notify subscribers after commit.
        sessionId = createAutoChatSession(rule.targetId, trimmedName || 'Schedule run');
        const latest = store.get<Rule>(STORE_TABLES.schedules, rule.id) ?? rule;
        const nextVersion = latest.version + 1;
        store.put<Rule>(STORE_TABLES.schedules, { ...latest, sessionId, version: nextVersion });
        effectiveVersion = nextVersion;
        const notifySelfHeal = () => {
          const hook = options?.onSelfHealSession ?? options?.emitScheduleSelfHealed;
          hook?.({
            scheduleId: rule.id,
            botId: rule.targetId,
            sessionId,
            version: nextVersion,
          });
        };
        if (typeof store.afterCommit === 'function') {
          store.afterCommit(notifySelfHeal);
        } else {
          notifySelfHeal();
        }
      }
    } else {
      sessionId = domains.ensureSession(
        rule.targetId,
        'schedule',
        schedulePurposeRef,
        trimmedName ? `Schedule · ${trimmedName}` : 'Schedule run',
        scheduleOwnership,
      );
      requireSession(rule.targetId, sessionId);
    }
    return {
      ...base,
      origin: {
        ...base.origin,
        scheduleVersion: effectiveVersion,
      },
      target: { sessionId },
      input: {
        instruction: rule.instruction,
        historyScope: rule.historyScope,
        ...(rule.silentByDefault ? { silentByDefault: true } : {}),
        ...(checkScriptOutput?.context ? { checkScriptContext: checkScriptOutput.context } : {}),
        ...(checkScriptOutput?.diagnostic ? { checkScriptDiagnostic: checkScriptOutput.diagnostic } : {}),
      },
    };
  }
  type PendingCheckScriptClaim = {
    rule: Rule;
    occurrence: Occurrence;
    catchUp: boolean;
    workspacePath?: string;
    script: string;
    allowNetwork?: boolean;
  };

  async function finalizeAsyncCheckScript(pending: PendingCheckScriptClaim): Promise<void> {
    const { rule, occurrence, catchUp, workspacePath, script, allowNetwork } = pending;
    const controller = new AbortController();
    activeCheckControllers.add(controller);
    try {
      const result = await evaluateCheckScriptGuard({
        workspacePath,
        script,
        allowNetwork,
        scheduleId: rule.id,
        botId: rule.targetId,
        scheduledFor: occurrence.scheduledForUtc,
        dataRoot: options?.dataRoot,
        signal: controller.signal,
      });

      if (controller.signal.aborted) {
        try {
          store.put(STORE_TABLES.schedule_occurrences, {
            ...occurrence,
            status: 'skipped',
            reason: 'SCHEDULER_PAUSED',
          });
        } catch {
          // Ignore store writes if the database already closed during host shutdown.
        }
        return;
      }

      store.transaction(() => {
        const latestRule = store.get<Rule>(STORE_TABLES.schedules, rule.id);
        if (
          !latestRule ||
          latestRule.deleted ||
          latestRule.archived ||
          !latestRule.enabled ||
          latestRule.version !== rule.version
        ) {
          store.put(STORE_TABLES.schedule_occurrences, {
            ...occurrence,
            status: 'skipped',
            reason: 'SCHEDULE_CHANGED',
          });
          return;
        }
        if (hasScheduleReachedEnd(latestRule, now())) {
          archiveOrDrainRule(latestRule, now(), 'end_time_reached');
          store.put(STORE_TABLES.schedule_occurrences, {
            ...occurrence,
            status: 'skipped',
            reason: 'SCHEDULE_ENDED',
          });
          return;
        }
        if (hasScheduleReachedMaxRuns(latestRule)) {
          archiveOrDrainRule(latestRule, now(), 'max_runs_reached');
          store.put(STORE_TABLES.schedule_occurrences, {
            ...occurrence,
            status: 'skipped',
            reason: 'SCHEDULE_MAX_RUNS_REACHED',
          });
          return;
        }
        if (!result.shouldRun) {
          store.put(STORE_TABLES.schedule_occurrences, {
            ...occurrence,
            status: 'skipped',
            reason:
              result.reason && result.reason !== 'check_script_skipped'
                ? `PRE_GUARD_CHECK_SCRIPT: ${result.reason}`
                : 'PRE_GUARD_NO_CHANGE',
          });
          if (latestRule.frequency === 'once') {
            archiveOrDrainRule(latestRule, now(), 'completed_once');
          }
          return;
        }
        const unfinished = hasActiveScheduleRun(store, latestRule.id);
        if (unfinished) {
          store.put(STORE_TABLES.schedule_occurrences, {
            ...occurrence,
            status: 'skipped',
            reason: 'PREVIOUS_RUN_ACTIVE',
          });
          return;
        }
        try {
          const runRequest = request(
            latestRule,
            `schedule:${occurrence.id}`,
            occurrence,
            catchUp,
            undefined,
            undefined,
            undefined,
            undefined,
            { context: result.context, diagnostic: result.diagnostic },
          );
          if (catchUp && !runtime.permitsReadOnlyCatchUp(runRequest)) throw new HostError('READ_ONLY_UNVERIFIED');
          if (runtime.isBusy(runRequest)) throw new HostError('RESOURCE_BUSY');
          const run = runtime.runs.start(runRequest);
          store.put(STORE_TABLES.schedule_occurrences, { ...occurrence, status: 'claimed', runId: run.id });
          if (latestRule.frequency === 'once' || (latestRule.point === undefined && latestRule.nextAt === undefined)) {
            const refreshed = store.get<Rule>(STORE_TABLES.schedules, latestRule.id);
            if (refreshed && !refreshed.deleted && !refreshed.archived) {
              store.put<Rule>(STORE_TABLES.schedules, { ...refreshed, endingPendingDrain: true });
            }
          }
        } catch (error) {
          if (!(error instanceof HostError)) throw error;
          const status =
            error.code === 'RESOURCE_BUSY' ? 'skipped' : error.code === 'READ_ONLY_UNVERIFIED' ? 'missed' : 'blocked';
          store.put(STORE_TABLES.schedule_occurrences, {
            ...occurrence,
            status,
            reason: error.code,
          });
          if (latestRule.frequency === 'once') {
            markRuleTerminalIssue(latestRule, {
              kind: status === 'missed' ? 'missed' : 'blocked',
              occurredAt: now(),
              occurrenceId: occurrence.id,
              reason: error.code,
            });
          }
        }
      });
    } catch (error) {
      console.error(
        'Schedule check_script execution failed',
        error instanceof HostError ? error.code : 'CHECK_SCRIPT_FAILED',
      );
    } finally {
      activeCheckControllers.delete(controller);
    }
  }

  function claim(ruleId: string, timestamp: number, cold: boolean) {
    const pendingCheck = store.transaction((): PendingCheckScriptClaim | undefined => {
      const rule = store.get<Rule>(STORE_TABLES.schedules, ruleId);
      const point = rule?.point;
      if (!rule?.enabled || rule.deleted || rule.archived) return undefined;
      if (hasScheduleReachedEnd(rule, timestamp)) {
        archiveOrDrainRule(rule, timestamp, 'end_time_reached');
        return undefined;
      }
      if (hasScheduleReachedMaxRuns(rule)) {
        archiveOrDrainRule(rule, timestamp, 'max_runs_reached');
        return undefined;
      }
      if (!point || point.at > timestamp) return undefined;
      if (typeof rule.endAt === 'number' && point.at >= rule.endAt) {
        archiveOrDrainRule(rule, timestamp, 'end_time_reached');
        return undefined;
      }
      const late = timestamp - point.at;
      const coldGraceWindow = Math.max(tolerance, STARTUP_MISFIRE_GRACE_MS);
      const optInOnceCatchUp = rule.frequency === 'once' && rule.catchUp === true;
      const withinStartupGrace = cold && late > 0 && late <= coldGraceWindow;
      const missed = withinStartupGrace ? false : late > tolerance || (cold && late > 0);
      const catchUp = missed && optInOnceCatchUp && late <= oneDay;

      if (point.scheduledForUtc !== undefined && missed && !catchUp && rule.frequency !== 'once') {
        const effectiveCutoff = typeof rule.endAt === 'number' ? Math.min(timestamp, rule.endAt) : timestamp;
        const collapsed = collapseOfflineMissedSlots(rule, point, effectiveCutoff, cold);
        const boundedNext =
          typeof rule.endAt === 'number' && collapsed.nextValidPoint && collapsed.nextValidPoint.at >= rule.endAt
            ? undefined
            : collapsed.nextValidPoint;
        savePoint(rule, boundedNext);
        const collapsedPoint = collapsed.lastMissedPoint;
        if (typeof rule.endAt === 'number' && collapsedPoint.at >= rule.endAt) {
          return undefined;
        }
        const collapsedKey =
          collapsedPoint.scheduledForUtc === undefined
            ? `${rule.timeZone}:${collapsedPoint.nominalLocal}`
            : String(collapsedPoint.scheduledForUtc);
        const collapsedId = `${rule.id}:${collapsedKey}`;
        if (!store.get(STORE_TABLES.schedule_occurrences, collapsedId)) {
          store.put(STORE_TABLES.schedule_occurrences, {
            id: collapsedId,
            scheduleId: rule.id,
            scheduleVersion: rule.version,
            scheduledForUtc: collapsedPoint.scheduledForUtc,
            nominalLocal: collapsedPoint.nominalLocal,
            status: 'missed',
            reason: 'APP_UNAVAILABLE',
            ...(collapsed.missedCount > 1
              ? {
                  missedCount: collapsed.missedCount,
                  missedFromUtc: point.scheduledForUtc,
                }
              : {}),
          });
        }
        return undefined;
      }

      const rawNext = nextPoint(rule, point.at);
      const isFinalByMaxRuns =
        rule.frequency !== 'once' && typeof rule.maxRuns === 'number' && (rule.completedRuns ?? 0) + 1 >= rule.maxRuns;
      const boundedNext =
        isFinalByMaxRuns || (typeof rule.endAt === 'number' && rawNext && rawNext.at >= rule.endAt)
          ? undefined
          : rawNext;
      const savedAfterPoint = savePoint(rule, boundedNext);
      const key =
        point.scheduledForUtc === undefined ? `${rule.timeZone}:${point.nominalLocal}` : String(point.scheduledForUtc);
      const id = `${rule.id}:${key}`;
      if (store.get(STORE_TABLES.schedule_occurrences, id)) return undefined;
      const occurrence: Occurrence = {
        id,
        scheduleId: rule.id,
        scheduleVersion: rule.version,
        scheduledForUtc: point.scheduledForUtc,
        nominalLocal: point.nominalLocal,
        status: 'skipped',
      };
      if (point.scheduledForUtc === undefined) {
        store.put(STORE_TABLES.schedule_occurrences, { ...occurrence, reason: 'DST_GAP' });
        if (rule.frequency === 'once') {
          markRuleTerminalIssue(savedAfterPoint, {
            kind: 'missed',
            occurredAt: timestamp,
            occurrenceId: occurrence.id,
            reason: 'DST_GAP',
          });
        }
        return undefined;
      }
      if (missed && !catchUp) {
        store.put(STORE_TABLES.schedule_occurrences, { ...occurrence, status: 'missed', reason: 'APP_UNAVAILABLE' });
        if (rule.frequency === 'once') {
          markRuleTerminalIssue(savedAfterPoint, {
            kind: 'missed',
            occurredAt: timestamp,
            occurrenceId: occurrence.id,
            reason: 'APP_UNAVAILABLE',
          });
        }
        return undefined;
      }
      const unfinished = inFlightCheckScripts.has(rule.id) || hasActiveScheduleRun(store, rule.id);
      if (unfinished) {
        store.put(STORE_TABLES.schedule_occurrences, { ...occurrence, reason: 'PREVIOUS_RUN_ACTIVE' });
        return undefined;
      }
      // Fail-closed consent verification for project-materialized schedules before execution.
      const ruleProjectMeta = savedAfterPoint as Rule & { projectId?: string; automationKey?: string };
      if (
        ruleProjectMeta.projectId &&
        ruleProjectMeta.automationKey &&
        !isProjectAutomationConsentApproved(store, ruleProjectMeta.projectId, ruleProjectMeta.automationKey, 'schedule')
      ) {
        store.put(STORE_TABLES.schedules, {
          ...savedAfterPoint,
          enabled: false,
          autoPausedReason: 'AUTOMATION_CONSENT_REQUIRED',
          ...(rule.frequency === 'once'
            ? {
                archived: false,
                terminalIssue: {
                  kind: 'blocked' as const,
                  occurredAt: timestamp,
                  occurrenceId: occurrence.id,
                  reason: 'AUTOMATION_CONSENT_REQUIRED',
                },
              }
            : {}),
          version: savedAfterPoint.version + 1,
          updatedAt: now(),
        });
        store.put(STORE_TABLES.schedule_occurrences, {
          ...occurrence,
          status: 'blocked',
          reason: 'AUTOMATION_CONSENT_REQUIRED',
        });
        return undefined;
      }
      // Zero-token pre-run guard for BOT schedules (reuses Flow guard engine).
      let preRunGuardFingerprint: string | undefined;
      let checkScriptOutput: { context?: string; diagnostic?: string } | undefined;
      if (rule.mode === 'bot' && rule.preRunGuard && rule.preRunGuard.mode !== 'none') {
        const bot = store.get<Item & { workspacePath?: string; allowShell?: boolean }>(
          STORE_TABLES.bots,
          rule.targetId,
        );
        const evaluation = evaluatePreRunGuard(
          store,
          `schedule:${rule.id}`,
          bot?.workspacePath,
          rule.preRunGuard,
          'schedule',
        );
        if (evaluation.skip) {
          store.put(STORE_TABLES.schedule_occurrences, {
            ...occurrence,
            status: 'skipped',
            reason: 'PRE_GUARD_NO_CHANGE',
          });
          if (rule.frequency === 'once') {
            archiveOrDrainRule(savedAfterPoint, timestamp, 'completed_once');
          }
          return undefined;
        }
        if (evaluation.asyncRequired && rule.preRunGuard.mode === 'check_script' && rule.preRunGuard.script) {
          if (bot?.allowShell === false) {
            checkScriptOutput = {
              diagnostic: 'Check script skipped: shell execution is disabled for this BOT (allowShell=false).',
            };
          } else {
            store.put(STORE_TABLES.schedule_occurrences, {
              ...occurrence,
              status: 'skipped',
              reason: 'PRE_GUARD_CHECKING',
            });
            return {
              rule: savedAfterPoint,
              occurrence,
              catchUp,
              workspacePath: bot?.workspacePath,
              script: rule.preRunGuard.script,
              allowNetwork: rule.preRunGuard.allowNetwork,
            };
          }
        }
        preRunGuardFingerprint = evaluation.fingerprint;
      }
      try {
        store.transaction(() => {
          const runRequest = request(
            savedAfterPoint,
            `schedule:${id}`,
            occurrence,
            catchUp,
            preRunGuardFingerprint,
            undefined,
            undefined,
            undefined,
            checkScriptOutput,
          );
          if (catchUp && !runtime.permitsReadOnlyCatchUp(runRequest)) throw new HostError('READ_ONLY_UNVERIFIED');
          if (runtime.isBusy(runRequest)) throw new HostError('RESOURCE_BUSY');
          const run = runtime.runs.start(runRequest);
          store.put(STORE_TABLES.schedule_occurrences, { ...occurrence, status: 'claimed', runId: run.id });
          if (rule.frequency === 'once' || boundedNext === undefined) {
            const latest = store.get<Rule>(STORE_TABLES.schedules, rule.id);
            if (latest && !latest.deleted && !latest.archived) {
              store.put<Rule>(STORE_TABLES.schedules, { ...latest, endingPendingDrain: true });
            }
          }
        });
      } catch (error) {
        if (!(error instanceof HostError)) throw error;
        const occStatus =
          error.code === 'RESOURCE_BUSY' ? 'skipped' : error.code === 'READ_ONLY_UNVERIFIED' ? 'missed' : 'blocked';
        store.put(STORE_TABLES.schedule_occurrences, {
          ...occurrence,
          status: occStatus,
          reason: error.code,
        });
        if (rule.frequency === 'once') {
          const latest = store.get<Rule>(STORE_TABLES.schedules, rule.id) ?? savedAfterPoint;
          markRuleTerminalIssue(latest, {
            kind: occStatus === 'missed' ? 'missed' : 'blocked',
            occurredAt: timestamp,
            occurrenceId: occurrence.id,
            reason: error.code,
          });
        }
      }
      return undefined;
    });

    if (pendingCheck) {
      inFlightCheckScripts.add(pendingCheck.rule.id);
      const task = finalizeAsyncCheckScript(pendingCheck).finally(() => {
        inFlightCheckScripts.delete(pendingCheck.rule.id);
        pendingCheckTasks.delete(task);
      });
      pendingCheckTasks.add(task);
    }
  }

  function reconcile(cold = false) {
    const timestamp = now();
    for (const rule of store.list<Rule>(STORE_TABLES.schedules)) {
      if (rule.deleted || rule.archived) continue;
      if (rule.enabled && hasScheduleReachedEnd(rule, timestamp)) {
        archiveOrDrainRule(rule, timestamp, 'end_time_reached');
        continue;
      }
      if (rule.enabled && hasScheduleReachedMaxRuns(rule)) {
        archiveOrDrainRule(rule, timestamp, 'max_runs_reached');
        continue;
      }
      if (
        rule.enabled &&
        rule.endingPendingDrain === true &&
        canAutoArchiveScheduleRule(store, rule, timestamp, { inFlightCheckScripts })
      ) {
        const reason: ScheduleEndedReason =
          rule.frequency === 'once'
            ? 'completed_once'
            : hasScheduleReachedMaxRuns(rule)
              ? 'max_runs_reached'
              : 'end_time_reached';
        archiveOrDrainRule(rule, timestamp, reason);
        continue;
      }
      for (let count = 0; count < 64; count++) {
        const currentRule = store.get<Rule>(STORE_TABLES.schedules, rule.id);
        if (
          !currentRule?.enabled ||
          currentRule.deleted ||
          currentRule.archived ||
          !currentRule.point ||
          currentRule.point.at > timestamp
        )
          break;
        claim(rule.id, timestamp, cold);
      }
    }
    domains.tick?.(timestamp);
    runtime.expire();
  }

  function plan() {
    if (timer) clearTimeout(timer);
    if (!enabled) return;
    const next = Math.min(
      ...store
        .list<Rule>(STORE_TABLES.schedules)
        .filter((rule) => rule.enabled && !rule.deleted && !rule.archived)
        .map((rule) => Math.min(rule.nextAt ?? Infinity, rule.endAt ?? Infinity)),
    );
    const delay = Math.max(100, Math.min(Number.isFinite(next) ? next - now() : 30_000, 30_000));
    timer = setTimeout(() => {
      try {
        reconcile();
      } catch (error) {
        console.error('Schedule reconciliation failed', error instanceof HostError ? error.code : 'SCHEDULE_FAILED');
      } finally {
        plan();
      }
    }, delay);
  }

  function resolveCallerPolicy(input: Data | undefined): PrincipalAclPolicy | undefined {
    const callerPrincipalId = resolveOriginPrincipalId(object(input?.origin));
    if (callerPrincipalId === OWNER_PRINCIPAL_ID || !options?.aclStore) return undefined;
    return options.aclStore.resolvePolicy(callerPrincipalId);
  }

  const handlers: Handlers = {
    'schedules.list': (input) => {
      const principalPolicy = resolveCallerPolicy(input);
      return {
        rules: store
          .list<Rule>(STORE_TABLES.schedules)
          .filter((rule) => !rule.deleted && isScheduleRuleVisibleToPrincipal(store, principalPolicy, rule))
          .sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity)),
        occurrences: listUnifiedScheduleOccurrences(store, runtime, { limit: 300, principalPolicy }),
      };
    },
    'schedules.occurrences': (input) => {
      const scheduleId = identifier(input.scheduleId ?? input.id);
      const limit = typeof input.limit === 'number' ? Math.max(1, Math.min(50, Math.floor(input.limit))) : 10;
      const principalPolicy = resolveCallerPolicy(input);
      return listUnifiedScheduleOccurrences(store, runtime, { scheduleId, limit, principalPolicy });
    },
    'schedules.preview': (input) => {
      const timing = readTiming(input);
      const endAt =
        typeof input.endAt === 'number' && Number.isFinite(input.endAt) && input.endAt > 0 ? input.endAt : undefined;
      const maxRuns =
        timing.frequency !== 'once' &&
        typeof input.maxRuns === 'number' &&
        Number.isInteger(input.maxRuns) &&
        input.maxRuns > 0
          ? input.maxRuns
          : undefined;
      const limit = maxRuns !== undefined ? Math.min(4, maxRuns) : 4;
      const next: number[] = [];
      let point = nextPoint(timing, now());
      for (let i = 0; i < 12 && point && next.length < limit; i++) {
        if (point.scheduledForUtc !== undefined) {
          if (endAt !== undefined && point.scheduledForUtc >= endAt) break;
          next.push(point.scheduledForUtc);
        }
        point = nextPoint(timing, point.at);
      }
      return { nextAt: next[0], next };
    },
    'schedules.readiness': (input) => {
      let target: ObjectRef | undefined;
      if (input.scheduleId !== undefined || input.id !== undefined) {
        const scheduleId = identifier(input.scheduleId ?? input.id);
        const rule = store.get<Rule>(STORE_TABLES.schedules, scheduleId);
        if (!rule || rule.deleted) throw new HostError('SCHEDULE_NOT_FOUND');
        target = { kind: rule.mode, id: rule.targetId };
      } else if (input.target && typeof input.target === 'object' && !Array.isArray(input.target)) {
        const raw = input.target as Data;
        const kind = raw.kind === 'bot' || raw.kind === 'flow' ? raw.kind : undefined;
        const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : undefined;
        if (kind && id) target = { kind, id };
      } else if (
        (input.kind === 'bot' || input.kind === 'flow') &&
        typeof input.targetId === 'string' &&
        input.targetId.trim()
      ) {
        target = { kind: input.kind, id: input.targetId.trim() };
      }
      if (!target) throw new HostError('INVALID_INPUT', { field: 'target' });
      return evaluateScheduleReadiness(store, target);
    },
    'schedules.save': (input) => {
      assertNotInCleanupBarrier();
      const { value, hadPrevious } = store.transaction(() => {
        const previous = input.id ? current(input) : undefined;
        const rule = draft(input, previous?.id ?? randomUUID(), (previous?.version ?? 0) + 1, previous);
        const rawNext = rule.enabled ? nextPoint(rule, now()) : undefined;
        const next = typeof rule.endAt === 'number' && rawNext && rawNext.at >= rule.endAt ? undefined : rawNext;
        if (rule.enabled && rule.frequency === 'once' && !next) throw new HostError('SCHEDULE_DATE_PASSED');
        if (rule.enabled && hasScheduleReachedMaxRuns(rule)) {
          throw new HostError('SCHEDULE_MAX_RUNS_REACHED', {
            maxRuns: rule.maxRuns,
            completedRuns: rule.completedRuns ?? 0,
          });
        }
        let finalRule = rule;
        if (rule.mode === 'bot' && !rule.sessionId && input.autoCreateSession === true) {
          const ruleOwner = (rule as Rule & { ownerPrincipalId?: string }).ownerPrincipalId;
          const ownerOrigin = ruleOwner && ruleOwner !== OWNER_PRINCIPAL_ID ? { principalId: ruleOwner } : undefined;
          const autoSessionId = createAutoChatSession(rule.targetId, rule.name, rule.projectId, ownerOrigin);
          finalRule = { ...rule, sessionId: autoSessionId };
        }
        return { value: savePoint(finalRule, next), hadPrevious: Boolean(previous) };
      });
      if (hadPrevious) {
        runtime.invalidateSchedule(value.id);
        // Sync linked schedule-owned sessions when rule name changes (never overwrite manual user renames).
        const cleanName = value.name?.trim().slice(0, 120);
        if (cleanName) {
          if (options?.onScheduleRenamed) {
            options.onScheduleRenamed(value.id, cleanName);
          } else {
            const linked = store
              .list<
                Item & {
                  botId?: string;
                  purpose?: string;
                  purposeRef?: string;
                  title?: string;
                  titleSource?: string;
                  archived?: boolean;
                  version?: number;
                }
              >(STORE_TABLES.bot_sessions)
              .filter(
                (s) => !s.archived && s.purpose === 'schedule' && s.purposeRef === value.id && s.titleSource !== 'user',
              );
            for (const sess of linked) {
              if (sess.title === cleanName && sess.titleSource === 'system_sync') continue;
              store.put(STORE_TABLES.bot_sessions, {
                ...sess,
                title: cleanName,
                titleSource: 'system_sync',
                version: (sess.version ?? 1) + 1,
                updatedAt: now(),
              });
            }
          }
        }
      }
      plan();
      return value;
    },
    'schedules.setEnabled': (input) => {
      assertNotInCleanupBarrier();
      const rule = current(input);
      if (typeof input.enabled !== 'boolean') throw new HostError('INVALID_INPUT');
      if (rule.enabled === input.enabled && !rule.archived) return rule;
      if (input.enabled && typeof rule.endAt === 'number' && rule.endAt <= now()) {
        throw new HostError('SCHEDULE_END_TIME_PAST', { endAt: rule.endAt });
      }
      const nextCompletedRuns =
        input.enabled && rule.archived === true && rule.archivedReason === 'max_runs_reached' ? 0 : rule.completedRuns;
      if (input.enabled && hasScheduleReachedMaxRuns({ ...rule, completedRuns: nextCompletedRuns })) {
        throw new HostError('SCHEDULE_MAX_RUNS_REACHED', {
          maxRuns: rule.maxRuns,
          completedRuns: nextCompletedRuns ?? 0,
        });
      }
      const rawNext = input.enabled ? nextPoint(rule, now()) : undefined;
      if (input.enabled && rule.frequency === 'once' && !rawNext) {
        throw new HostError('SCHEDULE_DATE_PASSED');
      }
      const nextRule: Rule = {
        ...rule,
        enabled: input.enabled,
        version: rule.version + 1,
        ...(input.enabled
          ? {
              archived: undefined,
              archivedAt: undefined,
              archivedReason: undefined,
              endingPendingDrain: undefined,
              terminalIssue: undefined,
              consecutiveUnattendedBlocks: undefined,
              autoPausedAt: undefined,
              autoPausedReason: undefined,
              endedAt: undefined,
              endedReason: undefined,
              endNoticePostedAt: undefined,
              ...(nextCompletedRuns !== undefined ? { completedRuns: nextCompletedRuns } : {}),
            }
          : {}),
      };
      const boundedNext =
        typeof nextRule.endAt === 'number' && rawNext && rawNext.at >= nextRule.endAt ? undefined : rawNext;
      const value = savePoint(nextRule, boundedNext);
      runtime.invalidateSchedule(rule.id);
      plan();
      return value;
    },
    'schedules.archive': (input) => {
      assertNotInCleanupBarrier();
      const rule = current(input);
      if (rule.archived === true && !rule.enabled) return rule;
      const timestamp = now();
      const value = savePoint(
        {
          ...rule,
          enabled: false,
          archived: true,
          archivedAt: timestamp,
          archivedReason: 'manual',
          endingPendingDrain: undefined,
          terminalIssue: undefined,
          version: rule.version + 1,
        },
        undefined,
      );
      runtime.invalidateSchedule(rule.id);
      plan();
      return value;
    },
    'schedules.unarchive': (input) => {
      assertNotInCleanupBarrier();
      const rule = current(input);
      const shouldEnable = input.enable === true;
      const nextCompletedRuns = rule.archivedReason === 'max_runs_reached' ? 0 : rule.completedRuns;
      if (shouldEnable && typeof rule.endAt === 'number' && rule.endAt <= now()) {
        throw new HostError('SCHEDULE_END_TIME_PAST', { endAt: rule.endAt });
      }
      if (shouldEnable && hasScheduleReachedMaxRuns({ ...rule, completedRuns: nextCompletedRuns })) {
        throw new HostError('SCHEDULE_MAX_RUNS_REACHED', {
          maxRuns: rule.maxRuns,
          completedRuns: nextCompletedRuns ?? 0,
        });
      }
      const rawNext = shouldEnable ? nextPoint(rule, now()) : undefined;
      if (shouldEnable && rule.frequency === 'once' && !rawNext) {
        throw new HostError('SCHEDULE_DATE_PASSED');
      }
      const boundedNext = typeof rule.endAt === 'number' && rawNext && rawNext.at >= rule.endAt ? undefined : rawNext;
      const value = savePoint(
        {
          ...rule,
          enabled: shouldEnable,
          archived: undefined,
          archivedAt: undefined,
          archivedReason: undefined,
          endedAt: undefined,
          endedReason: undefined,
          endNoticePostedAt: undefined,
          endingPendingDrain: undefined,
          terminalIssue: undefined,
          consecutiveUnattendedBlocks: undefined,
          autoPausedAt: undefined,
          autoPausedReason: undefined,
          ...(nextCompletedRuns !== undefined ? { completedRuns: nextCompletedRuns } : {}),
          version: rule.version + 1,
        },
        boundedNext,
      );
      runtime.invalidateSchedule(rule.id);
      plan();
      return value;
    },
    'schedules.delete': (input) => {
      assertNotInCleanupBarrier();
      const rule = current(input);
      const value = savePoint({ ...rule, enabled: false, deleted: true, version: rule.version + 1 }, undefined);
      runtime.invalidateSchedule(rule.id);
      plan();
      return value;
    },
    'schedules.runNow': (input) => {
      assertNotInCleanupBarrier();
      const scheduleId = identifier(input.id);
      const reqId = identifier(input.requestId);
      const callerOrigin = object(input.origin);
      const callerPrincipalId = resolveOriginPrincipalId(extractPreservedParentOrigin(callerOrigin));
      return store.transaction(() => {
        const rule = store.get<Rule>(STORE_TABLES.schedules, scheduleId);
        if (!rule || rule.deleted) throw new HostError('NOT_FOUND');
        const existingReq = store.get(STORE_TABLES.run_requests, reqId);
        if (existingReq && typeof existingReq.runId === 'string') {
          const existingRun = runtime.runs.get(existingReq.runId);
          if (existingRun) {
            if (
              existingRun.request.trigger !== 'schedule_trial' ||
              existingRun.request.origin?.scheduleId !== rule.id ||
              resolveRunPrincipalId(existingRun) !== callerPrincipalId
            ) {
              throw new HostError('REQUEST_CONFLICT');
            }
            return existingRun;
          }
        }
        if (input.expectedVersion !== rule.version) throw new HostError('VERSION_CONFLICT');
        const overrideModel = object(input.modelOverride) as ModelSelection | undefined;
        const manualOccurrence = buildManualScheduleOccurrence({
          scheduleId: rule.id,
          scheduleVersion: rule.version,
          requestId: reqId,
          timestamp: now(),
          timeZone: rule.timeZone,
          principalId: callerPrincipalId,
        });
        const runRequest = request(
          rule,
          reqId,
          manualOccurrence,
          false,
          undefined,
          callerOrigin,
          overrideModel,
          'schedule_trial',
        );
        const run = runtime.runs.start(runRequest);
        const effectiveVersion =
          typeof runRequest.origin?.scheduleVersion === 'number' ? runRequest.origin.scheduleVersion : rule.version;
        store.put<Occurrence>(STORE_TABLES.schedule_occurrences, {
          ...manualOccurrence,
          scheduleVersion: effectiveVersion,
          status: 'claimed',
          runId: run.id,
        });
        return run;
      });
    },
  };
  function onRunSettled(run: Run): void {
    const isTrial = run.request.trigger === 'schedule_trial';
    if (run.request.trigger !== 'schedule' && !isTrial) return;
    const scheduleId =
      typeof run.request.origin?.scheduleId === 'string' && run.request.origin.scheduleId.trim()
        ? run.request.origin.scheduleId.trim()
        : undefined;
    if (!scheduleId) return;

    const blockReason = isTrial ? undefined : detectUnattendedBlockReason(run);
    let recovered = false;
    let autoPausedEvent:
      | {
          scheduleId: string;
          scheduleName: string;
          executor: ObjectRef;
          sessionId?: string;
          reason: string;
          consecutiveBlocks: number;
          autoPausedAt: number;
        }
      | undefined;

    let archivedScheduleId: string | undefined;
    let markedTerminalIssue = false;

    store.transaction(() => {
      const rule = store.get<Rule>(STORE_TABLES.schedules, scheduleId);
      if (!rule || rule.deleted || rule.archived) return;
      const nowMs = now();

      // Manual trial rerun (`schedule_trial`) recovering an active terminal-issue rule:
      // clear the issue and auto-archive completed one-off or exhausted recurring rules.
      if (isTrial) {
        if (!blockReason && (run.status === 'succeeded' || run.status === 'partial')) {
          recovered = true;
          if (rule.terminalIssue) {
            if (rule.frequency === 'once') {
              const res = archiveOrDrainRule(
                {
                  ...rule,
                  terminalIssue: undefined,
                  consecutiveUnattendedBlocks: undefined,
                  autoPausedAt: undefined,
                  autoPausedReason: undefined,
                },
                nowMs,
                'completed_once',
                { exemptRunId: run.id },
              );
              if (res.archived) archivedScheduleId = rule.id;
              return;
            }
            if (hasScheduleReachedMaxRuns(rule) || hasScheduleReachedEnd(rule, nowMs)) {
              const endReason: ScheduleEndedReason = hasScheduleReachedMaxRuns(rule)
                ? 'max_runs_reached'
                : 'end_time_reached';
              const res = archiveOrDrainRule(
                {
                  ...rule,
                  terminalIssue: undefined,
                  consecutiveUnattendedBlocks: undefined,
                  autoPausedAt: undefined,
                  autoPausedReason: undefined,
                },
                nowMs,
                endReason,
                { exemptRunId: run.id },
              );
              if (res.archived) archivedScheduleId = rule.id;
              return;
            }
            store.put<Rule>(STORE_TABLES.schedules, {
              ...rule,
              terminalIssue: undefined,
              consecutiveUnattendedBlocks: undefined,
              autoPausedAt: undefined,
              autoPausedReason: undefined,
            });
            return;
          }
          if (
            rule.consecutiveUnattendedBlocks !== undefined ||
            rule.autoPausedAt !== undefined ||
            rule.autoPausedReason !== undefined
          ) {
            store.put<Rule>(STORE_TABLES.schedules, {
              ...rule,
              consecutiveUnattendedBlocks: undefined,
              autoPausedAt: undefined,
              autoPausedReason: undefined,
            });
          }
        }
        return;
      }

      if (!rule.enabled && !rule.endingPendingDrain) return;

      const isTerminalSlot =
        rule.frequency === 'once' ||
        (rule.endingPendingDrain === true && rule.point === undefined && rule.nextAt === undefined);

      if (!blockReason && (run.status === 'succeeded' || run.status === 'partial')) {
        recovered = true;
        const cleanedRule: Rule = {
          ...rule,
          consecutiveUnattendedBlocks: undefined,
          autoPausedAt: undefined,
          autoPausedReason: undefined,
          terminalIssue: undefined,
          ...(rule.frequency !== 'once' ? { completedRuns: (rule.completedRuns ?? 0) + 1 } : {}),
        };

        if (cleanedRule.frequency === 'once') {
          const savedOnce = store.put<Rule>(STORE_TABLES.schedules, cleanedRule);
          const res = archiveOrDrainRule(savedOnce, nowMs, 'completed_once', { exemptRunId: run.id });
          if (res.archived) archivedScheduleId = rule.id;
          return;
        }

        const reachedMax = hasScheduleReachedMaxRuns(cleanedRule);
        const reachedEnd = hasScheduleReachedEnd(cleanedRule, nowMs);
        const shouldArchiveRecurring =
          reachedMax || reachedEnd || (cleanedRule.endingPendingDrain === true && cleanedRule.point === undefined);

        const savedRecurring = store.put<Rule>(STORE_TABLES.schedules, cleanedRule);
        if (shouldArchiveRecurring) {
          const endReason: ScheduleEndedReason = reachedMax ? 'max_runs_reached' : 'end_time_reached';
          const res = archiveOrDrainRule(savedRecurring, nowMs, endReason, { exemptRunId: run.id });
          if (res.archived) archivedScheduleId = rule.id;
        }
        return;
      }

      // Failed / cancelled / unattended-blocked settlement:
      // Never silently archive a one-off or final draining run; surface in active list with `terminalIssue`.
      if (isTerminalSlot && !hasOtherActiveScheduleRun(store, rule.id, run.id)) {
        markRuleTerminalIssue(rule, {
          kind: blockReason ? 'blocked' : 'failed',
          occurredAt: nowMs,
          runId: run.id,
          reason: blockReason ?? run.error ?? run.status,
        });
        markedTerminalIssue = true;
        return;
      }

      if (blockReason) {
        const nextCount = (rule.consecutiveUnattendedBlocks ?? 0) + 1;
        if (nextCount >= UNATTENDED_BLOCK_AUTO_PAUSE_THRESHOLD) {
          const pausedAt = nowMs;
          store.put<Rule>(STORE_TABLES.schedules, {
            ...rule,
            enabled: false,
            version: rule.version + 1,
            point: undefined,
            nextAt: undefined,
            consecutiveUnattendedBlocks: nextCount,
            autoPausedAt: pausedAt,
            autoPausedReason: blockReason,
          });
          autoPausedEvent = {
            scheduleId: rule.id,
            scheduleName: rule.name,
            executor: { kind: rule.mode, id: rule.targetId },
            ...(rule.sessionId ? { sessionId: rule.sessionId } : {}),
            reason: blockReason,
            consecutiveBlocks: nextCount,
            autoPausedAt: pausedAt,
          };
        } else {
          store.put<Rule>(STORE_TABLES.schedules, {
            ...rule,
            consecutiveUnattendedBlocks: nextCount,
          });
        }
      }
    });

    if (recovered || archivedScheduleId || markedTerminalIssue) {
      store.emitScopeChange?.('schedules', false);
      store.emitScopeChange?.('schedule_occurrences', false);
      if (archivedScheduleId) plan();
    }

    if (autoPausedEvent) {
      runtime.invalidateSchedule(autoPausedEvent.scheduleId);
      plan();
      options?.onScheduleAutoPaused?.(autoPausedEvent);
    }
  }

  return {
    handlers,
    reconcile,
    onRunSettled,
    runNow(
      id: string,
      requestId: string,
      options?: { expectedVersion?: number; origin?: Data; modelOverride?: ModelSelection },
    ): { id?: string; runId?: string } {
      return handlers['schedules.runNow']({ id, requestId, ...options }) as { id?: string; runId?: string };
    },
    onExternalChange(scheduleId: string, exemptRunId?: string) {
      runtime.invalidateSchedule(scheduleId, exemptRunId);
      plan();
    },
    pause() {
      enabled = false;
      if (timer) clearTimeout(timer);
      for (const controller of activeCheckControllers) {
        controller.abort();
      }
      activeCheckControllers.clear();
    },
    resume() {
      enabled = true;
      plan();
    },
    runExpiredCleanup(retentionMs?: number): ExpiredScheduleCleanupResult {
      cleanupBarrierActive = true;
      try {
        return cleanupExpiredSchedules(store, {
          nowMs: now(),
          retentionMs,
          inFlightCheckScripts,
        });
      } finally {
        cleanupBarrierActive = false;
      }
    },
    migrateLegacySchedules() {
      return migrateLegacySchedulesToArchive(store, now());
    },
    async flushPendingChecks(): Promise<void> {
      while (pendingCheckTasks.size > 0) {
        await Promise.all([...pendingCheckTasks]);
      }
    },
  };
}
