import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type TextInput, View } from 'react-native';
import type { LegendListRef } from '@legendapp/list';
import { useRouter } from 'expo-router';
import { useIsFocused } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import type { MentionCandidate, StructuredContextRef } from '@tidehand/composer-kit';
import { useTabletShell } from '../../components/AdaptiveTabletShell';
import { AnchoredHeaderMenu } from '../../components/AnchoredHeaderMenu';
import type { MobileArtifactPreviewPayload } from '../../components/ArtifactPreviewModal';
import { BotChatMessageList } from '../../components/BotChatStreamView';
import { useBotTextSelection } from './useBotTextSelection';
import type { MobileMemoryReceiptSheetRequest } from '../../components/MemoryReadsFooter';
import type { BotChatComposerQuote } from '../../components/bot-chat/BotChatComposerAttachmentsBar';
import { BotChatFloatingHeader } from '../../components/bot-chat/BotChatFloatingHeader';
import { BotChatScreenModals } from '../../components/bot-chat/BotChatScreenModals';
import { ChatNavigationSheet } from '../../components/ChatNavigationSheet';
import { mobileToast, useMobileToastKeyboardAnchor } from '../../components/toast';
import {
  collectScopedSessionRunIds,
  filterInlineBotAttentions,
  resolveMobileBotActiveStreamState,
} from '../../features/attention/lineageHelpers';
import { useBotSessionContextSnapshot } from '../../features/bots/useBotSessionContextSnapshot';
import { useBotChatKeyCommands } from '../../features/bots/useBotChatKeyCommands';
import { MobileChatNavPill } from '../../components/MobileChatNavPill';
import { MobileScrollToBottomButton } from '../../components/MobileScrollToBottomButton';
import { useKeyboardHeight } from '../../components/KeyboardAwareBottomSheet';
import { useEmbeddedBotChatNavigation } from './useEmbeddedBotChatNavigation';
import { useBotTrustUpgradeHandler } from '../../components/PermissionPolicyPicker';
import { useAdaptiveLayout } from '../../components/ResponsiveLayout';
import { useRemoteActions } from '../../context/RemoteAppContext';
import { resolveBottomComposerClearance } from '../../features/composer/composerMultilineLayout';
import { makeBotDraftKey } from '../../features/composer/draftStore';
import { usePersistedDraft } from '../../features/composer/usePersistedDraft';
import { useMobileComposerKit } from '../../features/composer/useMobileComposerKit';
import { createModalTransitionController } from '../../features/ui/modalTransition';
import {
  useAttentionStore,
  useBotConversations,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
  useSessionHasMore,
  useSessionMessages,
} from '../../stores/remoteStores';
import { buildBotFallbackMentionItems, resolveDefaultBotChatSessionId } from './botFallbackMentions';
import { hasMobilePendingAskUser } from './botComposerSendMode';
import {
  isDraftNewSessionId,
  type MobileAsyncBotTask,
  type MobileConversationItem,
  type MobileModelCatalog,
} from '../../features/bots/botChatStore';
import type {
  MobileControlActionRecord,
  MobileRewindPreview,
  MobileRunInspectDetail,
} from '../../features/bots/controlAndInsightsStore';
import { useMobileBotModelState } from '../../features/bots/sessionModelPickerLogic';
import { createSessionSwitchGuard, type SessionSwitchGuard } from '../../features/bots/sessionSwitchGuard';
import { useBotAttachmentMedia } from '../../features/bots/useBotAttachmentMedia';
import { BotChatFloatingComposerDock } from './BotChatFloatingComposerDock';
import { useBotChatResourceActions } from '../../features/bots/useBotChatResourceActions';
import { useBotChatSlashAndSend } from '../../features/bots/useBotChatSlashAndSend';
import { useBotChatStableCallbacks } from '../../features/bots/useBotChatStableCallbacks';
import { buildBotHeaderMenuItems, useBotMessageRowActions } from '../../features/bots/useBotMessageRowActions';
import { useAutoMarkSessionRead } from '../../features/inbox/useAutoMarkSessionRead';
import type {
  MobileArtifactRecord,
  MobileTurnChangeSetDetail,
  MobileTurnChangeSetSummary,
} from '../../features/files/diffAndFilesStore';
import type { MobileScheduleSummary } from '../../features/flows/flowStore';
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
  isOwnerAcl,
} from '../../features/security/aclPermissions';
import { tMobile } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { MobileChatTopScrim } from '../../components/MobileChatTopScrim';
import { resolveMobileChatTopScrimHeight } from '../../features/bots/mobileChatChromeLayers';
import { botChatScreenStyles as styles } from '../../features/bots/botChatScreenStyles';

export interface EmbeddedBotChatViewProps {
  botId: string;
  sessionId?: string;
  initialSend?: string;
  devMode?: string;
  openFilesParam?: string;
  inspectorParam?: string;
  /** Optional slots for embedding inside Projects (omits full-screen header/scrim when embedded). */
  embedded?: boolean;
  projectId?: string;
  extraContextRefs?: readonly StructuredContextRef[];
  composerCollarSlot?: React.ReactNode;
  quickActionsSlot?: React.ReactNode;
  rolloverNoticeSlot?: React.ReactNode;
  emptyStateSlot?: React.ReactNode;
  onSessionResolved?: (
    sessionId: string,
    meta?: { rolledOverFromSessionId?: string; rolloverReason?: 'daily_idle' | 'context_threshold' },
  ) => void;
  onRegisterDraftSetter?: (setter: (value: string) => void) => void;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenLocalPath?: (path: string) => Promise<boolean> | boolean;
}

export function EmbeddedBotChatView(props: EmbeddedBotChatViewProps) {
  const {
    botId,
    sessionId: initialSessionParam,
    initialSend,
    devMode,
    openFilesParam,
    inspectorParam,
    embedded = false,
    projectId,
    extraContextRefs,
    composerCollarSlot,
    quickActionsSlot,
    rolloverNoticeSlot,
    emptyStateSlot,
    onSessionResolved,
    onRegisterDraftSetter,
  } = props;
  const router = useRouter();
  const isFocused = useIsFocused();
  const insets = useSafeAreaInsets();
  const adaptive = useAdaptiveLayout();
  const shell = useTabletShell();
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
  const { bots, botGroups } = useRosterStore(useShallow((s) => ({ bots: s.bots, botGroups: s.botGroups })));
  const { flows, schedules } = useFlowStore(useShallow((s) => ({ flows: s.flows, schedules: s.schedules })));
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
    splitQueuedRunToNewSession,
    resumePausedQueue,
    pauseQueuedRun,
    mergeQueuedRuns,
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
    cancelAttentionRequest,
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
    downloadAttachmentPreview,
  } = useRemoteActions();

  const [sessionId, setSessionId] = useState<string | undefined>(initialSessionParam);
  const [showSessions, setShowSessions] = useState(false);
  const [showModels, setShowModels] = useState(false);
  const [showWorkspaceFiles, setShowWorkspaceFiles] = useState(false);
  const [activeDelegations, setActiveDelegations] = useState<MobileAsyncBotTask[]>([]);
  const [delegationsExpanded, setDelegationsExpanded] = useState(false);
  const [showHeaderMenu, setShowHeaderMenu] = useState(false);
  const [showInspector, setShowInspector] = useState(false);
  const [inspectorInitialTab, setInspectorInitialTab] = useState<'overview' | 'memory' | 'activity' | undefined>();
  const [memoryReceiptRequest, setMemoryReceiptRequest] = useState<MobileMemoryReceiptSheetRequest | null>(null);
  const [showCapabilities, setShowCapabilities] = useState(false);
  const [capabilitiesInitialTab, setCapabilitiesInitialTab] = useState<'mcp' | 'skills' | undefined>();
  const [showEditBot, setShowEditBot] = useState(false);
  const [showAddSchedule, setShowAddSchedule] = useState(false);
  const [editingSchedule, setEditingSchedule] = useState<MobileScheduleSummary | null>(null);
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
  const [showAttachSheet, setShowAttachSheet] = useState(false);
  const [quotedMessage, setQuotedMessage] = useState<BotChatComposerQuote | null>(null);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [showSearchModal, setShowSearchModal] = useState(false);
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
  const requestedArtifactRunIdsRef = useRef<Set<string>>(new Set());
  const sessionGuardRef = useRef<SessionSwitchGuard | null>(null);
  sessionGuardRef.current ??= createSessionSwitchGuard();
  const modalTransitionRef = useRef(createModalTransitionController());

  useEffect(() => {
    if (__DEV__ && (devMode === 'dark' || devMode === 'light' || devMode === 'auto')) setMode(devMode);
  }, [devMode, setMode]);

  useEffect(
    () => () => {
      sessionGuardRef.current?.invalidate();
      modalTransitionRef.current.cancel();
    },
    [],
  );

  const bot = bots.find((b) => b.id === botId);
  const handleUpgradeBotTrusted = useBotTrustUpgradeHandler(bot);
  const ownerAccess = isOwnerAcl(effectiveAcl);
  const canChat = canChatWithBot(effectiveAcl, botId);
  const canCreateSession = canCreateBotSession(effectiveAcl, botId) && !bot?.archived;
  const canUploadAttach = canUploadBotAttachment(effectiveAcl, botId);
  const canReadWorkspace = canReadBotWorkspace(effectiveAcl, botId);
  const canUndoDiff = canUndoBotTurnChanges(effectiveAcl, botId);
  const allowDownloadAttach = canDownloadAttachmentsOnHost(effectiveAcl, hostCapabilities);
  const allowEditBot = canEditBotOnHost(effectiveAcl, bot, hostCapabilities);
  const allowCreateSchedule = canEditSchedulesOnHost(effectiveAcl, hostCapabilities);
  const allowWriteMemory = canWriteBotMemoryOnHost(effectiveAcl, botId, hostCapabilities);
  const allowManageV1 = hostCapabilities.has('mobile-manage-v1');
  const conversations = useBotConversations(botId);
  const defaultChatSessionId = useMemo(() => resolveDefaultBotChatSessionId(conversations), [conversations]);
  const isProjectScoped = Boolean(embedded && projectId);
  const isDraftNew = isDraftNewSessionId(sessionId);
  const resolvedSessionId = isDraftNew
    ? undefined
    : isProjectScoped
      ? (sessionId ?? initialSessionParam)
      : (sessionId ?? initialSessionParam ?? defaultChatSessionId);
  const draftKey = useMemo(
    () => (botId ? makeBotDraftKey(botId, isDraftNew ? sessionId : resolvedSessionId) : ''),
    [botId, isDraftNew, resolvedSessionId, sessionId],
  );
  const [draft, setDraft] = usePersistedDraft(activeHostId, draftKey);
  const hasDraft = draft.trim().length > 0;
  const activeConversation = useMemo(
    () =>
      conversations.find((c) => c.id === resolvedSessionId) ??
      archivedConversations.find((c) => c.id === resolvedSessionId),
    [archivedConversations, conversations, resolvedSessionId],
  );
  const canSwitchModel = !bot?.archived && canSwitchBotModel(effectiveAcl, botId, activeConversation);
  const canRecoverTurn = canChat && !bot?.archived && !activeConversation?.archived;
  const messages = useSessionMessages(resolvedSessionId);
  const hasMore = useSessionHasMore(resolvedSessionId);
  // Subscribe only to active run ID + status so per-token text deltas never re-render BotChatScreen.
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
  const pendingAskUser = hasMobilePendingAskUser(inlineAttentions, ownerAccess);

  const defaultTitle = tMobile(language, 'common.session.defaultTitle');
  const fallbackMentionItems = useMemo<MentionCandidate[]>(
    () =>
      buildBotFallbackMentionItems({
        botId,
        botName: bot?.name,
        defaultSessionTitle: defaultTitle,
        bots,
        flows,
        conversations,
        resolvedSessionId,
      }),
    [bot?.name, bots, botId, defaultTitle, flows, conversations, resolvedSessionId],
  );
  const activeFlowsForSchedule = useMemo(() => flows.filter((f) => !f.archived), [flows]);
  const scheduleDefaultTarget = useMemo<{ mode: 'bot'; targetId: string } | undefined>(
    () => (!editingSchedule && botId ? { mode: 'bot', targetId: botId } : undefined),
    [botId, editingSchedule],
  );
  const [composerDockHeight, setComposerDockHeight] = useState(72);
  const [composerCardHeight, setComposerCardHeight] = useState(0);
  const composerClosedBottom = Math.max(insets.bottom - 2, 12) + composerDockHeight;
  useMobileToastKeyboardAnchor('bot-chat', isFocused ? composerClosedBottom : 0, isFocused ? composerDockHeight : 0);
  const flashNotice = useCallback(
    (text: string, tone: 'neutral' | 'info' | 'success' | 'warning' | 'error' = 'neutral') => {
      mobileToast.show(text, { tone });
    },
    [],
  );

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
    stopVoiceDictation,
    voiceDictatedRef,
  } = useBotAttachmentMedia({
    botId,
    projectId,
    activeHostId,
    language,
    canChat,
    effectiveAcl,
    sessionVisibility: activeConversation?.visibility,
    hostCapabilities,
    inputRef,
    setDraft,
    setSessionId,
    onSessionResolved,
    setShowAttachSheet,
    flashNotice,
  });

  const composerKit = useMobileComposerKit({
    hostId: activeHostId ?? undefined,
    botId,
    isGroupChat: false,
    projectId: props.projectId,
    draft,
    setDraft,
    fallbackItems: fallbackMentionItems,
    stagedAttachments: stagedMentionAttachments,
    fetchCatalog: getMentionCatalog,
  });
  const composerKitRef = useRef(composerKit);
  composerKitRef.current = composerKit;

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

  const queueModalAfterDismiss = useCallback(
    (openNext: () => void) => modalTransitionRef.current.scheduleAfterDismiss(openNext),
    [],
  );
  const handleModalDismissed = useCallback(() => modalTransitionRef.current.notifyDismissed(), []);

  const textSelection = useBotTextSelection({
    botId,
    botName: bot?.name,
    resolvedSessionId,
    messages,
    canChat,
    allowManageV1,
    resolveMessageSelectableText: msgActions.resolveMessageSelectableText,
    onQuoteSelection: msgActions.handleQuoteSelection,
    queueModalAfterDismiss,
    onBlurDismissExtra: msgActions.setActionMenuMsg,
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
    Boolean(textSelection.sideQuestionAnchor) ||
    Boolean(textSelection.selectionSheetRequest) ||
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
  useEffect(() => {
    if (anyModalOpen && composerFocused) setComposerFocused(false);
  }, [anyModalOpen, composerFocused]);
  const chatKeyboardHeight = useKeyboardHeight(!anyModalOpen);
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
        } else setShowInspector(true);
        return;
      }
      setShowInspector(true);
    },
    [effectiveAcl, flashNotice, hostCapabilities, language],
  );

  const {
    handleListWorkspaceFiles,
    handleReadWorkspaceFile,
    localFilePreview,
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
    downloadAttachmentPreview,
    listTurnChanges,
    listControlActions,
    undoControlAction,
    listArchivedConversations,
    inspectRunDetail,
    getTurnChangeDetail,
    applyTurnChangeAction,
    listRunArtifacts,
    downloadArtifact,
    setShowWorkspaceFiles,
    parentOnOpenLocalPath: props.onOpenLocalPath,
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

  const topChromeHeight = embedded ? 0 : insets.top + 56;
  const showComposerStatusStrip = canChat && !anyModalOpen && (chatKeyboardHeight > 0 || composerFocused);
  const showQuickActionsInComposer = Boolean(
    quickActionsSlot && !(emptyStateSlot && messages.length === 0 && !isStreaming),
  );
  const composerExtraHeight =
    (attachments.length > 0 || attachedLocation || showScreenshotPill || voiceListening ? 44 : 0) +
    (quotedMessage || editingMessageId ? 40 : 0) +
    (showComposerStatusStrip ? 38 : 0) +
    (composerCollarSlot ? 40 : 0) +
    (showQuickActionsInComposer ? 36 : 0);
  const bottomComposerClearance = resolveBottomComposerClearance({
    keyboardHeight: chatKeyboardHeight,
    bottomInset: insets.bottom,
    composerCardHeight: canChat ? composerCardHeight : 0,
    fallbackExtraHeight: composerExtraHeight,
  });
  const isOnline = connectionState.kind === 'online';
  const resetComposerForNewSession = useCallback(() => {
    setEditingMessageId(null);
    setQuotedMessage(null);
    setAttachedLocation(null);
    setAttachments([]);
    composerKitRef.current.clearComposerState();
  }, [setAttachments]);

  const {
    listInstanceKey,
    initialScrollIndex,
    maintainScrollAtEnd,
    unreadDividerMessageId,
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
  } = useEmbeddedBotChatNavigation({
    activeHostId,
    botId: botId ?? '',
    initialSessionParam,
    sessionId,
    resolvedSessionId,
    draftModelOverride,
    hasDraft,
    activeConversation,
    embedded,
    projectId,
    isFocused,
    composerFocused,
    connectionKind: connectionState.kind,
    allowManageV1,
    messages,
    activeStreamMeta,
    inlineAttentions,
    hasMore,
    isStreaming,
    anyModalOpen,
    composerTriggerActive: Boolean(composerKit.trigger),
    shareSelectMode: msgActions.share.selectMode,
    chatKeyboardHeight,
    topChromeHeight,
    bottomComposerClearance,
    reduceMotion: theme.reduceMotion,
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
    onResetComposerForNewSession: resetComposerForNewSession,
    flashNotice,
    loadBotConversation,
    createBotConversation,
    listModels,
    listBotTasks,
    searchBotConversations,
    setActiveDelegations,
    onSessionResolved,
  });

  const sendActions = useBotChatSlashAndSend({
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
    pendingAskUser,
    activeStreamRunId,
    quotedMessage,
    editingMessageId,
    readyAttachmentIds,
    attachments,
    attachedLocation,
    composerKit,
    nearBottomRef,
    onUserSend: handleUserSend,
    inputRef,
    stopVoiceDictation,
    voiceDictatedRef,
    ensureActiveSessionId,
    handleCreateSession,
    handleOpenModelPicker,
    handleInspectRun,
    flashNotice,
    setDraft,
    setSessionId,
    setAttachments,
    setAttachedLocation,
    setQuotedMessage,
    setEditingMessageId,
    setSideQuestionAnchor: textSelection.setSideQuestionAnchor,
    setSideQuestionInput: textSelection.setSideQuestionInput,
    setSideQuestionAnswer: textSelection.setSideQuestionAnswer,
    compactConversation,
    setConversationPlanMode,
    exportConversationMarkdown,
    cancelRun,
    editAndResendBotMessage,
    steerOrQueueBotMessage,
    sendBotMessage,
    retryBotMessage,
    extraContextRefs,
    onSessionResolved,
  });

  useEffect(() => {
    if (!onRegisterDraftSetter) return;
    onRegisterDraftSetter((next: string) => {
      voiceDictatedRef.current = false;
      setDraft(next);
      composerKit.onChangeText(next);
      setTimeout(() => inputRef.current?.focus(), 40);
    });
  }, [composerKit, onRegisterDraftSetter, setDraft]);

  const {
    handlePickStarterPrompt,
    handleOpenMessageAttachmentCb,
    handlePreviewArtifactCb,
    handleOpenDiffCb,
    handleLoadOlderCb,
    handleRetryOutboxMessageCb,
    handleCancelOutboxMessageCb,
    handleOpenFailedSchedule,
    handleSplitQueuedCb,
    handleOpenMemoryReadsCb,
    handleInspectMemoryCb,
    handleProactiveFeedbackActionCb,
    handleMergeQueuedRunsCb,
    handleReorderQueuedMessagesCb,
    handleResetModelAndRetryFailedRunCb,
    handleSelectSessionCb,
    handleCreateSessionCb,
    handleOpenModelPickerCb,
    handleInspectRunCb,
    handlePickAttachmentCb,
    handleAttachLocationCb,
    handleOpenComposerShortcutCb,
    handleOpenSessions,
    handleOpenHeaderMenu,
  } = useBotChatStableCallbacks({
    botId,
    resolvedSessionId,
    language,
    hostCapabilities,
    inputRef,
    composerKitRef,
    setDraft,
    setSessionId,
    setShowSessions,
    setShowHeaderMenu,
    setMemoryReceiptRequest,
    setEditingSchedule,
    setShowAddSchedule,
    onSessionResolved,
    flashNotice,
    handleOpenMessageAttachment,
    handlePreviewArtifact,
    handleOpenDiff,
    handleLoadOlder,
    retryOutboxMessage,
    cancelOutboxMessage,
    splitQueuedRunToNewSession,
    sendProactiveFeedbackAction,
    sendBotMessage,
    mergeQueuedRuns,
    reorderQueuedMessages,
    setConversationModelOverride,
    handleRetryFailedRun: sendActions.handleRetryFailedRun,
    handleSelectSession,
    handleCreateSession,
    handleOpenModelPicker,
    handleInspectRun,
    handlePickAndUpload,
    handleAttachLocation,
  });

  useBotChatKeyCommands({
    isFocused,
    anyModalOpen,
    canChat,
    canSend,
    canCreateSession,
    onSend: () => void sendActions.handleSend(),
    onOpenSearch: openSearchModal,
    onCreateSession: handleCreateSessionCb,
  });

  return (
    <View style={[styles.screen, { backgroundColor: theme.colors.background }]}>
      <View style={{ flex: 1 }}>
        {rolloverNoticeSlot ? <View style={{ paddingHorizontal: 14, paddingTop: 8 }}>{rolloverNoticeSlot}</View> : null}
        <View style={{ flex: 1, marginBottom: chatKeyboardHeight }}>
          <BotChatMessageList
            listRef={listRef}
            listInstanceKey={listInstanceKey}
            botId={botId}
            botName={bot?.name}
            sessionId={resolvedSessionId}
            messages={messages}
            initialScrollIndex={initialScrollIndex}
            maintainScrollAtEnd={maintainScrollAtEnd}
            unreadDividerMessageId={unreadDividerMessageId}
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
            onQuoteSelection={msgActions.handleQuoteSelection}
            onSideQuestionSelection={textSelection.handleSideQuestionSelection}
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
            onOpenPdfCitation={props.onOpenPdfCitation}
            onOpenLocalPath={localFilePreview.handleOpenLocalPath}
            onPreviewArtifact={handlePreviewArtifactCb}
            onOpenDiff={handleOpenDiffCb}
            onUndoControlAction={handleUndoControlAction}
            onOpenMemoryReads={botId ? handleOpenMemoryReadsCb : undefined}
            onInspectMemory={allowWriteMemory ? handleInspectMemoryCb : undefined}
            onOpenExecutorInspector={handleOpenExecutorInspector}
            onRetryOutboxMessage={handleRetryOutboxMessageCb}
            onCancelOutboxMessage={handleCancelOutboxMessageCb}
            onRespondAttention={respondAttention}
            onUpgradeTrusted={handleUpgradeBotTrusted}
            onLoadAttentionFullPayload={getAttentionFullPayload}
            onCancelAttentionRequest={cancelAttentionRequest}
            onRespondSwitchOffer={respondSwitchOffer}
            onProactiveFeedbackAction={handleProactiveFeedbackActionCb}
            onUpdateQueuedMessage={updateQueuedMessage}
            onPromoteQueuedToSteer={promoteQueuedToSteer}
            onSplitQueuedToNewSession={canCreateSession ? handleSplitQueuedCb : undefined}
            onResumePausedQueue={resumePausedQueue}
            onPauseQueuedRun={pauseQueuedRun}
            onMergeQueuedRuns={handleMergeQueuedRunsCb}
            onReorderQueuedMessages={handleReorderQueuedMessagesCb}
            onCancelRun={cancelRun}
            retryingFailedRunId={sendActions.retryingFailedRunId}
            hasSessionModelOverride={Boolean(activeConversation?.modelOverride)}
            onResetModelAndRetryFailedRun={
              canRecoverTurn && botId && resolvedSessionId ? handleResetModelAndRetryFailedRunCb : undefined
            }
            onRetryFailedRun={canRecoverTurn ? sendActions.handleRetryFailedRun : undefined}
            onEditFailedUserMessage={canRecoverTurn ? sendActions.handleEditFailedUserMessage : undefined}
            onOpenSchedule={allowCreateSchedule ? handleOpenFailedSchedule : undefined}
            onInspectFailedRun={sendActions.handleInspectFailedRun}
            onDismissFailedRun={sendActions.handleDismissFailedRun}
            onOpenTriggerDetail={handleOpenTriggerDetail}
            onNotice={flashNotice}
            navController={chatNav}
            emptyStateSlot={emptyStateSlot}
          />
        </View>

        {/* Lightweight top scrim & floating header omitted when embedded inside Projects */}
        {embedded ? null : (
          <>
            <MobileChatTopScrim height={resolveMobileChatTopScrimHeight(topChromeHeight)} />
            <BotChatFloatingHeader
              topOffset={insets.top + 8}
              showRail={shell.geometry.showRail}
              leadingIcon={shell.geometry.showRail ? 'sidebar' : 'back'}
              language={language}
              bot={bot}
              botId={botId}
              activeConversation={activeConversation}
              conversations={conversations}
              connectionState={connectionState}
              isStreaming={isStreaming}
              isWaiting={activeStreamState.hasActionableWaiting}
              canCreateSession={canCreateSession && !bot?.archived}
              onBackOrToggleSidebar={() => (shell.geometry.showRail ? shell.toggleSidebar() : router.back())}
              onOpenSessions={handleOpenSessions}
              onCreateSession={() => void handleCreateSession()}
              onOpenMoreMenu={handleOpenHeaderMenu}
            />
          </>
        )}

        <MobileChatNavPill controller={chatNav} topOffset={topChromeHeight} language={language} />

        <MobileScrollToBottomButton
          controller={scrollToBottom}
          language={language}
          composerClosedBottom={composerClosedBottom}
          keyboardOpenedOffset={Math.max(insets.bottom - 10, 0)}
          keyboardTrackingEnabled={!anyModalOpen}
          testID="bot.scrollToBottomButton"
          dotTestID="bot.scrollToBottomDot"
        />

        <BotChatFloatingComposerDock
          visible={!msgActions.share.selectMode}
          anyModalOpen={anyModalOpen}
          embedded={embedded}
          bottomInset={insets.bottom}
          isWide={adaptive.isWide}
          horizontalPadding={adaptive.horizontalPadding}
          readingMaxWidth={adaptive.readingMaxWidth}
          resolvedModelLabel={resolvedModelSelection.label}
          resolvedModelEffort={resolvedModelSelection.effort}
          onDockHeightChange={setComposerDockHeight}
          quickActionsSlot={showQuickActionsInComposer ? quickActionsSlot : null}
          composerCollarSlot={composerCollarSlot}
          language={language}
          canChat={canChat}
          canSend={canSend}
          canUploadAttach={canUploadAttach}
          canSwitchModel={canSwitchModel}
          isStreaming={isStreaming}
          pendingAskUser={pendingAskUser}
          extraContextRefCount={extraContextRefs?.length ?? 0}
          draft={draft}
          postSendGuard={sendActions.postSendGuard}
          inputRef={inputRef}
          composerFocused={composerFocused}
          onComposerCardHeightChange={setComposerCardHeight}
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
          sessionContextSnap={sessionContextSnap}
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
          onSelectSlashCommand={sendActions.handleSelectSlashCommand}
          onOpenModelPicker={() => void handleOpenModelPicker()}
          onOpenInspector={() => void handleOpenInspector()}
          onOpenAttachSheet={() => setShowAttachSheet(true)}
          onPasteFiles={(files) => void handlePastedFiles(files)}
          onPasteError={handlePasteError}
          onComposerFocusChange={setComposerFocused}
          onSend={() => void sendActions.handleSend()}
          onSteer={() => void sendActions.handleSteer()}
        />
      </View>

      <AnchoredHeaderMenu
        visible={showHeaderMenu}
        topOffset={insets.top + 56}
        items={buildBotHeaderMenuItems({
          language,
          showWorkspaceFiles: Boolean(bot?.hasWorkspace && canReadWorkspace),
          canSwitchModel,
          onOpenInspector: () => void handleOpenInspector(),
          onOpenSearch: openSearchModal,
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
        hasDraft={hasDraft}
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
        onSelectSession={handleSelectSessionCb}
        onCreateSession={handleCreateSessionCb}
        showModels={showModels}
        setShowModels={setShowModels}
        modelCatalog={modelCatalog}
        resolvedModelSelection={resolvedModelSelection}
        selectedModelKey={selectedModelKey}
        setSelectedModelKey={setSelectedModelKey}
        draftModelOverride={draftModelOverride}
        setDraftModelOverride={setDraftModelOverride}
        onOpenModelPicker={handleOpenModelPickerCb}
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
        onInspectRun={handleInspectRunCb}
        showSearchModal={showSearchModal}
        setShowSearchModal={setShowSearchModal}
        searchQuery={searchQuery}
        searchResults={searchResults}
        onSearchQueryChange={handleSearchQueryChange}
        showWorkspaceFiles={showWorkspaceFiles}
        setShowWorkspaceFiles={setShowWorkspaceFiles}
        onListWorkspaceFiles={handleListWorkspaceFiles}
        onReadWorkspaceFile={handleReadWorkspaceFile}
        localFilePreview={localFilePreview}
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
        {...textSelection.modalProps}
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
        onPickAttachment={handlePickAttachmentCb}
        onAttachLocation={handleAttachLocationCb}
        shareController={msgActions.share}
        onResolveImageUri={handleResolveAttachmentImageUri}
        onOpenComposerShortcut={handleOpenComposerShortcutCb}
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
