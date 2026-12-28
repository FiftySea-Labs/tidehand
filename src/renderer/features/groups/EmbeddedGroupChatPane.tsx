import { deriveTurnNavEntries, hasVisibleRunActivity } from '@tidehand/composer-kit';
import { createCardActionDisplayOptions } from '@tidehand/i18n';
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js';
import type { AttachmentMeta, Run } from '../../../shared/host';
import {
  activeRunStatuses,
  createHostAction,
  createHostQuery,
  HostFailure,
  invoke,
  refreshHostViews,
  requestId,
} from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import {
  resolveSessionLatestReadActivityAt,
  resolveSessionUnreadFlag,
  useForegroundAutoMarkRead,
} from '../../app/unread-suppression';
import { usePreferences } from '../../i18n/preferences';
import { useDocumentVisibleFocused } from '../../shared/useDocumentFocus';
import {
  collectA2uiBlocksFromMessages,
  resolveUserMessagePlainDisplayText,
  type A2uiUserAction,
  type MessageCardActionMeta,
} from '../../shared/execution/a2ui';
import { AttachmentPreviewModal } from '../../shared/execution/AttachmentPreviewModal';
import { createChatScrollController } from '../../shared/execution/chat-scroll';
import {
  alignVirtualizedMessageToTop,
  jumpToVirtualizedMessage,
  registerActiveChatJumpHandler,
} from '../../shared/execution/chat-virtual-jump';
import { ChatUnreadDivider } from '../../shared/execution/ChatUnreadDivider';
import { createDesktopSessionUnreadAnchor } from '../../shared/execution/useDesktopUnreadAnchor';
import { createVirtualConversationNavAdapter } from '../../shared/execution/conversation-nav-adapter';
import {
  ConversationSharePreviewModal,
  createDesktopConversationShare,
  DesktopShareSelectionBar,
} from '../../shared/execution/ConversationShareOverlay';
import type { DesktopShareableMessage } from '../../shared/execution/conversationShareExport';
import {
  calculateChatScrollMargin,
  createChatVirtualizer,
  estimateChatMessageHeight,
} from '../../shared/execution/createChatVirtualizer';
import { createConversationNavGuide } from '../../shared/execution/createConversationNavGuide';
import { InlineAttentionCard } from '../../shared/execution/InlineAttentionCard';
import { ConversationNavOverlay } from '../../shared/execution/TurnNavRail';
import { Empty } from '../../ui/components';
import { ErrorNotice, Loading } from '../../ui/live';
import { toast } from '../../ui/toast';
import type { EmbeddedChatSlots } from '../bots/EmbeddedBotChatPane';
import type { Bot } from '../bots/live-types';
import { createRemoteGroupRunOverlay, mergeRemoteRunOverlay } from '../bots/page/createRemoteRunOverlay';
import { persistGroupFailedTurnDismiss } from '../bots/page/dismissFailedBotTurn';
import {
  createDesktopGroupRunStreamHold,
  projectGroupTranscriptWithStreams,
  selectDesktopGroupFailedRuns,
} from '../bots/page/transcript-stream-projection';
import { createGroupOptimisticSend } from './createGroupOptimisticSend';
import { dispatchGroupA2uiAction } from './group-chat-actions';
import { GroupAvatar } from './GroupAvatar';
import { GroupComposer } from './GroupComposer';
import { GroupSequentialTrail } from './GroupSequentialTrail';
import { GroupTranscriptRow } from './GroupTranscriptRow';
import { ChatLocalFilePreviewHost, createChatLocalFilePreview } from '../bots/files/ChatLocalFilePreviewHost';
import type { GroupChat, GroupMessage, GroupMessagePage, GroupRound, GroupSession } from './live-types';
import '../../shared/execution/execution.css';
import '../bots/bots.css';
import './groups.css';

export interface EmbeddedGroupChatPaneProps extends EmbeddedChatSlots {
  groupChat: GroupChat;
  sessionId?: string;
  allBots: readonly Bot[];
  onSelectSession?: (sessionId: string) => void;
  onNotice?: (text: string) => void;
  onRegisterDraftSetter?: (setter: (value: string) => void) => void;
  onRegisterEmptyStateCheck?: (checker: () => boolean) => void;
  onDraftCleared?: () => void;
}

/**
 * Chrome-free embedded Multi-BOT Group Chat engine reusing the exact main-chat pipeline:
 * `createRemoteGroupRunOverlay`, `createGroupOptimisticSend`, `GroupTranscriptRow`,
 * `InlineAttentionCard`, and `GroupComposer`.
 */
export function EmbeddedGroupChatPane(props: EmbeddedGroupChatPaneProps) {
  const { language, t, format } = usePreferences();
  const remote = useRemoteContext();
  const sessions = createHostQuery<GroupSession[]>(
    'groupChats.sessions.list',
    () => ({ groupChatId: props.groupChat.id, includeArchived: true }),
    true,
  );
  const activeGroupSessions = createMemo(() => (sessions.data() ?? []).filter((s) => !s.archived));
  const selectedSessionId = createMemo(() =>
    props.projectId ? props.sessionId : (props.sessionId ?? activeGroupSessions()[0]?.id ?? sessions.data()?.[0]?.id),
  );
  const selectedSession = createMemo(() => (sessions.data() ?? []).find((s) => s.id === selectedSessionId()));
  const windowFocused = useDocumentVisibleFocused();
  const readOnly = createMemo(() => Boolean(props.groupChat.archived || selectedSession()?.archived));

  const messages = createHostQuery<GroupMessagePage>(
    'groupChats.messages.page',
    () =>
      selectedSessionId()
        ? { groupChatId: props.groupChat.id, groupSessionId: selectedSessionId(), limit: 80 }
        : undefined,
    true,
  );
  const runs = createHostQuery<Run[]>(
    'runs.list',
    () =>
      selectedSessionId()
        ? { groupChatId: props.groupChat.id, groupSessionId: selectedSessionId(), limit: 40 }
        : undefined,
    true,
    { scopes: ['runs', 'runs:step', 'run_events', 'run_attempts', 'inbox_triage'] },
  );
  const { remoteLiveByRun } = createRemoteGroupRunOverlay({
    groupChatId: () => props.groupChat.id,
    runs: () => runs.data() ?? [],
    isRemote: () => remote.isRemote(),
    activeHostId: () => remote.activeHost()?.hostId,
  });

  const action = createHostAction();
  const [replyTo, setReplyTo] = createSignal<GroupMessage>();
  const [copiedId, setCopiedId] = createSignal<string>();
  const [shareMenuMsgId, setShareMenuMsgId] = createSignal<string>();
  const [expandedUserIds, setExpandedUserIds] = createSignal<Record<string, boolean>>({});
  const [foldedBotIds, setFoldedBotIds] = createSignal<Record<string, boolean>>({});
  const [previewAttachment, setPreviewAttachment] = createSignal<AttachmentMeta>();
  const localFilePreview = createChatLocalFilePreview({
    botId: () => memberBots()[0]?.id,
    sessionId: () => selectedSessionId(),
    fallbackBotIds: () => memberBots().map((b) => b.id),
    archived: () => readOnly(),
  });
  const handleOpenLocalPath = (rawPath: string, senderBotId?: string) =>
    props.onOpenLocalPath
      ? props.onOpenLocalPath(rawPath, senderBotId)
      : localFilePreview.openLocalPath(rawPath, senderBotId);
  const [pinnedAtBottom, setPinnedAtBottom] = createSignal(true);
  const [navKeepMessageId, setNavKeepMessageId] = createSignal<string | null>(null);
  const [pinnedJumpId, setPinnedJumpId] = createSignal<string | undefined>(undefined);
  const [virtualScrollMargin, setVirtualScrollMargin] = createSignal(0);

  let virtualRootEl: HTMLDivElement | undefined;
  let groupScrollEl: HTMLDivElement | undefined;
  let pinClearTimer: ReturnType<typeof setTimeout> | undefined;
  const scrollController = createChatScrollController({
    thresholdPx: 120,
    onPinnedChange: setPinnedAtBottom,
    anchorToMessage: (messageId) =>
      untrack(() =>
        alignVirtualizedMessageToTop({
          scroller: groupScrollEl,
          messageId,
          index: unifiedIndexById().get(messageId) ?? -1,
          isVirtualized: groupVirtualizer.isVirtualized(),
          pinMessageId: pinJumpTarget,
          scrollToIndex: (idx, scrollOpts) => groupVirtualizer.scrollToIndex(idx, scrollOpts),
          adjustScrollTop: (computeNextTop) => scrollController.adjustScrollTopProgrammatically(computeNextTop),
        }),
      ),
  });

  onCleanup(() => {
    if (pinClearTimer) clearTimeout(pinClearTimer);
    scrollController.dispose();
  });

  const emitNotice = (msg: string) => {
    if (props.onNotice) props.onNotice(msg);
    else toast.neutral(msg);
  };

  function pinJumpTarget(id: string | undefined) {
    if (pinClearTimer) {
      clearTimeout(pinClearTimer);
      pinClearTimer = undefined;
    }
    setPinnedJumpId(id);
    if (id) {
      pinClearTimer = setTimeout(() => {
        pinClearTimer = undefined;
        setPinnedJumpId((cur) => (cur === id ? undefined : cur));
      }, 2500);
    }
  }

  const botsById = createMemo(() => new Map(props.allBots.map((b) => [b.id, b])));
  const memberBots = createMemo(() =>
    props.groupChat.memberBotIds.map((id) => botsById().get(id)).filter((b): b is Bot => Boolean(b)),
  );
  const persistedTranscript = createMemo(() => messages.data()?.items ?? []);
  const optimisticSend = createGroupOptimisticSend({
    groupChatId: () => props.groupChat.id,
    sessionId: selectedSessionId,
    projectId: () => props.projectId,
    displayName: () => t('common.turnNav.you'),
    language,
    persistedTranscript,
    surfaceBlocks: () => sessionA2uiBlocks(),
    replyTo,
    setReplyTo,
    pinToBottom: () => {
      unreadAnchor.clearForActiveSession();
      scrollController.pinToBottom();
    },
    extraContextRefs: props.extraContextRefs,
    onSessionResolved: (_groupChatIdAtSend, resolvedSessionId, meta) => {
      props.onSessionResolved?.(resolvedSessionId, meta);
      if (resolvedSessionId !== props.sessionId) {
        props.onSelectSession?.(resolvedSessionId);
      }
    },
  });
  const transcript = optimisticSend.transcript;

  const unreadAnchor = createDesktopSessionUnreadAnchor({
    sessionKey: () => {
      const sid = selectedSessionId();
      return sid ? `${props.groupChat.id}:${sid}` : undefined;
    },
    session: selectedSession,
    latestReplyAt: () => selectedSession()?.lastBotMessageAt,
    sessionsLoading: () => sessions.loading(),
    candidates: () =>
      transcript().map((msg) => ({
        id: msg.id,
        createdAt: msg.createdAt,
        isUnreadCandidate: msg.sender.kind === 'bot',
      })),
  });

  useForegroundAutoMarkRead({
    kind: 'group',
    entityId: () => props.groupChat.id,
    sessionId: selectedSessionId,
    unread: () => resolveSessionUnreadFlag(selectedSession(), selectedSession()?.lastBotMessageAt),
    latestReplyAt: () => resolveSessionLatestReadActivityAt(selectedSession(), selectedSession()?.lastBotMessageAt),
    windowFocused,
  });

  createEffect(
    () => `${props.groupChat.id}:${selectedSessionId() ?? ''}`,
    (_, prev) => {
      if (prev !== undefined) {
        setReplyTo(undefined);
        optimisticSend.clearSendError();
      }
    },
  );

  const sessionRuns = createMemo(() => {
    const sid = selectedSessionId();
    if (!sid) return [] as Run[];
    const live = remoteLiveByRun();
    return (runs.data() ?? [])
      .filter(
        (r) =>
          r.request.trigger === 'group_message' &&
          r.request.target.groupChatId === props.groupChat.id &&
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
      transcript()
        .map((m) => m.runId)
        .filter(Boolean),
    );
    return activeRuns().filter((r) => !settledRunIds.has(r.id));
  });

  const groupStreamHold = createDesktopGroupRunStreamHold({
    sessionKey: () => (selectedSessionId() ? `${props.groupChat.id}:${selectedSessionId()}` : props.groupChat.id),
    liveRuns: () => liveStreamingRuns(),
    runsById: () => runsById(),
    transcript: () => transcript(),
  });

  const [dismissedFailedRunIds, setDismissedFailedRunIds] = createSignal<ReadonlySet<string>>(new Set());
  const [retryingRunId, setRetryingRunId] = createSignal<string | undefined>(undefined);

  const failedRunRetryableById = createMemo(() => {
    const map = new Map<string, boolean>();
    for (const entry of messages.data()?.failedRuns ?? []) {
      if (entry?.id && typeof entry.retryable === 'boolean') {
        map.set(entry.id, entry.retryable);
      }
    }
    return map;
  });

  const canRetryFailedRun = (runId: string): boolean => {
    if (readOnly()) return false;
    const map = failedRunRetryableById();
    if (map.has(runId)) return map.get(runId) === true;
    return messages.data()?.failedRuns === undefined;
  };

  const failedMemberRuns = createMemo(() =>
    selectDesktopGroupFailedRuns({
      sessionRuns: sessionRuns(),
      transcript: transcript(),
      dismissedRunIds: dismissedFailedRunIds(),
    }),
  );

  const unifiedTranscript = createMemo<ReturnType<typeof projectGroupTranscriptWithStreams>>((prev) =>
    projectGroupTranscriptWithStreams({
      transcript: transcript(),
      runsById: runsById(),
      liveRuns: liveStreamingRuns(),
      heldRuns: groupStreamHold.heldRuns(),
      failedRuns: failedMemberRuns(),
      groupChatId: props.groupChat.id,
      groupSessionId: selectedSessionId() ?? '',
      botsById: botsById(),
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
    addId(scrollController.getTurnAnchorId());
    if (activeRuns().length > 0) addId(lastUserItemId());
    addId(navKeepMessageId());
    addId(unreadAnchor.unreadDividerMessageId());
    addId(pinnedJumpId());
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
    getScrollElement: () => groupScrollEl ?? null,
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
    stickToLatest: () => pinnedAtBottom(),
    adjustScrollTop: (computeNextTop) => scrollController.adjustScrollTopProgrammatically(computeNextTop),
  });

  scrollController.setVirtualOffsetResolver((msgId) => {
    const idx = unifiedIndexById().get(msgId) ?? -1;
    return idx >= 0 ? groupVirtualizer.itemStart(idx) : undefined;
  });

  function syncGroupScrollMargin() {
    setVirtualScrollMargin(calculateChatScrollMargin(groupScrollEl, virtualRootEl));
  }

  const navTurns = createMemo(() =>
    deriveTurnNavEntries(
      transcript().map((msg) => ({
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
    sessionKey: () => (selectedSessionId() ? `${props.groupChat.id}:${selectedSessionId()}` : props.groupChat.id),
    turns: navTurns,
    scrollController,
    adapter: createVirtualConversationNavAdapter({
      resolveIndex: (msgId, fallback) => unifiedIndexById().get(msgId) ?? fallback,
      getItemStart: (index) => groupVirtualizer.itemStart(index) ?? null,
      scrollToIndex: (index, opts) => groupVirtualizer.scrollToIndex(index, opts),
      onKeepMessageChange: setNavKeepMessageId,
    }),
    refreshKey: () => {
      const items = transcript();
      const tail = items.at(-1);
      return `${items.length}:${activeRuns().length}:${tail?.id ?? ''}`;
    },
  });

  createEffect(
    () => ({ enabled: props.registerGlobalJump === true, sid: selectedSessionId() }),
    ({ enabled, sid }) => {
      if (!enabled || !sid) return;
      return registerActiveChatJumpHandler((messageId, opts) =>
        jumpToVirtualizedMessage({
          scroller: groupScrollEl,
          messageId,
          index: unifiedIndexById().get(messageId) ?? -1,
          isVirtualized: groupVirtualizer.isVirtualized(),
          pinMessageId: pinJumpTarget,
          scrollToIndex: (index, scrollOpts) => groupVirtualizer.scrollToIndex(index, scrollOpts),
          unpinForNavigation: () => scrollController.unpinForNavigation(),
          highlight: opts?.highlight,
          behavior: opts?.behavior,
        }),
      );
    },
  );

  createEffect(
    () => {
      const items = unifiedTranscript();
      const last = items.at(-1);
      const liveCount = liveStreamingRuns().length;
      const streamingKey = liveStreamingRuns()
        .map((r) => `${r.id}:${r.text.length}:${r.reasoning?.length ?? 0}:${r.steps?.length ?? 0}`)
        .join('|');
      const sid = selectedSessionId();
      return {
        sessionKey: sid ? `${props.groupChat.id}:${sid}` : undefined,
        count: items.length,
        initialAnchorMessageId: unreadAnchor.unreadDividerMessageId(),
        initialReady: unreadAnchor.initialReady(),
        streaming: liveCount > 0,
        tailKey: `${last?.id ?? ''}:${items.length}:${streamingKey}`,
      };
    },
    (snapshot) => {
      scrollController.update(snapshot);
    },
  );

  const sessionA2uiBlocks = createMemo(() =>
    collectA2uiBlocksFromMessages(
      unifiedTranscript().map((entry) => ({
        text: entry.message.text,
        uiBlocks: entry.message.uiBlocks ?? entry.run?.uiBlocks,
      })),
    ),
  );

  const cardDisplayOpts = createMemo(() => ({
    ...createCardActionDisplayOptions(language()),
    surfaceBlocks: sessionA2uiBlocks(),
  }));

  const shareableMessages = createMemo<DesktopShareableMessage[]>(() => {
    const userLabel = t('common.turnNav.you');
    const opts = cardDisplayOpts();
    const out: DesktopShareableMessage[] = [];
    for (const msg of transcript()) {
      if (msg.sender.kind !== 'user' && msg.sender.kind !== 'bot') continue;
      if (!msg.text.trim() && !msg.attachments?.length) continue;
      const isUser = msg.sender.kind === 'user';
      out.push({
        id: msg.id,
        role: isUser ? 'user' : 'assistant',
        senderName: isUser ? userLabel : msg.sender.displayName,
        text: isUser ? resolveUserMessagePlainDisplayText(msg, opts) : msg.text,
        createdAt: msg.createdAt,
        attachments: msg.attachments,
        attachmentOwner: !isUser && msg.sender.botId ? { kind: 'bot', id: msg.sender.botId } : undefined,
      });
    }
    return out;
  });

  const groupShare = createDesktopConversationShare({
    messages: shareableMessages,
    conversationTitle: () => selectedSession()?.title ?? props.groupChat.name,
    resetKey: () => `${props.groupChat.id}:${selectedSessionId() ?? ''}`,
    onNotice: emitNotice,
  });

  function isCurrentSessionEmptyForCreation(): boolean {
    const sid = selectedSessionId();
    const currentSess = selectedSession();
    if (currentSess?.archived) return false;
    if (activeRuns().length > 0) return false;
    if (!sid) return true;
    // Never falsely block while messages or session metadata are still loading.
    if (!currentSess || messages.data() === undefined) return false;
    return transcript().length === 0;
  }

  createEffect(
    () => props.onRegisterEmptyStateCheck,
    (register) => {
      register?.(isCurrentSessionEmptyForCreation);
    },
  );

  function createSession() {
    if (props.groupChat.archived) return;
    if (isCurrentSessionEmptyForCreation()) {
      toast.info(t('common.session.alreadyEmptyHint'), { id: 'empty-session-guard' });
      return;
    }
    void action.execute(
      () =>
        invoke<GroupSession>('groupChats.sessions.create', {
          groupChatId: props.groupChat.id,
          ...(props.projectId ? { projectId: props.projectId } : {}),
        }),
      (created) => {
        refreshHostViews();
        props.onSelectSession?.(created.id);
        props.onSessionResolved?.(created.id);
      },
    );
  }

  function cancelMemberRun(runId: string) {
    void action.execute(() => invoke('groupChats.cancelMemberRun', { runId }), refreshHostViews);
  }

  function cancelRound() {
    const rid = activeRoundId();
    if (!rid) return;
    void action.execute(() => invoke('groupChats.cancelRound', { roundId: rid }), refreshHostViews);
  }

  async function copyMessage(msg: GroupMessage) {
    const plain = msg.sender.kind === 'user' ? resolveUserMessagePlainDisplayText(msg, cardDisplayOpts()) : msg.text;
    try {
      await navigator.clipboard.writeText(plain);
      setCopiedId(msg.id);
      setTimeout(() => setCopiedId((cur) => (cur === msg.id ? undefined : cur)), 1500);
    } catch {
      // Clipboard unavailable.
    }
  }

  async function handleA2uiAction(
    messageId: string,
    runId: string | undefined,
    act: A2uiUserAction,
    summary: string,
    blockId: string,
    cardAction?: MessageCardActionMeta,
    displayText?: string,
  ) {
    if (readOnly()) throw new HostFailure('GROUP_ARCHIVED');
    const resolved = await dispatchGroupA2uiAction({
      invoke,
      requestId: requestId(),
      groupChatId: props.groupChat.id,
      groupSessionId: selectedSessionId(),
      projectId: props.projectId,
      messageId,
      runId,
      act,
      summary,
      blockId,
      cardAction,
      displayText,
      locale: language(),
    });
    refreshHostViews();
    unreadAnchor.clearForActiveSession();
    scrollController.pinToBottom();
    if (resolved.groupSessionId) {
      props.onSessionResolved?.(resolved.groupSessionId);
      if (resolved.groupSessionId !== props.sessionId) props.onSelectSession?.(resolved.groupSessionId);
    }
  }

  const renderRow = (item: () => ReturnType<typeof unifiedTranscript>[number]) => (
    <>
      <Show when={unreadAnchor.unreadDividerMessageId() === item().id}>
        <ChatUnreadDivider messageId={item().id} />
      </Show>
      <GroupTranscriptRow
        entry={item()}
        groupChatId={props.groupChat.id}
        sessionId={selectedSessionId()}
        botsById={botsById()}
        lastBotItemId={lastBotItemId()}
        readOnly={readOnly()}
        sessionA2uiBlocks={sessionA2uiBlocks()}
        copiedId={copiedId()}
        shareMenuMsgId={shareMenuMsgId()}
        expandedUserIds={expandedUserIds()}
        foldedBotIds={foldedBotIds()}
        share={groupShare}
        isSettledOptimisticMessage={optimisticSend.isSettledOptimisticMessage}
        onToggleExpandUser={(id) => setExpandedUserIds((prev) => ({ ...prev, [id]: !prev[id] }))}
        onToggleFoldBot={(id, folded) => setFoldedBotIds((prev) => ({ ...prev, [id]: folded }))}
        onCopyMessage={(msg) => void copyMessage(msg)}
        onReply={setReplyTo}
        onRetryMemberRun={(runId) => {
          setRetryingRunId(runId);
          void action
            .execute(() => invoke('groupChats.retry', { runId, requestId: requestId() }), refreshHostViews)
            .finally(() => setRetryingRunId((cur) => (cur === runId ? undefined : cur)));
        }}
        canRetryFailedRun={canRetryFailedRun}
        onDismissFailedRun={(failedRun) => {
          setDismissedFailedRunIds((prev) => new Set([...prev, failedRun.id]));
          const botId = failedRun.request.executor.kind === 'bot' ? failedRun.request.executor.id : undefined;
          persistGroupFailedTurnDismiss(selectedSessionId(), botId, failedRun.id);
        }}
        retryingRunId={retryingRunId()}
        onPreviewAttachment={setPreviewAttachment}
        onShareMenuOpenChange={(msgId, open) =>
          setShareMenuMsgId((prev) => (open ? msgId : prev === msgId ? undefined : prev))
        }
        onOpenLocalPath={handleOpenLocalPath}
        onOpenPdfCitation={props.onOpenPdfCitation}
        onA2uiAction={handleA2uiAction}
      />
    </>
  );

  return (
    <div class={['embedded-chat-pane', { 'is-compact': Boolean(props.compactMode) }]}>
      <div class="entity-scroll-stage" ref={(el) => navGuide.bindStage(el)}>
        <div
          ref={(el) => {
            groupScrollEl = el;
            scrollController.attach(el);
            navGuide.bindScroller(el);
            queueMicrotask(syncGroupScrollMargin);
          }}
          class="entity-scroll embedded-chat-scroll"
        >
          <Show when={props.rolloverNoticeSlot}>
            <div class="embedded-rollover-slot">{props.rolloverNoticeSlot}</div>
          </Show>

          <div class={['transcript', { 'is-virtualized': groupVirtualizer.isVirtualized() }]}>
            <Loading active={messages.loading() && transcript().length === 0} />
            <ErrorNotice
              error={optimisticSend.sendError() ?? action.error() ?? messages.error()}
              onRetry={messages.refresh}
            />

            <Show
              when={unifiedTranscript().length > 0}
              fallback={
                <Show when={!messages.loading()}>
                  <div class="chat-empty-state">
                    <GroupAvatar members={memberBots()} size="large" />
                    <Empty
                      icon="chat"
                      label={t('desktop.groups.startCollaboratingWith', {
                        members: format().list(memberBots().map((b) => b.name)),
                      })}
                    />
                  </div>
                </Show>
              }
            >
              <Show
                when={groupVirtualizer.isVirtualized()}
                fallback={
                  <For each={unifiedTranscript()} keyed={(item) => item.id}>
                    {(item) => renderRow(item)}
                  </For>
                }
              >
                <div
                  ref={(el) => {
                    virtualRootEl = el;
                    queueMicrotask(syncGroupScrollMargin);
                  }}
                  class="transcript-virtual-list"
                  style={{ height: `${groupVirtualizer.getTotalSize()}px` }}
                >
                  <For each={groupVirtualizer.getVirtualItems()} keyed={(vItem) => vItem.key}>
                    {(vItem) => {
                      const resolved = () =>
                        unifiedById().get(String(vItem().key)) ?? unifiedTranscript()[vItem().index];
                      return (
                        <Show when={resolved()}>
                          {(item) => (
                            <div
                              class="transcript-virtual-row"
                              data-index={vItem().index}
                              ref={(el) => groupVirtualizer.measureElement(el)}
                              style={{
                                transform: `translateY(${Math.max(0, vItem().start - groupVirtualizer.scrollMargin())}px)`,
                              }}
                            >
                              {renderRow(item)}
                            </div>
                          )}
                        </Show>
                      );
                    }}
                  </For>
                </div>
              </Show>

              <GroupSequentialTrail
                round={activeRound.data()}
                activeRuns={activeRuns()}
                botsById={botsById()}
                readOnly={readOnly()}
                onStop={cancelRound}
              />

              <InlineAttentionCard
                runs={sessionRuns()}
                sessionRuns={sessionRuns()}
                executorKind="bot"
                lineageScope={{ groupChatId: props.groupChat.id, groupSessionId: selectedSessionId() }}
              />
            </Show>
          </div>
        </div>
        <ConversationNavOverlay guide={navGuide} />
      </div>

      <Show when={!groupShare.selectMode()} fallback={<DesktopShareSelectionBar controller={groupShare} />}>
        <GroupComposer
          groupChat={props.groupChat}
          sessionId={selectedSessionId()}
          projectId={props.projectId}
          members={memberBots()}
          activeRuns={activeRuns()}
          replyTo={replyTo()}
          surfaceBlocks={sessionA2uiBlocks()}
          readOnly={readOnly()}
          sending={action.pending()}
          compactMode={props.compactMode}
          toastAnchorId={props.toastAnchorId}
          composerCollarSlot={props.composerCollarSlot}
          quickActionsSlot={props.quickActionsSlot}
          onRegisterDraftSetter={props.onRegisterDraftSetter}
          onDraftCleared={props.onDraftCleared}
          onClearReply={() => setReplyTo(undefined)}
          onSend={optimisticSend.sendMessage}
          onNewConversation={createSession}
          onNotice={emitNotice}
          onCancelMemberRun={cancelMemberRun}
          onCancelRound={cancelRound}
        />
      </Show>

      <Show when={previewAttachment()}>
        {(att) => (
          <AttachmentPreviewModal
            owner={att().owner ?? (att().botId ? { kind: 'bot', id: att().botId } : undefined)}
            attachment={att()}
            onClose={() => setPreviewAttachment(undefined)}
          />
        )}
      </Show>
      <ConversationSharePreviewModal controller={groupShare} />
      <ChatLocalFilePreviewHost controller={localFilePreview} />
    </div>
  );
}
