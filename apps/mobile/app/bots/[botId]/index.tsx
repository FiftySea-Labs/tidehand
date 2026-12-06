import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Keyboard,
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
import { requireNativeViewManager } from 'expo-modules-core';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useIsFocused } from '@react-navigation/native';
import { KeyboardStickyView } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { resolveClientConnectionIndicator } from '@tidehand/remote-protocol';
import { renderMentionDisplayText, type MentionCandidate, type SlashCommandSpec } from '@tidehand/composer-kit';
import { useSplitDetailRoot, useTabletShell } from '../../../src/components/AdaptiveTabletShell';
import { AnchoredHeaderMenu } from '../../../src/components/AnchoredHeaderMenu';
import type { MobileArtifactPreviewPayload } from '../../../src/components/ArtifactPreviewModal';
import { BotChatMessageList } from '../../../src/components/BotChatStreamView';
import {
  BotChatComposerAttachmentsBar,
  type BotChatComposerQuote,
} from '../../../src/components/bot-chat/BotChatComposerAttachmentsBar';
import { BotChatScreenModals } from '../../../src/components/bot-chat/BotChatScreenModals';
import { ChatNavigationSheet } from '../../../src/components/ChatNavigationSheet';
import { ConnectionDot } from '../../../src/components/ConnectionDot';
import { createInitialBottomScrollTracker } from '../../../src/features/bots/initialScrollBottom';
import { useMobileChatNavigation } from '../../../src/features/bots/useMobileChatNavigation';
import { MobileChatNavPill } from '../../../src/components/MobileChatNavPill';
import {
  cacheAttachmentThumbnailUri,
  getCachedAttachmentThumbnailUri,
  isImageAttachment,
} from '../../../src/components/ChatAttachmentGallery';
import { ContextRing } from '../../../src/components/ContextRing';
import { useKeyboardHeight } from '../../../src/components/KeyboardAwareBottomSheet';
import { LiquidGlassSurface } from '../../../src/components/LiquidGlassSurface';
import { MobileComposerMentionStrip } from '../../../src/components/MobileComposerMentionStrip';
import { MobileMentionPalette } from '../../../src/components/MobileMentionPalette';
import { Reicon } from '../../../src/components/Reicon';
import { useAdaptiveLayout } from '../../../src/components/ResponsiveLayout';
import { useRetainedModalValue } from '../../../src/components/SafeModal';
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
import { buildQuotedMessagePrefix, computeBotHeaderRunSummary } from '../../../src/features/bots/bot-chat-helpers';
import { useBotAttachmentMedia } from '../../../src/features/bots/useBotAttachmentMedia';
import type {
  MobileArtifactRecord,
  MobileTurnChangeSetDetail,
  MobileTurnChangeSetSummary,
} from '../../../src/features/files/diffAndFilesStore';
import type { MobileScheduleSummary } from '../../../src/features/flows/flowStore';
import { classifyArtifactPreviewKind, uint8ArrayToBase64 } from '../../../src/features/media/binaryUtils';
import {
  canBrowseWorkspaceTreeOnHost,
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
import { tMobile, translateMobile } from '../../../src/i18n';
import { useMobileTheme } from '../../../src/theme/ThemeProvider';
import { BotDelegationsBanner } from '../../../src/features/bots/BotDelegationsBanner';
import {
  botChatScreenStyles as styles,
  type NativeProgressiveBlurProps,
} from '../../../src/features/bots/botChatScreenStyles';

let NativeProgressiveBlurView: React.ComponentType<NativeProgressiveBlurProps> | null = null;
if (Platform.OS === 'ios') {
  try {
    NativeProgressiveBlurView = requireNativeViewManager<NativeProgressiveBlurProps>('TideHandProgressiveBlur');
  } catch {
    NativeProgressiveBlurView = null;
  }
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
    markConversationRead,
    setConversationPlanMode,
    exportConversationMarkdown,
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
  const [feedbackNotice, setFeedbackNotice] = useState<string | null>(null);
  const [selectedModelKey, setSelectedModelKey] = useState<string | undefined>(undefined);
  const [quotedMessage, setQuotedMessage] = useState<BotChatComposerQuote | null>(null);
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

  const flashNotice = useCallback((text: string) => {
    setFeedbackNotice(text);
    setTimeout(() => setFeedbackNotice((cur) => (cur === text ? null : cur)), 2_400);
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
    retryAttachment,
    removeAttachment,
    handleVoiceToggle,
  } = useBotAttachmentMedia({
    botId,
    activeHostId,
    language,
    canChat,
    effectiveAcl,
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

  // Open workspace files sheet once when navigated from Library L2 provenance.
  const openFilesHandledRef = useRef(false);
  useEffect(() => {
    if (openFilesParam === '1' && !openFilesHandledRef.current && canReadBotWorkspace(effectiveAcl, botId)) {
      openFilesHandledRef.current = true;
      setShowWorkspaceFiles(true);
    }
  }, [botId, effectiveAcl, openFilesParam]);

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
      const quoteLabel = buildQuotedMessagePrefix(
        quotedMessage,
        tMobile(language, 'mobile.bots.image'),
        renderMentionDisplayText,
      );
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
                  const { runningCount, hasAwaiting, hasErr } = computeBotHeaderRunSummary(conversations, isStreaming);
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
                <BotChatComposerAttachmentsBar
                  language={language}
                  quotedMessage={quotedMessage}
                  editingMessageId={editingMessageId}
                  feedbackNotice={feedbackNotice}
                  voiceListening={voiceListening}
                  showScreenshotPill={showScreenshotPill}
                  attachedLocation={attachedLocation}
                  attachments={attachments}
                  onClearQuoteOrEdit={() => {
                    setQuotedMessage(null);
                    setEditingMessageId(null);
                  }}
                  onToggleVoice={() => void handleVoiceToggle()}
                  onAttachRecentScreenshot={() => void handleAttachRecentScreenshot()}
                  onDismissScreenshotPill={dismissScreenshotPill}
                  onClearLocation={() => setAttachedLocation(null)}
                  onInsertAttachmentRef={(att) => {
                    composerKit.insertAttachmentRef(att);
                    inputRef.current?.focus();
                  }}
                  onRetryAttachment={retryAttachment}
                  onRemoveAttachment={removeAttachment}
                />

                {/* Compact active background delegations pill above composer */}
                <BotDelegationsBanner
                  activeDelegations={activeDelegations}
                  expanded={delegationsExpanded}
                  language={language}
                  onToggleExpanded={() => setDelegationsExpanded((v) => !v)}
                  onCancelTask={(taskId) => {
                    void cancelBotTask(taskId)
                      .then(() => {
                        setActiveDelegations((prev) => prev.filter((t) => t.id !== taskId));
                      })
                      .catch(() => {});
                  }}
                />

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
        activeHostId={activeHostId}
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
        onOpenModelPicker={() => void handleOpenModelPicker()}
        showDiffModal={showDiffModal}
        setShowDiffModal={setShowDiffModal}
        diffDetail={diffDetail}
        loadingDiff={loadingDiff}
        onUndoDiff={handleUndoDiff}
        onReapplyDiff={handleReapplyDiff}
        artifactPreview={artifactPreview}
        setArtifactPreview={setArtifactPreview}
        actionMenuMsg={actionMenuMsg}
        retainedActionMenuMsg={retainedActionMenuMsg}
        setActionMenuMsg={setActionMenuMsg}
        clearRetainedActionMenuMsg={clearRetainedActionMenuMsg}
        setQuotedMessage={setQuotedMessage}
        setEditingMessageId={setEditingMessageId}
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
        locationEnabled={locationEnabled}
        onPickAttachment={(kind) => void handlePickAndUpload(kind)}
        onAttachLocation={(precision) => void handleAttachLocation(precision)}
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
