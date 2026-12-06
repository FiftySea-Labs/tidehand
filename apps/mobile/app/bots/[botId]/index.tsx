import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  FlatList,
  Keyboard,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import type { LegendListRef } from '@legendapp/list';
import * as Clipboard from 'expo-clipboard';
import * as FileSystem from 'expo-file-system';
import { Image as ExpoImage } from 'expo-image';
import { requireNativeViewManager } from 'expo-modules-core';
import * as Haptics from 'expo-haptics';
import { type Href, useLocalSearchParams, useRouter } from 'expo-router';
import { useIsFocused } from '@react-navigation/native';
import { KeyboardStickyView } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { resolveClientConnectionIndicator } from '@tidehand/remote-protocol';
import {
  getFileVisualKind,
  renderMentionDisplayText,
  type MentionCandidate,
  type SlashCommandSpec,
} from '@tidehand/composer-kit';
import { AdaptiveSheetModal } from '../../../src/components/AdaptiveSheetFrame';
import { useSplitDetailRoot, useTabletShell } from '../../../src/components/AdaptiveTabletShell';
import { AnchoredHeaderMenu } from '../../../src/components/AnchoredHeaderMenu';
import { ArtifactPreviewModal, type MobileArtifactPreviewPayload } from '../../../src/components/ArtifactPreviewModal';
import { BotChatMessageList } from '../../../src/components/BotChatStreamView';
import { ChatNavigationSheet } from '../../../src/components/ChatNavigationSheet';
import { ConnectionDot } from '../../../src/components/ConnectionDot';
import { createInitialBottomScrollTracker } from '../../../src/features/bots/initialScrollBottom';
import { useMobileChatNavigation } from '../../../src/features/bots/useMobileChatNavigation';
import { MobileChatNavPill } from '../../../src/components/MobileChatNavPill';
import { BotEditorModal } from '../../../src/components/BotEditorModal';
import {
  BotInspectorModal,
  RewindPreviewModal,
  RunDetailInspectModal,
} from '../../../src/components/BotInspectorModal';
import { ModelPickerModal, SessionSwitcherModal } from '../../../src/components/BotModals';
import { CapabilitiesOverviewModal } from '../../../src/components/CapabilitiesOverviewModal';
import {
  cacheAttachmentThumbnailUri,
  getCachedAttachmentThumbnailUri,
  isImageAttachment,
} from '../../../src/components/ChatAttachmentGallery';
import { ContextRing } from '../../../src/components/ContextRing';
import { GroupCreateModal } from '../../../src/components/GroupChatModals';
import { KeyboardAwareBottomSheet, useKeyboardHeight } from '../../../src/components/KeyboardAwareBottomSheet';
import { LiquidGlassSurface } from '../../../src/components/LiquidGlassSurface';
import { MobileComposerMentionStrip } from '../../../src/components/MobileComposerMentionStrip';
import { MobileMentionPalette } from '../../../src/components/MobileMentionPalette';
import { Reicon } from '../../../src/components/Reicon';
import { fileVisualMobileColor, fileVisualToMobileIcon } from '../../../src/components/WebBrandIcon';
import { useAdaptiveLayout } from '../../../src/components/ResponsiveLayout';
import { RichMessageContent } from '../../../src/components/RichMessageContent';
import { useRetainedModalValue } from '../../../src/components/SafeModal';
import { ScheduleEditorModal } from '../../../src/components/ScheduleEditorModal';
import { UnifiedDiffModal, WorkspaceFilesModal } from '../../../src/components/TurnChangesAndDiff';
import { useRemoteActions } from '../../../src/context/RemoteAppContext';
import { makeBotDraftKey } from '../../../src/features/composer/draftStore';
import { usePersistedDraft } from '../../../src/features/composer/usePersistedDraft';
import { getHostArtifactsDir } from '../../../src/features/media/hostMediaCache';
import { useMobileComposerKit } from '../../../src/features/composer/useMobileComposerKit';
import { useKeyCommand } from '../../../src/features/keyboard/useKeyCommand';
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
  MobileFailedRunSummary,
  MobileModelCatalog,
} from '../../../src/features/bots/botChatStore';
import type {
  MobileControlActionRecord,
  MobileRewindPreview,
  MobileRunInspectDetail,
  MobileSessionContextSnapshot,
} from '../../../src/features/bots/controlAndInsightsStore';
import {
  formatCompactTokens,
  formatEffortLabel,
  resolveEffectiveModelSelection,
} from '../../../src/features/bots/modelSelection';
import { createSessionSwitchGuard, type SessionSwitchGuard } from '../../../src/features/bots/sessionSwitchGuard';
import type {
  MobileArtifactRecord,
  MobileTurnChangeSetDetail,
  MobileTurnChangeSetSummary,
} from '../../../src/features/files/diffAndFilesStore';
import type { MobileScheduleSummary } from '../../../src/features/flows/flowStore';
import { classifyArtifactPreviewKind, uint8ArrayToBase64 } from '../../../src/features/media/binaryUtils';
import type { MobileLocationPrecision, MobileLocationSnapshot } from '@tidehand/remote-protocol';
import { readCurrentDeviceLocation } from '../../../src/features/location/locationClient';
import { useLocationPreferences } from '../../../src/features/location/locationPreferences';
import { selectImageFromClipboard } from '../../../src/features/media/clipboardImage';
import {
  consumeLibraryComposerHandoffForBot,
  subscribeLibraryComposerHandoff,
} from '../../../src/features/library/libraryHandoffStore';
import {
  fetchMostRecentScreenshotAsset,
  useScreenshotQuickAttachEnabled,
} from '../../../src/features/media/screenshotQuickAttach';
import {
  consumeIncomingShareForBot,
  formatIncomingShareText,
  subscribeIncomingShare,
} from '../../../src/features/share/incomingShareStore';
import {
  readPickedFileBytes,
  selectDocumentFile,
  selectPhotoFromCamera,
  selectPhotosFromLibrary,
  type PickedMobileAssetMeta,
} from '../../../src/features/media/pickerClient';
import { startSystemVoiceDictation, type VoiceDictationSession } from '../../../src/features/media/voiceInput';
import {
  canBrowseWorkspaceTreeOnHost,
  canChatWithBot,
  canCreateBotSession,
  canDownloadAttachmentsOnHost,
  canEditBotOnHost,
  canEditSchedulesOnHost,
  canManageSchedules,
  canInspectCapabilitiesOnHost,
  canManageCapabilitiesOnHost,
  canReadBotWorkspace,
  canSwitchBotModel,
  canUndoBotTurnChanges,
  canUploadBotAttachment,
  canWriteBotMemoryOnHost,
  formatRemoteErrorMessage,
  isOwnerAcl,
} from '../../../src/features/security/aclPermissions';
import { tMobile, translateMobile } from '../../../src/i18n';
import { useMobileTheme } from '../../../src/theme/ThemeProvider';

interface NativeProgressiveBlurProps {
  colorScheme?: 'light' | 'dark';
  backgroundColor?: string;
  style?: object;
}

let NativeProgressiveBlurView: React.ComponentType<NativeProgressiveBlurProps> | null = null;
if (Platform.OS === 'ios') {
  try {
    NativeProgressiveBlurView = requireNativeViewManager<NativeProgressiveBlurProps>('TideHandProgressiveBlur');
  } catch {
    NativeProgressiveBlurView = null;
  }
}

interface ComposerAttachmentItem {
  localId: string;
  name: string;
  status: 'preparing' | 'uploading' | 'ready' | 'error';
  percent: number;
  uri?: string;
  isImage?: boolean;
  sourceAsset?: PickedMobileAssetMeta;
  attachmentId?: string;
  errorMessage?: string;
  abort?: AbortController;
}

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
    renameBotConversation,
    archiveBotConversation,
    setConversationPinned,
    markConversationRead,
    setConversationPlanMode,
    exportConversationMarkdown,
    deleteConversation,
    getMentionCatalog,
    searchBotConversations,
    sendBotMessage,
    retryBotMessage,
    editAndResendBotMessage,
    steerOrQueueBotMessage,
    updateQueuedMessage,
    reorderQueuedMessages,
    promoteQueuedToSteer,
    cancelRun,
    listModels,
    selectBotModel,
    listControlActions,
    undoControlAction,
    listBotMemory,
    saveBotMemory,
    deleteBotMemory,
    setBotMemoryTier,
    setBotMemoryPinned,
    setBotMemoryExpiry,
    restoreRetiredBotMemory,
    curateBotMemoryNow,
    previewUndoMemoryCuration,
    undoMemoryCurationBatch,
    listMemoryCandidates,
    applyMemoryCandidate,
    rejectMemoryCandidate,
    listBotFollowUps,
    respondFollowUp,
    ignoreFollowUp,
    closeFollowUp,
    getProactiveConfig,
    saveProactiveConfig,
    sendProactiveFeedbackAction,
    listBotWaits,
    closeBotWait,
    setBotNotificationLevel,
    listWebhooks,
    getWebhookRelayStatus,
    setWebhookEnabled,
    rotateWebhookUrl,
    getConversationContext,
    compactConversation,
    forkConversation,
    listArchivedConversations,
    restoreConversation,
    previewRewind,
    commitRewind,
    inspectRunDetail,
    createBot,
    updateBot,
    archiveBot,
    previewSchedule,
    saveSchedule,
    deleteSchedule,
    toggleSchedule,
    askSideQuestion,
    deleteConversationMessage,
    listBotTasks,
    cancelBotTask,
    createGroupChatFromBot,
    respondAttention,
    getAttentionFullPayload,
    submitA2uiAction,
    respondSwitchOffer,
    uploadAttachment,
    listWorkspaceFiles,
    listWorkspaceTree,
    readWorkspaceFile,
    listMcpServers,
    listMcpOptOuts,
    setMcpServerEnabled,
    bindMcpServerToBot,
    unbindMcpServerFromBot,
    listSkills,
    listSystemSkills,
    listSkillsForExecutor,
    inspectSkill,
    setSkillEnabled,
    bindSkillToBot,
    unbindSkillFromBot,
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
  const [sessionContextSnap, setSessionContextSnap] = useState<MobileSessionContextSnapshot | null>(null);
  const [composerFocused, setComposerFocused] = useState(false);
  const [showAttachSheet, setShowAttachSheet] = useState(false);
  const [attachments, setAttachments] = useState<ComposerAttachmentItem[]>([]);
  const [attachedLocation, setAttachedLocation] = useState<MobileLocationSnapshot | null>(null);
  const [locatingAttachment, setLocatingAttachment] = useState(false);
  const [showScreenshotPill, setShowScreenshotPill] = useState(false);
  const screenshotTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const screenshotCapturedAtRef = useRef<number>(0);
  const locationPrefs = useLocationPreferences();
  const screenshotQuickAttachEnabled = useScreenshotQuickAttachEnabled();
  const [feedbackNotice, setFeedbackNotice] = useState<string | null>(null);
  const [voiceListening, setVoiceListening] = useState(false);
  const [selectedModelKey, setSelectedModelKey] = useState<string | undefined>(undefined);
  const [quotedMessage, setQuotedMessage] = useState<{
    id: string;
    text: string;
    imageUri?: string;
    imageName?: string;
  } | null>(null);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [actionMenuMsg, setActionMenuMsg] = useState<MobileChatMessage | null>(null);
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
  const voiceSessionRef = useRef<VoiceDictationSession | null>(null);
  const requestedArtifactRunIdsRef = useRef<Set<string>>(new Set());
  const searchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchSeqRef = useRef(0);
  const sessionGuardRef = useRef<SessionSwitchGuard | null>(null);
  if (!sessionGuardRef.current) {
    sessionGuardRef.current = createSessionSwitchGuard();
  }
  const modalTransitionRef = useRef(createModalTransitionController());
  const [retainedActionMenuMsg, clearRetainedActionMenuMsg] = useRetainedModalValue(actionMenuMsg);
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
      voiceSessionRef.current?.stop();
      voiceSessionRef.current = null;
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
  // Subscribe only to active run ID + streaming boolean here so per-token text deltas
  // stay isolated inside BotLiveStreamFooter and never re-render BotChatScreen.
  const activeStreamMeta = useRunStreamStore(
    useShallow((s) => {
      const stream = resolvedSessionId ? s.activeRunsBySession[resolvedSessionId] : undefined;
      const streaming = stream?.status === 'running' || stream?.status === 'queued' || stream?.status === 'preparing';
      return {
        runId: stream?.runId,
        isStreaming: streaming,
      };
    }),
  );
  const activeStreamRunId = activeStreamMeta.runId;
  const isStreaming = activeStreamMeta.isStreaming;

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

  const stagedMentionAttachments = useMemo(
    () =>
      attachments
        .filter((a) => a.status === 'ready' && a.attachmentId)
        .map((a) => ({
          id: a.attachmentId!,
          name: a.name,
          mimeType: a.sourceAsset?.mimeType,
          kind: (a.isImage ? 'image' : 'file') as 'image' | 'file',
        })),
    [attachments],
  );
  const stagedAttachmentMimeById = useMemo(
    () => new Map(stagedMentionAttachments.map((a) => [a.id, a.mimeType ?? ''])),
    [stagedMentionAttachments],
  );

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

  // Automatically clear unread-done status dot when opening/viewing a completed conversation.
  useEffect(() => {
    if (!botId || !resolvedSessionId || !activeConversation?.runtimeSummary?.unreadDone) return;
    void markConversationRead(botId, resolvedSessionId);
  }, [botId, resolvedSessionId, activeConversation?.runtimeSummary?.unreadDone, markConversationRead]);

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

  const readyAttachmentIds = useMemo(
    () => attachments.filter((a) => a.status === 'ready' && a.attachmentId).map((a) => a.attachmentId!),
    [attachments],
  );
  const hasUploadingAttachment = attachments.some((a) => a.status === 'preparing' || a.status === 'uploading');
  const canSend =
    (draft.trim().length > 0 || readyAttachmentIds.length > 0 || composerKit.trayContextRefs.length > 0) &&
    !hasUploadingAttachment;

  const inlineAttentions = useMemo(() => {
    const knownRunIds = new Set<string>();
    if (activeStreamRunId) knownRunIds.add(activeStreamRunId);
    for (const msg of messages) {
      if (msg.runId) knownRunIds.add(msg.runId);
    }
    return attentions.filter(
      (item) => item.status === 'pending' && (knownRunIds.has(item.runId) || item.details?.botId === botId),
    );
  }, [activeStreamRunId, attentions, botId, messages]);

  const resolvedModelSelection = useMemo(
    () =>
      resolveEffectiveModelSelection({
        botSelection: bot?.selection,
        catalog: modelCatalog,
        language,
      }),
    [bot?.selection, language, modelCatalog],
  );

  // Sync local selection override whenever the host's authoritative BOT selection updates.
  useEffect(() => {
    setSelectedModelKey(resolvedModelSelection.selectionKey);
  }, [resolvedModelSelection.selectionKey]);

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
    Boolean(actionMenuMsg) ||
    showAttachSheet ||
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

  // Load and refresh session context snapshot for the active composer strip and inspector.
  useEffect(() => {
    if (!botId || !resolvedSessionId || connectionState.kind !== 'online') {
      setSessionContextSnap(null);
      return;
    }
    let cancelled = false;
    void getConversationContext(botId, resolvedSessionId)
      .then((snap) => {
        if (!cancelled) setSessionContextSnap(snap);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [botId, resolvedSessionId, connectionState.kind, messages.length, isStreaming, getConversationContext]);

  const handleListWorkspaceFiles = useCallback(
    async (q?: string) => {
      if (!botId) return [];
      if (canBrowseWorkspaceTreeOnHost(effectiveAcl, hostCapabilities)) {
        const tree = await listWorkspaceTree(botId, q).catch(() => null);
        if (tree !== null) {
          return tree.items
            .filter((entry) => entry.kind === 'file')
            .map((entry) => ({
              path: entry.displayPath,
              displayPath: entry.displayPath,
              name: entry.name,
              size: entry.size,
              kind: 'file' as const,
            }));
        }
      }
      return listWorkspaceFiles(botId, q);
    },
    [botId, effectiveAcl, hostCapabilities, listWorkspaceFiles, listWorkspaceTree],
  );

  const handleReadWorkspaceFile = useCallback(
    (relPath: string) => readWorkspaceFile(botId ?? '', relPath),
    [botId, readWorkspaceFile],
  );

  const handleResolveAttachmentImageUri = useCallback(
    async (att: MobileChatAttachment): Promise<string | undefined> => {
      if (att.localUri) return att.localUri;
      const cached = getCachedAttachmentThumbnailUri(att.id, activeHostId);
      if (cached) return cached;
      if (!botId || !allowDownloadAttach) return undefined;
      const res = await downloadAttachment(att.id, { kind: 'bot', id: botId });
      if (res.localUri) {
        cacheAttachmentThumbnailUri(att.id, res.localUri, activeHostId);
      }
      return res.localUri;
    },
    [activeHostId, allowDownloadAttach, botId, downloadAttachment],
  );

  const handleOpenMessageAttachment = useCallback(
    async (att: MobileChatAttachment, resolvedUri?: string) => {
      if (!botId) return;
      if (isImageAttachment(att) && (resolvedUri || att.localUri)) {
        const uri = resolvedUri ?? att.localUri!;
        setArtifactPreview({
          name: att.name,
          mimeType: att.mimeType ?? 'image/jpeg',
          kind: 'image',
          localUri: uri,
        });
        return;
      }
      if (!allowDownloadAttach) return;
      try {
        const res = await downloadAttachment(att.id, { kind: 'bot', id: botId });
        if (res.localUri && isImageAttachment(att)) {
          cacheAttachmentThumbnailUri(att.id, res.localUri, activeHostId);
        }
        const kind = classifyArtifactPreviewKind(res.name, res.mimeType);
        const text = kind === 'text' || kind === 'html' ? new TextDecoder().decode(res.bytes) : undefined;
        setArtifactPreview({
          name: res.name,
          mimeType: res.mimeType,
          kind,
          text,
          localUri: res.localUri,
        });
      } catch (err) {
        flashNotice(formatRemoteErrorMessage(err, language));
      }
    },
    [allowDownloadAttach, botId, downloadAttachment, language],
  );

  useEffect(() => {
    if (!botId) return;
    const guard = sessionGuardRef.current!;
    const routeKey = `${botId}::${initialSessionParam ?? ''}`;
    const init = guard.beginRouteInit(routeKey);
    if (!init) return;
    if (init.routeChanged) {
      setSessionId(initialSessionParam);
    }
    let cancelled = false;
    void loadBotConversation(botId, initialSessionParam)
      .then((sid) => {
        if (cancelled || !guard.isCurrent(init.seq)) return;
        if (sid) {
          guard.markInitSettled(init.seq, routeKey);
          setSessionId(sid);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [botId, initialSessionParam, loadBotConversation]);

  // Load turn file-change summaries and AI control-plane receipts for active BOT session (M12 + Phase 0 BUG-6).
  useEffect(() => {
    if (!botId || !resolvedSessionId) {
      setTurnChanges([]);
      setControlActions([]);
      return;
    }
    let cancelled = false;
    void Promise.all([
      listTurnChanges({ botId, sessionId: resolvedSessionId }).catch(() => []),
      listControlActions({ botId, sessionId: resolvedSessionId }).catch(() => []),
    ]).then(([changesList, actionsList]) => {
      if (cancelled) return;
      setTurnChanges(changesList);
      setControlActions(actionsList);
    });
    return () => {
      cancelled = true;
    };
  }, [botId, resolvedSessionId, messages.length, isStreaming, listTurnChanges, listControlActions]);

  const actionsByRunId = useMemo(() => {
    const map = new Map<string, MobileControlActionRecord[]>();
    for (const act of controlActions) {
      map.set(act.runId, [...(map.get(act.runId) ?? []), act]);
    }
    return map;
  }, [controlActions]);

  const handleUndoControlAction = useCallback(
    async (actionId: string) => {
      await undoControlAction(actionId);
      if (botId && resolvedSessionId) {
        const refreshed = await listControlActions({ botId, sessionId: resolvedSessionId }).catch(() => null);
        if (refreshed) setControlActions(refreshed);
      }
    },
    [botId, listControlActions, resolvedSessionId, undoControlAction],
  );

  async function handleOpenInspector() {
    setShowInspector(true);
    if (botId) {
      const archived = await listArchivedConversations(botId).catch(() => []);
      setArchivedConversations(archived);
    }
  }

  async function handleInspectRun(runId: string) {
    setShowRunDetail(true);
    setLoadingRunDetail(true);
    setRunDetail(null);
    try {
      const detail = await inspectRunDetail(runId);
      setRunDetail(detail);
    } finally {
      setLoadingRunDetail(false);
    }
  }

  const changesByMessageId = useMemo(() => {
    const map = new Map<string, MobileTurnChangeSetSummary[]>();
    for (const cs of turnChanges) {
      const key = cs.anchorMessageId ?? '__tail__';
      map.set(key, [...(map.get(key) ?? []), cs]);
    }
    return map;
  }, [turnChanges]);

  const handleOpenDiff = useCallback(
    async (changeSetId: string) => {
      if (!botId || !resolvedSessionId) return;
      setShowDiffModal(true);
      setLoadingDiff(true);
      setDiffDetail(null);
      try {
        const detail = await getTurnChangeDetail({ botId, sessionId: resolvedSessionId, changeSetId });
        setDiffDetail(detail);
      } catch {
        setDiffDetail(null);
      } finally {
        setLoadingDiff(false);
      }
    },
    [botId, getTurnChangeDetail, resolvedSessionId],
  );

  async function handleUndoDiff(changeSetId: string) {
    if (!botId || !resolvedSessionId || !canUndoDiff) return { ok: false };
    const res = await applyTurnChangeAction({
      botId,
      sessionId: resolvedSessionId,
      changeSetId,
      action: 'undo',
      confirmedHighRisk: true,
    });
    const refreshed = await listTurnChanges({ botId, sessionId: resolvedSessionId }).catch(() => null);
    if (refreshed) setTurnChanges(refreshed);
    return res;
  }

  async function handleReapplyDiff(changeSetId: string) {
    if (!botId || !resolvedSessionId || !canUndoDiff) return { ok: false };
    const res = await applyTurnChangeAction({
      botId,
      sessionId: resolvedSessionId,
      changeSetId,
      action: 'reapply',
      confirmedHighRisk: true,
    });
    const refreshed = await listTurnChanges({ botId, sessionId: resolvedSessionId }).catch(() => null);
    if (refreshed) setTurnChanges(refreshed);
    return res;
  }

  // Lazily fetch artifact list for settled assistant messages that carry a runId (M12 / P1-2).
  useEffect(() => {
    const runIds = [...new Set(messages.filter((m) => m.role === 'assistant' && m.runId).map((m) => m.runId!))];
    const missing = runIds.filter((rid) => !requestedArtifactRunIdsRef.current.has(rid)).slice(-6);
    if (missing.length === 0) return;
    for (const rid of missing) requestedArtifactRunIdsRef.current.add(rid);
    let cancelled = false;
    void Promise.all(
      missing.map(async (rid) => {
        const list = await listRunArtifacts(rid).catch(() => []);
        return [rid, list] as const;
      }),
    ).then((pairs) => {
      if (cancelled) return;
      setArtifactsByRun((prev) => {
        const next = { ...prev };
        for (const [rid, list] of pairs) next[rid] = list;
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [listRunArtifacts, messages]);

  const flashNotice = useCallback((text: string) => {
    setFeedbackNotice(text);
    setTimeout(() => setFeedbackNotice((cur) => (cur === text ? null : cur)), 2_400);
  }, []);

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

  const handleOpenExecutorInspector = useCallback(
    (target: { entityKind: 'bot' | 'flow'; entityId: string; section: string }) => {
      if (target.entityKind === 'bot' && target.entityId === botId) {
        openInspectorSection(target.section);
        return;
      }
      if (target.entityKind === 'bot') {
        router.push(
          `/bots/${encodeURIComponent(target.entityId)}?inspector=${encodeURIComponent(target.section)}` as never,
        );
      } else {
        router.push(`/flows/${encodeURIComponent(target.entityId)}` as never);
      }
    },
    [botId, openInspectorSection, router],
  );

  useEffect(() => {
    if (!inspectorParam) return;
    openInspectorSection(inspectorParam);
    router.setParams({ inspector: undefined });
  }, [inspectorParam, openInspectorSection, router]);

  const handlePreviewArtifact = useCallback(
    async (runId: string, artifact: MobileArtifactRecord) => {
      setArtifactDownloadProgress({ artifactId: artifact.id, percent: 0 });
      try {
        const downloaded = await downloadArtifact(runId, artifact.id, (pct) =>
          setArtifactDownloadProgress({ artifactId: artifact.id, percent: pct }),
        );
        const kind = classifyArtifactPreviewKind(downloaded.name, downloaded.mimeType);
        const dir = getHostArtifactsDir(activeHostId);
        let targetUri: string | undefined;
        if (dir) {
          await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
          const safeName = downloaded.name.replace(/[^a-zA-Z0-9._-]/g, '_');
          targetUri = `${dir}${Date.now()}-${safeName}`;
          await FileSystem.writeAsStringAsync(targetUri, uint8ArrayToBase64(downloaded.bytes), {
            encoding: FileSystem.EncodingType.Base64,
          }).catch(() => {});
        }
        const text = kind === 'text' || kind === 'html' ? new TextDecoder().decode(downloaded.bytes) : undefined;
        setArtifactPreview({
          name: downloaded.name,
          mimeType: downloaded.mimeType,
          kind,
          text,
          localUri: targetUri,
        });
      } catch (err) {
        flashNotice(formatRemoteErrorMessage(err, language));
      } finally {
        setArtifactDownloadProgress(null);
      }
    },
    [activeHostId, downloadArtifact, flashNotice, language],
  );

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

  const handleLongPressMessage = useCallback((msg: MobileChatMessage) => {
    setActionMenuMsg(msg);
  }, []);

  const handleOpenMessageAttachmentCb = useCallback(
    (att: MobileChatAttachment, resolvedUri?: string) => {
      void handleOpenMessageAttachment(att, resolvedUri);
    },
    [handleOpenMessageAttachment],
  );

  const handlePreviewArtifactCb = useCallback(
    (runId: string, artifact: MobileArtifactRecord) => {
      void handlePreviewArtifact(runId, artifact);
    },
    [handlePreviewArtifact],
  );

  const handleOpenDiffCb = useCallback(
    (changeSetId: string) => {
      void handleOpenDiff(changeSetId);
    },
    [handleOpenDiff],
  );

  const handleLoadOlderCb = useCallback(() => {
    void handleLoadOlder();
  }, [handleLoadOlder]);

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

  async function uploadAssetForItem(localId: string, asset: PickedMobileAssetMeta, abort: AbortController) {
    if (!botId) return;
    try {
      const bytes = await readPickedFileBytes(asset.uri);
      if (abort.signal.aborted) return;
      setAttachments((prev) =>
        prev.map((item) =>
          item.localId === localId ? { ...item, status: 'uploading', percent: 0, errorMessage: undefined } : item,
        ),
      );
      const uploaded = await uploadAttachment(
        { kind: 'bot', id: botId },
        { name: asset.name, mimeType: asset.mimeType, bytes },
        {
          signal: abort.signal,
          onProgress: (p) => {
            setAttachments((prev) =>
              prev.map((item) => (item.localId === localId ? { ...item, percent: p.percent } : item)),
            );
          },
        },
      );
      if (abort.signal.aborted) return;
      if (!uploaded?.id) {
        throw new Error('UPLOAD_COMMIT_EMPTY');
      }
      if (asset.mimeType?.startsWith('image/') && asset.uri) {
        cacheAttachmentThumbnailUri(uploaded.id, asset.uri, activeHostId);
      }
      setAttachments((prev) =>
        prev.map((item) =>
          item.localId === localId
            ? {
                ...item,
                status: 'ready',
                percent: 100,
                attachmentId: uploaded.id,
                errorMessage: undefined,
                abort: undefined,
              }
            : item,
        ),
      );
    } catch (err) {
      if (abort.signal.aborted) return;
      const reason = err instanceof Error && err.message ? err.message : translateMobile(language, 'chatUploadFailed');
      setAttachments((prev) =>
        prev.map((item) =>
          item.localId === localId ? { ...item, status: 'error', errorMessage: reason, abort: undefined } : item,
        ),
      );
      flashNotice(`${translateMobile(language, 'chatUploadFailed')}: ${reason}`);
    }
  }

  async function handleAttachLocation(precision: MobileLocationPrecision) {
    setShowAttachSheet(false);
    if (!locationPrefs.enabled) {
      flashNotice(tMobile(language, 'mobile.bots.locationDisabledInSettings'));
      return;
    }
    if (locatingAttachment) return;
    setLocatingAttachment(true);
    try {
      const reading = await readCurrentDeviceLocation({ precision, mayAskPermission: true });
      if (reading.status === 'found') {
        setAttachedLocation(reading.snapshot);
        return;
      }
      if (reading.status === 'blocked') {
        Alert.alert(
          tMobile(language, 'mobile.inbox.locationBlockedTitle'),
          tMobile(language, 'mobile.inbox.locationBlockedMessage'),
          [
            { text: tMobile(language, 'mobile.inbox.decline'), style: 'cancel' },
            {
              text: tMobile(language, 'mobile.inbox.locationOpenSettings'),
              onPress: () => void Linking.openSettings().catch(() => {}),
            },
          ],
        );
        return;
      }
      flashNotice(tMobile(language, 'mobile.bots.locationFailed'));
    } finally {
      setLocatingAttachment(false);
    }
  }

  const MAX_DRAFT_ATTACHMENTS = 8;

  async function enqueuePickedAssets(assets: readonly PickedMobileAssetMeta[]) {
    const remaining = Math.max(0, MAX_DRAFT_ATTACHMENTS - attachments.length);
    if (remaining <= 0) {
      flashNotice(tMobile(language, 'mobile.bots.attachmentLimitReached', { max: MAX_DRAFT_ATTACHMENTS }));
      return;
    }
    const batch = assets.slice(0, remaining);
    if (assets.length > remaining) {
      flashNotice(tMobile(language, 'mobile.bots.attachmentLimitReached', { max: MAX_DRAFT_ATTACHMENTS }));
    }

    const queued = batch.map((picked) => ({
      localId: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      picked,
      abort: new AbortController(),
    }));

    // Show optimistic chips + thumbnails immediately before reading & hashing bytes (P5).
    setAttachments((prev) => [
      ...prev,
      ...queued.map(({ localId, picked, abort }) => ({
        localId,
        name: picked.name,
        status: 'preparing' as const,
        percent: 0,
        uri: picked.uri,
        isImage: picked.isImage,
        sourceAsset: picked,
        abort,
      })),
    ]);

    // Upload at most 2 attachments concurrently to avoid saturating mobile bandwidth/memory.
    const concurrency = 2;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, queued.length) }, async () => {
      while (cursor < queued.length) {
        const current = queued[cursor++];
        if (!current) break;
        await uploadAssetForItem(current.localId, current.picked, current.abort);
      }
    });
    await Promise.all(workers);
  }

  async function handleAttachRecentScreenshot() {
    if (screenshotTimerRef.current) {
      clearTimeout(screenshotTimerRef.current);
      screenshotTimerRef.current = null;
    }
    setShowScreenshotPill(false);
    if (!botId) return;
    const result = await fetchMostRecentScreenshotAsset(screenshotCapturedAtRef.current);
    if (!result.ok) {
      if (result.code === 'PERMISSION_DENIED') {
        Alert.alert(
          tMobile(language, 'mobile.bots.screenshotPermissionDeniedTitle'),
          tMobile(language, 'mobile.bots.screenshotPermissionDeniedBody'),
          [
            { text: tMobile(language, 'mobile.inbox.decline'), style: 'cancel' },
            {
              text: tMobile(language, 'mobile.inbox.locationOpenSettings'),
              onPress: () => void Linking.openSettings().catch(() => {}),
            },
          ],
        );
        return;
      }
      if (result.code === 'LIMITED_LIBRARY') {
        flashNotice(tMobile(language, 'mobile.bots.screenshotLimitedLibraryHint'));
        return;
      }
      flashNotice(tMobile(language, 'mobile.bots.screenshotAttachFailed'));
      return;
    }
    await enqueuePickedAssets([result.asset]);
  }

  // Foreground screenshot quick-attach listener (P1-2): never reads photos until user taps the pill.
  useEffect(() => {
    if (!canChat || !screenshotQuickAttachEnabled || Platform.OS === 'web') {
      setShowScreenshotPill(false);
      return;
    }
    let sub: { remove(): void } | undefined;
    let active = true;
    void import('expo-screen-capture')
      .then((ScreenCapture) => {
        if (!active || typeof ScreenCapture.addScreenshotListener !== 'function') return;
        sub = ScreenCapture.addScreenshotListener(() => {
          screenshotCapturedAtRef.current = Date.now();
          setShowScreenshotPill(true);
          if (screenshotTimerRef.current) clearTimeout(screenshotTimerRef.current);
          screenshotTimerRef.current = setTimeout(() => {
            screenshotTimerRef.current = null;
            setShowScreenshotPill(false);
          }, 6_000);
        });
      })
      .catch(() => {});
    return () => {
      active = false;
      sub?.remove();
      if (screenshotTimerRef.current) {
        clearTimeout(screenshotTimerRef.current);
        screenshotTimerRef.current = null;
      }
    };
  }, [canChat, screenshotQuickAttachEnabled]);

  async function handlePickAndUpload(kind: 'camera' | 'library' | 'file' | 'clipboard') {
    setShowAttachSheet(false);
    if (!botId) return;
    const remaining = Math.max(0, MAX_DRAFT_ATTACHMENTS - attachments.length);
    if (remaining <= 0) {
      flashNotice(tMobile(language, 'mobile.bots.attachmentLimitReached', { max: MAX_DRAFT_ATTACHMENTS }));
      return;
    }
    let pickedList: PickedMobileAssetMeta[] = [];
    try {
      if (kind === 'library') {
        pickedList = await selectPhotosFromLibrary(Math.min(4, remaining));
      } else {
        const single =
          kind === 'camera'
            ? await selectPhotoFromCamera()
            : kind === 'clipboard'
              ? await selectImageFromClipboard()
              : await selectDocumentFile();
        if (single) pickedList = [single];
      }
    } catch (err) {
      const code = err instanceof Error ? err.message : '';
      if (code === 'CLIPBOARD_NO_IMAGE') {
        flashNotice(tMobile(language, 'mobile.bots.noImageFoundInClipboard'));
      } else {
        flashNotice(code || translateMobile(language, 'chatUploadFailed'));
      }
      return;
    }
    if (pickedList.length === 0) return;
    await enqueuePickedAssets(pickedList);
  }

  // Claim any incoming OS share batch destined for this BOT (P2-1).
  useEffect(() => {
    if (!botId) return;
    const claim = () => {
      const batch = consumeIncomingShareForBot(botId);
      if (!batch) return;
      const sharedText = formatIncomingShareText(batch);
      if (sharedText) {
        setDraft((prev) => (prev.trim() ? `${prev.trim()}\n${sharedText}` : sharedText));
      }
      for (const file of batch.files) {
        const localId = `share-${file.id}`;
        const abort = new AbortController();
        const asset: PickedMobileAssetMeta = {
          name: file.name,
          mimeType: file.mimeType,
          uri: file.uri,
          isImage: file.isImage,
        };
        setAttachments((prev) => [
          ...prev,
          {
            localId,
            name: asset.name,
            status: 'preparing',
            percent: 0,
            uri: asset.uri,
            isImage: asset.isImage,
            sourceAsset: asset,
            abort,
          },
        ]);
        void uploadAssetForItem(localId, asset, abort);
      }
    };
    claim();
    return subscribeIncomingShare(claim);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId]);

  // Claim any pre-staged Workspace Library handoff destined for this BOT (Phase 2).
  useEffect(() => {
    if (!botId) return;
    const claimLibrary = () => {
      const handoff = consumeLibraryComposerHandoffForBot(botId);
      if (!handoff) return;
      if (handoff.sessionMode === 'new' && canCreateBotSession(effectiveAcl, botId)) {
        void createBotConversation(botId)
          .then((created) => {
            if (created?.id) {
              setSessionId(created.id);
              void loadBotConversation(botId, created.id);
            }
          })
          .catch(() => {});
      }
      if (handoff.note?.trim()) {
        const noteText = handoff.note.trim();
        setDraft((prev) => (prev.trim() ? `${prev.trim()}\n${noteText}` : noteText));
      }
      const att = handoff.attachment;
      const isImg = att.kind === 'image' || att.mimeType.toLowerCase().startsWith('image/');
      setAttachments((prev) => {
        if (prev.some((existing) => existing.attachmentId === att.id)) return prev;
        return [
          ...prev,
          {
            localId: `lib-${handoff.id}`,
            name: att.name,
            status: 'ready',
            percent: 100,
            isImage: isImg,
            attachmentId: att.id,
          },
        ];
      });
    };
    claimLibrary();
    return subscribeLibraryComposerHandoff(claimLibrary);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId]);

  // Open workspace files sheet once when navigated from Library L2 provenance.
  const openFilesHandledRef = useRef(false);
  useEffect(() => {
    if (openFilesParam === '1' && !openFilesHandledRef.current && canReadBotWorkspace(effectiveAcl, botId)) {
      openFilesHandledRef.current = true;
      setShowWorkspaceFiles(true);
    }
  }, [botId, effectiveAcl, openFilesParam]);

  function retryAttachment(localId: string) {
    const target = attachments.find((a) => a.localId === localId);
    if (!target?.sourceAsset) return;
    const abort = new AbortController();
    setAttachments((prev) =>
      prev.map((item) =>
        item.localId === localId ? { ...item, status: 'preparing', percent: 0, errorMessage: undefined, abort } : item,
      ),
    );
    void uploadAssetForItem(localId, target.sourceAsset, abort);
  }

  function removeAttachment(localId: string) {
    setAttachments((prev) => {
      const target = prev.find((a) => a.localId === localId);
      target?.abort?.abort();
      return prev.filter((a) => a.localId !== localId);
    });
  }

  async function handleVoiceToggle() {
    if (voiceListening) {
      voiceSessionRef.current?.stop();
      voiceSessionRef.current = null;
      setVoiceListening(false);
      return;
    }
    try {
      const session = await startSystemVoiceDictation({
        language,
        onTranscript: (text) => setDraft(text),
        onEnd: () => {
          voiceSessionRef.current = null;
          setVoiceListening(false);
        },
      });
      if (session.mode === 'keyboard_fallback') {
        inputRef.current?.focus();
        flashNotice(translateMobile(language, 'chatVoiceKeyboardHint'));
        return;
      }
      voiceSessionRef.current = session;
      setVoiceListening(true);
    } catch (err) {
      flashNotice(err instanceof Error ? err.message : translateMobile(language, 'chatVoiceKeyboardHint'));
    }
  }

  async function executeSlashCommand(cmdId: SlashCommandSpec['id'], arg = '') {
    if (!botId) return;
    if (cmdId === 'new') {
      setDraft('');
      composerKit.clearComposerState();
      const created = await createBotConversation(botId).catch(() => undefined);
      if (created?.id) setSessionId(created.id);
      return;
    }
    if (cmdId === 'model') {
      setDraft('');
      composerKit.clearComposerState();
      Keyboard.dismiss();
      void handleOpenModelPicker();
      return;
    }
    if (cmdId === 'compact') {
      if (!resolvedSessionId) return;
      setDraft('');
      composerKit.clearComposerState();
      await compactConversation(botId, resolvedSessionId);
      flashNotice(tMobile(language, 'mobile.bots.contextCompacted'));
      return;
    }
    if (cmdId === 'plan') {
      if (!resolvedSessionId) return;
      setDraft('');
      composerKit.clearComposerState();
      const nextEnabled = !activeConversation?.planMode;
      await setConversationPlanMode(botId, resolvedSessionId, nextEnabled);
      flashNotice(tMobile(language, nextEnabled ? 'common.session.planModeOn' : 'common.session.planModeOff'));
      return;
    }
    if (cmdId === 'export') {
      if (!resolvedSessionId) return;
      setDraft('');
      composerKit.clearComposerState();
      const exported = await exportConversationMarkdown(botId, resolvedSessionId).catch(() => undefined);
      if (exported?.markdown) {
        await Share.share({ message: exported.markdown, title: exported.fileName }).catch(async () => {
          await Clipboard.setStringAsync(exported.markdown).catch(() => {});
          flashNotice(tMobile(language, 'mobile.bots.messageCopied'));
        });
      }
      return;
    }
    if (cmdId === 'side') {
      setDraft('');
      composerKit.clearComposerState();
      const anchor = messages[messages.length - 1] ?? {
        id: 'side-anchor',
        role: 'assistant' as const,
        text: activeConversation?.title ?? bot?.name ?? '',
        createdAt: Date.now(),
      };
      setSideQuestionAnchor(anchor);
      setSideQuestionInput(arg);
      setSideQuestionAnswer(null);
      return;
    }
    if (cmdId === 'to-flow') {
      setDraft(tMobile(language, 'common.composer.slash.toFlowPrompt'));
      return;
    }
    if (cmdId === 'help') {
      setDraft('');
      composerKit.clearComposerState();
      flashNotice('/new · /compact · /model · /plan · /export · /side · /to-flow · @');
    }
  }

  function handleSelectSlashCommand(cmd: SlashCommandSpec) {
    if (cmd.id === 'compact' || cmd.id === 'side') {
      // Execute immediately on tap (with optional argument when typed directly).
      void executeSlashCommand(cmd.id).catch((err) => flashNotice(formatRemoteErrorMessage(err, language)));
      return;
    }
    void executeSlashCommand(cmd.id).catch((err) => flashNotice(formatRemoteErrorMessage(err, language)));
  }

  async function handleSend() {
    if (!botId) return;
    if (!canChat) {
      flashNotice(tMobile(language, 'mobile.bots.yourSharedAccessRoleIs'));
      return;
    }
    try {
      const { wireText, contextRefs, slashInvocation } = composerKit.serializeForSend();
      if (slashInvocation && readyAttachmentIds.length === 0) {
        await executeSlashCommand(slashInvocation.id, slashInvocation.arg);
        return;
      }

      let targetSessionId: string | undefined = resolvedSessionId;
      if (!targetSessionId) {
        const guard = sessionGuardRef.current!;
        const seq = guard.beginManualSwitch();
        const created = await createBotConversation(botId);
        targetSessionId = created?.id;
        if (targetSessionId && guard.isCurrent(seq)) {
          setSessionId(targetSessionId);
        }
      }
      if (!targetSessionId) return;

      if (isStreaming && !canSend && activeStreamRunId) {
        await cancelRun(activeStreamRunId);
        return;
      }
      if (!canSend) return;

      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      }

      const rawText = wireText;
      const quoteLabel = quotedMessage
        ? quotedMessage.text.trim()
          ? renderMentionDisplayText(quotedMessage.text).split('\n')[0]!.slice(0, 160)
          : quotedMessage.imageName
            ? `[${tMobile(language, 'mobile.bots.image')}: ${quotedMessage.imageName}]`
            : ''
        : '';
      const text = quoteLabel ? `> ${quoteLabel}\n\n${rawText}` : rawText;
      const attachmentIds = [...readyAttachmentIds];
      const attachmentPreviews: MobileChatAttachment[] = attachments
        .filter((a) => a.status === 'ready' && a.attachmentId)
        .map((a) => ({
          id: a.attachmentId!,
          name: a.name,
          mimeType: a.sourceAsset?.mimeType ?? (a.isImage ? 'image/jpeg' : undefined),
          kind: a.isImage ? 'image' : 'file',
          localUri: a.uri,
        }));
      const editTargetId = editingMessageId;
      const locationToSend = attachedLocation ?? undefined;
      setDraft('');
      composerKit.clearComposerState();
      setAttachments([]);
      setAttachedLocation(null);
      setQuotedMessage(null);
      setEditingMessageId(null);
      nearBottomRef.current = true;

      if (editTargetId && rawText.trim()) {
        await editAndResendBotMessage(botId, targetSessionId, editTargetId, rawText.trim());
        flashNotice(tMobile(language, 'mobile.bots.editedAndResent'));
        return;
      }

      if (isStreaming && attachmentIds.length === 0 && !locationToSend && contextRefs.length === 0 && text.trim()) {
        const res = await steerOrQueueBotMessage(botId, targetSessionId, activeStreamRunId, text);
        flashNotice(translateMobile(language, res.delivery === 'steered' ? 'chatSteeredHint' : 'chatQueuedHint'));
        return;
      }

      await sendBotMessage(
        botId,
        targetSessionId,
        text,
        attachmentIds.length ? attachmentIds : undefined,
        attachmentPreviews.length ? attachmentPreviews : undefined,
        locationToSend,
        contextRefs.length ? contextRefs : undefined,
      );
    } catch (err) {
      flashNotice(formatRemoteErrorMessage(err, language));
    }
  }

  const [retryingFailedRunId, setRetryingFailedRunId] = useState<string | null>(null);
  const retryingFailedRunRef = useRef<string | null>(null);

  const handleRetryFailedRun = useCallback(
    (failed: MobileFailedRunSummary) => {
      if (!canChat || !resolvedSessionId) return;
      if (retryingFailedRunRef.current === failed.runId) return;
      retryingFailedRunRef.current = failed.runId;
      setRetryingFailedRunId(failed.runId);
      void retryBotMessage(botId, resolvedSessionId, failed.userMessageId, failed.runId)
        .catch((err) => {
          flashNotice(formatRemoteErrorMessage(err, language));
        })
        .finally(() => {
          if (retryingFailedRunRef.current === failed.runId) {
            retryingFailedRunRef.current = null;
            setRetryingFailedRunId(null);
          }
        });
    },
    [botId, canChat, flashNotice, language, resolvedSessionId, retryBotMessage],
  );

  const handleEditLastUserMessage = useCallback(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const item = messages[i];
      if (item && item.role === 'user' && item.text.trim()) {
        setDraft(item.text);
        setTimeout(() => inputRef.current?.focus(), 60);
        return;
      }
    }
  }, [messages]);

  const handleInspectFailedRun = useCallback(
    (runId: string) => {
      void handleInspectRun(runId);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [inspectRunDetail],
  );

  const handleDismissFailedRun = useCallback(
    (runId: string) => {
      if (!resolvedSessionId) return;
      useRunStreamStore.getState().dismissSessionFailedRun(resolvedSessionId, runId);
    },
    [resolvedSessionId],
  );

  useKeyCommand(
    'send',
    () => {
      if (!isFocused || anyModalOpen || !canChat || !canSend) return false;
      void handleSend();
      return true;
    },
    isFocused && !anyModalOpen && canChat && canSend,
  );

  useKeyCommand(
    'search',
    () => {
      if (!isFocused || anyModalOpen) return false;
      setSearchQuery('');
      setSearchResults([]);
      setShowSearchModal(true);
      return true;
    },
    isFocused && !anyModalOpen,
  );

  useKeyCommand(
    'newSession',
    () => {
      if (!isFocused || anyModalOpen || !canCreateSession) return false;
      void handleCreateSession();
      return true;
    },
    isFocused && !anyModalOpen && canCreateSession,
  );

  useKeyCommand(
    'prevTurn',
    () => {
      if (!isFocused || anyModalOpen || composerFocused || chatNav.getSheetState().open) return false;
      return chatNav.stepTurn(-1);
    },
    isFocused && !anyModalOpen && !composerFocused,
  );

  useKeyCommand(
    'nextTurn',
    () => {
      if (!isFocused || anyModalOpen || composerFocused || chatNav.getSheetState().open) return false;
      return chatNav.stepTurn(1);
    },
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
            sessionId={resolvedSessionId}
            messages={messages}
            initialScrollIndex={messages.length > 0 ? messages.length - 1 : undefined}
            hasMore={hasMore}
            loadingOlder={loadingOlder}
            starterPrompts={bot?.starterPrompts}
            language={language}
            streamingMode={resolvedModelSelection.streamingMode}
            ownerAccess={ownerAccess}
            allowDownloadAttach={allowDownloadAttach}
            topPadding={topChromeHeight + 12}
            bottomPadding={bottomComposerClearance}
            artifactsByRun={artifactsByRun}
            artifactDownloadProgress={artifactDownloadProgress}
            changesByMessageId={changesByMessageId}
            actionsByRunId={actionsByRunId}
            inlineAttentions={inlineAttentions}
            onScroll={handleScroll}
            onScrollBeginDrag={handleScrollBeginDrag}
            onContentSizeChange={handleContentSizeChange}
            onLoadOlder={handleLoadOlderCb}
            onPickStarterPrompt={handlePickStarterPrompt}
            onLongPressMessage={handleLongPressMessage}
            onResolveImageUri={handleResolveAttachmentImageUri}
            onOpenAttachment={handleOpenMessageAttachmentCb}
            onDownloadAttachment={downloadAttachment}
            onSubmitA2ui={submitA2uiAction}
            onPreviewArtifact={handlePreviewArtifactCb}
            onOpenDiff={handleOpenDiffCb}
            onUndoControlAction={handleUndoControlAction}
            onOpenExecutorInspector={handleOpenExecutorInspector}
            onRespondAttention={respondAttention}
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
            onReorderQueuedMessages={reorderQueuedMessages}
            onCancelRun={cancelRun}
            retryingFailedRunId={retryingFailedRunId}
            onRetryFailedRun={canChat ? handleRetryFailedRun : undefined}
            onEditLastMessage={canChat ? handleEditLastUserMessage : undefined}
            onInspectFailedRun={handleInspectFailedRun}
            onDismissFailedRun={handleDismissFailedRun}
            onNotice={flashNotice}
            navController={chatNav}
          />
        </View>

        {/* Lightweight top scrim (GPU-native CAGradientLayer on iOS, solid fade fallback elsewhere) */}
        <View pointerEvents="none" style={[styles.topHeaderScrim, { height: topChromeHeight + 18 }]}>
          {NativeProgressiveBlurView ? (
            <NativeProgressiveBlurView
              colorScheme={theme.scheme}
              backgroundColor={theme.colors.background}
              style={StyleSheet.absoluteFill}
            />
          ) : (
            <View style={[StyleSheet.absoluteFill, { backgroundColor: theme.colors.background, opacity: 0.92 }]} />
          )}
        </View>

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
              tintColor={theme.scheme === 'dark' ? 'rgba(28, 27, 26, 0.72)' : 'rgba(255, 255, 255, 0.74)'}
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
                tintColor={theme.scheme === 'dark' ? 'rgba(28, 27, 26, 0.78)' : 'rgba(255, 255, 255, 0.82)'}
                contentStyle={styles.titlePillContent}
              >
                {(() => {
                  let runningCount = 0;
                  let hasAwaiting = false;
                  let hasErr = false;
                  for (const c of conversations) {
                    if (c.archived) continue;
                    const st = c.runtimeSummary?.state;
                    if (st === 'awaiting') hasAwaiting = true;
                    else if (st === 'error') hasErr = true;
                    else if (st === 'running') runningCount += 1;
                  }
                  if (isStreaming && runningCount === 0) runningCount = 1;
                  const connIndicator = resolveClientConnectionIndicator(connectionState);
                  const dotBg = hasAwaiting
                    ? theme.colors.warning
                    : hasErr
                      ? theme.colors.danger
                      : runningCount > 0
                        ? theme.colors.accent
                        : connIndicator.status === 'relay'
                          ? theme.colors.info
                          : theme.colors.success;
                  return (
                    <>
                      {!isOnline ? (
                        <ConnectionDot status={connIndicator.status} size={8} />
                      ) : (
                        <View style={[styles.titleDot, { backgroundColor: dotBg }]} />
                      )}
                      <Text
                        style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600', flexShrink: 1 }}
                        numberOfLines={1}
                      >
                        {activeConversation?.title && conversations.length > 1
                          ? `${bot?.name ?? 'BOT'} · ${activeConversation.title}`
                          : (bot?.name ?? botId ?? 'BOT')}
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
                tintColor={theme.scheme === 'dark' ? 'rgba(28, 27, 26, 0.72)' : 'rgba(255, 255, 255, 0.74)'}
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
          const composerCtxPct = sessionContextSnap
            ? Math.max(0, Math.min(100, Math.round(sessionContextSnap.percent)))
            : 0;

          return (
            <KeyboardStickyView
              enabled={!anyModalOpen}
              offset={{ closed: 0, opened: Math.max(insets.bottom - 10, 0) }}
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
              <View
                style={{
                  width: '100%',
                  maxWidth: adaptive.isWide ? adaptive.readingMaxWidth : undefined,
                  gap: 8,
                }}
              >
                {quotedMessage || editingMessageId ? (
                  <View
                    style={[
                      styles.noticePill,
                      {
                        backgroundColor: theme.colors.surface,
                        borderColor: theme.colors.border,
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 8,
                      },
                    ]}
                  >
                    {!editingMessageId && quotedMessage?.imageUri ? (
                      <ExpoImage
                        source={{ uri: quotedMessage.imageUri }}
                        style={styles.quoteThumb}
                        contentFit="cover"
                        cachePolicy="memory-disk"
                      />
                    ) : null}
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 12, flex: 1 }} numberOfLines={1}>
                      {editingMessageId
                        ? tMobile(language, 'mobile.bots.editingMessageToResend')
                        : `${tMobile(language, 'mobile.bots.quoting')}${
                            quotedMessage?.text.trim()
                              ? quotedMessage.text
                              : (quotedMessage?.imageName ?? tMobile(language, 'mobile.bots.image2'))
                          }`}
                    </Text>
                    <Pressable
                      onPress={() => {
                        setQuotedMessage(null);
                        setEditingMessageId(null);
                      }}
                      hitSlop={6}
                    >
                      <Reicon name="x" color={theme.colors.muted} size={13} boxSize={16} />
                    </Pressable>
                  </View>
                ) : null}

                {feedbackNotice ? (
                  <View
                    style={[
                      styles.noticePill,
                      { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                    ]}
                  >
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '500' }}>
                      {feedbackNotice}
                    </Text>
                  </View>
                ) : null}

                {attachments.length > 0 || attachedLocation || showScreenshotPill || voiceListening ? (
                  <View style={styles.attachChipsRow}>
                    {voiceListening ? (
                      <Pressable
                        onPress={() => void handleVoiceToggle()}
                        style={[
                          styles.attachChip,
                          {
                            backgroundColor: theme.colors.selected,
                            borderColor: theme.colors.accent,
                          },
                        ]}
                      >
                        <Reicon name="mic" color={theme.colors.accent} size={13} boxSize={16} />
                        <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
                          {tMobile(language, 'mobile.bots.voiceListeningHint')}
                        </Text>
                      </Pressable>
                    ) : null}
                    {showScreenshotPill ? (
                      <View
                        style={[
                          styles.attachChip,
                          {
                            backgroundColor: theme.colors.selected,
                            borderColor: theme.colors.accent,
                          },
                        ]}
                      >
                        <Pressable
                          onPress={() => void handleAttachRecentScreenshot()}
                          style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}
                        >
                          <Reicon name="image" color={theme.colors.accent} size={13} boxSize={16} />
                          <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
                            {tMobile(language, 'mobile.bots.screenshotAttachPrompt')}
                          </Text>
                        </Pressable>
                        <Pressable
                          onPress={() => {
                            if (screenshotTimerRef.current) {
                              clearTimeout(screenshotTimerRef.current);
                              screenshotTimerRef.current = null;
                            }
                            setShowScreenshotPill(false);
                          }}
                          hitSlop={8}
                        >
                          <Reicon name="x" color={theme.colors.accent} size={12} boxSize={14} />
                        </Pressable>
                      </View>
                    ) : null}
                    {attachedLocation ? (
                      <View
                        style={[
                          styles.attachChip,
                          {
                            backgroundColor: theme.colors.selected,
                            borderColor: theme.colors.accent,
                          },
                        ]}
                      >
                        <Reicon name="mapPin" color={theme.colors.accent} size={13} boxSize={16} />
                        <Text
                          style={{
                            color: theme.colors.accent,
                            fontSize: 12,
                            fontWeight: '600',
                            maxWidth: 180,
                          }}
                          numberOfLines={1}
                        >
                          {tMobile(
                            language,
                            attachedLocation.precision === 'precise'
                              ? 'mobile.bots.locationAttachedPrecise'
                              : 'mobile.bots.locationAttachedCity',
                            { label: attachedLocation.label },
                          )}
                        </Text>
                        <Pressable onPress={() => setAttachedLocation(null)} hitSlop={8}>
                          <Reicon name="x" color={theme.colors.accent} size={12} boxSize={14} />
                        </Pressable>
                      </View>
                    ) : null}
                    {attachments.map((att) => (
                      <View
                        key={att.localId}
                        style={[
                          styles.attachChip,
                          {
                            backgroundColor: att.status === 'error' ? theme.colors.dangerBg : theme.colors.surface,
                            borderColor: att.status === 'error' ? theme.colors.danger : theme.colors.border,
                          },
                        ]}
                      >
                        {att.isImage && att.uri ? (
                          <ExpoImage
                            source={{ uri: att.uri }}
                            style={styles.attachThumb}
                            contentFit="cover"
                            cachePolicy="memory-disk"
                          />
                        ) : (
                          <Reicon
                            name={fileVisualToMobileIcon(
                              getFileVisualKind({ name: att.name, mimeType: att.sourceAsset?.mimeType }),
                            )}
                            color={fileVisualMobileColor(
                              getFileVisualKind({ name: att.name, mimeType: att.sourceAsset?.mimeType }),
                              theme,
                            )}
                            size={13}
                            boxSize={16}
                          />
                        )}
                        <Text
                          style={{
                            color: att.status === 'error' ? theme.colors.dangerFg : theme.colors.text,
                            fontSize: 12,
                            maxWidth: 132,
                          }}
                          numberOfLines={1}
                        >
                          {att.name}
                        </Text>
                        {att.status === 'ready' && att.attachmentId ? (
                          <Pressable
                            accessibilityLabel={tMobile(language, 'common.composer.mention.insertRef')}
                            onPress={() => {
                              void Haptics.selectionAsync().catch(() => {});
                              composerKit.insertAttachmentRef({
                                id: att.attachmentId!,
                                name: att.name,
                                mimeType: att.sourceAsset?.mimeType,
                                kind: att.isImage ? 'image' : 'file',
                              });
                              inputRef.current?.focus();
                            }}
                            hitSlop={6}
                          >
                            <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '700' }}>@</Text>
                          </Pressable>
                        ) : null}
                        {att.status === 'preparing' ? (
                          <Text style={{ color: theme.colors.muted, fontSize: 11, fontWeight: '500' }}>
                            {translateMobile(language, 'chatPreparing')}
                          </Text>
                        ) : att.status === 'uploading' ? (
                          <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: '600' }}>
                            {att.percent}%
                          </Text>
                        ) : att.status === 'ready' ? (
                          <Reicon name="check" color={theme.colors.successFg} size={12} boxSize={14} />
                        ) : (
                          <Pressable onPress={() => retryAttachment(att.localId)} hitSlop={6}>
                            <Text style={{ color: theme.colors.dangerFg, fontSize: 11.5, fontWeight: '600' }}>
                              {translateMobile(language, 'chatRetry')}
                            </Text>
                          </Pressable>
                        )}
                        <Pressable onPress={() => removeAttachment(att.localId)} hitSlop={6}>
                          <Reicon
                            name="x"
                            color={att.status === 'error' ? theme.colors.dangerFg : theme.colors.muted}
                            size={13}
                            boxSize={16}
                          />
                        </Pressable>
                      </View>
                    ))}
                  </View>
                ) : null}

                {/* Compact active background delegations pill above composer */}
                {activeDelegations.length > 0 ? (
                  <View style={{ marginBottom: 6, gap: 6 }}>
                    <Pressable
                      onPress={() => setDelegationsExpanded((v) => !v)}
                      style={[
                        styles.composerStatusPill,
                        {
                          alignSelf: 'flex-start',
                          backgroundColor: theme.colors.surface,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <View
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: 999,
                          backgroundColor: theme.colors.accent,
                        }}
                      />
                      <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
                        {tMobile(language, 'mobile.bots.delegationsRunning', { count: activeDelegations.length })}
                      </Text>
                      <Reicon
                        name={delegationsExpanded ? 'chevronDown' : 'chevronRight'}
                        color={theme.colors.muted}
                        size={12}
                        boxSize={14}
                      />
                    </Pressable>
                    {delegationsExpanded ? (
                      <View
                        style={{
                          borderRadius: 14,
                          borderWidth: StyleSheet.hairlineWidth,
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface,
                          paddingHorizontal: 12,
                          paddingVertical: 6,
                        }}
                      >
                        {activeDelegations.map((task, idx) => (
                          <View
                            key={task.id}
                            style={{
                              flexDirection: 'row',
                              alignItems: 'center',
                              gap: 8,
                              paddingVertical: 6,
                              borderTopWidth: idx > 0 ? StyleSheet.hairlineWidth : 0,
                              borderTopColor: theme.colors.border,
                            }}
                          >
                            <Text style={{ color: theme.colors.text, fontSize: 12.5, flex: 1 }} numberOfLines={1}>
                              {task.targetBotName} · {task.requestSummary}
                            </Text>
                            <Pressable
                              onPress={() => {
                                void cancelBotTask(task.id)
                                  .then(() => {
                                    setActiveDelegations((prev) => prev.filter((t) => t.id !== task.id));
                                  })
                                  .catch(() => {});
                              }}
                              hitSlop={6}
                            >
                              <Reicon name="x" color={theme.colors.dangerFg} size={14} boxSize={16} />
                            </Pressable>
                          </View>
                        ))}
                      </View>
                    ) : null}
                  </View>
                ) : null}

                {canChat && composerKit.trigger ? (
                  <MobileMentionPalette
                    mode={composerKit.trigger.mode}
                    isGroupChat={false}
                    hasWorkspace={composerKit.hasWorkspace}
                    language={language}
                    category={composerKit.category}
                    onCategoryChange={composerKit.setCategory}
                    drillDir={composerKit.drillDir}
                    onStepBackDir={composerKit.stepBackDir}
                    onDrillDir={composerKit.setDrillDir}
                    mentionItems={composerKit.mentionItems}
                    slashItems={composerKit.slashItems}
                    slashSkills={composerKit.slashSkills}
                    loading={composerKit.loading}
                    onSelectMention={composerKit.selectMention}
                    onSelectSlash={handleSelectSlashCommand}
                    onSelectSlashSkill={composerKit.selectSlashSkill}
                    onDismiss={composerKit.dismissPalette}
                  />
                ) : null}

                {canChat && composerKit.trackedMentions.length > 0 ? (
                  <MobileComposerMentionStrip
                    mentions={composerKit.trackedMentions}
                    attachmentMimeById={stagedAttachmentMimeById}
                  />
                ) : null}

                {canChat && composerKit.trayContextRefs.length > 0 ? (
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    keyboardShouldPersistTaps="always"
                    contentContainerStyle={styles.contextTray}
                  >
                    {composerKit.trayContextRefs.map((ctx) => (
                      <View
                        key={`${ctx.kind}:${ctx.id}`}
                        style={[
                          styles.contextTrayChip,
                          { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                        ]}
                      >
                        <Reicon
                          name={ctx.kind === 'skill' ? 'sparkles' : 'fileText'}
                          color={theme.colors.textSecondary}
                          size={13}
                          boxSize={16}
                        />
                        <Text
                          style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500', maxWidth: 160 }}
                          numberOfLines={1}
                        >
                          {ctx.kind === 'skill' ? `/${ctx.label}` : ctx.label}
                        </Text>
                        <Pressable onPress={() => composerKit.removeTrayRef(ctx.kind, ctx.id)} hitSlop={6}>
                          <Reicon name="x" color={theme.colors.muted} size={12} boxSize={14} />
                        </Pressable>
                      </View>
                    ))}
                  </ScrollView>
                ) : null}

                {/* Slim model & context status strip shown directly above the active composer */}
                {showComposerStatusStrip ? (
                  <View style={styles.composerStatusRow} testID="bot.composerModelContextStrip">
                    <Pressable
                      disabled={!canSwitchModel}
                      onPress={() => {
                        Keyboard.dismiss();
                        setComposerFocused(false);
                        void handleOpenModelPicker();
                      }}
                      testID="bot.composerModelPill"
                      style={[
                        styles.composerStatusPill,
                        {
                          backgroundColor: resolvedModelSelection.unavailable
                            ? theme.colors.dangerBg
                            : theme.colors.surface,
                          borderColor: resolvedModelSelection.unavailable ? theme.colors.danger : theme.colors.border,
                          flexShrink: 1,
                        },
                      ]}
                    >
                      <Reicon
                        name="sparkles"
                        color={resolvedModelSelection.unavailable ? theme.colors.dangerFg : theme.colors.muted}
                        size={13}
                        boxSize={15}
                      />
                      <Text
                        style={{
                          color: resolvedModelSelection.unavailable
                            ? theme.colors.dangerFg
                            : theme.colors.textSecondary,
                          fontSize: 11.5,
                          fontWeight: '600',
                          flexShrink: 1,
                        }}
                        numberOfLines={1}
                      >
                        {composerModelLabel}
                      </Text>
                      {canSwitchModel ? (
                        <Reicon name="chevronDown" color={theme.colors.muted} size={11} boxSize={13} />
                      ) : null}
                    </Pressable>

                    {sessionContextSnap ? (
                      <Pressable
                        onPress={() => {
                          Keyboard.dismiss();
                          setComposerFocused(false);
                          void handleOpenInspector();
                        }}
                        testID="bot.composerContextPill"
                        style={[
                          styles.composerStatusPill,
                          { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                        ]}
                      >
                        <ContextRing percent={composerCtxPct} size={13} strokeWidth={2} />
                        <Text
                          style={{
                            color:
                              composerCtxPct >= 90
                                ? theme.colors.dangerFg
                                : composerCtxPct >= 75
                                  ? theme.colors.warningFg
                                  : theme.colors.textSecondary,
                            fontSize: 11.5,
                            fontWeight: '600',
                          }}
                          numberOfLines={1}
                        >
                          {composerCtxPct}% · {formatCompactTokens(sessionContextSnap.usedTokens)}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                ) : null}

                {!canChat ? (
                  <LiquidGlassSurface
                    cornerRadius={24}
                    glassStyle="regular"
                    contentStyle={{
                      paddingHorizontal: 18,
                      paddingVertical: 14,
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 8,
                    }}
                  >
                    <Reicon name="lock" color={theme.colors.muted} size={15} boxSize={18} />
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 13.5, flex: 1 }}>
                      {tMobile(language, 'mobile.bots.readOnlyAccessToThis')}
                    </Text>
                  </LiquidGlassSurface>
                ) : (
                  <LiquidGlassSurface
                    cornerRadius={28}
                    glassStyle="regular"
                    interactive
                    contentStyle={styles.composerInner}
                  >
                    {canUploadAttach ? (
                      <Pressable
                        testID="bot.attachButton"
                        accessibilityLabel={translateMobile(language, 'chatAttach')}
                        onPress={() => {
                          if (Platform.OS === 'ios') {
                            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                          }
                          setShowAttachSheet(true);
                        }}
                        style={[styles.attachBtn, { backgroundColor: theme.colors.quiet }]}
                      >
                        <Reicon name="plus" color={theme.colors.textSecondary} size={17} boxSize={22} />
                      </Pressable>
                    ) : null}

                    <Pressable
                      testID="bot.mentionButton"
                      accessibilityLabel={tMobile(language, 'common.composer.mention.title')}
                      onPress={() => {
                        void Haptics.selectionAsync().catch(() => {});
                        composerKit.insertAtTrigger();
                        inputRef.current?.focus();
                      }}
                      style={[styles.attachBtn, { backgroundColor: theme.colors.quiet }]}
                    >
                      <Text style={{ color: theme.colors.accent, fontSize: 15, fontWeight: '700' }}>@</Text>
                    </Pressable>

                    <TextInput
                      testID="bot.composerInput"
                      ref={inputRef}
                      value={composerKit.trackedMentions.length === 0 ? draft : undefined}
                      onChangeText={composerKit.onChangeText}
                      onSelectionChange={(e) => {
                        const { start, end } = e.nativeEvent.selection;
                        composerKit.onSelectionChange(start, end);
                      }}
                      onFocus={() => setComposerFocused(true)}
                      onBlur={() => setComposerFocused(false)}
                      multiline
                      placeholder={
                        voiceListening
                          ? translateMobile(language, 'chatVoiceListening')
                          : translateMobile(language, 'chatPlaceholder')
                      }
                      placeholderTextColor={voiceListening ? theme.colors.accent : theme.colors.muted}
                      style={[styles.input, { color: theme.colors.text, fontSize: theme.typography.base + 1 }]}
                    >
                      {composerKit.trackedMentions.length > 0
                        ? composerKit.draftSegments.map((seg, idx) =>
                            seg.kind === 'mention' ? (
                              <Text
                                key={idx}
                                style={{
                                  color:
                                    seg.mention.kind === 'skill'
                                      ? theme.avatarTones.violet.fg
                                      : seg.mention.kind === 'flow'
                                        ? theme.avatarTones.amber.fg
                                        : seg.mention.kind === 'session'
                                          ? theme.avatarTones.teal.fg
                                          : seg.mention.kind === 'file' ||
                                              seg.mention.kind === 'dir' ||
                                              seg.mention.kind === 'attachment'
                                            ? theme.colors.text
                                            : theme.colors.accent,
                                  backgroundColor:
                                    seg.mention.kind === 'skill'
                                      ? theme.avatarTones.violet.bg
                                      : seg.mention.kind === 'flow'
                                        ? theme.avatarTones.amber.bg
                                        : seg.mention.kind === 'session'
                                          ? theme.avatarTones.teal.bg
                                          : seg.mention.kind === 'file' ||
                                              seg.mention.kind === 'dir' ||
                                              seg.mention.kind === 'attachment'
                                            ? theme.colors.surfaceL2
                                            : theme.colors.accentWash,
                                  fontWeight: '600',
                                }}
                              >
                                {seg.text}
                              </Text>
                            ) : (
                              <Text key={idx} style={{ color: theme.colors.text }}>
                                {seg.text}
                              </Text>
                            ),
                          )
                        : null}
                    </TextInput>

                    <Pressable
                      testID="bot.voiceButton"
                      accessibilityLabel={translateMobile(language, 'chatVoice')}
                      onPress={() => void handleVoiceToggle()}
                      style={[
                        styles.attachBtn,
                        { backgroundColor: voiceListening ? theme.colors.selected : 'transparent' },
                      ]}
                    >
                      <Reicon
                        name="mic"
                        color={voiceListening ? theme.colors.accent : theme.colors.textSecondary}
                        size={17}
                        boxSize={22}
                      />
                    </Pressable>

                    <Pressable
                      accessibilityLabel={
                        isStreaming && !canSend
                          ? translateMobile(language, 'chatStop')
                          : isStreaming && canSend
                            ? translateMobile(language, 'chatSteer')
                            : translateMobile(language, 'chatSend')
                      }
                      onPress={() => void handleSend()}
                      style={[
                        styles.sendCircle,
                        {
                          backgroundColor:
                            isStreaming && !canSend
                              ? theme.colors.text
                              : canSend
                                ? theme.colors.action
                                : theme.colors.quiet,
                        },
                      ]}
                    >
                      <Reicon
                        name={isStreaming && !canSend ? 'stop' : 'arrowUp'}
                        color={
                          isStreaming && !canSend
                            ? theme.colors.background
                            : canSend
                              ? theme.colors.onAction
                              : theme.colors.muted
                        }
                        size={16}
                        boxSize={20}
                      />
                    </Pressable>
                  </LiquidGlassSurface>
                )}
              </View>
            </KeyboardStickyView>
          );
        })()}
      </View>

      <AnchoredHeaderMenu
        visible={showHeaderMenu}
        topOffset={insets.top + 56}
        items={[
          {
            key: 'inspector',
            icon: 'bots',
            label: tMobile(language, 'mobile.bots.botDetailsMemory'),
            testID: 'chat.headerMenu.inspector',
            onPress: () => void handleOpenInspector(),
          },
          {
            key: 'search',
            icon: 'search',
            label: tMobile(language, 'mobile.bots.searchMessages'),
            testID: 'chat.headerMenu.search',
            onPress: () => {
              setSearchQuery('');
              setSearchResults([]);
              setShowSearchModal(true);
            },
          },
          ...(bot?.hasWorkspace && canReadWorkspace
            ? [
                {
                  key: 'files',
                  icon: 'fileText' as const,
                  label: tMobile(language, 'mobile.bots.workspaceFiles'),
                  testID: 'chat.headerMenu.files',
                  onPress: () => setShowWorkspaceFiles(true),
                },
              ]
            : []),
          ...(canSwitchModel
            ? [
                {
                  key: 'model',
                  icon: 'sliders' as const,
                  label: tMobile(language, 'mobile.bots.switchModel'),
                  testID: 'chat.headerMenu.model',
                  onPress: () => void handleOpenModelPicker(),
                },
              ]
            : []),
        ]}
        onClose={() => setShowHeaderMenu(false)}
        testID="chat.headerMoreMenu"
      />

      <SessionSwitcherModal
        visible={showSessions}
        language={language}
        conversations={conversations}
        archivedConversations={archivedConversations}
        activeSessionId={resolvedSessionId}
        draftSessionId={draft.trim() ? resolvedSessionId : undefined}
        allowCreate={canCreateSession}
        onSelect={(sid) => void handleSelectSession(sid)}
        onCreateNew={() => void handleCreateSession()}
        onStop={async (sid) => {
          const stream = useRunStreamStore.getState().activeRunsBySession[sid];
          if (stream?.runId) {
            await cancelRun(stream.runId);
          }
        }}
        onTogglePin={async (sid, nextPinned) => {
          if (!botId) return;
          await setConversationPinned(botId, sid, nextPinned);
        }}
        onRename={(sid, title) => (botId ? renameBotConversation(botId, sid, title) : undefined)}
        onCompact={async (sid) => {
          if (!botId) return;
          await compactConversation(botId, sid);
          flashNotice(tMobile(language, 'mobile.bots.contextCompacted'));
        }}
        onExport={async (sid) => {
          if (!botId) return;
          const exported = await exportConversationMarkdown(botId, sid);
          if (exported?.markdown) {
            await Share.share({ message: exported.markdown, title: exported.fileName }).catch(async () => {
              await Clipboard.setStringAsync(exported.markdown).catch(() => {});
              flashNotice(tMobile(language, 'mobile.bots.messageCopied'));
            });
          }
        }}
        onSaveAsFlow={() => {
          setShowSessions(false);
          setDraft(tMobile(language, 'common.composer.slash.toFlowPrompt'));
        }}
        onArchive={async (sid) => {
          if (!botId) return;
          await archiveBotConversation(botId, sid);
          if (sid === resolvedSessionId) {
            const nextConv = conversations.find((c) => c.id !== sid);
            if (nextConv) {
              void handleSelectSession(nextConv.id);
            } else {
              sessionGuardRef.current?.beginManualSwitch();
              setSessionId(undefined);
            }
          }
        }}
        onRestore={async (sid) => {
          if (!botId) return;
          await restoreConversation(botId, sid);
          setArchivedConversations((prev) => prev.filter((c) => c.id !== sid));
        }}
        onDelete={async (sid) => {
          if (!botId) return;
          await deleteConversation(botId, sid);
          setArchivedConversations((prev) => prev.filter((c) => c.id !== sid));
          if (sid === resolvedSessionId) {
            const nextConv = conversations.find((c) => c.id !== sid);
            if (nextConv) {
              void handleSelectSession(nextConv.id);
            } else {
              sessionGuardRef.current?.beginManualSwitch();
              setSessionId(undefined);
            }
          }
        }}
        onClose={() => setShowSessions(false)}
      />

      <ModelPickerModal
        visible={showModels}
        language={language}
        catalog={modelCatalog}
        botSelection={bot?.selection}
        resolvedSelection={resolvedModelSelection}
        activeSelectionKey={selectedModelKey}
        onSelect={(selection) => {
          setShowModels(false);
          const key =
            selection.kind === 'direct'
              ? `direct:${String(selection.connectionId)}:${String(selection.modelId)}`
              : `route:${String(selection.routeId)}`;
          setSelectedModelKey(key);
          if (botId) {
            void selectBotModel(botId, selection).catch((err) => flashNotice(formatRemoteErrorMessage(err, language)));
          }
        }}
        onClose={() => setShowModels(false)}
      />

      <UnifiedDiffModal
        visible={showDiffModal}
        language={language}
        detail={diffDetail}
        loading={loadingDiff}
        onUndo={handleUndoDiff}
        onReapply={canUndoDiff ? handleReapplyDiff : undefined}
        onClose={() => setShowDiffModal(false)}
      />

      <ArtifactPreviewModal payload={artifactPreview} language={language} onClose={() => setArtifactPreview(null)} />

      {/* Message long-press action menu (M09 / P1-3) */}
      <KeyboardAwareBottomSheet
        visible={Boolean(actionMenuMsg)}
        onClose={() => setActionMenuMsg(null)}
        onDismiss={() => {
          clearRetainedActionMenuMsg();
          handleModalDismissed();
        }}
        maxWidth={460}
        maxHeightRatio={0.78}
      >
        {(() => {
          const menuMsg = retainedActionMenuMsg;
          return (
            <ScrollView style={{ flexShrink: 1 }} nestedScrollEnabled>
              <Pressable
                onPress={async () => {
                  if (menuMsg?.text) {
                    await Clipboard.setStringAsync(menuMsg.text).catch(() => {});
                    flashNotice(tMobile(language, 'mobile.bots.messageCopied'));
                  }
                  setActionMenuMsg(null);
                }}
                style={styles.sheetRow}
              >
                <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                  {tMobile(language, 'mobile.bots.copyText')}
                </Text>
              </Pressable>
              {canChat && (menuMsg?.text || menuMsg?.attachments?.length) ? (
                <Pressable
                  onPress={() => {
                    const firstImg = menuMsg.attachments?.find((a) => isImageAttachment(a));
                    const cachedImgUri = firstImg
                      ? (firstImg.localUri ?? getCachedAttachmentThumbnailUri(firstImg.id, activeHostId))
                      : undefined;
                    setQuotedMessage({
                      id: menuMsg.id,
                      text: menuMsg.text,
                      ...(cachedImgUri ? { imageUri: cachedImgUri } : {}),
                      ...(firstImg ? { imageName: firstImg.name } : {}),
                    });
                    setActionMenuMsg(null);
                    queueModalAfterDismiss(() => inputRef.current?.focus());
                  }}
                  style={[
                    styles.sheetRow,
                    { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                    {tMobile(language, 'mobile.bots.quoteReply')}
                  </Text>
                </Pressable>
              ) : null}
              {canChat && menuMsg?.role === 'user' && resolvedSessionId ? (
                <Pressable
                  onPress={() => {
                    setEditingMessageId(menuMsg.id);
                    setDraft(menuMsg.text);
                    setActionMenuMsg(null);
                    queueModalAfterDismiss(() => inputRef.current?.focus());
                  }}
                  style={[
                    styles.sheetRow,
                    { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                    {tMobile(language, 'mobile.bots.editResend')}
                  </Text>
                </Pressable>
              ) : null}
              {canChat && menuMsg?.role === 'assistant' && botId && resolvedSessionId ? (
                <Pressable
                  onPress={() => {
                    const mid = menuMsg.id;
                    setActionMenuMsg(null);
                    void retryBotMessage(botId, resolvedSessionId, mid).catch((err) =>
                      flashNotice(formatRemoteErrorMessage(err, language)),
                    );
                  }}
                  style={[
                    styles.sheetRow,
                    { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                    {tMobile(language, 'mobile.bots.regenerate')}
                  </Text>
                </Pressable>
              ) : null}
              {menuMsg?.role === 'assistant' && menuMsg.runId ? (
                <Pressable
                  onPress={() => {
                    const rid = menuMsg.runId!;
                    setActionMenuMsg(null);
                    queueModalAfterDismiss(() => void handleInspectRun(rid));
                  }}
                  style={[
                    styles.sheetRow,
                    { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                    {tMobile(language, 'mobile.bots.inspectReasoningToolSteps')}
                  </Text>
                </Pressable>
              ) : null}
              {canCreateSession && menuMsg && botId && resolvedSessionId ? (
                <Pressable
                  onPress={() => {
                    const mid = menuMsg.id;
                    setActionMenuMsg(null);
                    const guard = sessionGuardRef.current!;
                    const seq = guard.beginManualSwitch();
                    void forkConversation(botId, resolvedSessionId, mid)
                      .then((created) => {
                        if (!guard.isCurrent(seq)) return;
                        if (created) {
                          setSessionId(created.id);
                          nearBottomRef.current = true;
                          void loadBotConversation(botId, created.id)
                            .then((resolved) => {
                              if (!guard.isCurrent(seq)) return;
                              if (resolved && resolved !== created.id) {
                                setSessionId(resolved);
                              }
                            })
                            .catch(() => {});
                          flashNotice(tMobile(language, 'mobile.bots.forkedIntoNewConversation'));
                        }
                      })
                      .catch((err) => {
                        if (!guard.isCurrent(seq)) return;
                        flashNotice(formatRemoteErrorMessage(err, language));
                      });
                  }}
                  style={[
                    styles.sheetRow,
                    { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                    {tMobile(language, 'mobile.bots.forkConversationHere')}
                  </Text>
                </Pressable>
              ) : null}
              {canChat && allowManageV1 && menuMsg && botId && resolvedSessionId ? (
                <Pressable
                  onPress={() => {
                    const anchor = menuMsg;
                    setSideQuestionInput('');
                    setSideQuestionAnswer(null);
                    setActionMenuMsg(null);
                    queueModalAfterDismiss(() => setSideQuestionAnchor(anchor));
                  }}
                  style={[
                    styles.sheetRow,
                    { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                    {tMobile(language, 'mobile.bots.askSideQuestion')}
                  </Text>
                </Pressable>
              ) : null}
              {canChat && !isStreaming && menuMsg?.role === 'user' && botId && resolvedSessionId ? (
                <Pressable
                  onPress={() => {
                    const mid = menuMsg.id;
                    setActionMenuMsg(null);
                    queueModalAfterDismiss(() => {
                      void previewRewind(botId, resolvedSessionId, mid)
                        .then((preview) => {
                          if (preview) setRewindPreview(preview);
                        })
                        .catch((err) => flashNotice(formatRemoteErrorMessage(err, language)));
                    });
                  }}
                  style={[
                    styles.sheetRow,
                    { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.dangerFg, fontSize: 15, fontWeight: '500' }}>
                    {tMobile(language, 'mobile.bots.rewindToThisMessage')}
                  </Text>
                </Pressable>
              ) : null}
              {canChat && allowManageV1 && !isStreaming && menuMsg && botId && resolvedSessionId ? (
                <Pressable
                  onPress={() => {
                    const mid = menuMsg.id;
                    setActionMenuMsg(null);
                    void deleteConversationMessage(botId, resolvedSessionId, mid)
                      .then(() => flashNotice(tMobile(language, 'mobile.bots.messageDeleted')))
                      .catch((err) => flashNotice(formatRemoteErrorMessage(err, language)));
                  }}
                  style={[
                    styles.sheetRow,
                    { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.dangerFg, fontSize: 15, fontWeight: '500' }}>
                    {tMobile(language, 'mobile.bots.deleteMessage')}
                  </Text>
                </Pressable>
              ) : null}
            </ScrollView>
          );
        })()}
      </KeyboardAwareBottomSheet>

      {/* Top-anchored conversation search modal (pageSheet on iOS, centered card on Android tablet) */}
      <AdaptiveSheetModal
        visible={showSearchModal}
        onClose={() => setShowSearchModal(false)}
        maxWidth={720}
        testID="chat.searchModal"
      >
        <View style={[styles.searchSheetHead, { borderBottomColor: theme.colors.border }]}>
          <View
            style={[
              styles.searchInputWrap,
              { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
            ]}
          >
            <Reicon name="search" color={theme.colors.muted} size={15} boxSize={18} />
            <TextInput
              testID="chat.searchInput"
              autoFocus
              value={searchQuery}
              onChangeText={handleSearchQueryChange}
              returnKeyType="search"
              placeholder={tMobile(language, 'mobile.bots.searchBotMessages')}
              placeholderTextColor={theme.colors.muted}
              style={[styles.searchInputField, { color: theme.colors.text }]}
            />
            {searchQuery.length > 0 ? (
              <Pressable onPress={() => handleSearchQueryChange('')} hitSlop={8}>
                <Reicon name="x" color={theme.colors.muted} size={14} boxSize={18} />
              </Pressable>
            ) : null}
          </View>
          <Pressable onPress={() => setShowSearchModal(false)} hitSlop={8} style={{ paddingHorizontal: 4 }}>
            <Text style={{ color: theme.colors.textSecondary, fontSize: 14.5, fontWeight: '600' }}>
              {tMobile(language, 'common.action.cancel')}
            </Text>
          </Pressable>
        </View>

        {searchQuery.trim().length === 0 ? (
          <Text style={{ color: theme.colors.muted, fontSize: 13.5, textAlign: 'center', marginTop: 32 }}>
            {tMobile(language, 'mobile.bots.typeAKeywordToSearch')}
          </Text>
        ) : searchResults.length === 0 ? (
          <Text style={{ color: theme.colors.muted, fontSize: 13.5, textAlign: 'center', marginTop: 32 }}>
            {tMobile(language, 'mobile.bots.noMatchingMessagesFound')}
          </Text>
        ) : (
          <FlatList
            data={searchResults.slice(0, 50)}
            keyExtractor={(hit, idx) => `${hit.sessionId}-${hit.messageId ?? idx}`}
            contentContainerStyle={{ padding: 16 }}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            initialNumToRender={16}
            maxToRenderPerBatch={12}
            windowSize={7}
            renderItem={({ item: hit, index: idx }) => (
              <Pressable
                onPress={() => {
                  setShowSearchModal(false);
                  void handleSelectSession(hit.sessionId);
                }}
                style={[
                  styles.searchResultRow,
                  {
                    backgroundColor: theme.colors.surface,
                    borderColor: theme.colors.border,
                    borderLeftWidth: StyleSheet.hairlineWidth,
                    borderRightWidth: StyleSheet.hairlineWidth,
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderBottomWidth: idx === Math.min(searchResults.length, 50) - 1 ? StyleSheet.hairlineWidth : 0,
                    borderTopLeftRadius: idx === 0 ? 18 : 0,
                    borderTopRightRadius: idx === 0 ? 18 : 0,
                    borderBottomLeftRadius: idx === Math.min(searchResults.length, 50) - 1 ? 18 : 0,
                    borderBottomRightRadius: idx === Math.min(searchResults.length, 50) - 1 ? 18 : 0,
                  },
                ]}
              >
                <View style={{ flex: 1, gap: 3 }}>
                  {hit.title ? (
                    <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }} numberOfLines={1}>
                      {hit.title}
                    </Text>
                  ) : null}
                  <Text style={{ color: theme.colors.text, fontSize: 14, lineHeight: 20 }} numberOfLines={2}>
                    {hit.snippet}
                  </Text>
                </View>
                <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={18} />
              </Pressable>
            )}
          />
        )}
      </AdaptiveSheetModal>

      <WorkspaceFilesModal
        visible={showWorkspaceFiles}
        language={language}
        onListFiles={handleListWorkspaceFiles}
        onReadFile={handleReadWorkspaceFile}
        onClose={() => setShowWorkspaceFiles(false)}
      />

      <BotInspectorModal
        visible={showInspector}
        language={language}
        bot={bot}
        sessionId={resolvedSessionId}
        resolvedModel={resolvedModelSelection}
        initialContext={sessionContextSnap}
        canChat={canChat}
        canSwitchModel={canSwitchModel}
        canReadWorkspace={Boolean(bot?.hasWorkspace && canReadWorkspace)}
        canStartGroupChat={ownerAccess && bots.length > 1}
        canEditBot={allowEditBot}
        canCreateSchedule={allowCreateSchedule}
        canManageSchedules={canManageSchedules(effectiveAcl)}
        canInspectCapabilities={canInspectCapabilitiesOnHost(effectiveAcl, hostCapabilities)}
        canWriteMemory={allowWriteMemory}
        canReviewMemoryCandidates={ownerAccess && allowManageV1}
        archivedConversations={archivedConversations}
        schedules={schedules}
        onLoadContext={getConversationContext}
        onContextUpdated={setSessionContextSnap}
        onCompactContext={compactConversation}
        onRestoreConversation={async (bid, sid, expectedVersion) => {
          await restoreConversation(bid, sid, expectedVersion);
          const refreshed = await listArchivedConversations(bid).catch(() => []);
          setArchivedConversations(refreshed);
        }}
        onLoadMemory={listBotMemory}
        onSaveMemory={saveBotMemory}
        onDeleteMemory={deleteBotMemory}
        memoryLifecycleSupported={hostCapabilities.has('memory-lifecycle-v1')}
        onSetMemoryTier={setBotMemoryTier}
        onSetMemoryPinned={setBotMemoryPinned}
        onSetMemoryExpiry={setBotMemoryExpiry}
        onRestoreRetiredMemory={restoreRetiredBotMemory}
        onCurateMemoryNow={curateBotMemoryNow}
        onPreviewUndoCuration={previewUndoMemoryCuration}
        onUndoCurationBatch={undoMemoryCurationBatch}
        onLoadCandidates={listMemoryCandidates}
        onApproveCandidate={applyMemoryCandidate}
        onRejectCandidate={rejectMemoryCandidate}
        onLoadFollowUps={listBotFollowUps}
        onRespondFollowUp={respondFollowUp}
        onIgnoreFollowUp={ignoreFollowUp}
        onCloseFollowUp={closeFollowUp}
        proactiveSupported={hostCapabilities.has('proactive-v1')}
        ownerAccess={ownerAccess}
        webhooksSupported={hostCapabilities.has('webhook-remote-v1')}
        onLoadProactiveConfig={getProactiveConfig}
        onSaveProactiveConfig={saveProactiveConfig}
        onLoadWaits={listBotWaits}
        onCloseWait={closeBotWait}
        onSetBotNotificationLevel={setBotNotificationLevel}
        onLoadWebhooks={listWebhooks}
        onLoadWebhookRelayStatus={getWebhookRelayStatus}
        onToggleWebhookEnabled={setWebhookEnabled}
        onRotateWebhookUrl={rotateWebhookUrl}
        onOpenModelPicker={() => queueModalAfterDismiss(() => void handleOpenModelPicker())}
        onOpenWorkspaceFiles={() => queueModalAfterDismiss(() => setShowWorkspaceFiles(true))}
        onOpenCapabilities={() => queueModalAfterDismiss(() => setShowCapabilities(true))}
        onEditBot={() => queueModalAfterDismiss(() => setShowEditBot(true))}
        onCreateSchedule={() =>
          queueModalAfterDismiss(() => {
            setEditingSchedule(null);
            setShowAddSchedule(true);
          })
        }
        onToggleSchedule={toggleSchedule}
        onEditSchedule={(rule) =>
          queueModalAfterDismiss(() => {
            setEditingSchedule(rule);
            setShowAddSchedule(true);
          })
        }
        onOpenScheduleDetail={(rule) =>
          queueModalAfterDismiss(() => {
            router.push(`/schedules/${encodeURIComponent(rule.id)}` as Href);
          })
        }
        onViewAllSchedules={() =>
          queueModalAfterDismiss(() => {
            router.push('/schedules?mode=bot' as Href);
          })
        }
        onStartGroupChat={() => queueModalAfterDismiss(() => setShowCreateGroupFromBot(true))}
        onClose={() => setShowInspector(false)}
        onDismiss={handleModalDismissed}
      />

      <BotEditorModal
        visible={showEditBot}
        language={language}
        mode="edit"
        bot={bot}
        ownerAccess={ownerAccess}
        botGroups={botGroups}
        onSaveCreate={createBot}
        onSaveUpdate={updateBot}
        onArchive={archiveBot}
        onArchived={() => router.back()}
        onClose={() => setShowEditBot(false)}
      />

      <CapabilitiesOverviewModal
        visible={showCapabilities}
        language={language}
        botId={botId}
        botName={bot?.name}
        initialTab={capabilitiesInitialTab}
        canManage={canManageCapabilitiesOnHost(effectiveAcl, hostCapabilities)}
        hostKey={activeHostId ?? 'none'}
        isOnline={connectionState.kind === 'online'}
        onListMcpServers={listMcpServers}
        onListMcpOptOuts={listMcpOptOuts}
        onSetMcpEnabled={setMcpServerEnabled}
        onBindMcpToBot={bindMcpServerToBot}
        onUnbindMcpFromBot={unbindMcpServerFromBot}
        onListSkills={listSkills}
        onListSystemSkills={listSystemSkills}
        onListExecutorSkills={listSkillsForExecutor}
        onInspectSkill={inspectSkill}
        onSetSkillEnabled={setSkillEnabled}
        onBindSkillToBot={bindSkillToBot}
        onUnbindSkillFromBot={unbindSkillFromBot}
        onClose={() => {
          setShowCapabilities(false);
          setCapabilitiesInitialTab(undefined);
        }}
      />

      <ScheduleEditorModal
        visible={showAddSchedule}
        language={language}
        rule={editingSchedule}
        bots={bots}
        flows={activeFlowsForSchedule}
        sessions={conversations}
        defaultSessionId={resolvedSessionId}
        defaultTarget={scheduleDefaultTarget}
        onPreview={previewSchedule}
        onSave={saveSchedule}
        onDelete={deleteSchedule}
        onClose={() => {
          setShowAddSchedule(false);
          setEditingSchedule(null);
        }}
      />

      <KeyboardAwareBottomSheet
        visible={Boolean(sideQuestionAnchor)}
        onClose={() => setSideQuestionAnchor(null)}
        onDismiss={clearRetainedSideQuestionAnchor}
        sheetStyle={{ padding: 16, gap: 12 }}
        testID="chat.sideQuestionSheet"
      >
        <View style={{ gap: 12 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <Text style={{ color: theme.colors.text, fontSize: 15.5, fontWeight: '700' }}>
              {tMobile(language, 'mobile.bots.sideQuestion')}
            </Text>
            <Pressable onPress={() => setSideQuestionAnchor(null)} hitSlop={8}>
              <Reicon name="x" color={theme.colors.muted} size={16} />
            </Pressable>
          </View>
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <TextInput
              autoFocus
              value={sideQuestionInput}
              onChangeText={setSideQuestionInput}
              placeholder={tMobile(language, 'mobile.bots.askAQuickSideQuestion')}
              placeholderTextColor={theme.colors.muted}
              style={{
                flex: 1,
                backgroundColor: theme.colors.background,
                borderColor: theme.colors.border,
                borderWidth: StyleSheet.hairlineWidth,
                borderRadius: 12,
                paddingHorizontal: 12,
                paddingVertical: 9,
                color: theme.colors.text,
                fontSize: 14,
              }}
            />
            <Pressable
              disabled={sideQuestionBusy || !sideQuestionInput.trim()}
              onPress={async () => {
                if (!botId || !resolvedSessionId || !sideQuestionInput.trim()) return;
                setSideQuestionBusy(true);
                try {
                  const res = await askSideQuestion(
                    botId,
                    resolvedSessionId,
                    sideQuestionInput.trim(),
                    retainedSideQuestionAnchor?.id,
                  );
                  setSideQuestionAnswer(res?.answer ?? '');
                } catch (err) {
                  setSideQuestionAnswer(formatRemoteErrorMessage(err, language));
                } finally {
                  setSideQuestionBusy(false);
                }
              }}
              style={{
                backgroundColor: theme.colors.action,
                borderRadius: 999,
                paddingHorizontal: 14,
                alignItems: 'center',
                justifyContent: 'center',
                opacity: sideQuestionBusy || !sideQuestionInput.trim() ? 0.45 : 1,
              }}
            >
              <Text style={{ color: theme.colors.onAction, fontSize: 13, fontWeight: '600' }}>
                {sideQuestionBusy ? '…' : tMobile(language, 'mobile.bots.ask')}
              </Text>
            </Pressable>
          </View>
          {sideQuestionAnswer !== null ? (
            <ScrollView style={{ maxHeight: 220 }} keyboardShouldPersistTaps="handled">
              <RichMessageContent text={sideQuestionAnswer} language={language} />
            </ScrollView>
          ) : null}
        </View>
      </KeyboardAwareBottomSheet>

      <GroupCreateModal
        visible={showCreateGroupFromBot}
        language={language}
        bots={bots}
        botGroups={botGroups}
        sourceBotId={botId}
        sourceSessionId={resolvedSessionId}
        onCreateStandalone={async () => undefined}
        onCreateFromBot={createGroupChatFromBot}
        onCreated={(gc) => router.push(`/groups/${encodeURIComponent(gc.id)}` as never)}
        onClose={() => setShowCreateGroupFromBot(false)}
      />

      <RewindPreviewModal
        preview={rewindPreview}
        language={language}
        committing={committingRewind}
        onConfirm={async () => {
          if (!rewindPreview) return;
          setCommittingRewind(true);
          try {
            await commitRewind(rewindPreview.botId, rewindPreview.sessionId, rewindPreview.targetMessageId);
            setRewindPreview(null);
            flashNotice(tMobile(language, 'mobile.bots.rewoundConversationWorkspaceChanges'));
          } catch (err) {
            flashNotice(formatRemoteErrorMessage(err, language));
          } finally {
            setCommittingRewind(false);
          }
        }}
        onClose={() => setRewindPreview(null)}
      />

      <RunDetailInspectModal
        visible={showRunDetail}
        loading={loadingRunDetail}
        detail={runDetail}
        language={language}
        onClose={() => setShowRunDetail(false)}
      />

      <KeyboardAwareBottomSheet
        visible={showAttachSheet}
        onClose={() => setShowAttachSheet(false)}
        maxWidth={460}
        maxHeightRatio={0.7}
      >
        <ScrollView style={{ flexShrink: 1 }} nestedScrollEnabled>
          {(
            [
              ['camera', translateMobile(language, 'chatAttachCamera')],
              ['library', translateMobile(language, 'chatAttachLibrary')],
              ['clipboard', tMobile(language, 'mobile.bots.pasteImageFromClipboard')],
              ['file', translateMobile(language, 'chatAttachFile')],
            ] as const
          ).map(([kind, label], idx) => (
            <Pressable
              key={kind}
              onPress={() => void handlePickAndUpload(kind)}
              style={[
                styles.sheetRow,
                {
                  borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                  borderTopColor: theme.colors.border,
                },
              ]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>{label}</Text>
              <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
            </Pressable>
          ))}
          {locationPrefs.enabled ? (
            <>
              <Pressable
                onPress={() => void handleAttachLocation('city')}
                style={[
                  styles.sheetRow,
                  {
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: theme.colors.border,
                  },
                ]}
              >
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <Reicon name="mapPin" color={theme.colors.accent} size={16} boxSize={18} />
                  <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                    {tMobile(language, 'mobile.bots.locationShareCity')}
                  </Text>
                </View>
                <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
              </Pressable>
              <Pressable
                onPress={() => void handleAttachLocation('precise')}
                style={[
                  styles.sheetRow,
                  {
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: theme.colors.border,
                  },
                ]}
              >
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <Reicon name="mapPin" color={theme.colors.textSecondary} size={16} boxSize={18} />
                  <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                    {tMobile(language, 'mobile.bots.locationSharePrecise')}
                  </Text>
                </View>
                <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
              </Pressable>
            </>
          ) : null}
        </ScrollView>
      </KeyboardAwareBottomSheet>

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

const styles = StyleSheet.create({
  screen: { flex: 1 },
  stream: { flex: 1 },
  messageRow: { marginBottom: 18 },
  topHeaderScrim: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
  },
  floatingHeader: {
    position: 'absolute',
    left: 16,
    right: 16,
    minHeight: 40,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  headerEdgeControl: {
    zIndex: 2,
  },
  headerRightActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  circleGlassBtn: {
    width: 40,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  titlePillCenterLayer: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 1,
  },
  titlePillWrap: {
    maxWidth: '100%',
    alignItems: 'center',
  },
  titlePillContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 9,
    maxWidth: '100%',
  },
  titleDot: { width: 7, height: 7, borderRadius: 4 },
  loadMoreBtn: {
    alignSelf: 'center',
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: 16,
  },
  starterWrap: {
    gap: 10,
    paddingVertical: 20,
  },
  starterChip: {
    paddingHorizontal: 16,
    paddingVertical: 13,
    borderRadius: 16,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
  },
  userBubble: {
    alignSelf: 'flex-end',
    paddingHorizontal: 16,
    paddingVertical: 12,
    maxWidth: '84%',
    borderCurve: 'continuous',
    gap: 8,
  },
  inlineChipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  miniChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 180,
  },
  assistantFlow: {
    alignSelf: 'stretch',
    gap: 12,
    paddingRight: 4,
  },
  queueBox: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 6,
  },
  queueRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  composerDock: {
    position: 'absolute',
    left: 16,
    right: 16,
    gap: 8,
  },
  noticePill: {
    alignSelf: 'center',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  attachChipsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    paddingHorizontal: 4,
  },
  attachChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  attachThumb: {
    width: 22,
    height: 22,
    borderRadius: 6,
  },
  quoteThumb: {
    width: 28,
    height: 28,
    borderRadius: 6,
  },
  composerStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 4,
  },
  composerStatusPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  searchSheet: {
    flex: 1,
  },
  searchSheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  searchInputWrap: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  searchInputField: {
    flex: 1,
    fontSize: 14.5,
    paddingVertical: 0,
  },
  searchResultRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 13,
  },
  contextTray: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingBottom: 6,
  },
  contextTrayChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingLeft: 8,
    paddingRight: 6,
    paddingVertical: 5,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  composerInner: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  attachBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  input: {
    flex: 1,
    maxHeight: 110,
    paddingVertical: 6,
    paddingHorizontal: 2,
  },
  sendCircle: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.36)',
    justifyContent: 'flex-end',
    padding: 16,
  },
  attachSheet: {
    borderRadius: 22,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  sheetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 16,
  },
});
