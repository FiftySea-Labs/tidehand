import { deriveTurnNavEntries, hasVisibleRunActivity } from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js';
import type { AttachmentMeta, Run } from '../../../shared/host';
import { EntityActionMenu } from '../../app/EntityActionMenu';
import {
  activeRunStatuses,
  createHostAction,
  createHostQuery,
  HostFailure,
  invoke,
  refreshHostViews,
  requestId,
} from '../../app/host';
import { go } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { canCreateGroupSessionForHost } from '../../app/remote-privilege-gates';
import { matchesAppShortcut } from '../../app/shortcuts';
import {
  resolveSessionLatestReadActivityAt,
  resolveSessionUnreadFlag,
  useForegroundAutoMarkRead,
} from '../../app/unread-suppression';
import { WorkspaceLayout, type WorkspacePanel } from '../../app/workspace/WorkspaceLayout';
import { usePreferences } from '../../i18n/preferences';
import { Empty } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';
import { ErrorNotice, Loading } from '../../ui/live';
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
  calculateChatScrollMargin,
  createChatVirtualizer,
  estimateChatMessageHeight,
} from '../../shared/execution/createChatVirtualizer';
import { useDocumentVisibleFocused } from '../../shared/useDocumentFocus';
import { createConversationNavGuide } from '../../shared/execution/createConversationNavGuide';
import {
  ConversationSharePreviewModal,
  createDesktopConversationShare,
  DesktopShareSelectionBar,
} from '../../shared/execution/ConversationShareOverlay';
import type { DesktopShareableMessage } from '../../shared/execution/conversationShareExport';
import { ConversationNavOverlay } from '../../shared/execution/TurnNavRail';
import { consumeJumpMessage } from '../library/library-helpers';
import { createCardActionDisplayOptions } from '@tidehand/i18n';
import {
  collectA2uiBlocksFromMessages,
  resolveUserMessagePlainDisplayText,
  type A2uiUserAction,
  type MessageCardActionMeta,
} from '../../shared/execution/a2ui';
import { dispatchGroupA2uiAction } from './group-chat-actions';
import { AttachmentPreviewModal } from '../../shared/execution/AttachmentPreviewModal';
import { InlineAttentionCard } from '../../shared/execution/InlineAttentionCard';
import type { Bot } from '../bots/live-types';
import { createRemoteGroupRunOverlay, mergeRemoteRunOverlay } from '../bots/page/createRemoteRunOverlay';
import { persistGroupFailedTurnDismiss } from '../bots/page/dismissFailedBotTurn';
import { createGroupOptimisticSend } from './createGroupOptimisticSend';
import {
  createDesktopGroupRunStreamHold,
  projectGroupTranscriptWithStreams,
  selectDesktopGroupFailedRuns,
} from '../bots/page/transcript-stream-projection';
import { GroupAvatar } from './GroupAvatar';
import { GroupComposer } from './GroupComposer';
import { GroupInspector } from './GroupInspector';
import { GroupSequentialTrail } from './GroupSequentialTrail';
import { GroupSessionPopover } from './GroupSessionPopover';
import { GroupTranscriptRow } from './GroupTranscriptRow';
import { ChatLocalFilePreviewHost, createChatLocalFilePreview } from '../bots/files/ChatLocalFilePreviewHost';
import {
  renderMentionDisplayText,
  type BotGroup,
  type GroupChat,
  type GroupMessage,
  type GroupMessagePage,
  type GroupRound,
  type GroupSession,
} from './live-types';
import type { ProjectListItem } from '../projects/live-types';
import '../../shared/execution/execution.css';
import '../bots/bots.css';
import './groups.css';

export function GroupChatPage(props: {
  groupChat: GroupChat;
  sessionId?: string;
  allBots: readonly Bot[];
  botGroups: readonly BotGroup[];
  projects?: readonly ProjectListItem[];
  canManage: boolean;
  panel: WorkspacePanel;
}) {
  const { language, t, format } = usePreferences();
  const remote = useRemoteContext();
  const projectNamesById = createMemo(() => new Map((props.projects ?? []).map((p) => [p.id, p.name])));
  const sessions = createHostQuery<GroupSession[]>(
    'groupChats.sessions.list',
    () => ({ groupChatId: props.groupChat.id, includeArchived: true }),
    true,
  );
  const activeGroupSessions = createMemo(() => (sessions.data() ?? []).filter((s) => !s.archived));
  const selectedSessionId = () => props.sessionId ?? activeGroupSessions()[0]?.id ?? sessions.data()?.[0]?.id;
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
        ? { groupChatId: props.groupChat.id, groupSessionId: selectedSessionId(), limit: 40, projection: 'chat' }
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

  const [inspectorMenuAnchor, setInspectorMenuAnchor] = createSignal<{ x: number; y: number }>();
  const [replyTo, setReplyTo] = createSignal<GroupMessage>();
  const [copiedId, setCopiedId] = createSignal<string>();
  const [expandedUserIds, setExpandedUserIds] = createSignal<Record<string, boolean>>({});
  const [foldedBotIds, setFoldedBotIds] = createSignal<Record<string, boolean>>({});
  const [previewAttachment, setPreviewAttachment] = createSignal<AttachmentMeta>();
  const localFilePreview = createChatLocalFilePreview({
    botId: () => memberBots()[0]?.id,
    sessionId: () => selectedSessionId(),
    fallbackBotIds: () => memberBots().map((b) => b.id),
    archived: () => readOnly(),
  });
  const [pinnedAtBottom, setPinnedAtBottom] = createSignal(true);
  const [navKeepMessageId, setNavKeepMessageId] = createSignal<string | null>(null);
  const [pinnedJumpId, setPinnedJumpId] = createSignal<string | undefined>(undefined);
  const [virtualScrollMargin, setVirtualScrollMargin] = createSignal(0);
  let virtualRootEl: HTMLDivElement | undefined;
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
    onSessionResolved: (groupChatIdAtSend, resolvedSessionId) => {
      if (resolvedSessionId !== props.sessionId) {
        go(`groups/${groupChatIdAtSend}/${resolvedSessionId}`);
      }
    },
  });
  const transcript = optimisticSend.transcript;
  const activeGroupSession = createMemo(() => (sessions.data() ?? []).find((s) => s.id === selectedSessionId()));
  const unreadAnchor = createDesktopSessionUnreadAnchor({
    sessionKey: () => {
      const sid = selectedSessionId();
      return sid ? `${props.groupChat.id}:${sid}` : undefined;
    },
    session: activeGroupSession,
    latestReplyAt: () => activeGroupSession()?.lastBotMessageAt,
    sessionsLoading: () => sessions.loading(),
    candidates: () =>
      transcript().map((msg) => ({
        id: msg.id,
        createdAt: msg.createdAt,
        isUnreadCandidate: msg.sender.kind === 'bot',
      })),
  });
  createEffect(
    () => `${props.groupChat.id}:${selectedSessionId() ?? ''}`,
    (_, prev) => {
      if (prev !== undefined) optimisticSend.clearSendError();
    },
  );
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
    sessionKey: () => (selectedSessionId() ? `${props.groupChat.id}:${selectedSessionId()}` : undefined),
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
    // When host `groupChats.messages.page` does not supply `failedRuns` (older hosts), fall back to writable state.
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
    for (let i = 0; i < items.length; i += 1) {
      map.set(items[i]!.id, i);
    }
    return map;
  });

  const unifiedById = createMemo(() => {
    const map = new Map<string, ReturnType<typeof unifiedTranscript>[number]>();
    const items = unifiedTranscript();
    for (let i = 0; i < items.length; i += 1) {
      map.set(items[i]!.id, items[i]!);
    }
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
    if (activeRuns().length > 0) {
      addId(lastUserItemId());
    }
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

  let groupScrollEl: HTMLDivElement | undefined;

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

  function bindScrollRef(el: HTMLDivElement) {
    groupScrollEl = el;
    scrollController.attach(el);
    navGuide.bindScroller(el);
    groupVirtualizer.notifyScrollElementChanged();
    queueMicrotask(syncGroupScrollMargin);
  }

  const unregisterGroupJump = registerActiveChatJumpHandler((messageId, options) =>
    jumpToVirtualizedMessage({
      scroller: groupScrollEl,
      messageId,
      index: unifiedIndexById().get(messageId) ?? -1,
      isVirtualized: groupVirtualizer.isVirtualized(),
      pinMessageId: pinJumpTarget,
      scrollToIndex: (idx, scrollOpts) => groupVirtualizer.scrollToIndex(idx, scrollOpts),
      unpinForNavigation: () => scrollController.unpinForNavigation(),
      highlight: options?.highlight,
      behavior: options?.behavior,
    }),
  );
  onCleanup(unregisterGroupJump);

  createEffect(
    () => {
      const sid = selectedSessionId();
      const items = transcript();
      const last = items.at(-1);
      const streaming = liveStreamingRuns();
      const streamSig = streaming
        .map(
          (r) =>
            `${r.id}:${r.text.length}:${r.reasoning?.length ?? 0}:${r.steps?.length ?? 0}:${r.stepNotes?.length ?? 0}`,
        )
        .join('|');
      return {
        sessionKey: sid ? `${props.groupChat.id}:${sid}` : undefined,
        count: items.length + streaming.length,
        initialAnchorMessageId: unreadAnchor.unreadDividerMessageId(),
        initialReady: unreadAnchor.initialReady(),
        streaming: streaming.length > 0,
        tailKey: `${last?.id ?? ''}:${items.length}:${streamSig}`,
      };
    },
    (snapshot) => scrollController.update(snapshot),
  );

  // Honor message jump after scrollController.update so cross-session cached jumps unpin cleanly.
  createEffect(
    () => transcript().length,
    (count) => {
      if (count === 0 || !groupScrollEl) return;
      const targetMsgId = consumeJumpMessage();
      if (!targetMsgId) return;
      jumpToVirtualizedMessage({
        scroller: groupScrollEl,
        messageId: targetMsgId,
        index: unifiedIndexById().get(targetMsgId) ?? -1,
        isVirtualized: groupVirtualizer.isVirtualized(),
        pinMessageId: pinJumpTarget,
        scrollToIndex: (idx, scrollOpts) => groupVirtualizer.scrollToIndex(idx, scrollOpts),
        unpinForNavigation: () => scrollController.unpinForNavigation(),
        highlight: true,
      });
    },
  );

  const windowFocused = useDocumentVisibleFocused();
  useForegroundAutoMarkRead({
    kind: 'group',
    entityId: () => props.groupChat.id,
    sessionId: selectedSessionId,
    unread: () => resolveSessionUnreadFlag(activeGroupSession(), activeGroupSession()?.lastBotMessageAt),
    latestReplyAt: () =>
      resolveSessionLatestReadActivityAt(activeGroupSession(), activeGroupSession()?.lastBotMessageAt),
    windowFocused,
  });

  const sendMessage = optimisticSend.sendMessage;

  async function handleA2uiAction(
    messageId: string,
    runId: string | undefined,
    act: A2uiUserAction,
    summary: string,
    blockId: string,
    cardAction?: MessageCardActionMeta,
    displayText?: string,
  ) {
    if (readOnly()) {
      const currentSess = sessions.data()?.find((s) => s.id === selectedSessionId());
      throw new HostFailure(
        props.groupChat.archived || currentSess?.archived ? 'CONVERSATION_ARCHIVED' : 'ACL_FORBIDDEN',
      );
    }
    const groupSessionId = selectedSessionId();
    const res = await dispatchGroupA2uiAction({
      groupChatId: props.groupChat.id,
      groupSessionId,
      messageId,
      runId,
      act,
      summary,
      blockId,
      cardAction,
      displayText,
      locale: language(),
      requestId: requestId(),
      invoke,
    });
    unreadAnchor.clearForActiveSession();
    scrollController.pinToBottom();
    if (res.groupSessionId && res.groupSessionId !== props.sessionId) {
      go(`groups/${props.groupChat.id}/${res.groupSessionId}`);
    }
    refreshHostViews();
  }

  function createSession() {
    if (!canCreateSession()) return;
    const currentId = selectedSessionId();
    const currentSess = (sessions.data() ?? []).find((s) => s.id === currentId);
    const isEmpty =
      !currentSess?.archived &&
      activeRuns().length === 0 &&
      (!currentId || (Boolean(currentSess) && messages.data() !== undefined && transcript().length === 0));
    if (isEmpty) {
      toast.info(t('common.session.alreadyEmptyHint'), { id: 'empty-session-guard' });
      return;
    }
    const hadActive = Boolean(currentId && activeRuns().length > 0);
    void action.execute(
      () => invoke<GroupSession>('groupChats.sessions.create', { groupChatId: props.groupChat.id }),
      (sess) => {
        go(`groups/${props.groupChat.id}/${sess.id}`);
        refreshHostViews();
        if (hadActive && currentId) {
          toast.show(t('common.session.startedNewConversation'), {
            tone: 'neutral',
            action: {
              label: t('common.session.returnToPrevious'),
              accent: true,
              onClick: () => go(`groups/${props.groupChat.id}/${currentId}`),
            },
          });
        }
      },
    );
  }

  function cancelRound() {
    const rid = activeRoundId();
    if (rid) {
      void action.execute(
        () => invoke('groupChats.cancelRound', { roundId: rid }),
        () => refreshHostViews(),
      );
      return;
    }
    for (const r of activeRuns()) {
      void invoke('groupChats.cancelMemberRun', { runId: r.id }).catch(() => {});
    }
    refreshHostViews();
  }

  function cancelMemberRun(runId: string) {
    void action.execute(
      () => invoke('groupChats.cancelMemberRun', { runId }),
      () => refreshHostViews(),
    );
  }

  function retryMemberRun(runId: string) {
    setRetryingRunId(runId);
    void action
      .execute(
        () => invoke('groupChats.retry', { runId, requestId: requestId() }),
        () => refreshHostViews(),
      )
      .finally(() => {
        setRetryingRunId((cur) => (cur === runId ? undefined : cur));
      });
  }

  function dismissFailedMemberRun(failedRun: Run) {
    setDismissedFailedRunIds((prev) => new Set([...prev, failedRun.id]));
    const botId = failedRun.request.executor.kind === 'bot' ? failedRun.request.executor.id : undefined;
    persistGroupFailedTurnDismiss(selectedSessionId(), botId, failedRun.id);
  }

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

  async function copyMessage(msg: GroupMessage) {
    try {
      const text = msg.sender.kind === 'user' ? resolveUserMessagePlainDisplayText(msg, cardDisplayOpts()) : msg.text;
      await navigator.clipboard.writeText(renderMentionDisplayText(text));
      setCopiedId(msg.id);
      setTimeout(() => setCopiedId((cur) => (cur === msg.id ? undefined : cur)), 1500);
    } catch {
      // Ignore clipboard failures without focus.
    }
  }

  const readOnly = () => props.groupChat.archived || props.groupChat.remoteGrantMode === 'read_only';
  const canCreateSession = createMemo(
    () => !readOnly() && canCreateGroupSessionForHost(remote.activeHost(), props.groupChat),
  );
  const onGroupShortcutKeyDown = (event: KeyboardEvent) => {
    if (document.body.dataset.shortcutRecording === 'true') return;
    if (matchesAppShortcut(event, 'newConversation') && !document.querySelector('dialog[open]') && canCreateSession()) {
      event.preventDefault();
      createSession();
    }
  };
  document.addEventListener('keydown', onGroupShortcutKeyDown);
  onCleanup(() => document.removeEventListener('keydown', onGroupShortcutKeyDown));
  const [shareMenuMsgId, setShareMenuMsgId] = createSignal<string | undefined>(undefined);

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
    conversationTitle: () =>
      (sessions.data() ?? []).find((s) => s.id === selectedSessionId())?.title ?? props.groupChat.name,
    resetKey: () => `${props.groupChat.id}:${selectedSessionId() ?? ''}`,
    onNotice: (text) => toast.neutral(text),
  });

  const renderGroupMessageRow = (item: () => ReturnType<typeof unifiedTranscript>[number]) => (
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
        onRetryMemberRun={retryMemberRun}
        canRetryFailedRun={canRetryFailedRun}
        onDismissFailedRun={dismissFailedMemberRun}
        retryingRunId={retryingRunId()}
        onPreviewAttachment={setPreviewAttachment}
        onOpenLocalPath={(rawPath, senderBotId) => localFilePreview.openLocalPath(rawPath, senderBotId)}
        onShareMenuOpenChange={(msgId, open) =>
          setShareMenuMsgId((prev) => (open ? msgId : prev === msgId ? undefined : prev))
        }
        onA2uiAction={handleA2uiAction}
      />
    </>
  );

  return (
    <WorkspaceLayout
      name={`${props.groupChat.name} · ${memberBots().length}`}
      inspectorLabel={t('desktop.nav.groupDetails')}
      inspectorTitle={props.groupChat.name}
      inspectorSubtitle={t('desktop.nav.botsInGroup', { count: memberBots().length })}
      mark={<GroupAvatar members={memberBots()} size="small" />}
      headerCenter={
        <GroupSessionPopover
          triggerVariant="titlePill"
          titleLabel={`${props.groupChat.name} · ${memberBots().length}`}
          sessionTitle={(sessions.data() ?? []).find((s) => s.id === selectedSessionId())?.title}
          sessionTitleSource={(sessions.data() ?? []).find((s) => s.id === selectedSessionId())?.titleSource}
          titleNaming={(sessions.data() ?? []).find((s) => s.id === selectedSessionId())?.titleNaming}
          mark={<GroupAvatar members={memberBots()} size="small" />}
          groupChat={props.groupChat}
          sessions={sessions.data() ?? []}
          projectNamesById={projectNamesById()}
          selected={selectedSessionId()}
          readOnly={!canCreateSession()}
          onSelect={(sid) => go(`groups/${props.groupChat.id}/${sid}`)}
          onCreate={createSession}
        />
      }
      scrollStageRef={(el) => navGuide.bindStage(el)}
      scrollRef={bindScrollRef}
      scrollOverlay={<ConversationNavOverlay guide={navGuide} />}
      panel={props.panel}
      inspectorActions={
        <div class="inspector-more-wrap">
          <button
            type="button"
            class="icon-button inspector-chrome-btn"
            aria-haspopup="menu"
            aria-expanded={inspectorMenuAnchor() ? 'true' : 'false'}
            aria-label={t('common.action.moreActions')}
            title={t('common.action.moreActions')}
            onClick={(e) => {
              e.stopPropagation();
              if (inspectorMenuAnchor()) {
                setInspectorMenuAnchor(undefined);
                return;
              }
              const rect = e.currentTarget.getBoundingClientRect();
              setInspectorMenuAnchor({ x: rect.right - 216, y: rect.bottom + 6 });
            }}
          >
            <Icon name="more" />
          </button>
          <Show when={inspectorMenuAnchor()}>
            {(anchor) => (
              <EntityActionMenu
                target={{
                  kind: 'group',
                  id: props.groupChat.id,
                  groupId: props.groupChat.groupId,
                  archived: props.groupChat.archived,
                }}
                sourceSessionId={selectedSessionId()}
                hasPendingDecision={
                  activeRuns().some((r) => r.status === 'waiting_approval' || r.status === 'waiting_input') || undefined
                }
                anchor={anchor()}
                onClose={() => setInspectorMenuAnchor(undefined)}
              />
            )}
          </Show>
        </div>
      }
      inspector={
        <Show when={props.panel.open}>
          <GroupInspector
            groupChat={props.groupChat}
            allBots={props.allBots}
            botGroups={props.botGroups}
            sessions={activeGroupSessions()}
            activeSessionId={selectedSessionId()}
            canManage={props.canManage}
            onSelectSession={(sid) => go(`groups/${props.groupChat.id}/${sid}`)}
            onCreateSession={createSession}
          />
        </Show>
      }
      footer={
        <Show when={!groupShare.selectMode()} fallback={<DesktopShareSelectionBar controller={groupShare} />}>
          <GroupComposer
            groupChat={props.groupChat}
            sessionId={selectedSessionId()}
            members={memberBots()}
            activeRuns={activeRuns()}
            replyTo={replyTo()}
            surfaceBlocks={sessionA2uiBlocks()}
            readOnly={readOnly()}
            sending={action.pending()}
            onClearReply={() => setReplyTo(undefined)}
            onSend={sendMessage}
            onNewConversation={createSession}
            onCancelMemberRun={cancelMemberRun}
            onCancelRound={cancelRound}
          />
        </Show>
      }
    >
      <div class={['transcript', { 'is-virtualized': groupVirtualizer.isVirtualized() }]}>
        <Loading active={messages.loading() && transcript().length === 0} />
        <ErrorNotice
          error={optimisticSend.sendError() ?? action.error() ?? messages.error()}
          onRetry={messages.refresh}
        />

        <Show
          when={unifiedTranscript().length > 0}
          fallback={
            <div class="chat-empty-state">
              <GroupAvatar members={memberBots()} size="large" />
              <Empty
                icon="chat"
                label={t('desktop.groups.startCollaboratingWith', {
                  members: format().list(memberBots().map((b) => b.name)),
                })}
              />
            </div>
          }
        >
          <Show
            when={groupVirtualizer.isVirtualized()}
            fallback={
              <For each={unifiedTranscript()} keyed={(item) => item.id}>
                {(item) => renderGroupMessageRow(item)}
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
                  const resolved = () => unifiedById().get(String(vItem().key)) ?? unifiedTranscript()[vItem().index];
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
                          {renderGroupMessageRow(item)}
                        </div>
                      )}
                    </Show>
                  );
                }}
              </For>
            </div>
          </Show>

          {/* Quiet L1 sequential step trail while a sequential handoff round is active */}
          <GroupSequentialTrail
            round={activeRound.data()}
            activeRuns={activeRuns()}
            botsById={botsById()}
            readOnly={readOnly()}
            onStop={cancelRound}
          />

          {/* Inline F10 approval & input cards scoped to this group session's active runs */}
          <InlineAttentionCard
            runs={sessionRuns()}
            sessionRuns={sessionRuns()}
            executorKind="bot"
            lineageScope={{ groupChatId: props.groupChat.id, groupSessionId: selectedSessionId() }}
          />
        </Show>
      </div>
      <Show when={previewAttachment()}>
        {(att) => (
          <AttachmentPreviewModal
            owner={att().owner ?? (att().botId ? { kind: 'bot', id: att().botId } : undefined)}
            attachment={att()}
            onClose={() => setPreviewAttachment(undefined)}
          />
        )}
      </Show>
      <ChatLocalFilePreviewHost controller={localFilePreview} />
      <ConversationSharePreviewModal controller={groupShare} />
    </WorkspaceLayout>
  );
}
