import { isActiveRunStatus, type MessageTriggerMeta } from '@tidehand/remote-protocol';
import type { MobileGroupFailedRun, MobileGroupMessage } from '../groups/groupChatStore';
import type { MobileActiveRunStream, MobileChatMessage, MobileRunStepNote } from './botChatStore';

export interface MobileSettledRunActivity {
  runId: string;
  reasoningText?: string;
  steps: MobileActiveRunStream['steps'];
  stepNotes?: MobileRunStepNote[];
  startedAt?: number;
  endedAt?: number;
}

export interface MobileLiveBotRowIdentity {
  runId: string;
  startedAt?: number;
  trigger?: MessageTriggerMeta;
}

export interface MobileLiveGroupRowIdentity {
  runId: string;
  botId?: string;
  botName?: string;
  roundId?: string;
  startedAt?: number;
}

export function deterministicMobileRunMessageId(runId: string): string {
  return `run:${runId}`;
}

export function isMobileNoReplyText(text: string | undefined): boolean {
  if (!text) return false;
  const normalized = text.trim();
  return normalized === 'NO_REPLY' || normalized === '[NO_REPLY]';
}

export function isMobileActiveStreamingStatus(status: string | undefined): boolean {
  return isActiveRunStatus(status);
}

/**
 * Extracts a compact settled activity snapshot from a live stream so `RunActivityPanel`
 * can stay mounted in place after streaming completes instead of vanishing.
 */
export function extractSettledRunActivity(stream: MobileActiveRunStream | undefined): MobileSettledRunActivity | null {
  if (!stream?.runId) return null;
  const reasoning = stream.reasoningText?.trim() ?? '';
  const steps = stream.steps ?? [];
  const stepNotes = stream.stepNotes ?? [];
  if (!reasoning && steps.length === 0 && stepNotes.length === 0) {
    return null;
  }
  return {
    runId: stream.runId,
    ...(reasoning ? { reasoningText: stream.reasoningText } : {}),
    steps: steps.map((step) => ({
      ...step,
      status: step.status === 'running' ? 'confirmed' : step.status,
    })),
    ...(stepNotes.length > 0 ? { stepNotes: [...stepNotes] } : {}),
    ...(typeof stream.startedAt === 'number' ? { startedAt: stream.startedAt } : {}),
    endedAt: stream.endedAt ?? Date.now(),
  };
}

/**
 * Returns true when a settled stream carries non-silent deliverable content expected
 * to appear in the persisted session transcript as `run:<runId>`.
 */
export function isMobileDeliverableSettledStream(
  settledStatus: string,
  snap: MobileActiveRunStream | undefined,
): boolean {
  if (!snap) return false;
  if (settledStatus !== 'succeeded' && settledStatus !== 'partial') return false;
  const hasBlocks = (snap.uiBlocks?.length ?? 0) > 0;
  const hasText = Boolean(snap.text?.trim());
  if (!hasText && !hasBlocks) return false;
  if (!hasBlocks && isMobileNoReplyText(snap.text)) return false;
  return true;
}

function hasBotMessageForRun(messages: readonly MobileChatMessage[], runId: string): boolean {
  const targetId = deterministicMobileRunMessageId(runId);
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (msg.id === targetId || (msg.role === 'assistant' && msg.runId === runId)) {
      return true;
    }
  }
  return false;
}

function hasGroupMessageForRun(messages: readonly MobileGroupMessage[], runId: string): boolean {
  const targetId = deterministicMobileRunMessageId(runId);
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (msg.id === targetId || msg.runId === runId) {
      return true;
    }
  }
  return false;
}

/**
 * Synchronously upserts an optimistic settled 1:1 BOT assistant message under `id = run:<runId>`
 * upon `run.settled` so the message never disappears during the subsequent `conversations.page`
 * round-trip. Never overwrites an authoritative server message that already arrived with a `seq`.
 */
export function upsertOptimisticSettledBotMessage(
  existing: readonly MobileChatMessage[],
  params: { runId: string; snap: MobileActiveRunStream },
): MobileChatMessage[] {
  const { runId, snap } = params;
  const id = deterministicMobileRunMessageId(runId);
  const existingIdx = existing.findIndex((m) => m.id === id || (m.role === 'assistant' && m.runId === runId));
  if (existingIdx >= 0) {
    const current = existing[existingIdx]!;
    if (current.seq !== undefined && !current.streaming) {
      return existing as MobileChatMessage[];
    }
  }
  const settledMsg: MobileChatMessage = {
    id,
    role: 'assistant',
    text: snap.text,
    runId,
    createdAt: snap.endedAt ?? snap.startedAt ?? Date.now(),
    ...(snap.uiBlocks?.length ? { uiBlocks: snap.uiBlocks } : {}),
    ...(snap.trigger ? { trigger: snap.trigger } : {}),
    streaming: false,
  };
  if (existingIdx >= 0) {
    const copy = existing.slice();
    copy[existingIdx] = settledMsg;
    return copy;
  }
  return [...existing, settledMsg];
}

/**
 * Removes an unconfirmed optimistic settled 1:1 BOT message (`seq === undefined`) for `runId`
 * when the authoritative `conversations.page` fetch returns `unchanged: true`, ensuring runs
 * silently suppressed by the host (`noUpdate` / `deferredToBriefing`) never linger as ghosts.
 */
export function removeUnconfirmedOptimisticRunMessage(
  existing: readonly MobileChatMessage[],
  runId: string,
): MobileChatMessage[] {
  const id = deterministicMobileRunMessageId(runId);
  const idx = existing.findIndex(
    (m) => (m.id === id || (m.role === 'assistant' && m.runId === runId)) && m.seq === undefined,
  );
  if (idx < 0) return existing as MobileChatMessage[];
  return [...existing.slice(0, idx), ...existing.slice(idx + 1)];
}

/**
 * Synchronously upserts an optimistic settled group BOT message under `id = run:<runId>`
 * upon `run.settled` so the member reply never vanishes while `groupChats.messages.page` is in flight.
 */
export function upsertOptimisticSettledGroupMessage(
  existing: readonly MobileGroupMessage[],
  params: {
    runId: string;
    botId?: string;
    botName?: string;
    roundId?: string;
    snap: MobileActiveRunStream;
  },
): MobileGroupMessage[] {
  const { runId, botId, botName, roundId, snap } = params;
  const id = deterministicMobileRunMessageId(runId);
  const existingIdx = existing.findIndex((m) => m.id === id || m.runId === runId);
  if (existingIdx >= 0) {
    const current = existing[existingIdx]!;
    if (!current.streaming) {
      return existing as MobileGroupMessage[];
    }
  }
  const lastSeq = existing.length > 0 ? existing[existing.length - 1]!.seq : 0;
  const settledMsg: MobileGroupMessage = {
    id,
    seq: existingIdx >= 0 ? existing[existingIdx]!.seq : lastSeq + 1,
    ...(roundId ? { roundId } : {}),
    sender: {
      kind: 'bot',
      ...(botId ? { botId } : {}),
      displayName: botName || botId || 'BOT',
    },
    text: snap.text,
    runId,
    createdAt: snap.endedAt ?? snap.startedAt ?? Date.now(),
    ...(snap.uiBlocks?.length ? { uiBlocks: snap.uiBlocks } : {}),
    streaming: false,
  };
  if (existingIdx >= 0) {
    const copy = existing.slice();
    copy[existingIdx] = settledMsg;
    return copy;
  }
  return [...existing, settledMsg];
}

/**
 * Stably orders 1:1 BOT messages by logical turn anchor so legacy interleaved
 * records (`U1(1), U2_queued(2), A1(3, userMessageId=U1)`) display as `[U1, A1, U2]`,
 * returning `messages` directly (preserving array identity) whenever already ordered.
 */
export function orderMobileBotMessagesByTurnAnchor(
  messages: readonly MobileChatMessage[],
): readonly MobileChatMessage[] {
  if (messages.length < 3) return messages;

  const byId = new Map<string, { msg: MobileChatMessage; pos: number }>();
  const primaryUserByRunId = new Map<string, { msg: MobileChatMessage; pos: number }>();
  const resolvedPos: number[] = new Array(messages.length);
  let runningPos = 0;
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    const pos = typeof msg.seq === 'number' ? msg.seq : runningPos + 1;
    runningPos = Math.max(runningPos, pos);
    resolvedPos[i] = pos;
    byId.set(msg.id, { msg, pos });
    if (msg.role === 'user' && msg.runId && !msg.steered && !primaryUserByRunId.has(msg.runId)) {
      primaryUserByRunId.set(msg.runId, { msg, pos });
    }
  }
  for (const msg of messages) {
    if (msg.role === 'assistant' && msg.runId && msg.userMessageId) {
      const target = byId.get(msg.userMessageId);
      if (target && target.msg.role === 'user') {
        primaryUserByRunId.set(msg.runId, target);
      }
    }
  }

  let needsSort = false;
  let prevAnchor = -Infinity;
  let prevGroup = -Infinity;
  let prevPos = -Infinity;

  const entries = messages.map((msg, index) => {
    const pos = resolvedPos[index]!;
    let anchorPos = pos;
    let groupOrder = 0;

    if (msg.role === 'assistant') {
      const anchoredUser =
        (msg.userMessageId ? byId.get(msg.userMessageId) : undefined) ??
        (msg.runId ? primaryUserByRunId.get(msg.runId) : undefined);
      if (anchoredUser && anchoredUser.msg.role === 'user' && anchoredUser.pos < pos) {
        anchorPos = anchoredUser.pos;
        groupOrder = 2;
      }
    } else if (msg.role === 'user' && msg.runId) {
      const primaryUser = primaryUserByRunId.get(msg.runId);
      if (primaryUser && primaryUser.msg.id !== msg.id && primaryUser.pos < pos) {
        anchorPos = primaryUser.pos;
        groupOrder = 1;
      }
    }

    if (
      anchorPos < prevAnchor ||
      (anchorPos === prevAnchor && (groupOrder < prevGroup || (groupOrder === prevGroup && pos < prevPos)))
    ) {
      needsSort = true;
    }
    prevAnchor = anchorPos;
    prevGroup = groupOrder;
    prevPos = pos;

    return { msg, anchorPos, groupOrder, pos, index };
  });

  if (!needsSort) return messages;

  entries.sort(
    (a, b) => a.anchorPos - b.anchorPos || a.groupOrder - b.groupOrder || a.pos - b.pos || a.index - b.index,
  );
  return entries.map((entry) => entry.msg);
}

/**
 * Projects an active 1:1 BOT streaming run as a single stable row (`id = run:<runId>`)
 * inside `LegendList` `data`. Returns `messages` directly (preserving array identity)
 * whenever no unpersisted live run is active and messages are already chronologically ordered.
 */
export function buildDisplayBotMessages(
  messages: readonly MobileChatMessage[],
  liveMeta: MobileLiveBotRowIdentity | null,
): readonly MobileChatMessage[] {
  const ordered = orderMobileBotMessagesByTurnAnchor(messages);
  if (!liveMeta || hasBotMessageForRun(ordered, liveMeta.runId)) {
    return ordered;
  }
  const placeholder: MobileChatMessage = {
    id: deterministicMobileRunMessageId(liveMeta.runId),
    role: 'assistant',
    runId: liveMeta.runId,
    text: '',
    createdAt: liveMeta.startedAt ?? Date.now(),
    ...(liveMeta.trigger ? { trigger: liveMeta.trigger } : {}),
    streaming: true,
  };
  let lastTurnUserIdx = -1;
  for (let i = 0; i < ordered.length; i += 1) {
    const msg = ordered[i]!;
    if (msg.role === 'user' && msg.runId === liveMeta.runId) {
      lastTurnUserIdx = i;
    }
  }
  if (lastTurnUserIdx >= 0 && lastTurnUserIdx + 1 < ordered.length) {
    return [...ordered.slice(0, lastTurnUserIdx + 1), placeholder, ...ordered.slice(lastTurnUserIdx + 1)];
  }
  return [...ordered, placeholder];
}

function findMobileGroupFailedInsertIndex(
  rows: readonly MobileGroupMessage[],
  failedRun: MobileGroupFailedRun,
): number {
  const triggerMsgId = failedRun.triggerMessageId;
  const roundId = failedRun.groupRoundId;
  if (!triggerMsgId && !roundId) return rows.length;
  let anchorIdx = -1;
  if (triggerMsgId) {
    anchorIdx = rows.findIndex((m) => m.id === triggerMsgId);
  }
  if (anchorIdx === -1 && roundId) {
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      if (rows[i]!.roundId === roundId) {
        anchorIdx = i;
        break;
      }
    }
  }
  if (anchorIdx === -1) return rows.length;
  let insertIdx = anchorIdx + 1;
  while (insertIdx < rows.length) {
    const next = rows[insertIdx]!;
    if (next.sender.kind === 'user') break;
    if ((roundId && next.roundId === roundId) || (next.failedRun && next.failedRun.triggerMessageId === triggerMsgId)) {
      insertIdx += 1;
      continue;
    }
    break;
  }
  return insertIdx;
}

/**
 * Projects active group member streaming runs and unpersisted failed member runs
 * as stable rows inside `LegendList` `data`. Returns `messages` directly when no
 * unpersisted live or failed member runs exist.
 */
export function buildDisplayGroupMessages(
  messages: readonly MobileGroupMessage[],
  liveEntries: readonly MobileLiveGroupRowIdentity[],
  failedRuns: readonly MobileGroupFailedRun[] = [],
): readonly MobileGroupMessage[] {
  if (liveEntries.length === 0 && failedRuns.length === 0) return messages;
  const result: MobileGroupMessage[] = [...messages];
  const liveRunIds = new Set(liveEntries.map((entry) => entry.runId));
  let nextSeq = messages.length > 0 ? messages[messages.length - 1]!.seq : 0;

  for (const failed of failedRuns) {
    if (liveRunIds.has(failed.runId) || hasGroupMessageForRun(messages, failed.runId)) continue;
    nextSeq += 1;
    const row: MobileGroupMessage = {
      id: `failed-run:${failed.runId}`,
      seq: nextSeq,
      ...(failed.groupRoundId ? { roundId: failed.groupRoundId } : {}),
      sender: {
        kind: 'bot',
        botId: failed.botId,
        displayName: failed.botName || failed.botId || 'BOT',
      },
      text: '',
      runId: failed.runId,
      createdAt: failed.endedAt ?? failed.startedAt ?? Date.now(),
      failedRun: failed,
    };
    const insertIdx = findMobileGroupFailedInsertIndex(result, failed);
    if (insertIdx < result.length) {
      result.splice(insertIdx, 0, row);
    } else {
      result.push(row);
    }
  }

  for (const entry of liveEntries) {
    if (hasGroupMessageForRun(messages, entry.runId)) continue;
    nextSeq += 1;
    result.push({
      id: deterministicMobileRunMessageId(entry.runId),
      seq: nextSeq,
      ...(entry.roundId ? { roundId: entry.roundId } : {}),
      sender: {
        kind: 'bot',
        ...(entry.botId ? { botId: entry.botId } : {}),
        displayName: entry.botName || entry.botId || 'BOT',
      },
      text: '',
      runId: entry.runId,
      createdAt: entry.startedAt ?? Date.now(),
      streaming: true,
    });
  }
  return result.length === messages.length ? messages : result;
}
