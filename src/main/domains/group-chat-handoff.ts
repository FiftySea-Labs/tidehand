import type { DatabaseSync } from 'node:sqlite';
import { HostError, type Data, type Run, type Runs, type Store } from '../../shared/host';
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
import { queryGroupSessionMessages } from '../storage/indexed-queries';
import { classifyBillingKind, estimateRunCost, resolveModelTariff } from '../usage/pricing';
import { aggregateRunUsageReceipts } from '../usage/receipts';
import type { Bot } from './bots';
import { terminal } from './common';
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
import { parseBotReplyMentions } from './group-mentions';

export const GROUP_HANDOFF_DEFAULT_MAX_HOPS = 4;
export const GROUP_HANDOFF_MIN_HOPS = 1;
export const GROUP_HANDOFF_HARD_MAX_HOPS = 5;
export const GROUP_HANDOFF_MAX_TURNS_PER_BOT = 2;

const VALID_DISPATCH_MODES = new Set<GroupDispatchMode>(['parallel', 'sequential']);

export function normalizeGroupDispatchMode(raw: unknown, fallback: GroupDispatchMode = 'parallel'): GroupDispatchMode {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string' || !VALID_DISPATCH_MODES.has(raw as GroupDispatchMode)) {
    throw new HostError('INVALID_FIELD', { field: 'dispatchMode' });
  }
  // Native group chats always dispatch user-addressed turns in parallel; accept legacy values without throwing.
  return 'parallel';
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
 * BOT-to-BOT `@mention` relay hop so multi-hop turns can never bypass quotas,
 * including unsettled usage from the just-settled hop prior to `usage.onRunSettled`.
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

function resolveEligibleMembersForRelay(
  store: Store,
  groupChat: GroupChat,
  session: GroupSession | undefined,
  callerPolicy: PrincipalAclPolicy | undefined,
): Bot[] {
  if (callerPolicy && !isOwnerPolicy(callerPolicy)) {
    const groupMode = getGroupGrantMode(callerPolicy, groupChat.id);
    if (!isGroupWritable(groupMode)) return [];
    if (!session || !canWriteGroupSession(callerPolicy, groupMode, session, { store, groupChatId: groupChat.id })) {
      return [];
    }
  }
  const authorizedIds = callerPolicy
    ? filterAuthorizedGroupMembers(callerPolicy, groupChat.memberBotIds, true)
    : groupChat.memberBotIds;
  const activeBots: Bot[] = [];
  for (const botId of authorizedIds) {
    const bot = store.get<Bot>(STORE_TABLES.bots, botId);
    if (bot && !bot.archived) activeBots.push(bot);
  }
  return activeBots;
}

/**
 * Builds concise `context`-tier `@mention` collaboration guidance for `assembleGroupSystemContext`
 * so `stable` identity/rules prefixes stay cache-stable across turns.
 */
export function buildGroupHandoffContextGuidance(params: {
  groupChat: GroupChat;
  selfBotId: string;
  eligibleMembers: readonly Bot[];
}): string | undefined {
  const { groupChat, selfBotId, eligibleMembers } = params;
  if (groupChat.allowHandoff === false) return undefined;
  const teammates = eligibleMembers.filter((bot) => bot.id !== selfBotId);
  if (teammates.length === 0) return undefined;

  const maxHops = effectiveRoundMaxHops(undefined, groupChat);
  const handles = teammates.map((bot) => `@${bot.name}`).join(', ');
  return [
    `BOT-to-BOT @mention collaboration is enabled (up to ${maxHops} steps per round; each member at most ${GROUP_HANDOFF_MAX_TURNS_PER_BOT} turns per round; @all is reserved for humans):`,
    '- Writing @TeammateName in your final reply (outside code blocks or blockquotes) automatically wakes that teammate to respond next.',
    `- Available teammates: ${handles}.`,
    '- Only @mention a teammate when you genuinely need their input, verification, action, or to return your result/blocker to the teammate who asked you. Never @mention someone just to thank, acknowledge, or refer to them in passing (use their plain name without @ instead).',
  ].join('\n');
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

function deriveBotTurnCounts(round: GroupRound, settledBotId: string): Record<string, number> {
  const counts: Record<string, number> = {};
  if (round.botTurnCounts && typeof round.botTurnCounts === 'object') {
    for (const [botId, count] of Object.entries(round.botTurnCounts)) {
      if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
        counts[botId] = Math.trunc(count);
      }
    }
  } else {
    for (const botId of round.visitedBotIds ?? []) {
      counts[botId] = (counts[botId] ?? 0) + 1;
    }
  }
  if ((counts[settledBotId] ?? 0) < 1) {
    counts[settledBotId] = 1;
  }
  return counts;
}

function collectActiveRoundBotIds(store: Store, round: GroupRound, settledRunId: string): Set<string> {
  const active = new Set<string>();
  for (const runId of round.activeRunIds) {
    if (runId === settledRunId) continue;
    const run = store.get<Run>(STORE_TABLES.runs, runId);
    if (run && !terminal.has(run.status)) {
      active.add(run.request.executor.id);
    }
  }
  return active;
}

/**
 * Post-commit, strictly error-isolated BOT-to-BOT `@mention` dispatcher invoked after
 * a BOT reply settles and commits its message & cursor. Any failure here is caught and
 * cleanly updates the round without ever rolling back the committed reply.
 */
export function dispatchNextGroupHandoffHop(params: {
  store: Store;
  runs: Runs;
  groupChatId: string;
  groupSessionId: string;
  groupRoundId: string;
  settledRun: Run;
  settledMessage: GroupMessage;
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
    if (
      !groupChat ||
      groupChat.archived ||
      groupChat.allowHandoff === false ||
      !session ||
      session.archived ||
      !round ||
      round.cancelled
    ) {
      return;
    }

    const principalId = round.originPrincipalId || OWNER_PRINCIPAL_ID;
    const callerPolicy = resolveCallerPolicy(principalId);
    const eligibleMembers = resolveEligibleMembersForRelay(store, groupChat, session, callerPolicy);
    if (eligibleMembers.length === 0) return;

    const settledBotId = settledRun.request.executor.id;
    const mentionedBotIds = parseBotReplyMentions(settledMessage.text, eligibleMembers, settledBotId);
    if (mentionedBotIds.length === 0) return;

    const botTurnCounts = deriveBotTurnCounts(round, settledBotId);
    const activeBotIds = collectActiveRoundBotIds(store, round, settledRun.id);
    const eligibleTargets = mentionedBotIds.filter(
      (botId) => (botTurnCounts[botId] ?? 0) < GROUP_HANDOFF_MAX_TURNS_PER_BOT && !activeBotIds.has(botId),
    );
    if (eligibleTargets.length === 0) return;

    const currentHop = Math.max(1, round.hopCount || 1);
    const roundMaxHops = effectiveRoundMaxHops(round, groupChat);
    const remainingBudget = roundMaxHops - currentHop;

    const emitRoundCappedOnce = (reasonText: string) => {
      const freshRound = store.get<GroupRound>(GROUP_ROUNDS_TABLE, groupRoundId) ?? round;
      store.put<GroupRound>(GROUP_ROUNDS_TABLE, {
        ...freshRound,
        pendingBotIds: [],
        updatedAt: nowMs,
      });
      const alreadyEmitted = queryGroupSessionMessages<GroupMessage>(store, groupChatId, groupSessionId).some(
        (m) => m.roundId === groupRoundId && m.systemEvent === 'round_capped',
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

    if (remainingBudget <= 0) {
      emitRoundCappedOnce(`BOT @mention relay stopped after reaching the ${roundMaxHops}-step limit.`);
      return;
    }

    // Re-verify non-owner principal quota before starting any next-hop runs (including unsettled usage).
    const quota = checkGroupHandoffPrincipalQuota(store, callerPolicy, nowMs, settledRun);
    if (!quota.allowed) {
      emitRoundCappedOnce('BOT @mention relay stopped because the usage quota limit was reached.');
      return;
    }

    const targetsToDispatch = eligibleTargets.slice(0, remainingBudget);
    const cappedRemaining = eligibleTargets.length > targetsToDispatch.length;

    const originalUserMsg = store.get<GroupMessage>(GROUP_MESSAGES_TABLE, round.triggerMessageId);
    const originalPromptText =
      originalUserMsg?.text ??
      (typeof settledRun.request.input?.text === 'string' ? settledRun.request.input.text : settledMessage.text);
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

    const startedRunIds: string[] = [];
    const nextRunBotIds: Record<string, string> = {};
    const nextVisited = [...(round.visitedBotIds ?? [])];
    const nextTargets = [...round.targetBotIds];
    let nextHopCount = currentHop;

    for (let idx = 0; idx < targetsToDispatch.length; idx += 1) {
      const nextBotId = targetsToDispatch[idx]!;
      const candidateHopIndex = nextHopCount + 1;
      try {
        const nextRun = runs.start({
          requestId: `group-hop:${groupRoundId}:${candidateHopIndex}:${nextBotId}`,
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
            fromBotId: settledBotId,
            hopIndex: candidateHopIndex,
            maxHops: roundMaxHops,
            includePriorRoundHops: true,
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
        startedRunIds.push(nextRun.id);
        nextRunBotIds[nextRun.id] = nextBotId;
        nextVisited.push(nextBotId);
        botTurnCounts[nextBotId] = (botTurnCounts[nextBotId] ?? 0) + 1;
        nextHopCount = candidateHopIndex;
        if (!nextTargets.includes(nextBotId)) nextTargets.push(nextBotId);
      } catch {
        // Isolate per-target start failures so already-started sibling runs are still
        // recorded on the round and remain cancellable & bounded by hop/turn limits.
      }
    }

    if (startedRunIds.length === 0) {
      refreshRoundState(groupRoundId);
      onGroupChanged?.(groupChatId, groupSessionId);
      return;
    }

    const latestRound = store.get<GroupRound>(GROUP_ROUNDS_TABLE, groupRoundId) ?? round;
    store.put<GroupRound>(GROUP_ROUNDS_TABLE, {
      ...latestRound,
      dispatchMode: 'parallel',
      status: 'running',
      targetBotIds: nextTargets,
      activeRunIds: [...new Set([...latestRound.activeRunIds, ...startedRunIds])],
      runBotIds: {
        ...(latestRound.runBotIds ?? {}),
        ...nextRunBotIds,
      },
      pendingBotIds: [],
      visitedBotIds: nextVisited,
      botTurnCounts,
      hopCount: nextHopCount,
      maxHops: roundMaxHops,
      updatedAt: nowMs,
    });

    if (cappedRemaining) {
      emitRoundCappedOnce(`BOT @mention relay stopped after reaching the ${roundMaxHops}-step limit.`);
      return;
    }

    onGroupChanged?.(groupChatId, groupSessionId);
  } catch {
    // Error-isolated: next-hop dispatch failure must NEVER roll back the committed reply.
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
