import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { HostError, type Data, type Execution, type Run, type Runs, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { TABLE } from '../models/routes';
import type { Connection } from '../models/types';
import {
  canWriteGroupSession,
  defaultReadUsageFromStore,
  filterAuthorizedGroupMembers,
  getGroupGrantMode,
  isGroupWritable,
  isOwnerPolicy,
  localDayKey,
  OWNER_PRINCIPAL_ID,
  type PrincipalAclPolicy,
} from '../remote/acl';
import { normalizeGenericUsage } from '../usage/normalize';
import { classifyBillingKind, estimateRunCost, resolveModelTariff } from '../usage/pricing';
import { aggregateRunUsageReceipts } from '../usage/receipts';
import type { Bot } from './bots';
import {
  GROUP_CHATS_TABLE,
  GROUP_MESSAGES_TABLE,
  GROUP_ROUNDS_TABLE,
  GROUP_SESSIONS_TABLE,
  type GroupChat,
  type GroupDispatchMode,
  type GroupMessage,
  type GroupRound,
  type GroupSession,
} from './group-chat-types';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';

export const GROUP_HANDOFF_DEFAULT_MAX_HOPS = 4;
export const GROUP_HANDOFF_MIN_HOPS = 1;
export const GROUP_HANDOFF_HARD_MAX_HOPS = 5;
export const GROUP_HANDOFF_TOOL_NAME = 'group_handoff';

const VALID_DISPATCH_MODES = new Set<GroupDispatchMode>(['parallel', 'sequential']);

export interface StagedGroupHandoff {
  runId: string;
  groupChatId: string;
  groupSessionId: string;
  groupRoundId: string;
  fromBotId: string;
  targetBotId: string;
  note?: string;
  createdAt: number;
}

const stagedHandoffsByStore = new WeakMap<Store, Map<string, StagedGroupHandoff>>();

function getStoreStageMap(store: Store): Map<string, StagedGroupHandoff> {
  let map = stagedHandoffsByStore.get(store);
  if (!map) {
    map = new Map();
    stagedHandoffsByStore.set(store, map);
  }
  return map;
}

export function stageRunGroupHandoff(store: Store, staged: StagedGroupHandoff): void {
  getStoreStageMap(store).set(staged.runId, staged);
}

export function getStagedRunGroupHandoff(store: Store, runId: string): StagedGroupHandoff | undefined {
  return getStoreStageMap(store).get(runId);
}

export function consumeRunGroupHandoff(store: Store, runId: string): StagedGroupHandoff | undefined {
  const map = stagedHandoffsByStore.get(store);
  if (!map) return undefined;
  const existing = map.get(runId);
  if (existing) map.delete(runId);
  return existing;
}

export function clearRunGroupHandoff(store: Store, runId: string): void {
  stagedHandoffsByStore.get(store)?.delete(runId);
}

export function normalizeGroupDispatchMode(raw: unknown, fallback: GroupDispatchMode = 'parallel'): GroupDispatchMode {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string' || !VALID_DISPATCH_MODES.has(raw as GroupDispatchMode)) {
    throw new HostError('INVALID_FIELD', { field: 'dispatchMode' });
  }
  return raw as GroupDispatchMode;
}

export function normalizeGroupMaxHops(raw: unknown, fallback: number = GROUP_HANDOFF_DEFAULT_MAX_HOPS): number {
  if (raw === undefined || raw === null || raw === '') {
    return Math.min(GROUP_HANDOFF_HARD_MAX_HOPS, Math.max(GROUP_HANDOFF_MIN_HOPS, Math.trunc(fallback)));
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new HostError('INVALID_FIELD', { field: 'maxHops' });
  }
  return Math.min(GROUP_HANDOFF_HARD_MAX_HOPS, Math.max(GROUP_HANDOFF_MIN_HOPS, Math.trunc(raw)));
}

export function effectiveRoundMaxHops(
  round: Pick<GroupRound, 'maxHops'> | undefined,
  groupChat: Pick<GroupChat, 'maxHops'> | undefined,
): number {
  const candidate =
    typeof round?.maxHops === 'number' && Number.isFinite(round.maxHops)
      ? round.maxHops
      : typeof groupChat?.maxHops === 'number' && Number.isFinite(groupChat.maxHops)
        ? groupChat.maxHops
        : GROUP_HANDOFF_DEFAULT_MAX_HOPS;
  return Math.min(GROUP_HANDOFF_HARD_MAX_HOPS, Math.max(GROUP_HANDOFF_MIN_HOPS, Math.trunc(candidate)));
}

export type GroupHandoffQuotaCheck =
  | { allowed: true }
  | { allowed: false; kind: 'daily_tokens' | 'monthly_usd'; limit: number; used: number };

function readUnsettledRunQuotaUsage(
  store: Store,
  pendingRun: Run | undefined,
  day: string,
  monthPrefix: string,
  nowMs: number,
): { dailyTokens: number; monthlyUsd: number } {
  if (!pendingRun) return { dailyTokens: 0, monthlyUsd: 0 };
  const db = (store as Store & { db?: DatabaseSync }).db;
  if (db) {
    try {
      const existing = db
        .prepare('SELECT 1 AS present FROM usage_ledger WHERE run_id = ? LIMIT 1')
        .get(pendingRun.id) as { present?: number } | undefined;
      if (existing?.present) return { dailyTokens: 0, monthlyUsd: 0 };
    } catch {
      // Lightweight in-memory or schema-less stores may not have usage_ledger.
    }
  }

  const directUsage = normalizeGenericUsage(pendingRun.usage ?? (pendingRun.result as Data | undefined)?.usage);
  const receiptUsage = db
    ? (() => {
        try {
          return aggregateRunUsageReceipts(db, pendingRun.id, { onlyUnsettled: true });
        } catch {
          return undefined;
        }
      })()
    : undefined;
  const directTokens = directUsage?.totalTokens ?? 0;
  const receiptTokens = receiptUsage?.totalTokens ?? 0;
  const effectiveUsage = receiptTokens > directTokens ? receiptUsage : (directUsage ?? receiptUsage);
  const occurredAt = pendingRun.endedAt ?? pendingRun.startedAt ?? pendingRun.createdAt ?? nowMs;
  const pendingDay = localDayKey(occurredAt);
  const dailyTokens = pendingDay === day ? (effectiveUsage?.totalTokens ?? 0) : 0;

  let monthlyUsd = 0;
  if (pendingDay.startsWith(monthPrefix)) {
    const actual = (
      pendingRun.actualModel && typeof pendingRun.actualModel === 'object' ? pendingRun.actualModel : {}
    ) as Data;
    const connectionId =
      typeof actual.connectionId === 'string' && actual.connectionId ? actual.connectionId : undefined;
    const connection = connectionId ? store.get<Connection>(TABLE.connection, connectionId) : undefined;
    const modelId = typeof actual.modelId === 'string' && actual.modelId ? actual.modelId : undefined;
    const estimated = effectiveUsage
      ? estimateRunCost({
          billingKind: classifyBillingKind(connection),
          usage: effectiveUsage,
          modelId,
          tariff: resolveModelTariff({ store, connection, modelId }),
        })
      : undefined;
    const estimatedUsd =
      estimated?.costKind === 'actual_estimate' &&
      typeof estimated.costUsd === 'number' &&
      Number.isFinite(estimated.costUsd) &&
      estimated.costUsd > 0
        ? estimated.costUsd
        : 0;
    const explicitCostRaw =
      (pendingRun.usage as { costUsd?: unknown } | undefined)?.costUsd ??
      (pendingRun.result as { costUsd?: unknown } | undefined)?.costUsd;
    const explicitUsd =
      typeof explicitCostRaw === 'number' && Number.isFinite(explicitCostRaw) && explicitCostRaw > 0
        ? explicitCostRaw
        : 0;
    monthlyUsd = Math.max(estimatedUsd, explicitUsd);
  }
  return { dailyTokens, monthlyUsd };
}

/**
 * Re-verifies non-owner daily token / monthly USD quota before dispatching a subsequent
 * sequential or tool-initiated handoff hop so multi-hop turns can never bypass quotas,
 * including unsettled usage from the active or just-settled hop prior to `usage.onRunSettled`.
 */
export function checkGroupHandoffPrincipalQuota(
  store: Store,
  policy: PrincipalAclPolicy | undefined,
  nowMs: number,
  pendingRun?: Run,
): GroupHandoffQuotaCheck {
  if (!policy || isOwnerPolicy(policy) || !policy.quota) return { allowed: true };
  const { dailyTokenLimit, monthlyUsdHardCap } = policy.quota;
  if (dailyTokenLimit === undefined && monthlyUsdHardCap === undefined) return { allowed: true };
  const day = localDayKey(nowMs);
  const monthPrefix = day.slice(0, 7);
  const ledgerUsage = defaultReadUsageFromStore(store, policy.id, day, monthPrefix);
  const unsettled = readUnsettledRunQuotaUsage(store, pendingRun, day, monthPrefix, nowMs);
  const dailyTokens = ledgerUsage.dailyTokens + unsettled.dailyTokens;
  const monthlyUsd = ledgerUsage.monthlyUsd + unsettled.monthlyUsd;
  if (dailyTokenLimit !== undefined && dailyTokens >= dailyTokenLimit) {
    return { allowed: false, kind: 'daily_tokens', limit: dailyTokenLimit, used: dailyTokens };
  }
  if (monthlyUsdHardCap !== undefined && monthlyUsd >= monthlyUsdHardCap) {
    return { allowed: false, kind: 'monthly_usd', limit: monthlyUsdHardCap, used: monthlyUsd };
  }
  return { allowed: true };
}

export const groupHandoffSchema = z.strictObject({
  targetBotId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe('Exact BOT ID of an unvisited member in this group chat to hand off the next turn to.'),
  note: z
    .string()
    .trim()
    .max(400)
    .optional()
    .describe('Optional short handoff note highlighting what the next BOT should examine or address.'),
});

export const GROUP_HANDOFF_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: GROUP_HANDOFF_TOOL_NAME,
  domain: 'flow_bot',
  description: 'Hand off the next turn in this group chat to one unvisited member BOT.',
  guidance:
    'Call group_handoff({ targetBotId, note }) at most once per turn when you want a specific unvisited teammate in this group chat to respond next after your reply settles. Never hand off to yourself or to a BOT that already spoke in this round.',
  searchAlias: 'group_handoff handoff pass turn next bot sequential group chat',
  schema: groupHandoffSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

function resolveEligibleMemberIdsForHandoff(
  store: Store,
  groupChat: GroupChat,
  session: GroupSession | undefined,
  callerPolicy: PrincipalAclPolicy | undefined,
): Set<string> {
  if (callerPolicy && !isOwnerPolicy(callerPolicy)) {
    const groupMode = getGroupGrantMode(callerPolicy, groupChat.id);
    if (!isGroupWritable(groupMode)) return new Set();
    if (!session || !canWriteGroupSession(callerPolicy, groupMode, session, { store, groupChatId: groupChat.id })) {
      return new Set();
    }
  }
  const authorizedIds = callerPolicy
    ? filterAuthorizedGroupMembers(callerPolicy, groupChat.memberBotIds, true)
    : groupChat.memberBotIds;
  const activeIds = new Set<string>();
  for (const botId of authorizedIds) {
    const bot = store.get<Bot>(STORE_TABLES.bots, botId);
    if (bot && !bot.archived) activeIds.add(botId);
  }
  return activeIds;
}

/**
 * Determines whether the `group_handoff` builtin tool should be exposed to a run.
 * Exposed strictly inside `group_message` runs when `groupChat.allowHandoff === true`,
 * the active round is not cancelled, `hopCount < maxHops`, and at least one unvisited
 * authorized member BOT remains.
 */
export function isGroupHandoffToolEligible(store: Store, run: Run, callerPolicy?: PrincipalAclPolicy): boolean {
  if (run.request.trigger !== 'group_message' || run.request.executor.kind !== 'bot') return false;
  const groupChatId = run.request.target.groupChatId;
  const groupSessionId = run.request.target.groupSessionId ?? run.request.target.sessionId;
  const groupRoundId = run.request.target.groupRoundId;
  if (!groupChatId || !groupSessionId || !groupRoundId) return false;

  const groupChat = store.get<GroupChat>(GROUP_CHATS_TABLE, groupChatId);
  if (!groupChat || groupChat.archived || groupChat.allowHandoff !== true) return false;

  const session = store.get<GroupSession>(GROUP_SESSIONS_TABLE, groupSessionId);
  if (!session || session.archived || session.groupChatId !== groupChatId) return false;

  const round = store.get<GroupRound>(GROUP_ROUNDS_TABLE, groupRoundId);
  if (!round || round.cancelled) return false;

  const maxHops = effectiveRoundMaxHops(round, groupChat);
  const currentHop = Math.max(1, round.hopCount || 1);
  if (currentHop >= maxHops) return false;

  const visited = new Set<string>(round.visitedBotIds ?? []);
  visited.add(run.request.executor.id);
  const eligibleIds = resolveEligibleMemberIdsForHandoff(store, groupChat, session, callerPolicy);
  for (const candidateId of eligibleIds) {
    if (!visited.has(candidateId)) return true;
  }
  return false;
}

/**
 * Executes the bounded `group_handoff` tool with all five required security checks:
 * 1. Active `group_message` run with `groupChat.allowHandoff === true` and max 1 staged handoff/hop.
 * 2. Strict hop cap (`hopCount < maxHops <= 5`).
 * 3. Acyclic target (`targetBotId !== currentBotId` and not in `visitedBotIds`).
 * 4. Confused-Deputy ACL verification (`eligibleMembersForPrincipal(..., true)`).
 * 5. Non-owner principal daily/monthly quota verification.
 */
export function executeGroupHandoffTool(params: {
  store: Store;
  execution: Execution;
  input: Data;
  intent: () => void;
  callerPolicy?: PrincipalAclPolicy;
  nowMs?: number;
}): Data {
  const { store, execution, input, intent, callerPolicy } = params;
  const nowMs = params.nowMs ?? Date.now();
  const parsed = parseToolArguments(GROUP_HANDOFF_SPEC.name, groupHandoffSchema, input, GROUP_HANDOFF_SPEC.inputSchema);
  const { run } = execution;

  if (run.request.trigger !== 'group_message' || run.request.executor.kind !== 'bot') {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName: GROUP_HANDOFF_TOOL_NAME,
      reason: 'group_handoff is only available inside multi-BOT group chats.',
    });
  }

  const groupChatId = run.request.target.groupChatId;
  const groupSessionId = run.request.target.groupSessionId ?? run.request.target.sessionId;
  const groupRoundId = run.request.target.groupRoundId;
  if (!groupChatId || !groupSessionId || !groupRoundId) {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: GROUP_HANDOFF_TOOL_NAME });
  }

  const groupChat = store.get<GroupChat>(GROUP_CHATS_TABLE, groupChatId);
  if (!groupChat || groupChat.archived || groupChat.allowHandoff !== true) {
    throw new HostError('TOOL_NOT_AVAILABLE', {
      toolName: GROUP_HANDOFF_TOOL_NAME,
      reason: 'BOT-to-BOT handoff is disabled for this group chat.',
    });
  }

  const session = store.get<GroupSession>(GROUP_SESSIONS_TABLE, groupSessionId);
  if (!session || session.archived || session.groupChatId !== groupChatId) {
    throw new HostError('CONVERSATION_NOT_FOUND', { groupSessionId });
  }

  const round = store.get<GroupRound>(GROUP_ROUNDS_TABLE, groupRoundId);
  if (!round || round.cancelled) {
    throw new HostError('ROUND_NOT_FOUND', { roundId: groupRoundId });
  }

  // At most 1 staged handoff per hop.
  if (getStagedRunGroupHandoff(store, run.id)) {
    throw new HostError('GROUP_HANDOFF_ALREADY_STAGED', {
      runId: run.id,
      reason: 'Only one group_handoff may be scheduled per turn.',
    });
  }

  // Hop cap check (hard ceiling 5).
  const maxHops = effectiveRoundMaxHops(round, groupChat);
  const currentHop = Math.max(1, round.hopCount || 1);
  if (currentHop >= maxHops) {
    throw new HostError('GROUP_HANDOFF_CAP_REACHED', {
      hopCount: currentHop,
      maxHops,
    });
  }

  const currentBotId = run.request.executor.id;
  const targetBotId = parsed.targetBotId;

  // Acyclic check: reject self-handoff or already-visited members in this round.
  const visited = new Set<string>(round.visitedBotIds ?? []);
  visited.add(currentBotId);
  if (targetBotId === currentBotId || visited.has(targetBotId)) {
    throw new HostError('GROUP_HANDOFF_CYCLE', {
      fromBotId: currentBotId,
      targetBotId,
      visitedBotIds: [...visited],
    });
  }

  // Anti-Confused-Deputy ACL check BEFORE revealing group membership or archived-BOT state.
  if (callerPolicy && !isOwnerPolicy(callerPolicy)) {
    const groupMode = getGroupGrantMode(callerPolicy, groupChat.id);
    if (
      !isGroupWritable(groupMode) ||
      !canWriteGroupSession(callerPolicy, groupMode, session, { store, groupChatId: groupChat.id }) ||
      filterAuthorizedGroupMembers(callerPolicy, [targetBotId], true).length === 0
    ) {
      throw new HostError('ACL_FORBIDDEN', {
        targetBotId,
        reason: 'Caller principal is not authorized to invoke this group member.',
      });
    }
  }

  // Member existence & active check.
  if (!groupChat.memberBotIds.includes(targetBotId)) {
    throw new HostError('BOT_NOT_IN_GROUP', { targetBotId });
  }
  const targetBot = store.get<Bot>(STORE_TABLES.bots, targetBotId);
  if (!targetBot || targetBot.archived) {
    throw new HostError('BOT_ARCHIVED', { targetBotId });
  }

  const eligibleIds = resolveEligibleMemberIdsForHandoff(store, groupChat, session, callerPolicy);
  if (!eligibleIds.has(targetBotId)) {
    throw new HostError('ACL_FORBIDDEN', {
      targetBotId,
      reason: 'Caller principal is not authorized to invoke this group member.',
    });
  }

  // Per-hop non-owner quota check (including unsettled usage from the current run).
  const quota = checkGroupHandoffPrincipalQuota(store, callerPolicy, nowMs, run);
  if (!quota.allowed) {
    throw new HostError('QUOTA_EXCEEDED', {
      kind: quota.kind,
      limit: quota.limit,
      used: quota.used,
    });
  }

  intent();
  const note = parsed.note?.trim() || undefined;
  stageRunGroupHandoff(store, {
    runId: run.id,
    groupChatId,
    groupSessionId,
    groupRoundId,
    fromBotId: currentBotId,
    targetBotId,
    ...(note ? { note } : {}),
    createdAt: nowMs,
  });

  return {
    ok: true,
    staged: true,
    targetBotId,
    targetBotName: targetBot.name,
    nextHopIndex: currentHop + 1,
    maxHops,
    ...(note ? { note } : {}),
  };
}

/**
 * Builds concise `context`-tier handoff guidance for `assembleGroupSystemContext`
 * so `stable` identity/rules prefixes stay cache-stable across turns.
 */
export function buildGroupHandoffContextGuidance(params: {
  groupChat: GroupChat;
  selfBotId: string;
  eligibleMembers: readonly Bot[];
}): string | undefined {
  const { groupChat, selfBotId, eligibleMembers } = params;
  const isSequential = groupChat.dispatchMode === 'sequential';
  const allowHandoff = groupChat.allowHandoff === true;
  if (!isSequential && !allowHandoff) return undefined;

  const maxHops = effectiveRoundMaxHops(undefined, groupChat);
  const lines: string[] = [];
  if (isSequential) {
    lines.push(
      `Turn order: Sequential handoff (up to ${maxHops} steps per round). When prior members have already answered in <group_transcript>, build on or critique their points from your role without repeating them verbatim.`,
    );
  }
  if (allowHandoff) {
    const teammates = eligibleMembers
      .filter((bot) => bot.id !== selfBotId)
      .map((bot) => `${bot.name} (targetBotId="${bot.id}")`);
    lines.push(
      `Dynamic handoff enabled (max ${maxHops} hops/round): if another unvisited teammate should respond next after your reply, call group_handoff({ targetBotId, note }) once. Never rely on plain @Name text to trigger a handoff.`,
    );
    if (teammates.length > 0) {
      lines.push(`Available handoff targets: ${teammates.join(', ')}.`);
    }
  }
  return lines.join('\n');
}

export interface GroupHandoffTurnNote {
  fromBotName: string;
  hopIndex: number;
  maxHops: number;
  note?: string;
}

export function buildGroupHandoffTurnNote(params: {
  store: Store;
  runInput: Data | undefined;
}): GroupHandoffTurnNote | undefined {
  if (!params.runInput) return undefined;
  if (params.runInput.includePriorRoundHops !== true) return undefined;
  const fromBotId = typeof params.runInput.fromBotId === 'string' ? params.runInput.fromBotId : undefined;
  if (!fromBotId) return undefined;
  const fromBotName = params.store.get<Bot>(STORE_TABLES.bots, fromBotId)?.name ?? fromBotId;
  const hopIndex =
    typeof params.runInput.hopIndex === 'number' && Number.isFinite(params.runInput.hopIndex)
      ? Math.max(1, Math.trunc(params.runInput.hopIndex))
      : 2;
  const maxHops =
    typeof params.runInput.maxHops === 'number' && Number.isFinite(params.runInput.maxHops)
      ? Math.max(hopIndex, Math.trunc(params.runInput.maxHops))
      : GROUP_HANDOFF_DEFAULT_MAX_HOPS;
  const note =
    typeof params.runInput.handoffNote === 'string' && params.runInput.handoffNote.trim()
      ? params.runInput.handoffNote.trim()
      : undefined;
  return { fromBotName, hopIndex, maxHops, ...(note ? { note } : {}) };
}

/**
 * Post-commit, strictly error-isolated next-hop dispatcher invoked after Hop `k-1`
 * has settled and committed its message & cursor. Any failure here is caught and
 * cleanly closes the round without ever rolling back Hop `k-1`.
 */
export function dispatchNextGroupHandoffHop(params: {
  store: Store;
  runs: Runs;
  groupChatId: string;
  groupSessionId: string;
  groupRoundId: string;
  settledRun: Run;
  settledMessage: GroupMessage;
  stagedHandoff?: StagedGroupHandoff;
  resolveCallerPolicy: (principalId: string) => PrincipalAclPolicy | undefined;
  writeSystemMessage: (session: GroupSession, text: string, extra: Partial<GroupMessage>) => GroupMessage;
  refreshRoundState: (roundId: string) => void;
  onGroupChanged?: (groupChatId: string, groupSessionId?: string) => void;
  nowMs?: number;
}): void {
  const {
    store,
    runs,
    groupChatId,
    groupSessionId,
    groupRoundId,
    settledRun,
    settledMessage,
    stagedHandoff,
    resolveCallerPolicy,
    writeSystemMessage,
    refreshRoundState,
    onGroupChanged,
  } = params;
  const nowMs = params.nowMs ?? Date.now();

  try {
    const groupChat = store.get<GroupChat>(GROUP_CHATS_TABLE, groupChatId);
    const session = store.get<GroupSession>(GROUP_SESSIONS_TABLE, groupSessionId);
    const round = store.get<GroupRound>(GROUP_ROUNDS_TABLE, groupRoundId);
    if (!groupChat || groupChat.archived || !session || session.archived || !round || round.cancelled) {
      return;
    }

    const principalId = round.originPrincipalId || OWNER_PRINCIPAL_ID;
    const callerPolicy = resolveCallerPolicy(principalId);
    const eligibleIds = resolveEligibleMemberIdsForHandoff(store, groupChat, session, callerPolicy);

    const visited = new Set<string>(round.visitedBotIds ?? []);
    visited.add(settledRun.request.executor.id);
    const currentHop = Math.max(1, round.hopCount || 1);
    const roundMaxHops = effectiveRoundMaxHops(round, groupChat);

    const existingPending = Array.isArray(round.pendingBotIds) ? [...round.pendingBotIds] : [];
    const hasStaged = Boolean(stagedHandoff && groupChat.allowHandoff === true);

    const emitRoundCappedOnce = (reasonText: string) => {
      const freshRound = store.get<GroupRound>(GROUP_ROUNDS_TABLE, groupRoundId) ?? round;
      store.put<GroupRound>(GROUP_ROUNDS_TABLE, {
        ...freshRound,
        pendingBotIds: [],
        updatedAt: nowMs,
      });
      const alreadyEmitted = store
        .list<GroupMessage>(GROUP_MESSAGES_TABLE)
        .some(
          (m) =>
            m.groupChatId === groupChatId &&
            m.groupSessionId === groupSessionId &&
            m.roundId === groupRoundId &&
            m.systemEvent === 'round_capped',
        );
      if (!alreadyEmitted) {
        const freshSess = store.get<GroupSession>(GROUP_SESSIONS_TABLE, groupSessionId) ?? session;
        writeSystemMessage(freshSess, reasonText, {
          roundId: groupRoundId,
          systemEvent: 'round_capped',
        });
      }
      refreshRoundState(groupRoundId);
      onGroupChanged?.(groupChatId, groupSessionId);
    };

    // Determine next candidate: prioritize explicit `group_handoff` tool call over static Mode A queue.
    let nextBotId: string | undefined;
    let remainingPending = [...existingPending];
    let handoffNote: string | undefined;
    let fromStagedTool = false;

    if (hasStaged && stagedHandoff) {
      if (currentHop >= roundMaxHops) {
        emitRoundCappedOnce(`Sequential handoff stopped after reaching the ${roundMaxHops}-step limit.`);
        return;
      }
      if (!visited.has(stagedHandoff.targetBotId) && eligibleIds.has(stagedHandoff.targetBotId)) {
        nextBotId = stagedHandoff.targetBotId;
        remainingPending = existingPending.filter((id) => id !== nextBotId);
        handoffNote = stagedHandoff.note;
        fromStagedTool = true;
      }
    }

    if (!nextBotId && round.dispatchMode === 'sequential' && remainingPending.length > 0) {
      if (currentHop >= roundMaxHops) {
        emitRoundCappedOnce(`Sequential handoff stopped after reaching the ${roundMaxHops}-step limit.`);
        return;
      }
      // Skip any member that became archived, removed, visited, or unauthorized mid-round.
      while (remainingPending.length > 0) {
        const candidate = remainingPending.shift()!;
        if (visited.has(candidate)) continue;
        if (!eligibleIds.has(candidate)) continue;
        nextBotId = candidate;
        break;
      }
    }

    if (!nextBotId) {
      // Clean up any stale pending entries if all remaining candidates were ineligible.
      if (existingPending.length > 0) {
        store.put<GroupRound>(GROUP_ROUNDS_TABLE, {
          ...round,
          pendingBotIds: [],
          updatedAt: nowMs,
        });
        refreshRoundState(groupRoundId);
        onGroupChanged?.(groupChatId, groupSessionId);
      }
      return;
    }

    // Re-verify non-owner principal quota before starting the next hop (including Hop k's unsettled usage).
    const quota = checkGroupHandoffPrincipalQuota(store, callerPolicy, nowMs, settledRun);
    if (!quota.allowed) {
      emitRoundCappedOnce('Sequential handoff stopped because the usage quota limit was reached.');
      return;
    }

    const originalUserMsg = store.get<GroupMessage>(GROUP_MESSAGES_TABLE, round.triggerMessageId);
    const originalPromptText =
      originalUserMsg?.text ??
      (typeof settledRun.request.input?.text === 'string' ? settledRun.request.input.text : settledMessage.text);
    const nextHopIndex = currentHop + 1;
    // For fixed Mode A pipelines without dynamic tool handoff, display exact planned step count (e.g. Step 2/3).
    const plannedTotal = Math.min(round.targetBotIds.length, roundMaxHops);
    const displayMaxHops =
      !fromStagedTool && round.dispatchMode === 'sequential' && groupChat.allowHandoff !== true
        ? Math.max(nextHopIndex, plannedTotal)
        : roundMaxHops;

    const nextVisited = [...visited, nextBotId];
    const nextTargetBotIds = round.targetBotIds.includes(nextBotId)
      ? round.targetBotIds
      : [...round.targetBotIds, nextBotId];
    const contextRefs = Array.isArray(settledRun.request.input?.contextRefs)
      ? settledRun.request.input.contextRefs
      : undefined;
    const replyPreview =
      typeof settledRun.request.input?.replyPreview === 'string'
        ? settledRun.request.input.replyPreview
        : originalUserMsg?.replyPreview;
    const inputRefs = settledRun.request.inputRefs?.length
      ? settledRun.request.inputRefs
      : originalUserMsg?.attachments?.map((att) => att.id);

    const nextRun = runs.start({
      requestId: `group-hop:${groupRoundId}:${nextHopIndex}:${nextBotId}`,
      trigger: 'group_message',
      executor: { kind: 'bot', id: nextBotId },
      target: {
        sessionId: session.id,
        groupChatId: groupChat.id,
        groupSessionId: session.id,
        groupRoundId: round.id,
      },
      input: {
        text: originalPromptText,
        messageId: settledMessage.id,
        originalUserMessageId: round.triggerMessageId,
        routingReason: 'handoff',
        fromBotId: settledRun.request.executor.id,
        hopIndex: nextHopIndex,
        maxHops: displayMaxHops,
        includePriorRoundHops: true,
        ...(handoffNote ? { handoffNote } : {}),
        ...(contextRefs?.length ? { contextRefs } : {}),
        ...(replyPreview ? { replyPreview } : {}),
      },
      ...(inputRefs?.length ? { inputRefs } : {}),
      origin: {
        ...(settledRun.request.origin ?? {}),
        principalId,
        isGroupChat: true,
        groupChatId: groupChat.id,
        groupChatName: groupChat.name,
        groupSessionId: session.id,
        groupRoundId: round.id,
      },
    });

    const latestRound = store.get<GroupRound>(GROUP_ROUNDS_TABLE, groupRoundId) ?? round;
    store.put<GroupRound>(GROUP_ROUNDS_TABLE, {
      ...latestRound,
      dispatchMode: latestRound.dispatchMode ?? (fromStagedTool ? 'sequential' : latestRound.dispatchMode),
      status: 'running',
      targetBotIds: nextTargetBotIds,
      activeRunIds: [...new Set([...latestRound.activeRunIds, nextRun.id])],
      runBotIds: {
        ...(latestRound.runBotIds ?? {}),
        [nextRun.id]: nextBotId,
      },
      pendingBotIds: remainingPending,
      visitedBotIds: nextVisited,
      hopCount: nextHopIndex,
      maxHops: roundMaxHops,
      ...(handoffNote ? { handoffNote } : {}),
      updatedAt: nowMs,
    });
    onGroupChanged?.(groupChatId, groupSessionId);
  } catch {
    // Error-isolated: next-hop dispatch failure must NEVER roll back Hop k-1's committed reply.
    try {
      const latestRound = store.get<GroupRound>(GROUP_ROUNDS_TABLE, groupRoundId);
      if (latestRound && !latestRound.cancelled && (latestRound.pendingBotIds?.length ?? 0) > 0) {
        store.put<GroupRound>(GROUP_ROUNDS_TABLE, {
          ...latestRound,
          pendingBotIds: [],
          updatedAt: Date.now(),
        });
      }
      refreshRoundState(groupRoundId);
      onGroupChanged?.(groupChatId, groupSessionId);
    } catch {
      // Best-effort round state cleanup after isolated next-hop failure.
    }
  }
}
