import { normalizeScheduleChannelDelivery, type ScheduleChannelDelivery } from '@tidehand/remote-protocol';
import { HostError, type Data, type Item, type ModelSelection, type ObjectRef, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { normalizePreRunGuard } from '../domains/flow-guard';
import { OWNER_PRINCIPAL_ID, resolveOriginPrincipalId } from '../remote/acl';
import { readTiming } from './calendar';
import { resolveValidatedScheduleEndAt, resolveValidatedScheduleMaxRuns } from './end-time-and-cleanup';
import type { SchedulerRule } from './schedule-settlement';

const object = (value: unknown): Data | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Data) : undefined;

function identifier(value: unknown) {
  if (typeof value !== 'string' || !value || value.length > 180) throw new HostError('INVALID_INPUT');
  return value;
}

/**
 * Validates and builds a canonical `SchedulerRule` record for `schedules.save`.
 * Enforces owner === target, channel/check_script ACL boundaries, project binding,
 * human `endAt` & `maxRuns` validation, and archived reactivation resets.
 */
export function buildScheduleRuleDraft<T extends SchedulerRule>(params: {
  store: Store;
  input: Data;
  id: string;
  version: number;
  nowMs: number;
  previous?: T;
  requireObject: (ref: ObjectRef) => unknown;
  requireSession: (botId: string, id: string) => void;
}): T {
  const { store, input, id, version, nowMs, previous, requireObject, requireSession } = params;
  const timing = readTiming(input);
  if (input.mode !== 'bot' && input.mode !== 'flow') throw new HostError('INVALID_INPUT');
  const targetId = identifier(input.targetId);
  const canonicalOwner: ObjectRef = { kind: input.mode, id: targetId };
  requireObject(canonicalOwner);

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
  if (input.mode === 'bot' && (!instruction || instruction.length > 16_000)) {
    throw new HostError('MISSING_SCHEDULE_INSTRUCTION');
  }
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
        ? (previous?.preRunGuard as ReturnType<typeof normalizePreRunGuard> | undefined)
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
    channelDelivery = previous.channelDelivery as ScheduleChannelDelivery | undefined;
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
    nowMs,
  });
  const maxRuns = resolveValidatedScheduleMaxRuns({
    rawMaxRuns: input.maxRuns,
    frequency: timing.frequency,
    previous,
    isAgentCaller: false,
  });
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
  const prevOwnerPid = (previous as (T & { ownerPrincipalId?: string }) | undefined)?.ownerPrincipalId;
  const originPid =
    typeof (input.origin as { principalId?: unknown } | undefined)?.principalId === 'string'
      ? String((input.origin as { principalId: string }).principalId).trim()
      : '';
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
      ? prevOwnerPid
        ? { ownerPrincipalId: prevOwnerPid }
        : {}
      : originPid && originPid !== OWNER_PRINCIPAL_ID
        ? { ownerPrincipalId: originPid }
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
  } as T;
}
