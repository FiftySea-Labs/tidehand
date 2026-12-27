import { deriveMessageTriggerMeta } from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, onCleanup } from 'solid-js';
import type { Run } from '../../../../shared/host';
import type { GroupMessage } from '../../groups/live-types';
import type { Bot, ConversationMessage } from '../live-types';

const HELD_SETTLED_RUN_TTL_MS = 4_000;
const STREAMED_RUN_HISTORY_CAP = 64;

export interface UnifiedBotTranscriptItem {
  id: string;
  message: ConversationMessage;
  run?: Run;
  streaming: boolean;
  settledFromStream: boolean;
}

export interface UnifiedGroupTranscriptItem {
  id: string;
  message: GroupMessage;
  run?: Run;
  streaming: boolean;
  settledFromStream: boolean;
  failedRun?: boolean;
}

export function deterministicRunMessageId(runId: string): string {
  return `run:${runId}`;
}

export function isSilentNoReplyOutput(text: string | undefined): boolean {
  if (!text) return false;
  const normalized = text.trim();
  return normalized === 'NO_REPLY' || normalized === '[NO_REPLY]';
}

/**
 * Returns true when a settled run is expected to produce a persisted assistant message
 * in the transcript (used to hold the row in place across the async query gap between
 * `runs.list` and `conversations.page` / `groupChats.messages.page`).
 */
export function isDeliverableSettledRun(run: Run | undefined): boolean {
  if (!run) return false;
  if (run.status !== 'succeeded' && run.status !== 'partial') return false;
  const result = run.result as Record<string, unknown> | undefined;
  if (result?.noUpdate === true || result?.deferredToBriefing === true) return false;
  const hasBlocks = (run.uiBlocks?.length ?? 0) > 0;
  const hasText = Boolean(run.text?.trim());
  if (!hasText && !hasBlocks) return false;
  if (!hasBlocks && isSilentNoReplyOutput(run.text)) return false;
  return true;
}

function hasPersistedAssistantForRun(transcript: readonly ConversationMessage[], runId: string): boolean {
  const expectedId = deterministicRunMessageId(runId);
  for (let i = transcript.length - 1; i >= 0; i -= 1) {
    const item = transcript[i]!;
    if (item.id === expectedId || (item.role === 'assistant' && item.runId === runId)) {
      return true;
    }
  }
  return false;
}

function hasPersistedGroupMessageForRun(transcript: readonly GroupMessage[], runId: string): boolean {
  const expectedId = deterministicRunMessageId(runId);
  for (let i = transcript.length - 1; i >= 0; i -= 1) {
    const item = transcript[i]!;
    if (item.id === expectedId || item.runId === runId) {
      return true;
    }
  }
  return false;
}

function buildSyntheticBotMessage(run: Run, interimText: string, nextSeq: number): ConversationMessage {
  const trigger = deriveMessageTriggerMeta(run.request);
  return {
    id: deterministicRunMessageId(run.id),
    seq: nextSeq,
    role: 'assistant',
    text: interimText,
    runId: run.id,
    createdAt: run.startedAt ?? run.createdAt,
    ...(run.uiBlocks?.length ? { uiBlocks: run.uiBlocks } : {}),
    ...(trigger ? { trigger } : {}),
  };
}

function buildSyntheticGroupMessage(
  run: Run,
  groupChatId: string,
  groupSessionId: string,
  botsById: ReadonlyMap<string, Bot>,
  nextSeq: number,
): GroupMessage {
  const botId = run.request.executor.id;
  const bot = botsById.get(botId);
  return {
    id: deterministicRunMessageId(run.id),
    groupChatId,
    groupSessionId,
    seq: nextSeq,
    roundId: run.request.target.groupRoundId,
    sender: {
      kind: 'bot',
      botId,
      displayName: bot?.name ?? botId,
    },
    text: run.text ?? '',
    runId: run.id,
    ...(run.uiBlocks?.length ? { uiBlocks: run.uiBlocks } : {}),
    createdAt: run.startedAt ?? run.createdAt,
  };
}

/**
 * Stably orders 1:1 BOT transcript messages by logical turn anchor so legacy
 * interleaved records (`U1(1), U2_queued(2), A1(3, userMessageId=U1)`) render in
 * true conversational order (`[U1, A1, U2]`), while returning the input array
 * unchanged in O(N) whenever messages are already chronologically ordered.
 */
export function orderBotTranscriptByTurnAnchor(
  transcript: readonly ConversationMessage[],
): readonly ConversationMessage[] {
  if (transcript.length < 3) return transcript;

  const byId = new Map<string, ConversationMessage>();
  const primaryUserByRunId = new Map<string, ConversationMessage>();
  for (const msg of transcript) {
    byId.set(msg.id, msg);
    if (msg.role === 'user' && msg.runId && !msg.steered && !primaryUserByRunId.has(msg.runId)) {
      primaryUserByRunId.set(msg.runId, msg);
    }
  }
  for (const msg of transcript) {
    if (msg.role === 'assistant' && msg.runId && msg.userMessageId) {
      const target = byId.get(msg.userMessageId);
      if (target && target.role === 'user') {
        primaryUserByRunId.set(msg.runId, target);
      }
    }
  }

  let needsSort = false;
  let prevAnchor = -Infinity;
  let prevGroup = -Infinity;
  let prevSeq = -Infinity;

  const entries = transcript.map((msg, index) => {
    let anchorSeq = msg.seq;
    let groupOrder = 0;

    if (msg.role === 'assistant') {
      const anchoredUser =
        (msg.userMessageId ? byId.get(msg.userMessageId) : undefined) ??
        (msg.runId ? primaryUserByRunId.get(msg.runId) : undefined);
      if (anchoredUser && anchoredUser.role === 'user' && anchoredUser.seq < msg.seq) {
        anchorSeq = anchoredUser.seq;
        groupOrder = 2;
      }
    } else if (msg.role === 'user' && msg.runId) {
      const primaryUser = primaryUserByRunId.get(msg.runId);
      if (primaryUser && primaryUser.id !== msg.id && primaryUser.seq < msg.seq) {
        anchorSeq = primaryUser.seq;
        groupOrder = 1;
      }
    }

    if (
      anchorSeq < prevAnchor ||
      (anchorSeq === prevAnchor && (groupOrder < prevGroup || (groupOrder === prevGroup && msg.seq < prevSeq)))
    ) {
      needsSort = true;
    }
    prevAnchor = anchorSeq;
    prevGroup = groupOrder;
    prevSeq = msg.seq;

    return { msg, anchorSeq, groupOrder, index };
  });

  if (!needsSort) return transcript;

  entries.sort(
    (a, b) => a.anchorSeq - b.anchorSeq || a.groupOrder - b.groupOrder || a.msg.seq - b.msg.seq || a.index - b.index,
  );
  return entries.map((entry) => entry.msg);
}

function findBotRunAnchorInsertIndex(items: readonly UnifiedBotTranscriptItem[], run: Run): number {
  const targetMessageId =
    typeof run.request.input?.messageId === 'string' && run.request.input.messageId.trim()
      ? run.request.input.messageId.trim()
      : undefined;
  let lastTurnUserIdx = -1;
  for (let i = 0; i < items.length; i += 1) {
    const msg = items[i]!.message;
    if (msg.role !== 'user') continue;
    if ((targetMessageId && msg.id === targetMessageId) || msg.runId === run.id) {
      lastTurnUserIdx = i;
    }
  }
  return lastTurnUserIdx >= 0 ? lastTurnUserIdx + 1 : items.length;
}

/**
 * Projects persisted 1:1 BOT messages together with the active or recently-settled
 * streaming run under a single deterministic `id = run:<runId>` identity so SolidJS
 * keyed `<For>` transitions the turn in place with zero DOM unmount/remount.
 */
export function projectBotTranscriptWithStream(params: {
  transcript: readonly ConversationMessage[];
  runsById: ReadonlyMap<string, Run>;
  activeRun?: Run;
  interim: string;
  heldRun?: Run;
  streamedRunIds?: ReadonlySet<string>;
  previous?: readonly UnifiedBotTranscriptItem[];
}): UnifiedBotTranscriptItem[] {
  const { transcript, runsById, activeRun, interim, heldRun, streamedRunIds, previous } = params;
  const orderedTranscript = orderBotTranscriptByTurnAnchor(transcript);
  const prevById = previous?.length ? new Map(previous.map((item) => [item.id, item])) : undefined;
  const items: UnifiedBotTranscriptItem[] = orderedTranscript.map((message) => {
    const run = message.runId ? runsById.get(message.runId) : undefined;
    const fromStream = Boolean(message.role === 'assistant' && message.runId && streamedRunIds?.has(message.runId));
    const prev = prevById?.get(message.id);
    if (
      prev &&
      prev.message === message &&
      prev.run === run &&
      !prev.streaming &&
      prev.settledFromStream === fromStream
    ) {
      return prev;
    }
    return {
      id: message.id,
      message,
      run,
      streaming: false,
      settledFromStream: fromStream,
    };
  });

  let nextSeq = 0;
  for (const msg of orderedTranscript) {
    if (msg.seq > nextSeq) nextSeq = msg.seq;
  }

  // Emit a recently-settled deliverable run first so queued follow-up runs never displace it
  // during the async window before `conversations.page` returns the persisted row.
  if (
    heldRun &&
    heldRun.id !== activeRun?.id &&
    isDeliverableSettledRun(heldRun) &&
    !hasPersistedAssistantForRun(orderedTranscript, heldRun.id)
  ) {
    nextSeq += 1;
    const heldId = deterministicRunMessageId(heldRun.id);
    const heldText = heldRun.text ?? '';
    const prev = prevById?.get(heldId);
    const heldItem: UnifiedBotTranscriptItem =
      prev &&
      !prev.streaming &&
      prev.run === heldRun &&
      prev.message.text === heldText &&
      prev.message.seq === nextSeq &&
      prev.settledFromStream
        ? prev
        : {
            id: heldId,
            message: buildSyntheticBotMessage(heldRun, heldText, nextSeq),
            run: heldRun,
            streaming: false,
            settledFromStream: true,
          };
    const insertIdx = findBotRunAnchorInsertIndex(items, heldRun);
    if (insertIdx < items.length) {
      items.splice(insertIdx, 0, heldItem);
    } else {
      items.push(heldItem);
    }
  }

  if (activeRun && !hasPersistedAssistantForRun(orderedTranscript, activeRun.id)) {
    nextSeq += 1;
    const text = interim || activeRun.text || '';
    const activeItem: UnifiedBotTranscriptItem = {
      id: deterministicRunMessageId(activeRun.id),
      message: buildSyntheticBotMessage(activeRun, text, nextSeq),
      run: activeRun,
      streaming: true,
      settledFromStream: true,
    };
    const insertIdx = findBotRunAnchorInsertIndex(items, activeRun);
    if (insertIdx < items.length) {
      items.splice(insertIdx, 0, activeItem);
    } else {
      items.push(activeItem);
    }
  }

  return items;
}

function resolveGroupTriggerMessageId(run: Run): string | undefined {
  const original =
    typeof run.request.input?.originalUserMessageId === 'string' && run.request.input.originalUserMessageId.trim()
      ? run.request.input.originalUserMessageId.trim()
      : undefined;
  if (original) return original;
  return typeof run.request.input?.messageId === 'string' && run.request.input.messageId.trim()
    ? run.request.input.messageId.trim()
    : undefined;
}

/**
 * Selects non-dismissed, non-superseded failed/interrupted/empty-partial member runs
 * in a group session that did not persist a BOT message, ordered chronologically.
 */
export function selectDesktopGroupFailedRuns(params: {
  sessionRuns: readonly Run[];
  transcript: readonly GroupMessage[];
  dismissedRunIds?: ReadonlySet<string>;
}): Run[] {
  const { sessionRuns, transcript, dismissedRunIds } = params;
  const persistedRunIds = new Set<string>();
  for (const msg of transcript) {
    if (msg.runId) persistedRunIds.add(msg.runId);
  }
  const desc = [...sessionRuns].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || b.id.localeCompare(a.id));
  const latestKeySeen = new Set<string>();
  const out: Run[] = [];
  for (const run of desc) {
    if (run.request.trigger !== 'group_message' || run.request.executor.kind !== 'bot') continue;
    const botId = run.request.executor.id;
    const triggerMsgId = resolveGroupTriggerMessageId(run);
    const dedupeKey = `${triggerMsgId ?? run.request.target.groupRoundId ?? run.id}:${botId}`;
    if (latestKeySeen.has(dedupeKey)) continue;
    latestKeySeen.add(dedupeKey);

    const hasContent =
      persistedRunIds.has(run.id) ||
      (run.status === 'partial' && Boolean(run.text?.trim() || (run.uiBlocks?.length ?? 0) > 0));
    const isDisplayFailure =
      run.status === 'failed' || run.status === 'interrupted' || (run.status === 'partial' && !hasContent);
    if (!isDisplayFailure || hasContent) continue;
    if (run.errorDismissed === true || dismissedRunIds?.has(run.id)) continue;
    out.push(run);
    if (out.length >= 10) break;
  }
  out.reverse();
  return out;
}

function findGroupFailedRunInsertIndex(items: readonly UnifiedGroupTranscriptItem[], run: Run): number {
  const triggerMsgId = resolveGroupTriggerMessageId(run);
  const roundId = run.request.target.groupRoundId;
  if (!triggerMsgId && !roundId) return items.length;
  let anchorIdx = -1;
  if (triggerMsgId) {
    anchorIdx = items.findIndex((item) => item.message.id === triggerMsgId);
  }
  if (anchorIdx === -1 && roundId) {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (items[i]!.message.roundId === roundId) {
        anchorIdx = i;
        break;
      }
    }
  }
  if (anchorIdx === -1) return items.length;
  let insertIdx = anchorIdx + 1;
  while (insertIdx < items.length) {
    const next = items[insertIdx]!;
    if (next.message.sender.kind === 'user') break;
    if (
      (roundId && next.message.roundId === roundId) ||
      (next.failedRun && next.run && resolveGroupTriggerMessageId(next.run) === triggerMsgId)
    ) {
      insertIdx += 1;
      continue;
    }
    break;
  }
  return insertIdx;
}

/**
 * Projects persisted group chat messages together with live, recently-settled,
 * and failed member runs under deterministic identities.
 */
export function projectGroupTranscriptWithStreams(params: {
  transcript: readonly GroupMessage[];
  runsById: ReadonlyMap<string, Run>;
  liveRuns: readonly Run[];
  heldRuns: readonly Run[];
  failedRuns?: readonly Run[];
  groupChatId: string;
  groupSessionId: string;
  botsById: ReadonlyMap<string, Bot>;
  streamedRunIds?: ReadonlySet<string>;
  previous?: readonly UnifiedGroupTranscriptItem[];
}): UnifiedGroupTranscriptItem[] {
  const {
    transcript,
    runsById,
    liveRuns,
    heldRuns,
    failedRuns = [],
    groupChatId,
    groupSessionId,
    botsById,
    streamedRunIds,
    previous,
  } = params;
  const prevById = previous?.length ? new Map(previous.map((item) => [item.id, item])) : undefined;
  const items: UnifiedGroupTranscriptItem[] = transcript.map((message) => {
    const run = message.runId ? runsById.get(message.runId) : undefined;
    const fromStream = Boolean(message.sender.kind === 'bot' && message.runId && streamedRunIds?.has(message.runId));
    const prev = prevById?.get(message.id);
    if (
      prev &&
      prev.message === message &&
      prev.run === run &&
      !prev.streaming &&
      prev.settledFromStream === fromStream
    ) {
      return prev;
    }
    return {
      id: message.id,
      message,
      run,
      streaming: false,
      settledFromStream: fromStream,
    };
  });

  const seenRunIds = new Set<string>();
  for (const msg of transcript) {
    if (msg.runId) seenRunIds.add(msg.runId);
  }
  let nextSeq = transcript.length > 0 ? transcript[transcript.length - 1]!.seq : 0;

  for (const run of heldRuns) {
    if (seenRunIds.has(run.id) || !isDeliverableSettledRun(run) || hasPersistedGroupMessageForRun(transcript, run.id)) {
      continue;
    }
    seenRunIds.add(run.id);
    nextSeq += 1;
    const heldId = deterministicRunMessageId(run.id);
    const heldText = run.text ?? '';
    const prev = prevById?.get(heldId);
    if (
      prev &&
      !prev.streaming &&
      prev.run === run &&
      prev.message.text === heldText &&
      prev.message.seq === nextSeq &&
      prev.settledFromStream
    ) {
      items.push(prev);
    } else {
      items.push({
        id: heldId,
        message: buildSyntheticGroupMessage(run, groupChatId, groupSessionId, botsById, nextSeq),
        run,
        streaming: false,
        settledFromStream: true,
      });
    }
  }

  for (const run of failedRuns) {
    if (seenRunIds.has(run.id) || hasPersistedGroupMessageForRun(transcript, run.id)) continue;
    seenRunIds.add(run.id);
    nextSeq += 1;
    const failedId = `failed-run:${run.id}`;
    const prev = prevById?.get(failedId);
    const failedItem: UnifiedGroupTranscriptItem =
      prev?.failedRun && prev.run === run
        ? prev
        : {
            id: failedId,
            message: buildSyntheticGroupMessage(run, groupChatId, groupSessionId, botsById, nextSeq),
            run,
            streaming: false,
            settledFromStream: Boolean(streamedRunIds?.has(run.id)),
            failedRun: true,
          };
    const insertIdx = findGroupFailedRunInsertIndex(items, run);
    if (insertIdx < items.length) {
      items.splice(insertIdx, 0, failedItem);
    } else {
      items.push(failedItem);
    }
  }

  for (const run of liveRuns) {
    if (seenRunIds.has(run.id) || hasPersistedGroupMessageForRun(transcript, run.id)) continue;
    seenRunIds.add(run.id);
    nextSeq += 1;
    items.push({
      id: deterministicRunMessageId(run.id),
      message: buildSyntheticGroupMessage(run, groupChatId, groupSessionId, botsById, nextSeq),
      run,
      streaming: true,
      settledFromStream: true,
    });
  }

  return items;
}

/**
 * Session-scoped hold tracker for 1:1 BOT conversations.
 * Synchronously promotes a recently-streamed deliverable run via `createMemo` across the
 * brief async window where `runs.list` marks the run settled before `conversations.page`
 * returns `run:<id>`, avoiding any single-frame unmount/remount gap, and remembers streamed
 * run IDs so settled rows never replay `.is-fresh` entrance animations.
 */
export function createDesktopBotRunStreamHold(options: {
  sessionKey: () => string | undefined;
  activeRun: () => Run | undefined;
  runsById: () => ReadonlyMap<string, Run>;
  transcript: () => readonly ConversationMessage[];
}) {
  const [expiredRunId, setExpiredRunId] = createSignal<string | undefined>(undefined);
  const streamedRunIds = new Set<string>();
  let lastSessionKey: string | undefined;
  let lastActiveRun: Run | undefined;
  let currentHeld: Run | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let expiryRunId: string | undefined;

  const clearExpiry = () => {
    if (expiryTimer !== undefined) {
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
    }
    expiryRunId = undefined;
  };

  const rememberStreamedRun = (runId: string) => {
    if (streamedRunIds.has(runId)) return;
    if (streamedRunIds.size >= STREAMED_RUN_HISTORY_CAP) {
      const oldest = streamedRunIds.values().next();
      if (!oldest.done) streamedRunIds.delete(oldest.value);
    }
    streamedRunIds.add(runId);
  };

  onCleanup(() => {
    clearExpiry();
  });

  const heldRun = createMemo<Run | undefined>(() => {
    const sessionKey = options.sessionKey();
    const active = options.activeRun();
    const runs = options.runsById();
    const transcript = options.transcript();
    const expired = expiredRunId();

    if (sessionKey !== lastSessionKey) {
      lastSessionKey = sessionKey;
      lastActiveRun = undefined;
      currentHeld = undefined;
    }

    // If the previous active run exited (either to idle OR directly into a queued follow-up run),
    // promote it synchronously to `currentHeld` in the same render pass so it never unmounts.
    if (lastActiveRun && lastActiveRun.id !== active?.id) {
      const ended = lastActiveRun;
      const authoritative = runs.get(ended.id) ?? ended;
      if (
        authoritative.id !== expired &&
        isDeliverableSettledRun(authoritative) &&
        !hasPersistedAssistantForRun(transcript, authoritative.id)
      ) {
        currentHeld = authoritative;
      }
    }

    if (active) {
      rememberStreamedRun(active.id);
      lastActiveRun = active;
      if (currentHeld?.id === active.id) {
        currentHeld = undefined;
      }
    } else {
      lastActiveRun = undefined;
    }

    if (currentHeld) {
      if (currentHeld.id === expired || currentHeld.id === active?.id) {
        currentHeld = undefined;
        return undefined;
      }
      const latest = runs.get(currentHeld.id) ?? currentHeld;
      if (hasPersistedAssistantForRun(transcript, currentHeld.id) || !isDeliverableSettledRun(latest)) {
        currentHeld = undefined;
        return undefined;
      }
      currentHeld = latest;
      return currentHeld;
    }

    return undefined;
  });

  createEffect(
    () => heldRun()?.id,
    (heldId) => {
      if (expiryRunId === heldId) return;
      clearExpiry();
      if (!heldId) return;
      expiryRunId = heldId;
      expiryTimer = setTimeout(() => {
        expiryTimer = undefined;
        expiryRunId = undefined;
        setExpiredRunId(heldId);
      }, HELD_SETTLED_RUN_TTL_MS);
    },
  );

  return {
    heldRun,
    streamedRunIds,
  };
}

/**
 * Session-scoped hold tracker for parallel Group Chat member runs.
 * Uses synchronous `createMemo` promotion so member runs never unmount during the query gap.
 */
export function createDesktopGroupRunStreamHold(options: {
  sessionKey: () => string | undefined;
  liveRuns: () => readonly Run[];
  runsById: () => ReadonlyMap<string, Run>;
  transcript: () => readonly GroupMessage[];
}) {
  const [expiredIds, setExpiredIds] = createSignal<ReadonlySet<string>>(new Set());
  const streamedRunIds = new Set<string>();
  let lastSessionKey: string | undefined;
  let lastLiveById = new Map<string, Run>();
  let currentHeldById = new Map<string, Run>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  const clearTimer = (runId: string) => {
    const t = timers.get(runId);
    if (t !== undefined) {
      clearTimeout(t);
      timers.delete(runId);
    }
  };

  const clearAllTimers = () => {
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
  };

  const rememberStreamedRun = (runId: string) => {
    if (streamedRunIds.has(runId)) return;
    if (streamedRunIds.size >= STREAMED_RUN_HISTORY_CAP) {
      const oldest = streamedRunIds.values().next();
      if (!oldest.done) streamedRunIds.delete(oldest.value);
    }
    streamedRunIds.add(runId);
  };

  onCleanup(() => {
    clearAllTimers();
  });

  const heldRuns = createMemo<Run[]>(() => {
    const sessionKey = options.sessionKey();
    const live = options.liveRuns();
    const runs = options.runsById();
    const transcript = options.transcript();
    const expired = expiredIds();

    if (sessionKey !== lastSessionKey) {
      lastSessionKey = sessionKey;
      lastLiveById = new Map();
      currentHeldById = new Map();
    }

    const nextLiveById = new Map<string, Run>();
    for (const run of live) {
      rememberStreamedRun(run.id);
      nextLiveById.set(run.id, run);
    }

    const nextHeldById = new Map<string, Run>();
    for (const [existingId, existingRun] of currentHeldById.entries()) {
      if (
        expired.has(existingId) ||
        nextLiveById.has(existingId) ||
        hasPersistedGroupMessageForRun(transcript, existingId)
      ) {
        continue;
      }
      const latest = runs.get(existingId) ?? existingRun;
      if (!isDeliverableSettledRun(latest)) continue;
      nextHeldById.set(existingId, latest);
    }

    for (const [prevId, prevRun] of lastLiveById.entries()) {
      if (nextLiveById.has(prevId) || expired.has(prevId) || nextHeldById.has(prevId)) continue;
      const authoritative = runs.get(prevId) ?? prevRun;
      if (isDeliverableSettledRun(authoritative) && !hasPersistedGroupMessageForRun(transcript, prevId)) {
        nextHeldById.set(prevId, authoritative);
      }
    }

    lastLiveById = nextLiveById;
    currentHeldById = nextHeldById;
    return [...nextHeldById.values()];
  });

  createEffect(
    () => heldRuns().map((run) => run.id),
    (activeHeldIds) => {
      const activeSet = new Set(activeHeldIds);
      for (const timerRunId of [...timers.keys()]) {
        if (!activeSet.has(timerRunId)) clearTimer(timerRunId);
      }
      for (const runId of activeHeldIds) {
        if (timers.has(runId)) continue;
        const timer = setTimeout(() => {
          timers.delete(runId);
          setExpiredIds((prev) => {
            const next = new Set(prev);
            next.add(runId);
            return next;
          });
        }, HELD_SETTLED_RUN_TTL_MS);
        timers.set(runId, timer);
      }
    },
  );

  return {
    heldRuns,
    streamedRunIds,
  };
}
