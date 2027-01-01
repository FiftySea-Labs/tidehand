import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { NativeScrollEvent, NativeSyntheticEvent } from 'react-native';
import type { LegendListRef } from '@legendapp/list';
import { mobileToast } from '../../components/toast';
import type { RemoteAppActionsValue } from '../../context/RemoteAppContext';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useChatStore } from '../../stores/remoteStores';
import { useMobileInitialBottomScroll } from '../chat/useMobileInitialBottomScroll';
import { useMobileSessionUnreadAnchor } from '../chat/useMobileSessionUnreadAnchor';
import { useMobileScrollToBottom } from '../chat/useMobileScrollToBottom';
import { computeJumpToRowViewOffset } from './mobileChatNavigationModel';
import { shouldSettleRouteInit } from '../../context/remote-app/activeRunSyncHelpers';
import { useKeyCommand } from '../keyboard/useKeyCommand';
import { isSessionEmptyForCreation } from '../projects/projectConversationHelpers';
import { formatRemoteErrorMessage } from '../security/aclPermissions';
import { useSessionFailedRun } from '../../stores/remoteStores';
import type { MobileAttentionItem } from '../attention/attentionStore';
import {
  DRAFT_NEW_SESSION_ID,
  isDraftNewSessionId,
  type MobileAsyncBotTask,
  type MobileChatMessage,
  type MobileConversationItem,
  type MobileModelCatalog,
} from './botChatStore';
import { materializeMobileBotDraftSession } from './botFallbackMentions';
import { deriveMobileBotScrollTailState } from './initialScrollBottom';
import { isMobileActiveStreamingStatus } from './streamSettleProjection';
import type { SessionSwitchGuard } from './sessionSwitchGuard';
import { useMobileChatNavigation } from './useMobileChatNavigation';

export function useEmbeddedBotChatNavigation(params: {
  activeHostId?: string;
  botId: string;
  initialSessionParam: string | undefined;
  sessionId: string | undefined;
  resolvedSessionId: string | undefined;
  draftModelOverride?: Record<string, unknown>;
  hasDraft?: boolean;
  activeConversation?: MobileConversationItem;
  embedded: boolean;
  projectId?: string;
  onSessionResolved?: (sessionId: string) => void;
  isFocused: boolean;
  composerFocused: boolean;
  connectionKind: string;
  allowManageV1: boolean;
  messages: readonly MobileChatMessage[];
  activeStreamMeta: { readonly runId?: string; readonly status?: string };
  inlineAttentions: readonly MobileAttentionItem[];
  hasMore: boolean;
  isStreaming: boolean;
  anyModalOpen: boolean;
  composerTriggerActive: boolean;
  shareSelectMode: boolean;
  chatKeyboardHeight: number;
  topChromeHeight: number;
  bottomComposerClearance: number;
  reduceMotion: boolean;
  language: MobileLanguage;
  listRef: React.RefObject<LegendListRef | null>;
  nearBottomRef: { current: boolean };
  sessionGuardRef: { current: SessionSwitchGuard | null };
  setSessionId: (id: string | undefined) => void;
  openFilesParam?: string;
  canReadWorkspace: boolean;
  setShowWorkspaceFiles: (v: boolean) => void;
  setShowSearchModal: (v: boolean) => void;
  setShowSessions: (v: boolean) => void;
  setShowModels: (v: boolean) => void;
  setModelCatalog: (v: MobileModelCatalog | null) => void;
  setDraftModelOverride: (v: undefined) => void;
  onResetComposerForNewSession?: () => void;
  flashNotice: (msg: string, tone?: 'neutral' | 'info' | 'success' | 'warning' | 'error') => void;
  loadBotConversation: RemoteAppActionsValue['loadBotConversation'];
  createBotConversation: RemoteAppActionsValue['createBotConversation'];
  listModels: RemoteAppActionsValue['listModels'];
  listBotTasks: RemoteAppActionsValue['listBotTasks'];
  searchBotConversations: RemoteAppActionsValue['searchBotConversations'];
  setActiveDelegations: React.Dispatch<React.SetStateAction<MobileAsyncBotTask[]>>;
}) {
  const {
    botId,
    initialSessionParam,
    sessionId,
    resolvedSessionId,
    hasDraft,
    activeConversation,
    embedded,
    projectId,
    onSessionResolved,
    isFocused,
    composerFocused,
    connectionKind,
    allowManageV1,
    messages,
    activeStreamMeta,
    inlineAttentions,
    hasMore,
    isStreaming,
    anyModalOpen,
    composerTriggerActive,
    shareSelectMode,
    chatKeyboardHeight,
    topChromeHeight,
    bottomComposerClearance,
    reduceMotion,
    language,
    listRef,
    nearBottomRef,
    sessionGuardRef,
    setSessionId,
    openFilesParam,
    canReadWorkspace,
    setShowWorkspaceFiles,
    setShowSearchModal,
    setShowSessions,
    setShowModels,
    setModelCatalog,
    setDraftModelOverride,
    onResetComposerForNewSession,
    flashNotice,
    loadBotConversation,
    createBotConversation,
    listModels,
    listBotTasks,
    searchBotConversations,
    setActiveDelegations,
  } = params;

  // Preload model catalog for active composer strip, inspector top summary, and model picker.
  useEffect(() => {
    if (!botId || connectionKind !== 'online') return;
    let cancelled = false;
    void listModels()
      .then((catalog) => {
        if (!cancelled) setModelCatalog(catalog);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [botId, connectionKind, listModels, setModelCatalog]);

  // Initial route load & controlled session sync when embedded inside Projects.
  // When embedded inside a Project with no resolved project session yet, never fall back to the
  // BOT's global/other-project conversation — keep the Studio Landing visible until first send,
  // and avoid clearing a newly created local session on transient connection state flickers.
  useEffect(() => {
    if (!botId) return;
    const guard = sessionGuardRef.current!;
    const routeKey = `${projectId ?? ''}::${botId}::${initialSessionParam ?? ''}`;
    const init = guard.beginRouteInit(routeKey);
    if (!init) return;
    if (embedded && projectId && !initialSessionParam) {
      if (init.routeChanged) setSessionId(undefined);
      return;
    }
    if (init.routeChanged) setSessionId(initialSessionParam);
    let cancelled = false;
    void loadBotConversation(botId, initialSessionParam)
      .then((sid) => {
        if (cancelled || !guard.isCurrent(init.seq) || !sid) return;
        if (shouldSettleRouteInit({ sessionId: sid, isOnline: connectionKind === 'online' })) {
          guard.markInitSettled(init.seq, routeKey);
        }
        setSessionId(sid);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [
    botId,
    connectionKind,
    embedded,
    initialSessionParam,
    loadBotConversation,
    projectId,
    sessionGuardRef,
    setSessionId,
  ]);

  // Sync controlled sessionId prop changes when embedded inside Projects.
  useEffect(() => {
    if (!embedded) return;
    if (initialSessionParam !== undefined && initialSessionParam !== sessionId) {
      setSessionId(initialSessionParam);
      if (botId) {
        void loadBotConversation(botId, initialSessionParam).catch(() => {});
      }
    }
  }, [botId, embedded, initialSessionParam, loadBotConversation, sessionId, setSessionId]);

  useEffect(() => {
    if (!botId || !resolvedSessionId || !allowManageV1) {
      setActiveDelegations([]);
      return;
    }
    let cancelled = false;
    void listBotTasks(botId, resolvedSessionId, false).then((rows) => {
      if (!cancelled) setActiveDelegations(rows);
    });
    return () => {
      cancelled = true;
    };
  }, [allowManageV1, botId, isStreaming, listBotTasks, messages.length, resolvedSessionId, setActiveDelegations]);

  const [loadingOlder, setLoadingOlder] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<
    Array<{ sessionId: string; messageId?: string; snippet: string; title?: string }>
  >([]);
  const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      if (searchDebounceRef.current) {
        clearTimeout(searchDebounceRef.current);
        searchDebounceRef.current = null;
      }
    };
  }, []);

  const handleSearchQueryChange = useCallback(
    (q: string) => {
      setSearchQuery(q);
      if (searchDebounceRef.current) {
        clearTimeout(searchDebounceRef.current);
        searchDebounceRef.current = null;
      }
      const seq = ++searchSeqRef.current;
      if (!botId || q.trim().length < 1) {
        setSearchResults([]);
        return;
      }
      searchDebounceRef.current = setTimeout(() => {
        searchDebounceRef.current = null;
        void searchBotConversations(botId, q)
          .then((hits) => {
            if (searchSeqRef.current === seq) setSearchResults(hits);
          })
          .catch(() => {
            if (searchSeqRef.current === seq) setSearchResults([]);
          });
      }, 250);
    },
    [botId, searchBotConversations],
  );

  // Pass `undefined` during the local lazy draft (`__draft_new__`) so first-send materialization
  // (`undefined -> created.id`) binds cleanly without remounting `<LegendList>` mid-send.
  const effectiveScrollSessionId = resolvedSessionId;
  const sessionScrollKey = botId && effectiveScrollSessionId ? `${botId}:${effectiveScrollSessionId}` : undefined;
  const sessionFailedRun = useSessionFailedRun(resolvedSessionId);
  const { displayCount: displayMessageCount, tailActivityKey } = useMemo(
    () =>
      deriveMobileBotScrollTailState({
        messages,
        activeStreamRunId: activeStreamMeta.runId,
        hasActiveStreamRow: isMobileActiveStreamingStatus(activeStreamMeta.status),
        failedRunId: sessionFailedRun?.runId,
        isStreaming,
        inlineAttentionIds: inlineAttentions.map((a) => a.id),
      }),
    [activeStreamMeta.runId, activeStreamMeta.status, inlineAttentions, isStreaming, messages, sessionFailedRun?.runId],
  );
  const unreadAnchorCandidates = useMemo(
    () =>
      messages.map((m) => ({
        id: m.id,
        createdAt: m.createdAt,
        isUnreadCandidate: m.role === 'assistant' && m.kind !== 'compaction',
      })),
    [messages],
  );
  const unreadAnchor = useMobileSessionUnreadAnchor({
    sessionKey: sessionScrollKey,
    session: activeConversation,
    latestReplyAt: activeConversation?.lastAssistantMessageAt,
    candidates: unreadAnchorCandidates,
  });

  const initialBottom = useMobileInitialBottomScroll({
    entityId: botId || undefined,
    sessionId: effectiveScrollSessionId,
    sessionScrollKey,
    displayCount: displayMessageCount,
    tailKey: tailActivityKey,
    initialAnchorIndex: unreadAnchor.unreadAnchorIndex,
    initialAnchorViewOffset: computeJumpToRowViewOffset(topChromeHeight),
    listRef,
    nearBottomRef,
  });
  const initialScrollIndex = initialBottom.initialScrollIndex;
  const maintainScrollAtEnd = initialBottom.maintainScrollAtEnd;
  const initialScrollRef = initialBottom.initialScrollRef;

  const navSourceMessages = useMemo(
    () =>
      messages.map((m) => ({
        id: m.id,
        role: m.role,
        text: m.text,
        createdAt: m.createdAt,
        attachmentNames: m.attachments?.map((a) => a.name).filter(Boolean),
        attachmentCount: m.attachments?.length,
        kind: m.kind,
      })),
    [messages],
  );

  const tailMessageKey = messages.length > 0 ? messages[messages.length - 1]!.id : undefined;
  const scrollToBottom = useMobileScrollToBottom({
    sessionKey: sessionScrollKey,
    tailKey: tailMessageKey,
    isStreaming,
    suppressed: Boolean(anyModalOpen || composerTriggerActive || shareSelectMode || messages.length === 0),
    reduceMotion,
    nearBottomThresholdPx: 96,
    listRef,
    nearBottomRef,
    initialScrollRef,
    onBeforeJumpToBottom: initialBottom.onBeforeNavigate,
  });
  const scrollToBottomRef = useRef(scrollToBottom);
  scrollToBottomRef.current = scrollToBottom;

  useEffect(() => {
    if (chatKeyboardHeight > 0 && nearBottomRef.current) {
      scrollToBottomRef.current?.onKeyboardOpenFollow();
      const t1 = setTimeout(() => {
        if (nearBottomRef.current) listRef.current?.scrollToEnd({ animated: false });
      }, 90);
      const t2 = setTimeout(() => {
        if (nearBottomRef.current) listRef.current?.scrollToEnd({ animated: true });
      }, 240);
      return () => {
        clearTimeout(t1);
        clearTimeout(t2);
      };
    }
  }, [chatKeyboardHeight, listRef, nearBottomRef]);

  const handleBeforeChatNavigate = useCallback(() => {
    initialBottom.onBeforeNavigate();
    nearBottomRef.current = false;
    scrollToBottom.onProgrammaticJumpAway();
  }, [initialBottom, nearBottomRef, scrollToBottom]);

  const chatNav = useMobileChatNavigation({
    sessionKey: sessionScrollKey,
    messages: navSourceMessages,
    listRef,
    topChromeHeight,
    topPadding: topChromeHeight + 12,
    bottomClearance: bottomComposerClearance,
    keyboardVisible: chatKeyboardHeight > 0 || anyModalOpen,
    reduceMotion,
    onBeforeNavigate: handleBeforeChatNavigate,
  });

  useKeyCommand(
    'prevTurn',
    () => !(!isFocused || anyModalOpen || composerFocused || chatNav.getSheetState().open) && chatNav.stepTurn(-1),
    isFocused && !anyModalOpen && !composerFocused,
  );
  useKeyCommand(
    'nextTurn',
    () => !(!isFocused || anyModalOpen || composerFocused || chatNav.getSheetState().open) && chatNav.stepTurn(1),
    isFocused && !anyModalOpen && !composerFocused,
  );
  useKeyCommand(
    'toggleOutline',
    () => {
      if (!isFocused || anyModalOpen) return false;
      chatNav.toggleSheet();
      return true;
    },
    isFocused && !anyModalOpen,
  );

  const handleScroll = useCallback(
    (ev: NativeSyntheticEvent<NativeScrollEvent>) => {
      initialBottom.onScroll(ev);
      if (initialScrollRef.current.isSettling()) {
        nearBottomRef.current = true;
        scrollToBottom.onScroll(ev);
        chatNav.onScroll(ev, { wake: false });
        return;
      }
      const { nearBottom } = scrollToBottom.onScroll(ev);
      nearBottomRef.current = nearBottom;
      chatNav.onScroll(ev);
    },
    [chatNav, initialBottom, initialScrollRef, nearBottomRef, scrollToBottom],
  );

  const handleScrollBeginDrag = useCallback(() => {
    initialBottom.onUserDrag();
    scrollToBottom.onScrollBeginDrag();
    chatNav.onScrollBeginDrag();
  }, [chatNav, initialBottom, scrollToBottom]);

  const handleContentSizeChange = useCallback(
    (width: number, height: number) => {
      scrollToBottom.onContentSizeChange(width, height);
      initialBottom.onContentSizeChange(width, height);
    },
    [initialBottom, scrollToBottom],
  );

  const handleLoadOlder = useCallback(async () => {
    if (!botId || !resolvedSessionId || loadingOlder || !hasMore) return;
    initialBottom.onLoadOlder();
    setLoadingOlder(true);
    try {
      await loadBotConversation(botId, resolvedSessionId, { loadOlder: true });
    } finally {
      setLoadingOlder(false);
    }
  }, [botId, hasMore, initialBottom, loadBotConversation, loadingOlder, resolvedSessionId]);

  const handleSelectSession = useCallback(
    async (targetSessionId: string) => {
      setShowSessions(false);
      if (!botId) return;
      const guard = sessionGuardRef.current!;
      const seq = guard.beginManualSwitch();
      setSessionId(targetSessionId);
      nearBottomRef.current = true;
      try {
        const resolved = await loadBotConversation(botId, targetSessionId);
        if (!guard.isCurrent(seq)) return;
        if (resolved && resolved !== targetSessionId) setSessionId(resolved);
      } catch (err) {
        if (!guard.isCurrent(seq)) return;
        flashNotice(formatRemoteErrorMessage(err, language));
      }
    },
    [botId, flashNotice, language, loadBotConversation, nearBottomRef, sessionGuardRef, setSessionId, setShowSessions],
  );

  const creatingSessionRef = useRef(false);

  const handleCreateSession = useCallback(async () => {
    setShowSessions(false);
    if (!botId || creatingSessionRef.current) return;
    if (isDraftNewSessionId(sessionId)) {
      mobileToast.info(tMobile(language, 'common.session.alreadyEmptyHint'), { id: 'empty-session-guard' });
      return;
    }
    const chatState = useChatStore.getState();
    const loadedMessages = resolvedSessionId ? chatState.messagesBySession[resolvedSessionId] : undefined;
    const queuedCount = resolvedSessionId ? (chatState.queuedBySession[resolvedSessionId]?.length ?? 0) : 0;
    const isEmpty = isSessionEmptyForCreation({
      sessionId: resolvedSessionId,
      archived: activeConversation?.archived,
      purpose: activeConversation?.purpose,
      sessionMetaMissing: Boolean(resolvedSessionId && !activeConversation),
      loadedMessageCount: loadedMessages?.length,
      hasActiveRun: isStreaming,
      queuedCount,
    });
    if (isEmpty) {
      mobileToast.info(tMobile(language, 'common.session.alreadyEmptyHint'), { id: 'empty-session-guard' });
      return;
    }
    const prevSessionId = resolvedSessionId;
    const hadActivityOrDraft = Boolean(prevSessionId && (isStreaming || Boolean(hasDraft)));
    if (!projectId) {
      const guard = sessionGuardRef.current!;
      guard.beginManualSwitch();
      setDraftModelOverride(undefined);
      onResetComposerForNewSession?.();
      setSessionId(DRAFT_NEW_SESSION_ID);
      nearBottomRef.current = true;
      if (hadActivityOrDraft && prevSessionId) {
        mobileToast.show(tMobile(language, 'common.session.startedNewConversation'), {
          id: 'quick-new-return',
          duration: 4000,
          tone: 'neutral',
          action: {
            label: tMobile(language, 'common.session.returnToPrevious'),
            accent: true,
            onPress: () => {
              mobileToast.dismiss('quick-new-return');
              void handleSelectSession(prevSessionId);
            },
          },
        });
      }
      return;
    }
    creatingSessionRef.current = true;
    const guard = sessionGuardRef.current!;
    const seq = guard.beginManualSwitch();
    try {
      const created = await createBotConversation(botId, undefined, projectId ? { projectId } : undefined);
      setDraftModelOverride(undefined);
      if (!guard.isCurrent(seq)) return;
      if (created) {
        onResetComposerForNewSession?.();
        setSessionId(created.id);
        onSessionResolved?.(created.id);
        nearBottomRef.current = true;
      }
    } catch (err) {
      if (!guard.isCurrent(seq)) return;
      flashNotice(formatRemoteErrorMessage(err, language), 'error');
    } finally {
      creatingSessionRef.current = false;
    }
  }, [
    activeConversation,
    botId,
    createBotConversation,
    flashNotice,
    handleSelectSession,
    hasDraft,
    isStreaming,
    language,
    nearBottomRef,
    onResetComposerForNewSession,
    onSessionResolved,
    projectId,
    resolvedSessionId,
    sessionGuardRef,
    sessionId,
    setDraftModelOverride,
    setSessionId,
    setShowSessions,
  ]);

  // Open workspace files sheet once when navigated from Library L2 provenance.
  const openFilesHandledRef = useRef(false);
  useEffect(() => {
    if (openFilesParam !== '1' || openFilesHandledRef.current || !canReadWorkspace) return;
    openFilesHandledRef.current = true;
    setShowWorkspaceFiles(true);
  }, [canReadWorkspace, openFilesParam, setShowWorkspaceFiles]);

  const openSearchModal = useCallback(() => {
    setSearchQuery('');
    setSearchResults([]);
    setShowSearchModal(true);
  }, [setShowSearchModal]);

  const handleOpenModelPicker = useCallback(async () => {
    setShowModels(true);
    const cached = await listModels().catch(() => ({ connections: [], models: [], routes: [] }));
    setModelCatalog(cached);
    void listModels({ forceRefresh: true })
      .then((fresh) => {
        if (fresh.models.length > 0 || fresh.routes.length > 0 || fresh.pickerPrefs) {
          setModelCatalog(fresh);
        }
      })
      .catch(() => {
        // Keep cached catalog on transient refresh failure.
      });
  }, [listModels, setModelCatalog, setShowModels]);

  const ensureActiveSessionId = useCallback(
    () =>
      materializeMobileBotDraftSession({
        activeHostId: params.activeHostId,
        botId,
        resolvedSessionId,
        draftModelOverride: params.draftModelOverride,
        projectId,
        guard: sessionGuardRef.current!,
        createBotConversation,
        clearDraftModelOverride: () => setDraftModelOverride(undefined),
        setSessionId,
        onSessionResolved,
      }),
    [
      botId,
      createBotConversation,
      onSessionResolved,
      params.activeHostId,
      params.draftModelOverride,
      projectId,
      resolvedSessionId,
      sessionGuardRef,
      setDraftModelOverride,
      setSessionId,
    ],
  );

  const handleUserSend = useCallback(() => {
    unreadAnchor.clearForActiveSession();
    initialBottom.onUserSend();
    scrollToBottom.onUserSend();
  }, [initialBottom, scrollToBottom, unreadAnchor]);

  return {
    listInstanceKey: initialBottom.listInstanceKey,
    initialScrollIndex,
    maintainScrollAtEnd,
    unreadDividerMessageId: unreadAnchor.unreadDividerMessageId,
    handleUserSend,
    loadingOlder,
    searchQuery,
    searchResults,
    handleSearchQueryChange,
    scrollToBottom,
    chatNav,
    handleScroll,
    handleScrollBeginDrag,
    handleContentSizeChange,
    handleLoadOlder,
    handleSelectSession,
    handleCreateSession,
    ensureActiveSessionId,
    handleOpenModelPicker,
    openSearchModal,
  };
}
