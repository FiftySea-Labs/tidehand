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
}): UnifiedBotTranscriptItem[] {
  const { transcript, runsById, activeRun, interim, heldRun, streamedRunIds } = params;
  const items: UnifiedBotTranscriptItem[] = transcript.map((message) => {
    const run = message.runId ? runsById.get(message.runId) : undefined;
    const fromStream = Boolean(message.role === 'assistant' && message.runId && streamedRunIds?.has(message.runId));
    return {
      id: message.id,
      message,
      run,
      streaming: false,
      settledFromStream: fromStream,
    };
  });

  const lastSeq = transcript.length > 0 ? (transcript[transcript.length - 1]!.seq ?? transcript.length) : 0;

  if (activeRun && !hasPersistedAssistantForRun(transcript, activeRun.id)) {
    const text = interim || activeRun.text || '';
    items.push({
      id: deterministicRunMessageId(activeRun.id),
      message: buildSyntheticBotMessage(activeRun, text, lastSeq + 1),
      run: activeRun,
      streaming: true,
      settledFromStream: true,
    });
    return items;
  }

  if (heldRun && isDeliverableSettledRun(heldRun) && !hasPersistedAssistantForRun(transcript, heldRun.id)) {
    items.push({
      id: deterministicRunMessageId(heldRun.id),
      message: buildSyntheticBotMessage(heldRun, heldRun.text ?? '', lastSeq + 1),
      run: heldRun,
      streaming: false,
      settledFromStream: true,
    });
  }

  return items;
}

/**
 * Projects persisted group chat messages together with live or recently-settled
 * member runs under deterministic `id = run:<runId>` identities.
 */
export function projectGroupTranscriptWithStreams(params: {
  transcript: readonly GroupMessage[];
  runsById: ReadonlyMap<string, Run>;
  liveRuns: readonly Run[];
  heldRuns: readonly Run[];
  groupChatId: string;
  groupSessionId: string;
  botsById: ReadonlyMap<string, Bot>;
  streamedRunIds?: ReadonlySet<string>;
}): UnifiedGroupTranscriptItem[] {
  const { transcript, runsById, liveRuns, heldRuns, groupChatId, groupSessionId, botsById, streamedRunIds } = params;
  const items: UnifiedGroupTranscriptItem[] = transcript.map((message) => {
    const run = message.runId ? runsById.get(message.runId) : undefined;
    const fromStream = Boolean(message.sender.kind === 'bot' && message.runId && streamedRunIds?.has(message.runId));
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

  for (const run of heldRuns) {
    if (seenRunIds.has(run.id) || !isDeliverableSettledRun(run) || hasPersistedGroupMessageForRun(transcript, run.id)) {
      continue;
    }
    seenRunIds.add(run.id);
    nextSeq += 1;
    items.push({
      id: deterministicRunMessageId(run.id),
      message: buildSyntheticGroupMessage(run, groupChatId, groupSessionId, botsById, nextSeq),
      run,
      streaming: false,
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

    if (active) {
      rememberStreamedRun(active.id);
      lastActiveRun = active;
      if (currentHeld?.id === active.id) {
        currentHeld = undefined;
      }
      return undefined;
    }

    // Active run just exited active status: promote synchronously in the same render pass.
    if (lastActiveRun) {
      const ended = lastActiveRun;
      lastActiveRun = undefined;
      const authoritative = runs.get(ended.id) ?? ended;
      if (
        authoritative.id !== expired &&
        isDeliverableSettledRun(authoritative) &&
        !hasPersistedAssistantForRun(transcript, authoritative.id)
      ) {
        currentHeld = authoritative;
        return currentHeld;
      }
    }

    if (currentHeld) {
      if (currentHeld.id === expired) {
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
