import { deriveTurnNavEntries, hasVisibleRunActivity } from '@tidehand/composer-kit';
import { createMemo, createSignal, type Accessor } from 'solid-js';
import type { Run } from '../../../shared/host';
import { activeRunStatuses, createHostQuery } from '../../app/host';
import type { createChatScrollController } from '../../shared/execution/chat-scroll';
import { createVirtualConversationNavAdapter } from '../../shared/execution/conversation-nav-adapter';
import {
  calculateChatScrollMargin,
  createChatVirtualizer,
  estimateChatMessageHeight,
} from '../../shared/execution/createChatVirtualizer';
import { createConversationNavGuide } from '../../shared/execution/createConversationNavGuide';
import type { Bot } from '../bots/live-types';
import { mergeRemoteRunOverlay, type RemoteRunDeltaOverlay } from '../bots/page/createRemoteRunOverlay';
import {
  createDesktopGroupRunStreamHold,
  projectGroupTranscriptWithStreams,
  selectDesktopGroupFailedRuns,
} from '../bots/page/transcript-stream-projection';
import type { GroupMessage, GroupMessagePage, GroupRound } from './live-types';

export interface GroupChatTranscriptModelOptions {
  groupChatId: Accessor<string>;
  selectedSessionId: Accessor<string | undefined>;
  runs: Accessor<readonly Run[] | undefined>;
  remoteLiveByRun: Accessor<Record<string, RemoteRunDeltaOverlay>>;
  transcript: Accessor<readonly GroupMessage[]>;
  messagesData: Accessor<GroupMessagePage | undefined>;
  botsById: Accessor<Map<string, Bot>>;
  readOnly: Accessor<boolean>;
  scrollController: ReturnType<typeof createChatScrollController>;
  pinnedAtBottom: Accessor<boolean>;
  pinnedJumpId: Accessor<string | undefined>;
  unreadDividerMessageId: Accessor<string | undefined>;
  getScrollElement: () => HTMLDivElement | undefined;
  getVirtualRootElement: () => HTMLDivElement | undefined;
  navSessionKey?: Accessor<string | undefined>;
}

/**
 * Shared reactive transcript, run-overlay, failure-card, virtualizer, and turn-navigation
 * controller used by both `GroupChatPage` and `EmbeddedGroupChatPane`.
 */
export function createGroupChatTranscriptModel(options: GroupChatTranscriptModelOptions) {
  const [navKeepMessageId, setNavKeepMessageId] = createSignal<string | null>(null);
  const [virtualScrollMargin, setVirtualScrollMargin] = createSignal(0);
  const [dismissedFailedRunIds, setDismissedFailedRunIds] = createSignal<ReadonlySet<string>>(new Set());
  const [retryingRunId, setRetryingRunId] = createSignal<string | undefined>(undefined);

  const sessionRuns = createMemo(() => {
    const sid = options.selectedSessionId();
    if (!sid) return [] as Run[];
    const live = options.remoteLiveByRun();
    const gid = options.groupChatId();
    return (options.runs() ?? [])
      .filter(
        (r) =>
          r.request.trigger === 'group_message' &&
          r.request.target.groupChatId === gid &&
          r.request.target.groupSessionId === sid,
      )
      .map((r) => mergeRemoteRunOverlay(r, live[r.id]))
      .sort((a, b) => a.createdAt - b.createdAt);
  });

  const runsById = createMemo(() => new Map(sessionRuns().map((r) => [r.id, r])));
  const activeRuns = createMemo(() => sessionRuns().filter((r) => activeRunStatuses.has(r.status)));
  const activeRoundId = createMemo(() => activeRuns()[0]?.request.target.groupRoundId);
  const activeRound = createHostQuery<GroupRound>(
    'groupChats.rounds.get',
    () => (activeRoundId() ? { roundId: activeRoundId() } : undefined),
    true,
    { scopes: ['group_rounds', 'runs'] },
  );

  const liveStreamingRuns = createMemo(() => {
    const settledRunIds = new Set(
      options
        .transcript()
        .map((m) => m.runId)
        .filter(Boolean),
    );
    return activeRuns().filter((r) => !settledRunIds.has(r.id));
  });

  const groupStreamHold = createDesktopGroupRunStreamHold({
    sessionKey: () => {
      const gid = options.groupChatId();
      const sid = options.selectedSessionId();
      return sid ? `${gid}:${sid}` : gid;
    },
    liveRuns: () => liveStreamingRuns(),
    runsById: () => runsById(),
    transcript: () => [...options.transcript()],
  });

  const failedRunRetryableById = createMemo(() => {
    const map = new Map<string, boolean>();
    for (const entry of options.messagesData()?.failedRuns ?? []) {
      if (entry?.id && typeof entry.retryable === 'boolean') {
        map.set(entry.id, entry.retryable);
      }
    }
    return map;
  });

  const canRetryFailedRun = (runId: string): boolean => {
    if (options.readOnly()) return false;
    const map = failedRunRetryableById();
    if (map.has(runId)) return map.get(runId) === true;
    // When host `groupChats.messages.page` does not supply `failedRuns` (older hosts), fall back to writable state.
    return options.messagesData()?.failedRuns === undefined;
  };

  const failedMemberRuns = createMemo(() =>
    selectDesktopGroupFailedRuns({
      sessionRuns: sessionRuns(),
      transcript: [...options.transcript()],
      dismissedRunIds: dismissedFailedRunIds(),
    }),
  );

  const unifiedTranscript = createMemo<ReturnType<typeof projectGroupTranscriptWithStreams>>((prev) =>
    projectGroupTranscriptWithStreams({
      transcript: [...options.transcript()],
      runsById: runsById(),
      liveRuns: liveStreamingRuns(),
      heldRuns: groupStreamHold.heldRuns(),
      failedRuns: failedMemberRuns(),
      groupChatId: options.groupChatId(),
      groupSessionId: options.selectedSessionId() ?? '',
      botsById: options.botsById(),
      streamedRunIds: groupStreamHold.streamedRunIds,
      previous: prev,
    }),
  );

  const lastBotItemId = createMemo(() => {
    const items = unifiedTranscript();
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (items[i]!.message.sender.kind === 'bot' && !items[i]!.failedRun) return items[i]!.id;
    }
    return undefined;
  });

  const unifiedIndexById = createMemo(() => {
    const map = new Map<string, number>();
    const items = unifiedTranscript();
    for (let i = 0; i < items.length; i += 1) map.set(items[i]!.id, i);
    return map;
  });

  const unifiedById = createMemo(() => {
    const map = new Map<string, ReturnType<typeof unifiedTranscript>[number]>();
    for (const item of unifiedTranscript()) map.set(item.id, item);
    return map;
  });

  const lastUserItemId = createMemo(() => {
    const items = unifiedTranscript();
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (items[i]!.message.sender.kind === 'user') return items[i]!.id;
    }
    return undefined;
  });

  const groupKeptIndexes = createMemo(() => {
    const items = unifiedTranscript();
    if (items.length === 0) return [] as number[];
    const idxMap = unifiedIndexById();
    const kept = new Set<number>();
    const addId = (id: string | null | undefined) => {
      if (!id) return;
      const idx = idxMap.get(id);
      if (idx !== undefined) kept.add(idx);
    };
    addId(options.scrollController.getTurnAnchorId());
    if (activeRuns().length > 0) addId(lastUserItemId());
    addId(navKeepMessageId());
    addId(options.unreadDividerMessageId());
    addId(options.pinnedJumpId());
    for (let i = 0; i < items.length; i += 1) {
      const entry = items[i]!;
      if (entry.streaming || entry.run?.status === 'waiting_approval' || entry.run?.status === 'waiting_input') {
        kept.add(i);
      }
    }
    return [...kept];
  });

  const groupVirtualizer = createChatVirtualizer<HTMLElement, HTMLDivElement>({
    count: () => unifiedTranscript().length,
    getScrollElement: () => options.getScrollElement() ?? null,
    sessionKey: () => {
      const sid = options.selectedSessionId();
      return sid ? `${options.groupChatId()}:${sid}` : `${options.groupChatId()}:`;
    },
    initialTargetIndex: () => {
      const unreadId = options.unreadDividerMessageId();
      return unreadId ? unifiedIndexById().get(unreadId) : undefined;
    },
    estimateSize: (index) => {
      const entry = unifiedTranscript()[index];
      if (!entry) return 120;
      const msg = entry.message;
      const role = msg.sender.kind === 'user' ? 'user' : msg.sender.kind === 'system' ? 'system' : 'assistant';
      return estimateChatMessageHeight({
        role,
        textLength: msg.text.length,
        attachmentCount: msg.attachments?.length ?? 0,
        uiBlockCount: msg.uiBlocks?.length ?? entry.run?.uiBlocks?.length ?? 0,
        hasSteps: hasVisibleRunActivity({
          reasoning: entry.run?.reasoning,
          steps: entry.run?.steps,
          stepNotes: entry.run?.stepNotes,
        }),
      });
    },
    getItemKey: (index) => unifiedTranscript()[index]?.id ?? `group-row:${index}`,
    scrollMargin: virtualScrollMargin,
    keptIndexes: groupKeptIndexes,
    stickToLatest: () => options.pinnedAtBottom(),
    adjustScrollTop: (computeNextTop) => options.scrollController.adjustScrollTopProgrammatically(computeNextTop),
  });

  options.scrollController.setVirtualOffsetResolver((msgId) => {
    const idx = unifiedIndexById().get(msgId) ?? -1;
    return idx >= 0 ? groupVirtualizer.itemStart(idx) : undefined;
  });

  function syncGroupScrollMargin() {
    setVirtualScrollMargin(calculateChatScrollMargin(options.getScrollElement(), options.getVirtualRootElement()));
  }

  const navTurns = createMemo(() =>
    deriveTurnNavEntries(
      options.transcript().map((msg) => ({
        id: msg.id,
        role: msg.sender.kind === 'user' ? 'user' : msg.sender.kind === 'system' ? 'system' : 'assistant',
        text: msg.text,
        createdAt: msg.createdAt,
        senderLabel: msg.sender.kind === 'user' ? msg.sender.displayName || undefined : undefined,
        attachmentNames: msg.attachments?.map((att) => att.name),
        attachmentCount: msg.attachments?.length ?? 0,
      })),
    ),
  );

  const navGuide = createConversationNavGuide({
    sessionKey:
      options.navSessionKey ??
      (() => {
        const gid = options.groupChatId();
        const sid = options.selectedSessionId();
        return sid ? `${gid}:${sid}` : gid;
      }),
    turns: navTurns,
    scrollController: options.scrollController,
    adapter: createVirtualConversationNavAdapter({
      resolveIndex: (msgId, fallback) => unifiedIndexById().get(msgId) ?? fallback,
      getItemStart: (index) => groupVirtualizer.itemStart(index) ?? null,
      scrollToIndex: (index, opts) => groupVirtualizer.scrollToIndex(index, opts),
      onKeepMessageChange: setNavKeepMessageId,
    }),
    refreshKey: () => {
      const items = options.transcript();
      const tail = items.at(-1);
      return `${items.length}:${activeRuns().length}:${tail?.id ?? ''}`;
    },
  });

  return {
    sessionRuns,
    runsById,
    activeRuns,
    activeRoundId,
    activeRound,
    liveStreamingRuns,
    groupStreamHold,
    dismissedFailedRunIds,
    setDismissedFailedRunIds,
    retryingRunId,
    setRetryingRunId,
    canRetryFailedRun,
    failedMemberRuns,
    unifiedTranscript,
    lastBotItemId,
    unifiedIndexById,
    unifiedById,
    lastUserItemId,
    groupVirtualizer,
    syncGroupScrollMargin,
    navTurns,
    navGuide,
  };
}
