import {
  buildAssistantFoldSummary,
  deriveTurnNavEntries,
  hasVisibleRunActivity,
  isAssistantMessageCollapsible,
  shouldAutoCollapseUserMessage,
  shouldShowStreamingWait,
} from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch, untrack } from 'solid-js';
import type { AttachmentMeta, Run, UiBlock } from '../../../shared/host';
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
import { useForegroundAutoMarkRead } from '../../app/unread-suppression';
import { WorkspaceLayout, type WorkspacePanel } from '../../app/workspace/WorkspaceLayout';
import { usePreferences } from '../../i18n/preferences';
import { Empty } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { toast } from '../../ui/toast';
import { ErrorNotice, Loading, timestamp } from '../../ui/live';
import { StreamingIndicator } from '../../ui/StreamingIndicator';
import { createChatScrollController } from '../../shared/execution/chat-scroll';
import { jumpToVirtualizedMessage, registerActiveChatJumpHandler } from '../../shared/execution/chat-virtual-jump';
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
  MessageSharePopoverButton,
} from '../../shared/execution/ConversationShareOverlay';
import type { DesktopShareableMessage } from '../../shared/execution/conversationShareExport';
import { ConversationNavOverlay } from '../../shared/execution/TurnNavRail';
import { consumeJumpMessage } from '../library/library-helpers';
import { createCardActionDisplayOptions } from '@tidehand/i18n';
import {
  collectA2uiBlocksFromMessages,
  resolveUserMessageCardActionView,
  resolveUserMessagePlainDisplayText,
  type A2uiUserAction,
  type MessageCardActionMeta,
} from '../../shared/execution/a2ui';
import { dispatchGroupA2uiAction, routingReasonLabel } from './group-chat-actions';
import { A2uiCard } from '../../shared/execution/A2uiCard';
import { CardActionUserBubble } from '../../shared/execution/CardActionUserBubble';
import { AttachmentPreviewModal } from '../../shared/execution/AttachmentPreviewModal';
import { HtmlArtifactFrame } from '../../shared/execution/HtmlArtifactFrame';
import { ImageGenerationBlock } from '../../shared/execution/ImageGenerationBlock';
import { InlineAttentionCard } from '../../shared/execution/InlineAttentionCard';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import { MessageAttachmentGallery } from '../../shared/execution/MessageAttachmentGallery';
import { MessageSteps } from '../../shared/execution/MessageSteps';
import { Avatar } from '../bots/Avatar';
import type { Bot } from '../bots/live-types';
import { MentionInlineText } from '../bots/MentionInlineText';
import { createRemoteGroupRunOverlay, mergeRemoteRunOverlay } from '../bots/page/createRemoteRunOverlay';
import { isOptimisticMessageId } from '../bots/page/optimistic-send';
import { createGroupOptimisticSend } from './createGroupOptimisticSend';
import {
  createDesktopGroupRunStreamHold,
  projectGroupTranscriptWithStreams,
} from '../bots/page/transcript-stream-projection';
import { GroupAvatar } from './GroupAvatar';
import { GroupComposer } from './GroupComposer';
import { GroupInspector } from './GroupInspector';
import { GroupSessionPopover } from './GroupSessionPopover';
import {
  renderMentionDisplayText,
  type BotGroup,
  type GroupChat,
  type GroupMessage,
  type GroupMessagePage,
  type GroupSession,
} from './live-types';
import '../../shared/execution/execution.css';
import '../bots/bots.css';
import './groups.css';

export function GroupChatPage(props: {
  groupChat: GroupChat;
  sessionId?: string;
  allBots: readonly Bot[];
  botGroups: readonly BotGroup[];
  canManage: boolean;
  panel: WorkspacePanel;
}) {
  const { language, t, format } = usePreferences();
  const remote = useRemoteContext();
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
        ? { groupChatId: props.groupChat.id, groupSessionId: selectedSessionId(), limit: 40 }
        : undefined,
    true,
    { scopes: ['runs', 'runs:step', 'run_events', 'run_attempts'] },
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
  const [pinnedAtBottom, setPinnedAtBottom] = createSignal(true);
  const [navKeepMessageId, setNavKeepMessageId] = createSignal<string | null>(null);
  const [pinnedJumpId, setPinnedJumpId] = createSignal<string | undefined>(undefined);
  const [virtualScrollMargin, setVirtualScrollMargin] = createSignal(0);
  let virtualRootEl: HTMLDivElement | undefined;
  let pinClearTimer: ReturnType<typeof setTimeout> | undefined;
  const scrollController = createChatScrollController({ thresholdPx: 120, onPinnedChange: setPinnedAtBottom });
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
    pinToBottom: () => scrollController.pinToBottom(),
    onSessionResolved: (groupChatIdAtSend, resolvedSessionId) => {
      if (resolvedSessionId !== props.sessionId) {
        go(`groups/${groupChatIdAtSend}/${resolvedSessionId}`);
      }
    },
  });
  const transcript = optimisticSend.transcript;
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
      return `${items.length}:${activeRuns().length}:${tail?.id ?? ''}:${tail?.text.length ?? 0}`;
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

  const unifiedTranscript = createMemo<ReturnType<typeof projectGroupTranscriptWithStreams>>((prev) =>
    projectGroupTranscriptWithStreams({
      transcript: transcript(),
      runsById: runsById(),
      liveRuns: liveStreamingRuns(),
      heldRuns: groupStreamHold.heldRuns(),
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
      if (items[i]!.message.sender.kind === 'bot') return items[i]!.id;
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
        streaming: streaming.length > 0,
        tailKey: `${last?.id ?? ''}:${items.length}:${streamSig}`,
      };
    },
    (snapshot) => scrollController.update(snapshot),
  );

  const windowFocused = useDocumentVisibleFocused();
  const activeGroupSession = createMemo(() => (sessions.data() ?? []).find((s) => s.id === selectedSessionId()));
  useForegroundAutoMarkRead({
    kind: 'group',
    entityId: () => props.groupChat.id,
    sessionId: selectedSessionId,
    unread: () => {
      const s = activeGroupSession();
      const hasLegacy = Boolean(s?.lastBotMessageAt && (!s.lastReadAt || s.lastBotMessageAt > s.lastReadAt));
      return typeof s?.runtimeSummary?.hasUnreadMessage === 'boolean'
        ? s.runtimeSummary.hasUnreadMessage
        : Boolean(s?.runtimeSummary?.unreadDone) || hasLegacy;
    },
    latestReplyAt: () => activeGroupSession()?.lastBotMessageAt,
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
    scrollController.pinToBottom();
    if (res.groupSessionId && res.groupSessionId !== props.sessionId) {
      go(`groups/${props.groupChat.id}/${res.groupSessionId}`);
    }
    refreshHostViews();
  }

  function createSession() {
    void action.execute(
      () => invoke<GroupSession>('groupChats.sessions.create', { groupChatId: props.groupChat.id }),
      (sess) => {
        go(`groups/${props.groupChat.id}/${sess.id}`);
        refreshHostViews();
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
    void action.execute(
      () => invoke('groupChats.retry', { runId, requestId: requestId() }),
      () => refreshHostViews(),
    );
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

  const renderGroupMessageRow = (item: () => ReturnType<typeof unifiedTranscript>[number]) => {
    const kind = untrack(() => item().message.sender.kind);
    if (kind === 'system') {
      return (
        <div class="group-system-event" data-message-id={item().id}>
          <div class="group-system-pill">{item().message.text}</div>
        </div>
      );
    }

    if (kind === 'user') {
      const msg = () => item().message;
      const cardMeta = createMemo(() =>
        resolveUserMessageCardActionView(msg(), {
          ...createCardActionDisplayOptions(language()),
          surfaceBlocks: sessionA2uiBlocks(),
        }),
      );
      const foldInfo = createMemo(() =>
        cardMeta()
          ? { shouldCollapse: false, estimatedLines: 1, clampLines: 6, threshold: 8 }
          : shouldAutoCollapseUserMessage(renderMentionDisplayText(msg().text), {
              platform: 'desktop',
            }),
      );
      const isExpanded = () => Boolean(expandedUserIds()[msg().id]);
      const isCollapsed = () => foldInfo().shouldCollapse && !isExpanded();
      const isOptimisticUser = () => isOptimisticMessageId(msg().id);
      const canShareUser = () => !isOptimisticUser() && Boolean(msg().text.trim() || msg().attachments?.length);
      const isShareSelecting = () => groupShare.selectMode() && canShareUser();
      const isShareSelected = () => groupShare.selectedSet().has(msg().id);
      const mountedFresh = untrack(
        () => !optimisticSend.isSettledOptimisticMessage(msg().id) && Date.now() - msg().createdAt < 6_000,
      );
      return (
        <div
          class={[
            'message-user-row',
            {
              'is-fresh': mountedFresh,
              'is-menu-open': shareMenuMsgId() === msg().id,
              'is-share-selecting': isShareSelecting(),
              'is-share-selected': isShareSelecting() && isShareSelected(),
              'is-share-unselectable': groupShare.selectMode() && !canShareUser(),
            },
          ]}
          data-message-id={msg().id}
          onClick={(e) => {
            if (!isShareSelecting()) return;
            e.preventDefault();
            e.stopPropagation();
            groupShare.toggleMessage(msg().id);
          }}
        >
          <Show when={isShareSelecting()}>
            <span
              class={['share-select-check', { 'is-checked': isShareSelected() }]}
              role="checkbox"
              aria-checked={isShareSelected() ? 'true' : 'false'}
            >
              <Show when={isShareSelected()}>
                <Icon name="check" size="xs" />
              </Show>
            </span>
          </Show>
          <div class="share-row-content" inert={groupShare.selectMode() ? true : undefined}>
            <div class="message-user">
              <Show when={msg().replyPreview}>
                {(quote) => (
                  <div class="message-quote-ref">
                    <Icon name="chat" />
                    <span>{quote()}</span>
                  </div>
                )}
              </Show>
              <Show
                when={cardMeta()}
                fallback={
                  <>
                    <div class={['user-msg-fold', { 'is-collapsed': isCollapsed() }]}>
                      <p class="live-wrap">
                        <MentionInlineText text={msg().text} highlightAllBroadcast botsById={botsById()} />
                      </p>
                      <Show when={isCollapsed()}>
                        <div class="user-msg-fold-mask" aria-hidden="true" />
                      </Show>
                    </div>
                    <Show when={foldInfo().shouldCollapse}>
                      <div class="user-msg-fold-bar">
                        <button
                          type="button"
                          class="user-msg-fold-btn"
                          onClick={() => setExpandedUserIds((prev) => ({ ...prev, [msg().id]: !prev[msg().id] }))}
                        >
                          <span>
                            {isExpanded()
                              ? t('common.longMsg.collapse')
                              : t('common.longMsg.expandAll', { lines: foldInfo().estimatedLines })}
                          </span>
                          <Icon name={isExpanded() ? 'up' : 'down'} />
                        </button>
                      </div>
                    </Show>
                  </>
                }
              >
                {(meta) => <CardActionUserBubble meta={meta()} />}
              </Show>
              <Show when={msg().attachments?.length}>
                <MessageAttachmentGallery
                  attachments={msg().attachments ?? []}
                  compact
                  onPreviewAttachment={setPreviewAttachment}
                />
              </Show>
            </div>
            <Show when={!groupShare.selectMode()}>
              <div class="message-actions message-actions-user">
                <button
                  type="button"
                  class="msg-action-btn"
                  title={t('common.action.copy')}
                  onClick={() => void copyMessage(msg())}
                >
                  <Icon name={copiedId() === msg().id ? 'check' : 'copy'} />
                </button>
                <Show when={!readOnly() && !isOptimisticUser()}>
                  <button
                    type="button"
                    class="msg-action-btn"
                    title={t('desktop.bots.reply')}
                    onClick={() => setReplyTo(msg())}
                  >
                    <Icon name="chat" />
                  </button>
                </Show>
                <Show when={canShareUser()}>
                  <MessageSharePopoverButton
                    alignEnd
                    onOpenChange={(open) =>
                      setShareMenuMsgId((prev) => (open ? msg().id : prev === msg().id ? undefined : prev))
                    }
                    onShareText={() =>
                      groupShare.shareText(resolveUserMessagePlainDisplayText(msg(), cardDisplayOpts()))
                    }
                    onShareLongImage={() => groupShare.startLongImage(msg().id)}
                  />
                </Show>
              </div>
            </Show>
          </div>
        </div>
      );
    }

    const msg = () => item().message;
    const isStreaming = () => item().streaming;
    const run = () => item().run;
    const senderBot = createMemo(() => {
      const m = msg();
      return (
        (m.sender.botId ? botsById().get(m.sender.botId) : undefined) ?? {
          id: m.sender.botId ?? 'bot',
          name: m.sender.displayName,
        }
      );
    });
    const badge = () => routingReasonLabel(msg().routingMeta?.reason, t);
    const canFoldBot = createMemo(() => !isStreaming() && isAssistantMessageCollapsible(msg().text));
    const isFoldedBot = () => canFoldBot() && Boolean(foldedBotIds()[msg().id]);
    const botSummary = createMemo(() => (canFoldBot() ? buildAssistantFoldSummary(msg().text) : undefined));
    const canShareBot = () => !isStreaming() && Boolean(msg().text.trim() || msg().attachments?.length);
    const isShareSelecting = () => groupShare.selectMode() && canShareBot();
    const isShareSelected = () => groupShare.selectedSet().has(msg().id);
    const renderableUiBlocks = createMemo(() =>
      (msg().uiBlocks ?? run()?.uiBlocks ?? []).filter(
        (block) => block.kind === 'image_generation' || block.kind === 'a2ui' || block.kind === 'html_artifact',
      ),
    );
    const keyedUiBlocks = createMemo<Array<{ key: string; block: UiBlock }>>((prev) => {
      const blocks = renderableUiBlocks();
      if (blocks.length === 0) return [];
      const prevByKey = prev?.length ? new Map(prev.map((entry) => [entry.key, entry])) : undefined;
      return blocks.map((block, idx) => {
        const key = block.id || `${block.kind}:${idx}`;
        const existing = prevByKey?.get(key);
        return existing && existing.block === block ? existing : { key, block };
      });
    });
    const showStreamingWait = () =>
      shouldShowStreamingWait({
        streaming: isStreaming(),
        runStatus: run()?.status,
        hasVisibleBodyText: Boolean(msg().text.trim()),
        hasBlockingUiBlock: renderableUiBlocks().some((block) => block.kind === 'image_generation'),
        reasoning: run()?.reasoning,
        steps: run()?.steps,
        stepNotes: run()?.stepNotes,
      });

    return (
      <article
        class={[
          'message-bot',
          {
            'is-streaming': isStreaming(),
            'is-latest-assistant': isStreaming() || item().id === lastBotItemId(),
            'is-folded': isFoldedBot(),
            'is-menu-open': shareMenuMsgId() === msg().id,
            'is-share-selecting': isShareSelecting(),
            'is-share-selected': isShareSelecting() && isShareSelected(),
            'is-share-unselectable': groupShare.selectMode() && !canShareBot(),
          },
        ]}
        data-message-id={msg().id}
        data-run-id={isStreaming() ? run()?.id : undefined}
        onClick={(e) => {
          if (!isShareSelecting()) return;
          e.preventDefault();
          e.stopPropagation();
          groupShare.toggleMessage(msg().id);
        }}
      >
        <Show when={isShareSelecting()}>
          <span
            class={['share-select-check', { 'is-checked': isShareSelected() }]}
            role="checkbox"
            aria-checked={isShareSelected() ? 'true' : 'false'}
          >
            <Show when={isShareSelected()}>
              <Icon name="check" size="xs" />
            </Show>
          </span>
        </Show>
        <div class="message-copy" inert={groupShare.selectMode() ? true : undefined}>
          <Show
            when={isFoldedBot() && botSummary()}
            fallback={
              <>
                <div class="message-author">
                  <Avatar bot={senderBot()} size="small" />
                  <strong>{senderBot().name}</strong>
                  <Show
                    when={isStreaming()}
                    fallback={
                      <>
                        <Show when={badge()}>{(label) => <span class="group-routing-badge">{label()}</span>}</Show>
                        <time>{timestamp(msg().createdAt, language())}</time>
                      </>
                    }
                  >
                    <span class="group-routing-badge">{t('desktop.nav.responding')}</span>
                  </Show>
                  <Show when={canFoldBot()}>
                    <button
                      type="button"
                      class="assistant-fold-pill"
                      onClick={() => setFoldedBotIds((prev) => ({ ...prev, [msg().id]: true }))}
                    >
                      <Icon name="up" size="xs" />
                      <span>{t('common.longMsg.collapseReply')}</span>
                    </button>
                  </Show>
                </div>
                <MessageSteps
                  run={run()}
                  active={isStreaming()}
                  hasFinalText={isStreaming() ? Boolean(msg().text.trim()) : undefined}
                />
                <Show
                  when={Boolean(msg().text.trim())}
                  fallback={
                    <Show when={showStreamingWait()}>
                      <div class="message-streaming-wait">
                        <StreamingIndicator />
                      </div>
                    </Show>
                  }
                >
                  <div class="message-bubble">
                    <MarkdownContent
                      text={msg().text}
                      streaming={isStreaming()}
                      scopeKey={msg().id}
                      workspaceOwner={{ kind: 'bot', id: senderBot().id }}
                      disabled={readOnly() || isStreaming()}
                      onA2uiAction={(act, summary, blockId, cardAction, displayText) =>
                        handleA2uiAction(msg().id, msg().runId, act, summary, blockId, cardAction, displayText)
                      }
                    />
                  </div>
                </Show>
              </>
            }
          >
            {(summary) => (
              <div
                class="assistant-folded-card"
                role="button"
                tabindex={0}
                onClick={() => setFoldedBotIds((prev) => ({ ...prev, [msg().id]: false }))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setFoldedBotIds((prev) => ({ ...prev, [msg().id]: false }));
                  }
                }}
              >
                <Avatar bot={senderBot()} size="small" />
                <div class="assistant-folded-copy">
                  <strong>{summary().headline}</strong>
                  <span>
                    {summary().codeBlockCount > 0
                      ? t('common.longMsg.foldedMetaWithCode', {
                          chars: summary().charCount.toLocaleString(),
                          blocks: summary().codeBlockCount,
                        })
                      : t('common.longMsg.foldedMeta', { chars: summary().charCount.toLocaleString() })}
                  </span>
                </div>
                <button
                  type="button"
                  class="assistant-expand-pill"
                  onClick={(e) => {
                    e.stopPropagation();
                    setFoldedBotIds((prev) => ({ ...prev, [msg().id]: false }));
                  }}
                >
                  <span>{t('common.longMsg.expandReply')}</span>
                  <Icon name="down" size="xs" />
                </button>
              </div>
            )}
          </Show>
          <Show when={msg().attachments?.length}>
            <MessageAttachmentGallery
              attachments={msg().attachments ?? []}
              botId={senderBot().id}
              onPreviewAttachment={setPreviewAttachment}
            />
          </Show>
          <Show when={keyedUiBlocks().length > 0}>
            <div class="message-ui-blocks">
              <For each={keyedUiBlocks()} keyed={(entry) => entry.key}>
                {(entryAccessor) => {
                  const blockAccessor = () => entryAccessor().block;
                  return (
                    <Switch>
                      <Match when={blockAccessor().kind === 'image_generation'}>
                        <ImageGenerationBlock
                          block={blockAccessor() as Extract<UiBlock, { kind: 'image_generation' }>}
                          botId={senderBot().id}
                          onPreviewAttachment={setPreviewAttachment}
                        />
                      </Match>
                      <Match when={blockAccessor().kind === 'html_artifact'}>
                        <HtmlArtifactFrame
                          title={(blockAccessor() as Extract<UiBlock, { kind: 'html_artifact' }>).title}
                          html={(blockAccessor() as Extract<UiBlock, { kind: 'html_artifact' }>).html}
                          initialHeight={(blockAccessor() as Extract<UiBlock, { kind: 'html_artifact' }>).height}
                          defaultView="preview"
                        />
                      </Match>
                      <Match when={blockAccessor().kind === 'a2ui'}>
                        <A2uiCard
                          block={blockAccessor() as Extract<UiBlock, { kind: 'a2ui' }>}
                          scopeKey={msg().id}
                          persistenceTarget={{
                            runId: msg().runId,
                            messageId: msg().id,
                            groupChatId: props.groupChat.id,
                            groupSessionId: selectedSessionId(),
                          }}
                          disabled={readOnly() || isStreaming()}
                          onAction={(act, summary, blockId, cardAction, displayText) =>
                            handleA2uiAction(msg().id, msg().runId, act, summary, blockId, cardAction, displayText)
                          }
                        />
                      </Match>
                    </Switch>
                  );
                }}
              </For>
            </div>
          </Show>
          <Show when={!groupShare.selectMode() && !isStreaming()}>
            <div class="message-actions">
              <button
                type="button"
                class="msg-action-btn"
                title={t('common.action.copy')}
                onClick={() => void copyMessage(msg())}
              >
                <Icon name={copiedId() === msg().id ? 'check' : 'copy'} />
              </button>
              <Show when={!readOnly()}>
                <button
                  type="button"
                  class="msg-action-btn"
                  title={t('desktop.nav.replyToThisBot')}
                  onClick={() => setReplyTo(msg())}
                >
                  <Icon name="chat" />
                </button>
              </Show>
              <Show when={!readOnly() && run() && (run()!.status === 'failed' || run()!.status === 'cancelled')}>
                <button
                  type="button"
                  class="msg-action-btn"
                  title={t('common.action.retry')}
                  onClick={() => retryMemberRun(run()!.id)}
                >
                  <Icon name="refresh" />
                </button>
              </Show>
              <Show when={canShareBot()}>
                <MessageSharePopoverButton
                  onOpenChange={(open) =>
                    setShareMenuMsgId((prev) => (open ? msg().id : prev === msg().id ? undefined : prev))
                  }
                  onShareText={() => groupShare.shareText(msg().text)}
                  onShareLongImage={() => groupShare.startLongImage(msg().id)}
                />
              </Show>
            </div>
          </Show>
        </div>
      </article>
    );
  };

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
          mark={<GroupAvatar members={memberBots()} size="small" />}
          groupChat={props.groupChat}
          sessions={sessions.data() ?? []}
          selected={selectedSessionId()}
          readOnly={readOnly()}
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
      <ConversationSharePreviewModal controller={groupShare} />
    </WorkspaceLayout>
  );
}
