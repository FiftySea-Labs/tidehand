import { isActiveRunStatus, type MessageTriggerMeta } from '@tidehand/remote-protocol';
import type { MobileGroupMessage } from '../groups/groupChatStore';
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
 * Projects an active 1:1 BOT streaming run as a single stable row (`id = run:<runId>`)
 * inside `LegendList` `data`. Returns `messages` directly (preserving array identity)
 * whenever no unpersisted live run is active.
 */
export function buildDisplayBotMessages(
  messages: readonly MobileChatMessage[],
  liveMeta: MobileLiveBotRowIdentity | null,
): readonly MobileChatMessage[] {
  if (!liveMeta || hasBotMessageForRun(messages, liveMeta.runId)) {
    return messages;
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
  return [...messages, placeholder];
}

/**
 * Projects active group member streaming runs as stable rows (`id = run:<runId>`)
 * inside `LegendList` `data`. Returns `messages` directly when no unpersisted live
 * member runs exist.
 */
export function buildDisplayGroupMessages(
  messages: readonly MobileGroupMessage[],
  liveEntries: readonly MobileLiveGroupRowIdentity[],
): readonly MobileGroupMessage[] {
  if (liveEntries.length === 0) return messages;
  const additions: MobileGroupMessage[] = [];
  let nextSeq = messages.length > 0 ? messages[messages.length - 1]!.seq : 0;
  for (const entry of liveEntries) {
    if (hasGroupMessageForRun(messages, entry.runId)) continue;
    nextSeq += 1;
    additions.push({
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
  if (additions.length === 0) return messages;
  return [...messages, ...additions];
}
