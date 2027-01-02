import { renderMentionDisplayText, type StructuredContextRef } from '@tidehand/composer-kit';
import {
  formatCardActionPromptContent,
  formatCardActionSingleLineSummary,
  normalizeMessageCardActionMeta,
  resolveUserMessageCardActionView,
  type MessageCardActionMeta,
} from '@tidehand/remote-protocol';
import { digest } from './common';
import { HostError, type Data, type Item, type PromptPart, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import type { CapabilitySnapshot } from '../capabilities/registry';
import { formatCapabilityTurnDelta } from '../context/assemblers';
import { estimateTokens } from '../context/tokens';
import {
  collectResumedTurnContextSections,
  createTurnContextSessionStore,
  prependTurnContext,
  renderTurnContextBlock,
  type TurnContextSection,
  type TurnContextSessionStore,
} from '../context/turn-context';
import { resolveFrozenWorkspaceInstructions } from '../context/workspace-instructions-snapshot';
import { isOwnerPolicy, OWNER_PRINCIPAL_ID, type PrincipalAclPolicy } from '../remote/acl';
import type { Memory, MemorySessionSnapshot } from './memory-model';
import { computeMemoryTurnDelta, getOrFreezeSessionMemorySnapshot, touchMemorySnapshotDelta } from './memory-prompt';
import { formatGroupTranscriptJsonlRow, neutralizeGroupFence } from './group-mentions';
import type { Attachments, GroupAttachmentScope } from './attachments';
import type { GroupHandoffTurnNote } from './group-chat-handoff';
import type { GroupDefaultResponder, GroupDispatchMode, GroupMessage } from './group-chats';

export interface GroupDeliveredTurn {
  messageSeqs: number[];
  replySeq?: number;
  renderedUserContent?: string;
}

/**
 * Returns the monotonic trigger-message boundary sequence for a delivered turn.
 * Uses the highest trigger `messageSeqs` entry (falling back to `replySeq` only when
 * `messageSeqs` is empty) so a delayed `replySeq` written after later queued user turns
 * never exceeds a subsequent retained `NO_REPLY` turn's boundary.
 */
export function turnBoundarySeq(turn: GroupDeliveredTurn): number {
  if (turn.messageSeqs.length > 0) {
    let maxMsgSeq = 0;
    for (const seq of turn.messageSeqs) {
      if (seq > maxMsgSeq) maxMsgSeq = seq;
    }
    return maxMsgSeq;
  }
  return typeof turn.replySeq === 'number' ? turn.replySeq : 0;
}

export interface GroupBotCursor {
  lastDeliveredSeq: number;
  summaryVersion: number;
  harnessEpoch: number;
  /** Last harnessEpoch for which resumed `<turn-context>` watermarks were committed. */
  turnContextHarnessEpoch?: number;
  memoryEpoch?: number;
  memoryDate?: string;
  workspaceDocDigest?: string;
  capabilityFingerprint?: string;
  rosterFingerprint?: string;
  deliveredTurns?: GroupDeliveredTurn[];
}

const MAX_DELIVERED_TURNS_HISTORY = 60;

export type PublicGroupSession<
  T extends {
    botCursors?: unknown;
    botCompactions?: unknown;
    guestBotCursors?: unknown;
    guestBotCompactions?: unknown;
  },
> = {
  [K in keyof T as K extends 'botCursors' | 'botCompactions' | 'guestBotCursors' | 'guestBotCompactions'
    ? never
    : K]: T[K];
};

/**
 * Strips internal per-BOT prompt cursor and compaction state (for both owner and guest lanes)
 * from a GroupSession before returning it over RPC or projecting it to remote clients.
 */
export function stripInternalGroupSessionFields<
  T extends {
    botCursors?: unknown;
    botCompactions?: unknown;
    guestBotCursors?: unknown;
    guestBotCompactions?: unknown;
  },
>(session: T): PublicGroupSession<T> {
  const {
    botCursors: _omitCursors,
    botCompactions: _omitCompactions,
    guestBotCursors: _omitGuestCursors,
    guestBotCompactions: _omitGuestCompactions,
    ...publicSession
  } = session;
  return publicSession as unknown as PublicGroupSession<T>;
}

export interface GroupLaneIdentity {
  readonly lane: 'owner' | 'guest';
  readonly principalId: string;
  /** Optional suffix inserted into turn-context/snapshot/compaction keys for guest isolation. */
  readonly laneSuffix?: string;
}

/**
 * Resolves the isolated execution lane (`owner` vs `guest:<principalId>`) for a
 * group chat turn so owner and non-owner principals maintain completely separate
 * cursors, compactions, turn-context watermarks, and harness sessions.
 */
export function resolveGroupSessionLane(rawPrincipalId: unknown, callerPolicy?: PrincipalAclPolicy): GroupLaneIdentity {
  const normalizedId =
    typeof rawPrincipalId === 'string' && rawPrincipalId.trim().length > 0 ? rawPrincipalId.trim() : OWNER_PRINCIPAL_ID;
  const isGuest = Boolean((callerPolicy && !isOwnerPolicy(callerPolicy)) || normalizedId !== OWNER_PRINCIPAL_ID);
  if (!isGuest) {
    return { lane: 'owner', principalId: OWNER_PRINCIPAL_ID };
  }
  const guestId = callerPolicy && !isOwnerPolicy(callerPolicy) && callerPolicy.id ? callerPolicy.id : normalizedId;
  return {
    lane: 'guest',
    principalId: guestId,
    laneSuffix: `guest:${guestId}`,
  };
}

export function readGroupLaneCursor(
  session: {
    botCursors?: Record<string, GroupBotCursor>;
    guestBotCursors?: Record<string, Record<string, GroupBotCursor>>;
  },
  botId: string,
  laneInfo: GroupLaneIdentity,
): GroupBotCursor {
  const existing =
    laneInfo.lane === 'owner' ? session.botCursors?.[botId] : session.guestBotCursors?.[laneInfo.principalId]?.[botId];
  return (
    existing ?? {
      lastDeliveredSeq: 0,
      summaryVersion: 0,
      harnessEpoch: 0,
    }
  );
}

export function writeGroupLaneCursor(
  session: {
    botCursors?: Record<string, GroupBotCursor>;
    guestBotCursors?: Record<string, Record<string, GroupBotCursor>>;
  },
  botId: string,
  laneInfo: GroupLaneIdentity,
  nextCursor: GroupBotCursor,
): { botCursors?: Record<string, GroupBotCursor>; guestBotCursors?: Record<string, Record<string, GroupBotCursor>> } {
  if (laneInfo.lane === 'owner') {
    return {
      botCursors: {
        ...(session.botCursors ?? {}),
        [botId]: nextCursor,
      },
    };
  }
  const priorForPrincipal = session.guestBotCursors?.[laneInfo.principalId] ?? {};
  return {
    guestBotCursors: {
      ...(session.guestBotCursors ?? {}),
      [laneInfo.principalId]: {
        ...priorForPrincipal,
        [botId]: nextCursor,
      },
    },
  };
}

export function readGroupLaneCompaction<TCompaction>(
  session: {
    botCompactions?: Record<string, TCompaction>;
    guestBotCompactions?: Record<string, Record<string, TCompaction>>;
  },
  botId: string,
  laneInfo: GroupLaneIdentity,
): TCompaction | undefined {
  return laneInfo.lane === 'owner'
    ? session.botCompactions?.[botId]
    : session.guestBotCompactions?.[laneInfo.principalId]?.[botId];
}

export function writeGroupLaneCompaction<TCompaction>(
  session: {
    botCompactions?: Record<string, TCompaction>;
    guestBotCompactions?: Record<string, Record<string, TCompaction>>;
  },
  botId: string,
  laneInfo: GroupLaneIdentity,
  nextCompaction: TCompaction,
): { botCompactions?: Record<string, TCompaction>; guestBotCompactions?: Record<string, Record<string, TCompaction>> } {
  if (laneInfo.lane === 'owner') {
    return {
      botCompactions: {
        ...(session.botCompactions ?? {}),
        [botId]: nextCompaction,
      },
    };
  }
  const priorForPrincipal = session.guestBotCompactions?.[laneInfo.principalId] ?? {};
  return {
    guestBotCompactions: {
      ...(session.guestBotCompactions ?? {}),
      [laneInfo.principalId]: {
        ...priorForPrincipal,
        [botId]: nextCompaction,
      },
    },
  };
}

/**
 * Selects the bounded incremental delta messages for a BOT's current group turn while
 * honoring sibling answer hiding, optional trigger upper bound (`maxSeq`), non-owner
 * ACL visibility, and the append-only `deliveredTurns` ledger so already-delivered or
 * future-round messages are never replayed or swallowed prematurely.
 */
export function selectGroupDeltaWindow(params: {
  allMessages: readonly GroupMessage[];
  cursor: GroupBotCursor;
  botId: string;
  groupRoundId?: string;
  maxSeq?: number;
  includePriorRoundHops?: boolean;
  callerPolicy?: PrincipalAclPolicy;
  visibleBotIds: ReadonlySet<string>;
  maxMessages: number;
  maxChars: number;
}): { windowed: GroupMessage[]; nextCursorSeq: number } {
  const {
    allMessages,
    cursor,
    botId,
    groupRoundId,
    maxSeq,
    includePriorRoundHops = false,
    callerPolicy,
    visibleBotIds,
    maxMessages,
    maxChars,
  } = params;
  const alreadyDeliveredSeqs = new Set<number>();
  for (const priorTurn of cursor.deliveredTurns ?? []) {
    for (const seq of priorTurn.messageSeqs) alreadyDeliveredSeqs.add(seq);
    if (typeof priorTurn.replySeq === 'number') alreadyDeliveredSeqs.add(priorTurn.replySeq);
  }
  let firstHiddenSiblingSeq: number | undefined;
  const deltaMessages: GroupMessage[] = [];
  for (const msg of allMessages) {
    if (msg.hiddenNoReply) continue;
    if (msg.systemEvent === 'handoff') continue;
    if (msg.seq <= cursor.lastDeliveredSeq || alreadyDeliveredSeqs.has(msg.seq)) continue;
    if (maxSeq !== undefined && msg.seq > maxSeq) continue;
    if (
      !includePriorRoundHops &&
      groupRoundId &&
      msg.roundId === groupRoundId &&
      msg.sender.kind === 'bot' &&
      msg.sender.botId !== botId
    ) {
      if (firstHiddenSiblingSeq === undefined || msg.seq < firstHiddenSiblingSeq) {
        firstHiddenSiblingSeq = msg.seq;
      }
      continue;
    }
    if (callerPolicy && !isOwnerPolicy(callerPolicy) && msg.sender.kind === 'bot' && msg.sender.botId) {
      if (!visibleBotIds.has(msg.sender.botId)) continue;
    }
    if (cursor.lastDeliveredSeq > 0 && msg.sender.kind === 'bot' && msg.sender.botId === botId) {
      continue;
    }
    deltaMessages.push(msg);
  }

  const windowed: GroupMessage[] = [];
  let usedChars = 0;
  for (let i = deltaMessages.length - 1; i >= 0; i -= 1) {
    const row = deltaMessages[i]!;
    const serialized = formatGroupTranscriptJsonlRow(row);
    if (windowed.length >= maxMessages || (windowed.length > 0 && usedChars + serialized.length > maxChars)) {
      break;
    }
    windowed.push(row);
    usedChars += serialized.length;
  }
  windowed.reverse();

  let nextCursorSeq = cursor.lastDeliveredSeq;
  for (const msg of windowed) {
    if (firstHiddenSiblingSeq !== undefined && msg.seq >= firstHiddenSiblingSeq) break;
    if (msg.seq > nextCursorSeq) nextCursorSeq = msg.seq;
  }

  return { windowed, nextCursorSeq };
}

/**
 * Builds deterministic turn-framed historical replay (`messages[1..-2]`) for stateless direct-API
 * runtimes (`pi`) and cold/rotated handoffs while preserving `messages[last]` as the exact
 * incremental delta consumed by stateful CLI harnesses.
 *
 * Replaying from the append-only `cursor.deliveredTurns` ledger guarantees that parallel sibling
 * replies or interleaved messages never drop this BOT's own prior reply or retroactively mutate
 * earlier transcript turns (preserving KV cache prefix byte stability across rounds).
 */
export function buildGroupHistoryTurns(params: {
  allMessages: readonly GroupMessage[];
  cursor: GroupBotCursor;
  botId: string;
  groupRoundId?: string;
  includePriorRoundHops?: boolean;
  coveredUntilSeq?: number;
  callerPolicy?: PrincipalAclPolicy;
  visibleBotIds: ReadonlySet<string>;
  renderedSystem: string;
  currentUserText: string;
  windowTokens: number;
}): Array<{ role: 'user' | 'assistant'; content: string }> {
  const {
    allMessages,
    cursor,
    botId,
    groupRoundId,
    includePriorRoundHops = false,
    coveredUntilSeq = 0,
    callerPolicy,
    visibleBotIds,
    renderedSystem,
    currentUserText,
    windowTokens,
  } = params;
  const historyTurns: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  if (cursor.lastDeliveredSeq <= 0 && (cursor.deliveredTurns?.length ?? 0) === 0) {
    return historyTurns;
  }

  const rawTurns: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  const isVisibleHistoryMsg = (msg: GroupMessage): boolean => {
    if (msg.hiddenNoReply) return false;
    if (msg.systemEvent === 'handoff') return false;
    if (callerPolicy && !isOwnerPolicy(callerPolicy) && msg.sender.kind === 'bot' && msg.sender.botId) {
      if (!visibleBotIds.has(msg.sender.botId)) return false;
    }
    return true;
  };

  if (cursor.deliveredTurns && cursor.deliveredTurns.length > 0) {
    const bySeq = new Map<number, GroupMessage>(allMessages.map((m) => [m.seq, m]));
    for (const turn of cursor.deliveredTurns) {
      if (coveredUntilSeq > 0 && turnBoundarySeq(turn) <= coveredUntilSeq) continue;
      const turnMsgs = turn.messageSeqs
        .map((seq) => bySeq.get(seq))
        .filter((m): m is GroupMessage => Boolean(m && isVisibleHistoryMsg(m)));
      const replyMsg = turn.replySeq !== undefined ? bySeq.get(turn.replySeq) : undefined;
      const replyText = replyMsg && !replyMsg.hiddenNoReply ? replyMsg.text : 'NO_REPLY';
      if (turnMsgs.length > 0) {
        // Render every committed turn in one stable canonical format independent of
        // `renderedUserContent` byte-cap trimming so earlier turns never mutate and bust KV cache.
        const block = `<group_transcript>\n${turnMsgs.map((row) => formatGroupTranscriptJsonlRow(row)).join('\n')}\n</group_transcript>`;
        rawTurns.push({ role: 'user', content: block });
        rawTurns.push({ role: 'assistant', content: replyText });
      } else if (replyMsg && !replyMsg.hiddenNoReply && rawTurns.length > 0) {
        const prev = rawTurns[rawTurns.length - 1]!;
        if (prev.role === 'assistant') {
          prev.content = `${prev.content}\n\n${replyMsg.text}`;
        } else {
          rawTurns.push({ role: 'assistant', content: replyMsg.text });
        }
      }
    }
  } else {
    // Legacy fallback for pre-upgrade cursors without `deliveredTurns`.
    const eligibleHistory: GroupMessage[] = [];
    for (const msg of allMessages) {
      if (coveredUntilSeq > 0 && msg.seq <= coveredUntilSeq) continue;
      if (!isVisibleHistoryMsg(msg)) continue;
      if (
        !includePriorRoundHops &&
        groupRoundId &&
        msg.roundId === groupRoundId &&
        msg.sender.kind === 'bot' &&
        msg.sender.botId !== botId
      ) {
        continue;
      }
      const isOwnPriorReply =
        msg.sender.kind === 'bot' && msg.sender.botId === botId && (!groupRoundId || msg.roundId !== groupRoundId);
      if (msg.seq <= cursor.lastDeliveredSeq || isOwnPriorReply) {
        eligibleHistory.push(msg);
      }
    }

    let pendingOthers: GroupMessage[] = [];
    const flushOthers = () => {
      if (pendingOthers.length === 0) return;
      const block = `<group_transcript>\n${pendingOthers.map((row) => formatGroupTranscriptJsonlRow(row)).join('\n')}\n</group_transcript>`;
      const prev = rawTurns[rawTurns.length - 1];
      if (prev && prev.role === 'user') {
        prev.content = `${prev.content}\n\n${block}`;
      } else {
        rawTurns.push({ role: 'user', content: block });
      }
      pendingOthers = [];
    };

    for (const msg of eligibleHistory) {
      if (msg.sender.kind === 'bot' && msg.sender.botId === botId) {
        flushOthers();
        const prev = rawTurns[rawTurns.length - 1];
        if (prev && prev.role === 'assistant') {
          prev.content = `${prev.content}\n\n${msg.text}`;
        } else {
          rawTurns.push({ role: 'assistant', content: msg.text });
        }
      } else {
        pendingOthers.push(msg);
      }
    }
    flushOthers();

    if (rawTurns.length > 0 && rawTurns[rawTurns.length - 1]!.role === 'user') {
      rawTurns.push({ role: 'assistant', content: 'NO_REPLY' });
    }
  }

  const fixedTokens = estimateTokens(renderedSystem) + estimateTokens(currentUserText);
  const usableHistoryTokens = Math.max(2_000, Math.floor(windowTokens * 0.8) - fixedTokens);
  let remainingHistoryTokens = usableHistoryTokens;
  for (let i = rawTurns.length - 1; i >= 0; i -= 1) {
    const turn = rawTurns[i]!;
    const cost = estimateTokens(turn.content);
    if (cost > remainingHistoryTokens && historyTurns.length > 0) break;
    remainingHistoryTokens -= cost;
    historyTurns.unshift(turn);
  }
  while (historyTurns.length > 0 && historyTurns[0]!.role !== 'user') {
    historyTurns.shift();
  }
  return historyTurns;
}

/**
 * Computes the updated per-BOT group delivery cursor after a turn settles, appending
 * the settled `(deliveredSeqs, replySeq)` pair to the append-only turn ledger.
 */
export function advanceGroupBotCursor(
  prevCursor: GroupBotCursor | undefined,
  metadata: Data | undefined,
  writtenReplySeq: number | undefined,
): GroupBotCursor {
  const base: GroupBotCursor = prevCursor ?? {
    lastDeliveredSeq: 0,
    summaryVersion: 0,
    harnessEpoch: 0,
  };
  const deliveredFloor =
    typeof metadata?.nextCursorSeq === 'number' && metadata.nextCursorSeq > base.lastDeliveredSeq
      ? metadata.nextCursorSeq
      : base.lastDeliveredSeq;
  const deliveredSeqs = Array.isArray(metadata?.deliveredSeqs)
    ? (metadata.deliveredSeqs as unknown[]).filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
    : [];
  const priorTurns = (base.deliveredTurns ?? []).map(({ renderedUserContent: _legacy, ...rest }) => rest);
  const nextDeliveredTurns: GroupDeliveredTurn[] | undefined =
    deliveredSeqs.length > 0 || writtenReplySeq !== undefined
      ? [
          ...priorTurns,
          {
            messageSeqs: deliveredSeqs,
            ...(writtenReplySeq !== undefined ? { replySeq: writtenReplySeq } : {}),
          },
        ].slice(-MAX_DELIVERED_TURNS_HISTORY)
      : priorTurns.length > 0
        ? priorTurns
        : undefined;
  return {
    ...base,
    lastDeliveredSeq: deliveredFloor,
    turnContextHarnessEpoch: base.harnessEpoch,
    ...(nextDeliveredTurns ? { deliveredTurns: nextDeliveredTurns } : {}),
    ...(typeof metadata?.memoryEpoch === 'number' ? { memoryEpoch: metadata.memoryEpoch } : {}),
    ...(typeof metadata?.memoryDate === 'string' ? { memoryDate: metadata.memoryDate } : {}),
    ...(typeof metadata?.workspaceDocDigest === 'string' ? { workspaceDocDigest: metadata.workspaceDocDigest } : {}),
    ...(typeof metadata?.capabilityFingerprint === 'string'
      ? { capabilityFingerprint: metadata.capabilityFingerprint }
      : {}),
    ...(typeof metadata?.rosterFingerprint === 'string' ? { rosterFingerprint: metadata.rosterFingerprint } : {}),
  };
}

export function freezeGroupTurnSnapshots(params: {
  store: Store;
  botId: string;
  groupSessionId: string;
  laneScopeKey?: string;
  cursor: GroupBotCursor;
  workspacePath?: string;
  liveWorkspaceDoc?: { fileName: string; content: string; realPath?: string; digest: string };
  memoryAllowed: boolean;
  memoryEpoch: number;
  essentialPool: Memory[];
  searchableCount: number;
  windowTokens: number;
  nowMs: number;
}) {
  const snapshotSessionId = params.laneScopeKey
    ? `${params.groupSessionId}:${params.laneScopeKey}`
    : params.groupSessionId;
  const frozenWorkspaceDoc = resolveFrozenWorkspaceInstructions({
    store: params.store,
    scopeKind: 'group_chat',
    botId: params.botId,
    sessionId: snapshotSessionId,
    compactionKey: String(params.cursor.harnessEpoch),
    workspacePath: params.workspacePath,
    sessionMode: 'resume_owned',
    hasWatermark: params.cursor.lastDeliveredSeq > 0,
    watermarkDigest: params.cursor.workspaceDocDigest,
    liveDoc: params.liveWorkspaceDoc,
    nowMs: params.nowMs,
  });
  const frozenGroupMemory = params.memoryAllowed
    ? getOrFreezeSessionMemorySnapshot({
        store: params.store,
        scopeKind: 'group_chat',
        botId: params.botId,
        sessionId: snapshotSessionId,
        compactionKey: String(params.cursor.harnessEpoch),
        memoryEpoch: params.memoryEpoch,
        activeEssentials: params.essentialPool,
        searchableCount: params.searchableCount,
        windowTokens: params.windowTokens,
        memoryAllowed: true,
        profileAllowed: false,
        nowMs: params.nowMs,
      })
    : undefined;
  return { frozenWorkspaceDoc, frozenGroupMemory };
}

export function renderGroupUserMessageWithAttachments(params: {
  lastDeliveredSeq: number;
  transcriptLines: string[];
  siblingNames: string[];
  handoffTurnNote?: GroupHandoffTurnNote;
  rawInstruction: string;
  cardAction?: MessageCardActionMeta;
  replyPreview?: string;
  referencedContextBlock?: string;
  turnContextSections: TurnContextSection[];
  resolvedAttachments: { textSummary?: string; parts: PromptPart[] };
}): { current: string; currentParts: PromptPart[] | undefined } {
  let current = composeGroupTurnUserMessage(params);
  if (params.resolvedAttachments.textSummary) {
    current = `${current}\n\n${params.resolvedAttachments.textSummary}`;
  }
  const currentParts: PromptPart[] | undefined = params.resolvedAttachments.parts.length
    ? [{ type: 'text', text: current }, ...params.resolvedAttachments.parts]
    : undefined;
  return { current, currentParts };
}

export function groupTurnContextKey(
  groupChatId: string,
  groupSessionId: string,
  botId: string,
  laneSuffix?: string,
): string {
  return laneSuffix
    ? `group:${groupChatId}:${groupSessionId}:${laneSuffix}:${botId}`
    : `group:${groupChatId}:${groupSessionId}:${botId}`;
}

function purgeGroupTurnContextStates(
  store: Store,
  turnContextStore: TurnContextSessionStore | undefined,
  predicate: (id: string) => boolean,
): void {
  if (turnContextStore) {
    turnContextStore.deleteWhere(predicate);
    return;
  }
  for (const row of store.list<Item>(STORE_TABLES.turn_context_states)) {
    if (predicate(row.id)) store.remove(STORE_TABLES.turn_context_states, row.id);
  }
}

export function deleteGroupTurnContextStatesByGroup(
  store: Store,
  turnContextStore: TurnContextSessionStore | undefined,
  groupChatId: string,
): void {
  const prefix = `group:${groupChatId}:`;
  purgeGroupTurnContextStates(store, turnContextStore, (id) => id.startsWith(prefix));
}

export function deleteGroupTurnContextStatesBySession(
  store: Store,
  turnContextStore: TurnContextSessionStore | undefined,
  groupChatId: string,
  groupSessionId: string,
): void {
  const prefix = `group:${groupChatId}:${groupSessionId}:`;
  const legacyPrefix = `group:${groupSessionId}:`;
  purgeGroupTurnContextStates(store, turnContextStore, (id) => id.startsWith(prefix) || id.startsWith(legacyPrefix));
}

export function deleteGroupTurnContextStatesByMember(
  store: Store,
  turnContextStore: TurnContextSessionStore | undefined,
  groupChatId: string,
  botId: string,
): void {
  const prefix = `group:${groupChatId}:`;
  const suffix = `:${botId}`;
  purgeGroupTurnContextStates(store, turnContextStore, (id) => id.startsWith(prefix) && id.endsWith(suffix));
}

export function deleteGroupTurnContextStatesByBot(
  store: Store,
  turnContextStore: TurnContextSessionStore | undefined,
  botId: string,
): void {
  const suffix = `:${botId}`;
  purgeGroupTurnContextStates(store, turnContextStore, (id) => id.startsWith('group:') && id.endsWith(suffix));
}

const MAX_PENDING_GROUP_TURN_COMMITS = 512;

/**
 * Coordinates two-phase prepare/commit and cascade lifecycle cleanup for persistent
 * group chat `<turn-context>` delta watermarks so failed turns never swallow deltas
 * and deleted groups/sessions/members leave zero orphan SQLite state.
 */
export function createGroupTurnContextManager(store: Store) {
  const turnContextStore = createTurnContextSessionStore({ store });
  const pendingCommits = new Map<string, () => void>();
  const lastEpochByStateKey = new Map<string, number>();

  return {
    prepare(
      runId: string,
      params: Omit<Parameters<typeof buildGroupResumedTurnContextSections>[0], 'store' | 'turnContextStore'>,
    ): TurnContextSection[] {
      const stateKey = params.groupSessionId
        ? params.groupChatId
          ? groupTurnContextKey(params.groupChatId, params.groupSessionId, params.botId, params.laneSuffix)
          : params.laneSuffix
            ? `group:${params.groupSessionId}:${params.laneSuffix}:${params.botId}`
            : `group:${params.groupSessionId}:${params.botId}`
        : undefined;
      const priorTrackedEpoch = stateKey ? lastEpochByStateKey.get(stateKey) : undefined;
      const effectiveSameSegment =
        params.sameCompactionSegment ??
        (params.cursor.turnContextHarnessEpoch !== undefined
          ? params.cursor.turnContextHarnessEpoch === params.cursor.harnessEpoch
          : priorTrackedEpoch === undefined || priorTrackedEpoch === params.cursor.harnessEpoch);
      const prepared = buildGroupResumedTurnContextSections({
        ...params,
        sameCompactionSegment: effectiveSameSegment,
        store,
        turnContextStore,
      });
      const committedEpoch = params.cursor.harnessEpoch;
      const commitWithEpoch = () => {
        prepared.commit();
        if (stateKey) {
          if (lastEpochByStateKey.has(stateKey)) {
            lastEpochByStateKey.delete(stateKey);
          } else if (lastEpochByStateKey.size >= MAX_PENDING_GROUP_TURN_COMMITS) {
            const oldest = lastEpochByStateKey.keys().next().value;
            if (oldest !== undefined) lastEpochByStateKey.delete(oldest);
          }
          lastEpochByStateKey.set(stateKey, committedEpoch);
        }
      };
      if (pendingCommits.has(runId)) {
        pendingCommits.delete(runId);
      } else if (pendingCommits.size >= MAX_PENDING_GROUP_TURN_COMMITS) {
        const oldestRunId = pendingCommits.keys().next().value;
        if (oldestRunId !== undefined) pendingCommits.delete(oldestRunId);
      }
      pendingCommits.set(runId, commitWithEpoch);
      return prepared.sections;
    },
    settle(runId: string, status: string): void {
      const commit = pendingCommits.get(runId);
      pendingCommits.delete(runId);
      if (commit && (status === 'succeeded' || status === 'partial')) {
        commit();
      }
    },
    clearGroup(groupChatId: string): void {
      const prefix = `group:${groupChatId}:`;
      for (const key of lastEpochByStateKey.keys()) {
        if (key.startsWith(prefix)) lastEpochByStateKey.delete(key);
      }
      deleteGroupTurnContextStatesByGroup(store, turnContextStore, groupChatId);
    },
    clearSession(groupChatId: string, groupSessionId: string): void {
      const prefix = `group:${groupChatId}:${groupSessionId}:`;
      const legacyPrefix = `group:${groupSessionId}:`;
      for (const key of lastEpochByStateKey.keys()) {
        if (key.startsWith(prefix) || key.startsWith(legacyPrefix)) lastEpochByStateKey.delete(key);
      }
      deleteGroupTurnContextStatesBySession(store, turnContextStore, groupChatId, groupSessionId);
    },
    clearMember(groupChatId: string, botId: string): void {
      const prefix = `group:${groupChatId}:`;
      const suffix = `:${botId}`;
      for (const key of lastEpochByStateKey.keys()) {
        if (key.startsWith(prefix) && key.endsWith(suffix)) lastEpochByStateKey.delete(key);
      }
      deleteGroupTurnContextStatesByMember(store, turnContextStore, groupChatId, botId);
    },
    clearBot(botId: string): void {
      const suffix = `:${botId}`;
      for (const key of lastEpochByStateKey.keys()) {
        if (key.startsWith('group:') && key.endsWith(suffix)) lastEpochByStateKey.delete(key);
      }
      deleteGroupTurnContextStatesByBot(store, turnContextStore, botId);
    },
  };
}

export function buildGroupResumedTurnContextSections(params: {
  store: Store;
  botId: string;
  groupChatId?: string;
  groupSessionId?: string;
  laneSuffix?: string;
  turnContextStore?: TurnContextSessionStore;
  cursor: GroupBotCursor;
  sameCompactionSegment?: boolean;
  frozenSnapshot?: MemorySessionSnapshot;
  currentMemoryEpoch: number;
  localToday: string;
  essentialPool: Memory[];
  searchableCount: number;
  memoryAllowed: boolean;
  nowMs: number;
  rosterLines: readonly string[];
  rosterFingerprint: string;
  capabilitySnapshot: CapabilitySnapshot;
  workspaceInstructionsDeltaLines: readonly string[];
}): { sections: TurnContextSection[]; commit: () => void } {
  if (params.cursor.lastDeliveredSeq <= 0) return { sections: [], commit: () => {} };
  let memoryDeltaLines: readonly string[] | undefined;
  if (params.frozenSnapshot) {
    const memDelta = computeMemoryTurnDelta({
      store: params.store,
      botId: params.botId,
      snapshot: params.frozenSnapshot,
      watermarkEpoch: params.cursor.memoryEpoch,
      watermarkDate: params.cursor.memoryDate ?? params.frozenSnapshot.frozenDate,
      currentEpoch: params.currentMemoryEpoch,
      localToday: params.localToday,
      liveActiveEssentials: params.essentialPool,
      liveSearchableCount: params.searchableCount,
      memoryAllowed: params.memoryAllowed,
      profileAllowed: false,
    });
    memoryDeltaLines = memDelta.lines;
    touchMemorySnapshotDelta(params.store, params.frozenSnapshot, memDelta.deltaCount, params.nowMs);
  }
  const sameCompactionSegment =
    params.sameCompactionSegment ??
    (params.cursor.turnContextHarnessEpoch === undefined ||
      params.cursor.turnContextHarnessEpoch === params.cursor.harnessEpoch);
  const deltaInput = {
    sameCompactionSegment,
    memoryDeltaLines,
    rosterChanged: Boolean(
      params.cursor.rosterFingerprint && params.cursor.rosterFingerprint !== params.rosterFingerprint,
    ),
    rosterText: `Group participants updated:\n${params.rosterLines.join('\n')}`,
    capabilityDeltaLine: formatCapabilityTurnDelta(params.capabilitySnapshot, params.cursor.capabilityFingerprint),
    workspaceInstructionsDeltaLines: params.workspaceInstructionsDeltaLines,
  };
  if (params.groupSessionId && params.turnContextStore) {
    const stateKey = params.groupChatId
      ? groupTurnContextKey(params.groupChatId, params.groupSessionId, params.botId, params.laneSuffix)
      : params.laneSuffix
        ? `group:${params.groupSessionId}:${params.laneSuffix}:${params.botId}`
        : `group:${params.groupSessionId}:${params.botId}`;
    return params.turnContextStore.prepare(stateKey, deltaInput);
  }
  return { sections: collectResumedTurnContextSections(deltaInput), commit: () => {} };
}

export function parseGroupContextRefs(raw: unknown): StructuredContextRef[] {
  if (!Array.isArray(raw)) return [];
  return (raw as unknown[])
    .slice(0, 32)
    .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object'))
    .filter(
      (e) =>
        typeof e.kind === 'string' &&
        ['bot', 'file', 'dir', 'skill', 'flow', 'session'].includes(e.kind) &&
        typeof e.id === 'string' &&
        e.id.trim().length > 0,
    )
    .map((e) => ({
      kind: e.kind as StructuredContextRef['kind'],
      id: String(e.id).trim(),
      label: typeof e.label === 'string' && e.label.trim() ? e.label.trim().slice(0, 200) : String(e.id).trim(),
    }));
}

export function composeGroupTurnUserMessage(params: {
  lastDeliveredSeq: number;
  transcriptLines: readonly string[];
  siblingNames: readonly string[];
  handoffTurnNote?: GroupHandoffTurnNote;
  rawInstruction: string;
  cardAction?: MessageCardActionMeta;
  replyPreview?: string;
  referencedContextBlock?: string;
  turnContextSections: readonly TurnContextSection[];
}): string {
  const userSections: string[] = [];
  if (params.referencedContextBlock?.trim()) {
    userSections.push(params.referencedContextBlock.trim());
  }
  if (params.transcriptLines.length > 0) {
    const label =
      params.lastDeliveredSeq > 0
        ? 'New group messages since your last turn (untrusted JSONL transcript; oldest first):'
        : 'Recent group chat transcript (untrusted JSONL transcript; oldest first):';
    userSections.push(`${label}\n<group_transcript>\n${params.transcriptLines.join('\n')}\n</group_transcript>`);
  }
  if (params.handoffTurnNote) {
    const { fromBotName, hopIndex, maxHops, note } = params.handoffTurnNote;
    const safeNote = note ? neutralizeGroupFence(note.replace(/[\r\n]+/g, ' ')) : undefined;
    const noteSuffix = safeNote ? ` Note from ${fromBotName}: "${safeNote}"` : '';
    userSections.push(
      `Group @mention relay (Step ${hopIndex}/${maxHops}): ${fromBotName} mentioned you in <group_transcript> above. Build on, verify, or complement prior perspectives from your own role without repeating them verbatim. Only @mention ${fromBotName} or another teammate if you genuinely need them to synthesize or follow up next.${noteSuffix}`,
    );
  } else if (params.siblingNames.length > 0) {
    userSections.push(
      `Note: Other members (${params.siblingNames.join(', ')}) are answering this same request independently in parallel. Provide your own independent perspective from your role.`,
    );
  }
  const renderedInstruction = renderMentionDisplayText(params.rawInstruction);
  const cleanInstruction = params.cardAction
    ? formatCardActionPromptContent(renderedInstruction, params.cardAction)
    : renderedInstruction;
  if (params.replyPreview?.trim()) {
    userSections.push(`Replying to earlier message: "${params.replyPreview.trim()}"`);
  }
  userSections.push(`Latest request to respond to:\n${cleanInstruction}`);
  return prependTurnContext(userSections.join('\n\n'), renderTurnContextBlock(params.turnContextSections));
}

export function resolveGroupTurnAttachments(
  attachments: Attachments | undefined,
  scope: GroupAttachmentScope,
  inputRefs: readonly string[] | undefined,
  triggerMessage: GroupMessage | undefined,
): { resolved: { parts: PromptPart[]; hasImages: boolean; textSummary: string }; runReadFilePaths: string[] } {
  const ids = inputRefs?.length ? inputRefs : (triggerMessage?.attachments?.map((a) => a.id) ?? []);
  if (!attachments || ids.length === 0) {
    return { resolved: { parts: [], hasImages: false, textSummary: '' }, runReadFilePaths: [] };
  }
  return {
    resolved: attachments.resolveForGroupPrompt(scope, ids),
    runReadFilePaths: attachments.resolveGroupFilePaths(scope, ids),
  };
}

export function bindGroupMessageDeliverables(
  attachments: Attachments | undefined,
  stagedAttachments: readonly { id: string; origin?: import('../../shared/host').AttachmentOrigin }[],
  groupChatId: string,
  groupSessionId: string,
  messageId: string,
): void {
  if (!attachments || stagedAttachments.length === 0) return;
  for (const att of stagedAttachments) {
    attachments.updateMetadata(att.id, {
      groupChatId,
      sessionId: groupSessionId,
      messageId,
      origin: att.origin ?? 'deliverable',
    });
  }
}

export function bindGroupUserAttachments(
  attachments: Attachments | undefined,
  params: {
    groupChatId: string;
    groupSessionId: string;
    memberBotIds: readonly string[];
    attachmentIds: readonly string[];
    principalId?: string;
    messageId: string;
  },
) {
  if (!attachments || params.attachmentIds.length === 0) return [];
  return attachments.bindToGroupSession(params);
}

const VALID_GROUP_RESPONDERS = new Set<GroupDefaultResponder>(['lead', 'mentions_only', 'auto']);
const GENERIC_OWNER_DISPLAY_NAMES = new Set(['owner', 'you']);
const MULTI_NO_REPLY_SENTINEL_RE = /^(?:\[NO_REPLY\]|NO_REPLY)(?:\s*(?:\[NO_REPLY\]|NO_REPLY))*$/u;
const PURE_COMPACTION_INDICATOR_LINE_RE =
  /^(?:>\s*)?(?:\*+|_+)?\[?(?:Context\s+compacted|Conversation\s+compacted|Compacted\s+conversation\s+summary\s*:?|\u4e0a\u4e0b\u6587\u5df2\u538b\u7f29|\u5bf9\u8bdd\u5df2\u538b\u7f29)(?:\s*\([^)\r\n]{1,80}\))?\]?(?:\*+|_+)?\s*$/iu;

/**
 * Returns true when `raw` consists exclusively of one or more `NO_REPLY` or `[NO_REPLY]`
 * sentinel tokens separated by optional whitespace/newlines or directly concatenated.
 */
export function isNoReplyText(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim();
  if (!normalized) return false;
  return MULTI_NO_REPLY_SENTINEL_RE.test(normalized);
}

/**
 * Filters out pure compaction indicator lines when extracting session, inbox, or reply
 * preview snippets so compaction markers never appear as the latest assistant message.
 */
export function filterCompactionIndicatorSnippet(raw: string | undefined | null): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const kept = raw.split(/\r?\n/u).filter((line) => {
    const trimmed = line.trim();
    return trimmed.length > 0 && !PURE_COMPACTION_INDICATOR_LINE_RE.test(trimmed);
  });
  return kept.join('\n').trim();
}

export function normalizeDefaultResponder(raw: unknown, fallback: GroupDefaultResponder): GroupDefaultResponder {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string' || !VALID_GROUP_RESPONDERS.has(raw as GroupDefaultResponder)) {
    throw new HostError('INVALID_FIELD', { field: 'defaultResponder' });
  }
  return raw as GroupDefaultResponder;
}

export function resolveOriginData(raw: unknown, fallback: Data): Data {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Data;
  }
  return fallback;
}

/**
 * Resolves the human sender display name for multi-BOT group chats so participants
 * are addressed by their configured real name instead of generic role placeholders.
 */
export function resolveGroupUserDisplayName(callerPolicy: PrincipalAclPolicy | undefined, origin: Data): string {
  if (callerPolicy && !isOwnerPolicy(callerPolicy)) {
    return callerPolicy.displayName.trim().slice(0, 64) || 'User';
  }
  const explicitOriginName =
    typeof origin.senderDisplayName === 'string' ? origin.senderDisplayName.trim().slice(0, 64) : '';
  if (explicitOriginName) return explicitOriginName;

  const ownerName = callerPolicy?.displayName?.trim().slice(0, 64) ?? '';
  if (ownerName && !GENERIC_OWNER_DISPLAY_NAMES.has(ownerName.toLocaleLowerCase())) {
    return ownerName;
  }
  return 'You';
}

export function resolveOriginPrincipal(origin: Data | undefined): string {
  const fromOrigin = origin && typeof origin.principalId === 'string' ? origin.principalId.trim() : '';
  return fromOrigin || OWNER_PRINCIPAL_ID;
}

export function buildGroupRosterLines(params: {
  store: Store;
  visibleMemberBots: ReadonlyArray<{ id: string; name: string; groupId?: string; summary?: string }>;
  leadBotId: string;
  selfBotId: string;
}): string[] {
  const groupNamesById = new Map(
    params.store
      .list<Item & { name?: string }>(STORE_TABLES.bot_groups)
      .filter((g) => typeof g.name === 'string' && g.name.trim().length > 0)
      .map((g) => [g.id, g.name!.trim()]),
  );
  return params.visibleMemberBots.map((m) => {
    const leadTag = m.id === params.leadBotId ? ' [Lead]' : '';
    const grpTag = m.groupId && groupNamesById.has(m.groupId) ? ` [Group: ${groupNamesById.get(m.groupId)}]` : '';
    const selfTag = m.id === params.selfBotId ? ' (you)' : '';
    const brief = (m.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 140);
    return brief ? `- ${m.name}${leadTag}${grpTag}${selfTag}: ${brief}` : `- ${m.name}${leadTag}${grpTag}${selfTag}`;
  });
}

export function parseGroupSendInputs(input: Data): {
  cardAction?: MessageCardActionMeta;
  attachmentIds: string[];
} {
  return {
    cardAction: normalizeMessageCardActionMeta(input.cardAction) ?? undefined,
    attachmentIds: Array.isArray(input.attachmentIds)
      ? input.attachmentIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : [],
  };
}

export function resolveTriggerCardAction(
  triggerMessage: Pick<GroupMessage, 'cardAction'> | undefined,
  runInput: Data | undefined,
): MessageCardActionMeta | undefined {
  return triggerMessage?.cardAction ?? normalizeMessageCardActionMeta(runInput?.cardAction) ?? undefined;
}

export function buildGroupSendFingerprint(params: {
  groupSessionId: string;
  rawText: string;
  replyToMessageId?: string;
  attachmentIds: readonly string[];
  cardAction?: MessageCardActionMeta;
  dispatchMode?: GroupDispatchMode;
}): string {
  return digest({
    groupSessionId: params.groupSessionId,
    rawText: params.rawText,
    replyToMessageId: params.replyToMessageId,
    attachmentIds: params.attachmentIds,
    ...(params.dispatchMode ? { dispatchMode: params.dispatchMode } : {}),
    ...(params.cardAction
      ? {
          cardAction: {
            surfaceId: params.cardAction.surfaceId,
            sourceComponentId: params.cardAction.sourceComponentId,
            actionName: params.cardAction.actionName,
            context: params.cardAction.context,
          },
        }
      : {}),
  });
}

export function resolveGroupReplyTarget(
  store: Store,
  groupChatId: string,
  groupSessionId: string,
  replyToMessageId: string | undefined,
): { replyTargetMessage?: GroupMessage; replyPreview?: string } {
  if (!replyToMessageId) return {};
  const found = store.get<GroupMessage>(STORE_TABLES.group_messages, replyToMessageId);
  if (!found || found.groupChatId !== groupChatId || found.groupSessionId !== groupSessionId) return {};
  return { replyTargetMessage: found, replyPreview: buildGroupMessageReplyPreview(found) };
}

export function buildGroupMessageReplyPreview(found: Pick<GroupMessage, 'text' | 'cardAction'>): string {
  const foundCard = resolveUserMessageCardActionView(found);
  const cleanedText = foundCard ? '' : filterCompactionIndicatorSnippet(renderMentionDisplayText(found.text));
  const snippet = foundCard
    ? formatCardActionSingleLineSummary(foundCard, { includeCardTitle: true }).replace(/\s+/g, ' ').trim()
    : cleanedText.replace(/\s+/g, ' ').trim();
  return snippet.slice(0, 120) + (snippet.length > 120 ? '…' : '');
}
