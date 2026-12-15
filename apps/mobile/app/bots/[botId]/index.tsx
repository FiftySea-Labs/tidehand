import { BotHeaderAvatar } from '../../../src/components/avatar/BotHeaderAvatar';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Platform,
  Pressable,
  Text,
  type TextInput,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import type { LegendListRef } from '@legendapp/list';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useIsFocused } from '@react-navigation/native';
import { KeyboardStickyView } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { formatEntityHeaderTitle, resolveClientConnectionIndicator } from '@tidehand/remote-protocol';
import type { MentionCandidate } from '@tidehand/composer-kit';
import { useSplitDetailRoot, useTabletShell } from '../../../src/components/AdaptiveTabletShell';
import { AnchoredHeaderMenu } from '../../../src/components/AnchoredHeaderMenu';
import type { MobileArtifactPreviewPayload } from '../../../src/components/ArtifactPreviewModal';
import { BotChatMessageList } from '../../../src/components/BotChatStreamView';
import type { MobileMemoryReceiptSheetRequest } from '../../../src/components/MemoryReadsFooter';
import type { BotChatComposerQuote } from '../../../src/components/bot-chat/BotChatComposerAttachmentsBar';
import { BotChatScreenModals } from '../../../src/components/bot-chat/BotChatScreenModals';
import { ChatNavigationSheet } from '../../../src/components/ChatNavigationSheet';
import { ConnectionDot } from '../../../src/components/ConnectionDot';
import { mobileToast, useMobileToastKeyboardAnchor } from '../../../src/components/toast';
import {
  collectScopedSessionRunIds,
  filterInlineBotAttentions,
  resolveMobileBotActiveStreamState,
} from '../../../src/features/attention/lineageHelpers';
import { resolveMobileContextGauge } from '../../../src/features/bots/bot-inspector-helpers';
import { useBotSessionContextSnapshot } from '../../../src/features/bots/useBotSessionContextSnapshot';
import { createInitialBottomScrollTracker } from '../../../src/features/bots/initialScrollBottom';
import { useMobileChatNavigation } from '../../../src/features/bots/useMobileChatNavigation';
import { useBotChatKeyCommands } from '../../../src/features/bots/useBotChatKeyCommands';
import { useKeyCommand } from '../../../src/features/keyboard/useKeyCommand';
import { MobileChatNavPill } from '../../../src/components/MobileChatNavPill';
import { useKeyboardHeight } from '../../../src/components/KeyboardAwareBottomSheet';
import { LiquidGlassSurface } from '../../../src/components/LiquidGlassSurface';
import { useBotTrustUpgradeHandler } from '../../../src/components/PermissionPolicyPicker';
import { Reicon } from '../../../src/components/Reicon';
import { useAdaptiveLayout } from '../../../src/components/ResponsiveLayout';
import { useRetainedModalValue } from '../../../src/components/SafeModal';
import { useRemoteActions } from '../../../src/context/RemoteAppContext';
import { shouldSettleRouteInit } from '../../../src/context/remote-app/activeRunSyncHelpers';
import { resolveComposerInputMetrics } from '../../../src/features/composer/composerInputMetrics';
import { makeBotDraftKey } from '../../../src/features/composer/draftStore';
import { usePersistedDraft } from '../../../src/features/composer/usePersistedDraft';
import { useMobileComposerKit } from '../../../src/features/composer/useMobileComposerKit';
import { createModalTransitionController } from '../../../src/features/ui/modalTransition';
import {
  useAttentionStore,
  useBotConversations,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
  useSessionHasMore,
  useSessionMessages,
} from '../../../src/stores/remoteStores';
import type {
  MobileAsyncBotTask,
  MobileChatAttachment,
  MobileChatMessage,
  MobileConversationItem,
  MobileModelCatalog,
} from '../../../src/features/bots/botChatStore';
import type {
  MobileControlActionRecord,
  MobileRewindPreview,
  MobileRunInspectDetail,
} from '../../../src/features/bots/controlAndInsightsStore';
import { formatEffortLabel } from '../../../src/features/bots/modelSelection';
import { useMobileBotModelState } from '../../../src/features/bots/sessionModelPickerLogic';
import { createSessionSwitchGuard, type SessionSwitchGuard } from '../../../src/features/bots/sessionSwitchGuard';
import { computeBotHeaderRunSummary } from '../../../src/features/bots/bot-chat-helpers';
import { useBotAttachmentMedia } from '../../../src/features/bots/useBotAttachmentMedia';
import { BotChatFloatingComposerBody } from '../../../src/features/bots/BotChatFloatingComposerBody';
import { useBotChatResourceActions } from '../../../src/features/bots/useBotChatResourceActions';
import { useBotChatSlashAndSend } from '../../../src/features/bots/useBotChatSlashAndSend';
import { buildBotHeaderMenuItems, useBotMessageRowActions } from '../../../src/features/bots/useBotMessageRowActions';
import { useAutoMarkSessionRead } from '../../../src/features/inbox/useAutoMarkSessionRead';
import type {
  MobileArtifactRecord,
  MobileTurnChangeSetDetail,
  MobileTurnChangeSetSummary,
} from '../../../src/features/files/diffAndFilesStore';
import type { MobileScheduleSummary } from '../../../src/features/flows/flowStore';
import {
  canChatWithBot,
  canCreateBotSession,
  canDownloadAttachmentsOnHost,
  canEditBotOnHost,
  canEditSchedulesOnHost,
  canInspectCapabilitiesOnHost,
  canReadBotWorkspace,
  canSwitchBotModel,
  canUndoBotTurnChanges,
  canUploadBotAttachment,
  canWriteBotMemoryOnHost,
  formatRemoteErrorMessage,
  isOwnerAcl,
} from '../../../src/features/security/aclPermissions';
import { tMobile } from '../../../src/i18n';
import { useMobileTheme } from '../../../src/theme/ThemeProvider';
import { MobileChatTopScrim } from '../../../src/components/MobileChatTopScrim';
import { resolveMobileChatTopScrimHeight } from '../../../src/features/bots/mobileChatChromeLayers';
import { botChatScreenStyles as styles } from '../../../src/features/bots/botChatScreenStyles';

export default function BotChatScreen() {
  const {
    botId,
    sessionId: initialSessionParam,
    send: initialSend,
    mode: devMode,
    openFiles: openFilesParam,
    inspector: inspectorParam,
  } = useLocalSearchParams<{
    botId: string;
    sessionId?: string;
    send?: string;
    mode?: string;
    openFiles?: string;
    inspector?: string;
  }>();
  const router = useRouter();
  const isFocused = useIsFocused();
  const insets = useSafeAreaInsets();
  const adaptive = useAdaptiveLayout();
  const shell = useTabletShell();
  useSplitDetailRoot();
  const { theme, setMode } = useMobileTheme();
  const { language, connectionState, effectiveAcl, hostCapabilities, activeHostId } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      connectionState: s.connectionState,
      effectiveAcl: s.effectiveAcl,
      hostCapabilities: s.hostCapabilities,
      activeHostId: s.activeHost?.hostId,
    })),
  );
  const { bots, botGroups } = useRosterStore(
    useShallow((s) => ({
      bots: s.bots,
      botGroups: s.botGroups,
    })),
  );
  const { flows, schedules } = useFlowStore(
    useShallow((s) => ({
      flows: s.flows,
      schedules: s.schedules,
    })),
  );
  const attentions = useAttentionStore((s) => s.attentions);
  const {
    loadBotConversation,
    createBotConversation,
    markConversationRead,
    setConversationPlanMode,
    setConversationModelOverride,
    exportConversationMarkdown,
    getMentionCatalog,
    searchBotConversations,
    sendBotMessage,
    retryOutboxMessage,
    cancelOutboxMessage,
    retryBotMessage,
    editAndResendBotMessage,
    steerOrQueueBotMessage,
    updateQueuedMessage,
    reorderQueuedMessages,
    promoteQueuedToSteer,
    resumePausedQueue,
    cancelRun,
    listModels,
    listControlActions,
    undoControlAction,
    sendProactiveFeedbackAction,
    getConversationContext,
    compactConversation,
    listArchivedConversations,
    inspectRunDetail,
    listBotTasks,
    cancelBotTask,
    respondAttention,
    getAttentionFullPayload,
    submitA2uiAction,
    respondSwitchOffer,
    listWorkspaceFiles,
    listWorkspaceTree,
    readWorkspaceFile,
    readWorkspaceImage,
    listSystemSkills,
    inspectSkill,
    listTurnChanges,
    getTurnChangeDetail,
    applyTurnChangeAction,
    listRunArtifacts,
    downloadArtifact,
    downloadAttachment,
  } = useRemoteActions();

  const [sessionId, setSessionId] = useState<string | undefined>(initialSessionParam);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [showSessions, setShowSessions] = useState(false);
  const [showModels, setShowModels] = useState(false);
  const [showWorkspaceFiles, setShowWorkspaceFiles] = useState(false);
  const [activeDelegations, setActiveDelegations] = useState<MobileAsyncBotTask[]>([]);
  const [delegationsExpanded, setDelegationsExpanded] = useState(false);
  const [showHeaderMenu, setShowHeaderMenu] = useState(false);
  const [showInspector, setShowInspector] = useState(false);
  const [inspectorInitialTab, setInspectorInitialTab] = useState<'overview' | 'memory' | 'activity' | undefined>(
    undefined,
  );
  const [memoryReceiptRequest, setMemoryReceiptRequest] = useState<MobileMemoryReceiptSheetRequest | null>(null);
  const [showCapabilities, setShowCapabilities] = useState(false);
  const [capabilitiesInitialTab, setCapabilitiesInitialTab] = useState<'mcp' | 'skills' | undefined>(undefined);
  const [showEditBot, setShowEditBot] = useState(false);
  const [showAddSchedule, setShowAddSchedule] = useState(false);
  const [editingSchedule, setEditingSchedule] = useState<MobileScheduleSummary | null>(null);
  const [sideQuestionAnchor, setSideQuestionAnchor] = useState<MobileChatMessage | null>(null);
  const [sideQuestionInput, setSideQuestionInput] = useState('');
  const [sideQuestionAnswer, setSideQuestionAnswer] = useState<string | null>(null);
  const [sideQuestionBusy, setSideQuestionBusy] = useState(false);
  const [showCreateGroupFromBot, setShowCreateGroupFromBot] = useState(false);
  const [archivedConversations, setArchivedConversations] = useState<MobileConversationItem[]>([]);
  const [controlActions, setControlActions] = useState<MobileControlActionRecord[]>([]);
  const [rewindPreview, setRewindPreview] = useState<MobileRewindPreview | null>(null);
  const [committingRewind, setCommittingRewind] = useState(false);
  const [showRunDetail, setShowRunDetail] = useState(false);
  const [loadingRunDetail, setLoadingRunDetail] = useState(false);
  const [runDetail, setRunDetail] = useState<MobileRunInspectDetail | null>(null);
  const [turnChanges, setTurnChanges] = useState<MobileTurnChangeSetSummary[]>([]);
  const [diffDetail, setDiffDetail] = useState<MobileTurnChangeSetDetail | null>(null);
  const [showDiffModal, setShowDiffModal] = useState(false);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [modelCatalog, setModelCatalog] = useState<MobileModelCatalog | null>(null);
  const [composerFocused, setComposerFocused] = useState(false);
  const composerInputMetrics = useMemo(
    () => resolveComposerInputMetrics(theme.typography.base, Platform.OS),
    [theme.typography.base],
  );
  const [showAttachSheet, setShowAttachSheet] = useState(false);
  const [quotedMessage, setQuotedMessage] = useState<BotChatComposerQuote | null>(null);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [showSearchModal, setShowSearchModal] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<
    Array<{ sessionId: string; messageId?: string; snippet: string; title?: string }>
  >([]);
  const [artifactsByRun, setArtifactsByRun] = useState<Record<string, MobileArtifactRecord[]>>({});
  const [artifactDownloadProgress, setArtifactDownloadProgress] = useState<{
    artifactId: string;
    percent: number;
  } | null>(null);
  const [artifactPreview, setArtifactPreview] = useState<MobileArtifactPreviewPayload | null>(null);

  const sentInitialRef = useRef<string | null>(null);
  const listRef = useRef<LegendListRef | null>(null);
  const inputRef = useRef<TextInput | null>(null);
  const nearBottomRef = useRef(true);
  const initialScrollRef = useRef(createInitialBottomScrollTracker());
  const requestedArtifactRunIdsRef = useRef<Set<string>>(new Set());
  const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchSeqRef = useRef(0);
  const sessionGuardRef = useRef<SessionSwitchGuard | null>(null);
  sessionGuardRef.current ??= createSessionSwitchGuard();
  const modalTransitionRef = useRef(createModalTransitionController());
  const [retainedSideQuestionAnchor, clearRetainedSideQuestionAnchor] = useRetainedModalValue(sideQuestionAnchor);

  useEffect(() => {
    if (!__DEV__ || !devMode) return;
    if (devMode === 'dark' || devMode === 'light' || devMode === 'auto') {
      setMode(devMode);
    }
  }, [devMode, setMode]);

  useEffect(() => {
    return () => {
      sessionGuardRef.current?.invalidate();
      modalTransitionRef.current.cancel();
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

  const bot = bots.find((b) => b.id === botId);
  const handleUpgradeBotTrusted = useBotTrustUpgradeHandler(bot);
  const ownerAccess = isOwnerAcl(effectiveAcl);
  const canChat = canChatWithBot(effectiveAcl, botId);
  const canCreateSession = canCreateBotSession(effectiveAcl, botId);
  const canUploadAttach = canUploadBotAttachment(effectiveAcl, botId);
  const canSwitchModel = canSwitchBotModel(effectiveAcl, botId);
  const canReadWorkspace = canReadBotWorkspace(effectiveAcl, botId);
  const canUndoDiff = canUndoBotTurnChanges(effectiveAcl, botId);
  const allowDownloadAttach = canDownloadAttachmentsOnHost(effectiveAcl, hostCapabilities);
  const allowEditBot = canEditBotOnHost(effectiveAcl, bot, hostCapabilities);
  const allowCreateSchedule = canEditSchedulesOnHost(effectiveAcl, hostCapabilities);
  const allowWriteMemory = canWriteBotMemoryOnHost(effectiveAcl, botId, hostCapabilities);
  const allowManageV1 = hostCapabilities.has('mobile-manage-v1');
  const conversations = useBotConversations(botId);
  const defaultChatSessionId = useMemo(
    () =>
      conversations.find((c) => !c.archived && (!c.purpose || c.purpose === 'chat'))?.id ??
      conversations.find((c) => !c.archived)?.id ??
      conversations[0]?.id,
    [conversations],
  );
  const resolvedSessionId = sessionId ?? initialSessionParam ?? defaultChatSessionId;
  const draftKey = useMemo(() => (botId ? makeBotDraftKey(botId, resolvedSessionId) : ''), [botId, resolvedSessionId]);
  const [draft, setDraft] = usePersistedDraft(activeHostId, draftKey);
  const activeConversation = useMemo(
    () => conversations.find((c) => c.id === resolvedSessionId),
    [conversations, resolvedSessionId],
  );
  const messages = useSessionMessages(resolvedSessionId);
  const hasMore = useSessionHasMore(resolvedSessionId);
  // Subscribe only to active run ID + status here so per-token text deltas
  // stay isolated inside BotLiveStreamFooter and never re-render BotChatScreen.
  const activeStreamMeta = useRunStreamStore(
    useShallow((s) => {
      const stream = resolvedSessionId ? s.activeRunsBySession[resolvedSessionId] : undefined;
      return { runId: stream?.runId, status: stream?.status };
    }),
  );
  const activeStreamRunId = activeStreamMeta.runId;
  const inlineAttentions = useMemo(
    () => filterInlineBotAttentions({ attentions, botId, sessionId: resolvedSessionId, activeStreamRunId, messages }),
    [activeStreamRunId, attentions, botId, messages, resolvedSessionId],
  );
  const scopedSessionRunIds = useMemo(
    () => collectScopedSessionRunIds(activeStreamRunId, messages),
    [activeStreamRunId, messages],
  );
  const activeStreamState = useMemo(
    () => resolveMobileBotActiveStreamState({ streamStatus: activeStreamMeta.status, inlineAttentions }),
    [activeStreamMeta.status, inlineAttentions],
  );
  const isStreaming = activeStreamState.isStreaming;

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
  }, [allowManageV1, botId, isStreaming, listBotTasks, messages.length, resolvedSessionId]);

  const fallbackMentionItems = useMemo<MentionCandidate[]>(() => {
    const out: MentionCandidate[] = [];
    for (const peer of bots) {
      if (peer.archived || peer.id === botId) continue;
      out.push({ kind: 'bot', id: peer.id, label: peer.name, subtitle: peer.summary || peer.role });
    }
    for (const flow of flows) {
      if (flow.archived) continue;
      out.push({ kind: 'flow', id: flow.id, label: flow.name });
    }
    for (const conv of conversations.slice(0, 10)) {
      if (conv.archived || conv.id === resolvedSessionId) continue;
      out.push({ kind: 'session', id: conv.id, label: conv.title, updatedAt: conv.updatedAt });
    }
    return out;
  }, [bots, botId, flows, conversations, resolvedSessionId]);

  const activeFlowsForSchedule = useMemo(() => flows.filter((f) => !f.archived), [flows]);
  const scheduleDefaultTarget = useMemo<{ mode: 'bot'; targetId: string } | undefined>(
    () => (editingSchedule ? undefined : botId ? { mode: 'bot', targetId: botId } : undefined),
    [botId, editingSchedule],
  );

  const [composerDockHeight, setComposerDockHeight] = useState(72);
  const composerClosedBottom = Math.max(insets.bottom - 2, 12) + composerDockHeight;
  useMobileToastKeyboardAnchor('bot-chat', isFocused ? composerClosedBottom : 0, isFocused ? composerDockHeight : 0);

  const flashNotice = useCallback((text: string) => {
    mobileToast.neutral(text);
  }, []);

  const {
    attachments,
    setAttachments,
    attachedLocation,
    setAttachedLocation,
    locationEnabled,
    showScreenshotPill,
    dismissScreenshotPill,
    voiceListening,
    stagedMentionAttachments,
    stagedAttachmentMimeById,
    readyAttachmentIds,
    hasUploadingAttachment,
    handleAttachLocation,
    handleAttachRecentScreenshot,
    handlePickAndUpload,
    handlePastedFiles,
    handlePasteError,
    retryAttachment,
    removeAttachment,
    handleVoiceToggle,
  } = useBotAttachmentMedia({
    botId,
    activeHostId,
    language,
    canChat,
    effectiveAcl,
    sessionVisibility: activeConversation?.visibility,
    hostCapabilities,
    inputRef,
    setDraft,
    setSessionId,
    setShowAttachSheet,
    flashNotice,
  });

  const composerKit = useMobileComposerKit({
    hostId: activeHostId ?? undefined,
    botId,
    isGroupChat: false,
    draft,
    setDraft,
    fallbackItems: fallbackMentionItems,
    stagedAttachments: stagedMentionAttachments,
    fetchCatalog: getMentionCatalog,
  });

  const msgActions = useBotMessageRowActions({
    botId,
    botName: bot?.name,
    conversationTitle: activeConversation?.title,
    messages,
    resolvedSessionId,
    activeHostId,
    language,
    inputRef,
    setQuotedMessage,
    setEditingMessageId,
    restoreComposerState: composerKit.restoreComposerState,
    retryBotMessage,
    flashNotice,
  });

  useAutoMarkSessionRead({
    isFocused,
    online: connectionState.kind === 'online',
    entityId: botId,
    sessionId: resolvedSessionId,
    session: activeConversation,
    markRead: markConversationRead,
  });

  // Preload archived conversations when opening the session switcher sheet so the Archived tab is populated.
  useEffect(() => {
    if (!showSessions || !botId) return;
    let cancelled = false;
    void listArchivedConversations(botId)
      .then((rows) => {
        if (!cancelled) setArchivedConversations(rows);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [showSessions, botId, listArchivedConversations]);

  const hasDraftPayload = Boolean(
    draft.trim() || readyAttachmentIds.length || composerKit.trayContextRefs.length || attachedLocation,
  );
  const canSend = hasDraftPayload && !hasUploadingAttachment;

  const { draftModelOverride, setDraftModelOverride, resolvedModelSelection, selectedModelKey, setSelectedModelKey } =
    useMobileBotModelState({
      botId,
      resolvedSessionId,
      sessionOverride: activeConversation?.modelOverride,
      botSelection: bot?.selection,
      catalog: modelCatalog,
      language,
    });

  const anyModalOpen =
    showSessions ||
    showModels ||
    showWorkspaceFiles ||
    showHeaderMenu ||
    showInspector ||
    showCapabilities ||
    showEditBot ||
    showAddSchedule ||
    Boolean(sideQuestionAnchor) ||
    showCreateGroupFromBot ||
    showSearchModal ||
    Boolean(msgActions.actionMenuMsg) ||
    msgActions.share.choiceVisible ||
    showAttachSheet ||
    Boolean(memoryReceiptRequest) ||
    Boolean(rewindPreview) ||
    showRunDetail ||
    showDiffModal ||
    Boolean(artifactPreview);

  // Clear composer focus cleanly when a modal takes over so the active-composer bar hides on dismiss.
  useEffect(() => {
    if (anyModalOpen && composerFocused) {
      setComposerFocused(false);
    }
  }, [anyModalOpen, composerFocused]);

  const chatKeyboardHeight = useKeyboardHeight(!anyModalOpen);

  // Keep bottom messages visible above the composer when the software keyboard rises.
  useEffect(() => {
    if (chatKeyboardHeight > 0 && nearBottomRef.current) {
      const t1 = setTimeout(() => {
        listRef.current?.scrollToEnd({ animated: false });
      }, 90);
      const t2 = setTimeout(() => {
        listRef.current?.scrollToEnd({ animated: true });
      }, 240);
      return () => {
        clearTimeout(t1);
        clearTimeout(t2);
      };
    }
  }, [chatKeyboardHeight]);

  // Sequence modal-to-modal handoffs deterministically via native `onDismiss` instead of blind timers.
  const queueModalAfterDismiss = useCallback((openNext: () => void) => {
    modalTransitionRef.current.scheduleAfterDismiss(openNext);
  }, []);

  const handleModalDismissed = useCallback(() => {
    modalTransitionRef.current.notifyDismissed();
  }, []);

  // Preload model catalog for active composer strip, inspector top summary, and model picker.
  useEffect(() => {
    if (!botId || connectionState.kind !== 'online') return;
    let cancelled = false;
    void listModels()
      .then((catalog) => {
        if (!cancelled) setModelCatalog(catalog);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [botId, connectionState.kind, listModels]);

  // Load and refresh session context snapshot for the active composer strip and inspector,
  // including live throttled (~1200ms) refreshes whenever `run.usage` arrives for this session.
  const ctxVersionKey = `${bot?.version ?? 0}:${messages.length}:${isStreaming ? 1 : 0}`;
  const { sessionContextSnap, setSessionContextSnap } = useBotSessionContextSnapshot({
    activeHostId,
    botId,
    sessionId: resolvedSessionId,
    isOnline: connectionState.kind === 'online',
    connectionKind: connectionState.kind,
    versionKey: ctxVersionKey,
    getConversationContext,
  });

  useEffect(() => {
    if (!botId) return;
    const guard = sessionGuardRef.current!;
    const routeKey = `${botId}::${initialSessionParam ?? ''}`;
    const init = guard.beginRouteInit(routeKey);
    if (!init) return;
    if (init.routeChanged) setSessionId(initialSessionParam);
    let cancelled = false;
    void loadBotConversation(botId, initialSessionParam)
      .then((sid) => {
        if (cancelled || !guard.isCurrent(init.seq) || !sid) return;
        if (shouldSettleRouteInit({ sessionId: sid, isOnline: connectionState.kind === 'online' })) {
          guard.markInitSettled(init.seq, routeKey);
        }
        setSessionId(sid);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [botId, connectionState.kind, initialSessionParam, loadBotConversation]);

  const openInspectorSection = useCallback(
    (section: string) => {
      if (section === 'shell') {
        flashNotice(tMobile(language, 'mobile.bots.hostOnlySettingOpenSettings'));
        return;
      }
      if (section === 'capabilities') {
        if (canInspectCapabilitiesOnHost(effectiveAcl, hostCapabilities)) {
          setCapabilitiesInitialTab('skills');
          setShowCapabilities(true);
        } else {
          setShowInspector(true);
        }
        return;
      }
      setShowInspector(true);
    },
    [effectiveAcl, flashNotice, hostCapabilities, language],
  );

  const {
    handleListWorkspaceFiles,
    handleReadWorkspaceFile,
    handleResolveLocalImage,
    handleResolveAttachmentImageUri,
    handleOpenMessageAttachment,
    actionsByRunId,
    handleUndoControlAction,
    handleOpenInspector,
    handleOpenExecutorInspector,
    handleInspectRun,
    handleOpenTriggerDetail,
    changesByMessageId,
    handleOpenDiff,
    handleUndoDiff,
    handleReapplyDiff,
    handlePreviewArtifact,
  } = useBotChatResourceActions({
    botId: botId ?? '',
    resolvedSessionId,
    activeHostId,
    language,
    effectiveAcl,
    hostCapabilities,
    allowDownloadAttach,
    canUndoDiff,
    messages,
    isStreaming,
    turnChanges,
    controlActions,
    requestedArtifactRunIdsRef,
    flashNotice,
    setTurnChanges,
    setControlActions,
    setArtifactsByRun,
    setArtifactPreview,
    setArtifactDownloadProgress,
    setShowInspector,
    openInspectorSection,
    navigateToRoute: (route) => router.push(route as never),
    setArchivedConversations,
    setShowRunDetail,
    setLoadingRunDetail,
    setRunDetail,
    setShowDiffModal,
    setLoadingDiff,
    setDiffDetail,
    listWorkspaceFiles,
    listWorkspaceTree,
    readWorkspaceFile,
    readWorkspaceImage,
    downloadAttachment,
    listTurnChanges,
    listControlActions,
    undoControlAction,
    listArchivedConversations,
    inspectRunDetail,
    getTurnChangeDetail,
    applyTurnChangeAction,
    listRunArtifacts,
    downloadArtifact,
    onOpenScheduleEditor: allowCreateSchedule
      ? (rule) => {
          setEditingSchedule(rule);
          setShowAddSchedule(true);
        }
      : undefined,
  });

  useEffect(() => {
    if (!inspectorParam) return;
    openInspectorSection(inspectorParam);
    router.setParams({ inspector: undefined });
  }, [inspectorParam, openInspectorSection, router]);

  useEffect(() => {
    if (!__DEV__ || !botId || !resolvedSessionId || !initialSend) return;
    const key = `${resolvedSessionId}:${initialSend}`;
    if (sentInitialRef.current === key) return;
    sentInitialRef.current = key;
    void sendBotMessage(botId, resolvedSessionId, initialSend);
  }, [botId, resolvedSessionId, initialSend, sendBotMessage]);

  const sessionScrollKey = botId && resolvedSessionId ? `${botId}:${resolvedSessionId}` : undefined;

  // Land at the latest message when opening a conversation or switching sessions,
  // including when messages arrive asynchronously after the list mounts.
  useEffect(() => {
    const tracker = initialScrollRef.current;
    if (!tracker.onMessagesChange(sessionScrollKey, messages.length)) return;
    nearBottomRef.current = true;
    const rafId = requestAnimationFrame(() => {
      if (!tracker.isSettling()) return;
      listRef.current?.scrollToEnd({ animated: false });
    });
    const t1 = setTimeout(() => {
      if (!tracker.isSettling()) return;
      listRef.current?.scrollToEnd({ animated: false });
    }, 60);
    const t2 = setTimeout(() => {
      if (!tracker.isSettling()) return;
      listRef.current?.scrollToEnd({ animated: false });
    }, 180);
    return () => {
      cancelAnimationFrame(rafId);
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [sessionScrollKey, messages.length]);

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

  const handleBeforeChatNavigate = useCallback(() => {
    initialScrollRef.current.onUserDrag();
    nearBottomRef.current = false;
  }, []);

  const topChromeHeight = insets.top + 56;
  const showComposerStatusStrip = canChat && !anyModalOpen && (chatKeyboardHeight > 0 || composerFocused);
  const composerExtraHeight =
    (attachments.length > 0 || attachedLocation || showScreenshotPill || voiceListening ? 44 : 0) +
    (quotedMessage || editingMessageId ? 40 : 0) +
    (showComposerStatusStrip ? 38 : 0);
  // The list container shrinks by `chatKeyboardHeight`, so `bottomComposerClearance`
  // only needs to clear the floating composer capsule + active status strip above the keyboard.
  const bottomComposerClearance =
    (chatKeyboardHeight > 0 ? 86 : Math.max(insets.bottom, 12) + 94) + composerExtraHeight;
  const isOnline = connectionState.kind === 'online';

  const chatNav = useMobileChatNavigation({
    sessionKey: sessionScrollKey,
    messages: navSourceMessages,
    listRef,
    topChromeHeight,
    topPadding: topChromeHeight + 12,
    bottomClearance: bottomComposerClearance,
    keyboardVisible: chatKeyboardHeight > 0 || anyModalOpen,
    reduceMotion: theme.reduceMotion,
    onBeforeNavigate: handleBeforeChatNavigate,
  });

  const handleScroll = useCallback(
    (ev: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (initialScrollRef.current.isSettling()) {
        nearBottomRef.current = true;
        chatNav.onScroll(ev, { wake: false });
        return;
      }
      const { contentOffset, contentSize, layoutMeasurement } = ev.nativeEvent;
      const distanceFromBottom = contentSize.height - (contentOffset.y + layoutMeasurement.height);
      nearBottomRef.current = distanceFromBottom < 96;
      chatNav.onScroll(ev);
    },
    [chatNav],
  );

  const handleScrollBeginDrag = useCallback(() => {
    initialScrollRef.current.onUserDrag();
    chatNav.onScrollBeginDrag();
  }, [chatNav]);

  const handleContentSizeChange = useCallback(() => {
    if (!initialScrollRef.current.onContentSizeChange(messages.length)) return;
    nearBottomRef.current = true;
    listRef.current?.scrollToEnd({ animated: false });
  }, [messages.length]);

  const handleLoadOlder = useCallback(async () => {
    if (!botId || !resolvedSessionId || loadingOlder || !hasMore) return;
    initialScrollRef.current.onLoadOlder();
    setLoadingOlder(true);
    try {
      await loadBotConversation(botId, resolvedSessionId, { loadOlder: true });
    } finally {
      setLoadingOlder(false);
    }
  }, [botId, hasMore, loadBotConversation, loadingOlder, resolvedSessionId]);

  const handlePickStarterPrompt = useCallback((prompt: string) => {
    setDraft(prompt);
    inputRef.current?.focus();
  }, []);

  const handleOpenMessageAttachmentCb = useCallback(
    (att: MobileChatAttachment, resolvedUri?: string, siblingImages?: readonly MobileChatAttachment[]) =>
      void handleOpenMessageAttachment(att, resolvedUri, siblingImages),
    [handleOpenMessageAttachment],
  );
  const handlePreviewArtifactCb = useCallback(
    (runId: string, artifact: MobileArtifactRecord) => void handlePreviewArtifact(runId, artifact),
    [handlePreviewArtifact],
  );
  const handleOpenDiffCb = useCallback((changeSetId: string) => void handleOpenDiff(changeSetId), [handleOpenDiff]);
  const handleLoadOlderCb = useCallback(() => void handleLoadOlder(), [handleLoadOlder]);
  const handleRetryOutboxMessageCb = useCallback((id: string) => void retryOutboxMessage(id), [retryOutboxMessage]);
  const handleCancelOutboxMessageCb = useCallback((id: string) => void cancelOutboxMessage(id), [cancelOutboxMessage]);

  async function handleSelectSession(targetSessionId: string) {
    setShowSessions(false);
    if (!botId) return;
    const guard = sessionGuardRef.current!;
    const seq = guard.beginManualSwitch();
    setSessionId(targetSessionId);
    nearBottomRef.current = true;
    try {
      const resolved = await loadBotConversation(botId, targetSessionId);
      if (!guard.isCurrent(seq)) return;
      if (resolved && resolved !== targetSessionId) {
        setSessionId(resolved);
      }
    } catch (err) {
      if (!guard.isCurrent(seq)) return;
      flashNotice(formatRemoteErrorMessage(err, language));
    }
  }

  async function handleCreateSession() {
    setShowSessions(false);
    if (!botId) return;
    const guard = sessionGuardRef.current!;
    const seq = guard.beginManualSwitch();
    try {
      const created = await createBotConversation(botId);
      setDraftModelOverride(undefined);
      if (!guard.isCurrent(seq)) return;
      if (created) {
        setSessionId(created.id);
        nearBottomRef.current = true;
      }
    } catch (err) {
      if (!guard.isCurrent(seq)) return;
      flashNotice(formatRemoteErrorMessage(err, language));
    }
  }

  async function handleOpenModelPicker() {
    setShowModels(true);
    const catalog = await listModels().catch(() => ({ connections: [], models: [], routes: [] }));
    setModelCatalog(catalog);
  }

  // Open workspace files sheet once when navigated from Library L2 provenance.
  const openFilesHandledRef = useRef(false);
  useEffect(() => {
    if (openFilesParam === '1' && !openFilesHandledRef.current && canReadBotWorkspace(effectiveAcl, botId)) {
      openFilesHandledRef.current = true;
      setShowWorkspaceFiles(true);
    }
  }, [botId, effectiveAcl, openFilesParam]);

  const {
    handleSelectSlashCommand,
    handleSend,
    sendCommitSeq,
    lastSentText,
    retryingFailedRunId,
    handleRetryFailedRun,
    handleEditFailedUserMessage,
    handleInspectFailedRun,
    handleDismissFailedRun,
  } = useBotChatSlashAndSend({
    botId: botId ?? '',
    bot,
    draft,
    resolvedSessionId,
    activeConversation,
    messages,
    language,
    canChat,
    canSend,
    isStreaming,
    activeStreamRunId,
    quotedMessage,
    editingMessageId,
    readyAttachmentIds,
    attachments,
    attachedLocation,
    composerKit,
    nearBottomRef,
    inputRef,
    ensureActiveSessionId: async () => {
      if (resolvedSessionId) return resolvedSessionId;
      if (!botId) return undefined;
      const guard = sessionGuardRef.current!;
      const seq = guard.beginManualSwitch();
      const created = await createBotConversation(
        botId,
        undefined,
        draftModelOverride ? { modelOverride: draftModelOverride } : undefined,
      );
      setDraftModelOverride(undefined);
      const nextSid = created?.id;
      if (nextSid && guard.isCurrent(seq)) setSessionId(nextSid);
      return nextSid;
    },
    handleOpenModelPicker,
    handleInspectRun,
    flashNotice,
    setDraft,
    setSessionId,
    setAttachments,
    setAttachedLocation,
    setQuotedMessage,
    setEditingMessageId,
    setSideQuestionAnchor,
    setSideQuestionInput,
    setSideQuestionAnswer,
    createBotConversation,
    compactConversation,
    setConversationPlanMode,
    exportConversationMarkdown,
    cancelRun,
    editAndResendBotMessage,
    steerOrQueueBotMessage,
    sendBotMessage,
    retryBotMessage,
  });

  const handleOpenFailedSchedule = useCallback((scheduleId: string) => {
    const matched = useFlowStore.getState().schedules.find((s) => s.id === scheduleId);
    if (!matched) return;
    setEditingSchedule(matched);
    setShowAddSchedule(true);
  }, []);

  useBotChatKeyCommands({
    isFocused,
    anyModalOpen,
    canChat,
    canSend,
    canCreateSession,
    onSend: () => void handleSend(),
    onOpenSearch: () => {
      setSearchQuery('');
      setSearchResults([]);
      setShowSearchModal(true);
    },
    onCreateSession: () => void handleCreateSession(),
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

  return (
    <View style={[styles.screen, { backgroundColor: theme.colors.background }]}>
      <View style={{ flex: 1 }}>
        <View style={{ flex: 1, marginBottom: chatKeyboardHeight }}>
          <BotChatMessageList
            listRef={listRef}
            botId={botId}
            botName={bot?.name}
            sessionId={resolvedSessionId}
            messages={messages}
            initialScrollIndex={messages.length > 0 ? messages.length - 1 : undefined}
            hasMore={hasMore}
            loadingOlder={loadingOlder}
            starterPrompts={bot?.starterPrompts}
            language={language}
            streamingMode={resolvedModelSelection.streamingMode}
            ownerAccess={ownerAccess}
            canChat={canChat}
            canCreateSession={canCreateSession}
            allowManageV1={allowManageV1}
            isStreaming={isStreaming}
            allowDownloadAttach={allowDownloadAttach}
            allowEditSchedule={allowCreateSchedule}
            topPadding={topChromeHeight + 12}
            bottomPadding={bottomComposerClearance}
            artifactsByRun={artifactsByRun}
            artifactDownloadProgress={artifactDownloadProgress}
            changesByMessageId={changesByMessageId}
            actionsByRunId={actionsByRunId}
            inlineAttentions={inlineAttentions}
            inlineAttentionOmitThroughRunIds={scopedSessionRunIds}
            onScroll={handleScroll}
            onScrollBeginDrag={handleScrollBeginDrag}
            onContentSizeChange={handleContentSizeChange}
            onLoadOlder={handleLoadOlderCb}
            onPickStarterPrompt={handlePickStarterPrompt}
            onQuoteMessage={msgActions.handleQuoteMessage}
            onEditMessage={msgActions.handleEditMessage}
            onRegenerateMessage={msgActions.handleRegenerateMessage}
            onOpenMessageMore={msgActions.handleOpenMessageMore}
            onShareMessage={msgActions.handleShareMessage}
            shareSelection={msgActions.share.shareSelection}
            onResolveImageUri={handleResolveAttachmentImageUri}
            onResolveLocalImage={handleResolveLocalImage}
            onOpenAttachment={handleOpenMessageAttachmentCb}
            onDownloadAttachment={downloadAttachment}
            onSubmitA2ui={submitA2uiAction}
            onPreviewArtifact={handlePreviewArtifactCb}
            onOpenDiff={handleOpenDiffCb}
            onUndoControlAction={handleUndoControlAction}
            onOpenMemoryReads={botId ? (reads) => setMemoryReceiptRequest({ kind: 'reads', botId, reads }) : undefined}
            onInspectMemory={
              allowWriteMemory
                ? (targetBotId, memoryId) =>
                    setMemoryReceiptRequest({ kind: 'edit_by_id', botId: targetBotId, memoryId })
                : undefined
            }
            onOpenExecutorInspector={handleOpenExecutorInspector}
            onRetryOutboxMessage={handleRetryOutboxMessageCb}
            onCancelOutboxMessage={handleCancelOutboxMessageCb}
            onRespondAttention={respondAttention}
            onUpgradeTrusted={handleUpgradeBotTrusted}
            onLoadAttentionFullPayload={getAttentionFullPayload}
            onRespondSwitchOffer={respondSwitchOffer}
            onProactiveFeedbackAction={async (input) => {
              if (hostCapabilities.has('proactive-v1')) {
                await sendProactiveFeedbackAction({
                  botId,
                  sessionId: resolvedSessionId,
                  ...input,
                });
              } else if (input.action === 'act' && input.prompt && resolvedSessionId) {
                await sendBotMessage(botId, resolvedSessionId, input.prompt);
              }
            }}
            onUpdateQueuedMessage={updateQueuedMessage}
            onPromoteQueuedToSteer={promoteQueuedToSteer}
            onResumePausedQueue={resumePausedQueue}
            onReorderQueuedMessages={(sid, runIds) => reorderQueuedMessages(botId ?? '', sid, runIds)}
            onCancelRun={cancelRun}
            retryingFailedRunId={retryingFailedRunId}
            hasSessionModelOverride={Boolean(activeConversation?.modelOverride)}
            onResetModelAndRetryFailedRun={
              canChat && botId && resolvedSessionId
                ? (failed) => {
                    void setConversationModelOverride(botId, resolvedSessionId, null)
                      .then(() => handleRetryFailedRun(failed))
                      .catch((err) => flashNotice(formatRemoteErrorMessage(err, language)));
                  }
                : undefined
            }
            onRetryFailedRun={canChat ? handleRetryFailedRun : undefined}
            onEditFailedUserMessage={canChat ? handleEditFailedUserMessage : undefined}
            onOpenSchedule={allowCreateSchedule ? handleOpenFailedSchedule : undefined}
            onInspectFailedRun={handleInspectFailedRun}
            onDismissFailedRun={handleDismissFailedRun}
            onOpenTriggerDetail={handleOpenTriggerDetail}
            onNotice={flashNotice}
            navController={chatNav}
          />
        </View>

        {/* Lightweight top scrim (GPU-native CAGradientLayer on iOS, solid fade fallback elsewhere) */}
        <MobileChatTopScrim height={resolveMobileChatTopScrimHeight(topChromeHeight)} />

        {/* Floating iOS Liquid Glass top bar: back + geometrically centered BOT pill + right actions (P2) */}
        <View pointerEvents="box-none" style={[styles.floatingHeader, { top: insets.top + 8 }]}>
          <Pressable
            onPress={() => {
              if (Platform.OS === 'ios') {
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
              }
              if (shell.geometry.showRail) {
                shell.toggleSidebar();
              } else {
                router.back();
              }
            }}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={
              shell.geometry.showRail ? tMobile(language, 'mobile.base.tabletToggleSidebar') : undefined
            }
            style={styles.headerEdgeControl}
          >
            <LiquidGlassSurface
              cornerRadius={22}
              glassStyle="regular"
              tintColor={theme.glass.tint}
              contentStyle={styles.circleGlassBtn}
            >
              <Reicon name={shell.geometry.showRail ? 'sidebar' : 'back'} color={theme.colors.text} size={18} />
            </LiquidGlassSurface>
          </Pressable>

          <View pointerEvents="box-none" style={[styles.titlePillCenterLayer, { paddingHorizontal: 56 }]}>
            <Pressable onPress={() => setShowSessions(true)} style={styles.titlePillWrap}>
              <LiquidGlassSurface
                cornerRadius={999}
                glassStyle="regular"
                tintColor={theme.glass.tintStrong}
                contentStyle={styles.titlePillContent}
              >
                {(() => {
                  const { runningCount, hasAwaiting, hasErr } = computeBotHeaderRunSummary(conversations, isStreaming);
                  const connIndicator = resolveClientConnectionIndicator(connectionState);
                  const headerTitle = formatEntityHeaderTitle(
                    bot?.name,
                    activeConversation?.title,
                    botId ?? 'BOT',
                    conversations.length > 1,
                  );
                  return (
                    <>
                      {bot ? (
                        <BotHeaderAvatar
                          bot={bot}
                          running={isStreaming || runningCount > 0}
                          waiting={hasAwaiting || activeStreamState.isWaiting}
                          failed={hasErr}
                        />
                      ) : null}
                      <ConnectionDot status={connIndicator.status} size={8} />
                      <Text
                        style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600', flexShrink: 1 }}
                        numberOfLines={1}
                      >
                        {headerTitle}
                      </Text>
                      {runningCount > 0 ? (
                        <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: '600' }}>
                          · {tMobile(language, 'common.session.runningCount', { count: runningCount })}
                        </Text>
                      ) : null}
                    </>
                  );
                })()}
                <Reicon name="chevronDown" color={theme.colors.muted} size={13} boxSize={15} />
              </LiquidGlassSurface>
            </Pressable>
          </View>

          <View style={[styles.headerRightActions, styles.headerEdgeControl]}>
            <Pressable
              onPress={() => {
                if (Platform.OS === 'ios') {
                  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                }
                setShowHeaderMenu(true);
              }}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'common.action.moreActions')}
              testID="chat.headerMoreButton"
            >
              <LiquidGlassSurface
                cornerRadius={20}
                glassStyle="regular"
                tintColor={theme.glass.tint}
                contentStyle={styles.circleGlassBtn}
              >
                <Reicon name="moreHorizontal" color={theme.colors.text} size={18} />
              </LiquidGlassSurface>
            </Pressable>
          </View>
        </View>

        <MobileChatNavPill controller={chatNav} topOffset={topChromeHeight} language={language} />

        {/* Floating iOS Liquid Glass composer capsule — keep KeyboardStickyView mounted and toggle `enabled`
            so opening menus or modals never unmounts/remounts the LiquidGlassSurface. */}
        {(() => {
          const shortEffort = formatEffortLabel(resolvedModelSelection.effort, language, true);
          const composerModelLabel = shortEffort
            ? `${resolvedModelSelection.label} · ${shortEffort}`
            : resolvedModelSelection.label;
          if (msgActions.share.selectMode) return null;
          const composerCtxPct = resolveMobileContextGauge(sessionContextSnap).percent;

          return (
            <KeyboardStickyView
              enabled={!anyModalOpen}
              offset={{ closed: 0, opened: Math.max(insets.bottom - 10, 0) }}
              onLayout={(event) => {
                const h = Math.round(event.nativeEvent.layout.height);
                if (h > 0) setComposerDockHeight(h);
              }}
              style={[
                styles.composerDock,
                {
                  bottom: Math.max(insets.bottom - 2, 12),
                  left: 0,
                  right: 0,
                  paddingHorizontal: adaptive.isWide ? adaptive.horizontalPadding : 16,
                  alignItems: 'center',
                },
              ]}
            >
              <BotChatFloatingComposerBody
                maxWidth={adaptive.isWide ? adaptive.readingMaxWidth : undefined}
                language={language}
                canChat={canChat}
                canSend={canSend}
                canUploadAttach={canUploadAttach}
                canSwitchModel={canSwitchModel}
                isStreaming={isStreaming}
                draft={draft}
                sendCommitSeq={sendCommitSeq}
                lastSentText={lastSentText}
                inputRef={inputRef}
                composerInputMetrics={composerInputMetrics}
                composerKit={composerKit}
                stagedAttachmentMimeById={stagedAttachmentMimeById}
                quotedMessage={quotedMessage}
                editingMessageId={editingMessageId}
                voiceListening={voiceListening}
                showScreenshotPill={showScreenshotPill}
                attachedLocation={attachedLocation}
                attachments={attachments}
                activeDelegations={activeDelegations}
                delegationsExpanded={delegationsExpanded}
                showComposerStatusStrip={showComposerStatusStrip}
                resolvedModelUnavailable={resolvedModelSelection.unavailable}
                isSessionModelOverride={resolvedModelSelection.source === 'session'}
                composerModelLabel={composerModelLabel}
                sessionContextSnap={sessionContextSnap}
                composerCtxPct={composerCtxPct}
                onClearQuoteOrEdit={() => {
                  setQuotedMessage(null);
                  setEditingMessageId(null);
                }}
                onToggleVoice={() => void handleVoiceToggle()}
                onAttachRecentScreenshot={() => void handleAttachRecentScreenshot()}
                onDismissScreenshotPill={dismissScreenshotPill}
                onClearLocation={() => setAttachedLocation(null)}
                onRetryAttachment={retryAttachment}
                onRemoveAttachment={removeAttachment}
                onToggleDelegationsExpanded={() => setDelegationsExpanded((v) => !v)}
                onCancelDelegationTask={(taskId) => {
                  void cancelBotTask(taskId)
                    .then(() => setActiveDelegations((prev) => prev.filter((t) => t.id !== taskId)))
                    .catch(() => {});
                }}
                onSelectSlashCommand={handleSelectSlashCommand}
                onOpenModelPicker={() => void handleOpenModelPicker()}
                onOpenInspector={() => void handleOpenInspector()}
                onOpenAttachSheet={() => setShowAttachSheet(true)}
                onPasteFiles={(files) => void handlePastedFiles(files)}
                onPasteError={handlePasteError}
                onComposerFocusChange={setComposerFocused}
                onSend={() => void handleSend()}
              />
            </KeyboardStickyView>
          );
        })()}
      </View>

      <AnchoredHeaderMenu
        visible={showHeaderMenu}
        topOffset={insets.top + 56}
        items={buildBotHeaderMenuItems({
          language,
          showWorkspaceFiles: Boolean(bot?.hasWorkspace && canReadWorkspace),
          canSwitchModel,
          onOpenInspector: () => void handleOpenInspector(),
          onOpenSearch: () => {
            setSearchQuery('');
            setSearchResults([]);
            setShowSearchModal(true);
          },
          onOpenFiles: () => setShowWorkspaceFiles(true),
          onOpenModelPicker: () => void handleOpenModelPicker(),
        })}
        onClose={() => setShowHeaderMenu(false)}
        testID="chat.headerMoreMenu"
      />

      <BotChatScreenModals
        botId={botId}
        bot={bot}
        bots={bots}
        botGroups={botGroups}
        activeFlowsForSchedule={activeFlowsForSchedule}
        schedules={schedules}
        scheduleDefaultTarget={scheduleDefaultTarget}
        conversations={conversations}
        archivedConversations={archivedConversations}
        setArchivedConversations={setArchivedConversations}
        resolvedSessionId={resolvedSessionId}
        setSessionId={setSessionId}
        draft={draft}
        setDraft={setDraft}
        language={language}
        hostKey={activeHostId ?? 'none'}
        isOnline={isOnline}
        onListSystemSkills={listSystemSkills}
        onInspectSkill={inspectSkill}
        effectiveAcl={effectiveAcl}
        hostCapabilities={hostCapabilities}
        ownerAccess={ownerAccess}
        canChat={canChat}
        canCreateSession={canCreateSession}
        canSwitchModel={canSwitchModel}
        canReadWorkspace={canReadWorkspace}
        canUndoDiff={canUndoDiff}
        allowEditBot={allowEditBot}
        allowCreateSchedule={allowCreateSchedule}
        allowWriteMemory={allowWriteMemory}
        allowManageV1={allowManageV1}
        isStreaming={isStreaming}
        router={router}
        inputRef={inputRef}
        nearBottomRef={nearBottomRef}
        sessionGuardRef={sessionGuardRef}
        flashNotice={flashNotice}
        queueModalAfterDismiss={queueModalAfterDismiss}
        handleModalDismissed={handleModalDismissed}
        showSessions={showSessions}
        setShowSessions={setShowSessions}
        onSelectSession={(sid) => void handleSelectSession(sid)}
        onCreateSession={() => void handleCreateSession()}
        showModels={showModels}
        setShowModels={setShowModels}
        modelCatalog={modelCatalog}
        resolvedModelSelection={resolvedModelSelection}
        selectedModelKey={selectedModelKey}
        setSelectedModelKey={setSelectedModelKey}
        draftModelOverride={draftModelOverride}
        setDraftModelOverride={setDraftModelOverride}
        onOpenModelPicker={() => void handleOpenModelPicker()}
        showDiffModal={showDiffModal}
        setShowDiffModal={setShowDiffModal}
        diffDetail={diffDetail}
        loadingDiff={loadingDiff}
        onUndoDiff={handleUndoDiff}
        onReapplyDiff={handleReapplyDiff}
        artifactPreview={artifactPreview}
        setArtifactPreview={setArtifactPreview}
        actionMenuMsg={msgActions.actionMenuMsg}
        retainedActionMenuMsg={msgActions.retainedActionMenuMsg}
        setActionMenuMsg={msgActions.setActionMenuMsg}
        clearRetainedActionMenuMsg={msgActions.clearRetainedActionMenuMsg}
        onInspectRun={(rid) => void handleInspectRun(rid)}
        showSearchModal={showSearchModal}
        setShowSearchModal={setShowSearchModal}
        searchQuery={searchQuery}
        searchResults={searchResults}
        onSearchQueryChange={handleSearchQueryChange}
        showWorkspaceFiles={showWorkspaceFiles}
        setShowWorkspaceFiles={setShowWorkspaceFiles}
        onListWorkspaceFiles={handleListWorkspaceFiles}
        onReadWorkspaceFile={handleReadWorkspaceFile}
        showInspector={showInspector}
        setShowInspector={setShowInspector}
        sessionContextSnap={sessionContextSnap}
        setSessionContextSnap={setSessionContextSnap}
        showEditBot={showEditBot}
        setShowEditBot={setShowEditBot}
        showCapabilities={showCapabilities}
        setShowCapabilities={setShowCapabilities}
        capabilitiesInitialTab={capabilitiesInitialTab}
        setCapabilitiesInitialTab={setCapabilitiesInitialTab}
        showAddSchedule={showAddSchedule}
        setShowAddSchedule={setShowAddSchedule}
        editingSchedule={editingSchedule}
        setEditingSchedule={setEditingSchedule}
        sideQuestionAnchor={sideQuestionAnchor}
        retainedSideQuestionAnchor={retainedSideQuestionAnchor}
        setSideQuestionAnchor={setSideQuestionAnchor}
        clearRetainedSideQuestionAnchor={clearRetainedSideQuestionAnchor}
        sideQuestionInput={sideQuestionInput}
        setSideQuestionInput={setSideQuestionInput}
        sideQuestionAnswer={sideQuestionAnswer}
        setSideQuestionAnswer={setSideQuestionAnswer}
        sideQuestionBusy={sideQuestionBusy}
        setSideQuestionBusy={setSideQuestionBusy}
        showCreateGroupFromBot={showCreateGroupFromBot}
        setShowCreateGroupFromBot={setShowCreateGroupFromBot}
        rewindPreview={rewindPreview}
        setRewindPreview={setRewindPreview}
        committingRewind={committingRewind}
        setCommittingRewind={setCommittingRewind}
        showRunDetail={showRunDetail}
        setShowRunDetail={setShowRunDetail}
        loadingRunDetail={loadingRunDetail}
        runDetail={runDetail}
        showAttachSheet={showAttachSheet}
        setShowAttachSheet={setShowAttachSheet}
        memoryReceiptRequest={memoryReceiptRequest}
        setMemoryReceiptRequest={setMemoryReceiptRequest}
        inspectorInitialTab={inspectorInitialTab}
        setInspectorInitialTab={setInspectorInitialTab}
        locationEnabled={locationEnabled}
        onPickAttachment={(kind) => void handlePickAndUpload(kind)}
        onAttachLocation={(precision) => void handleAttachLocation(precision)}
        shareController={msgActions.share}
        onResolveImageUri={handleResolveAttachmentImageUri}
        onOpenComposerShortcut={(mode) =>
          mode === 'slash' ? composerKit.openSlashTrigger() : composerKit.openMentionTrigger()
        }
      />

      <ChatNavigationSheet
        controller={chatNav}
        language={language}
        hasMore={hasMore}
        loadingOlder={loadingOlder}
        onLoadOlder={handleLoadOlderCb}
      />
    </View>
  );
}
