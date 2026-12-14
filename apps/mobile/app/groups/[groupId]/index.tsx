import { GroupHeaderAvatar } from '../../../src/components/avatar/GroupHeaderAvatar';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  Text,
  TextInput,
  useWindowDimensions,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { LegendList, type LegendListRef } from '@legendapp/list';
import { useIsFocused } from '@react-navigation/native';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { KeyboardStickyView } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import type { SlashCommandSpec } from '@tidehand/composer-kit';
import { resolveClientConnectionIndicator } from '@tidehand/remote-protocol';
import { useSplitDetailRoot, useTabletShell } from '../../../src/components/AdaptiveTabletShell';
import { ArtifactPreviewModal } from '../../../src/components/ArtifactPreviewModal';
import { ChatNavigationSheet } from '../../../src/components/ChatNavigationSheet';
import { ConnectionDot } from '../../../src/components/ConnectionDot';
import { GroupInspectorModal } from '../../../src/components/GroupChatModals';
import { MobileConversationShareHost } from '../../../src/components/bot-chat/MobileConversationShareHost';
import { GroupChatMessageRow } from '../../../src/components/group-chat/GroupChatMessageRow';
import { GroupLiveStreamFooter } from '../../../src/components/group-chat/GroupLiveStreamFooter';
import { groupChatScreenStyles as styles } from '../../../src/components/group-chat/groupChatScreenStyles';
import { useKeyboardHeight } from '../../../src/components/KeyboardAwareBottomSheet';
import { LiquidGlassSurface } from '../../../src/components/LiquidGlassSurface';
import { MobileChatNavPill } from '../../../src/components/MobileChatNavPill';
import { MobileChatTopScrim } from '../../../src/components/MobileChatTopScrim';
import { resolveMobileChatTopScrimHeight } from '../../../src/features/bots/mobileChatChromeLayers';
import { mobileToast, useMobileToastKeyboardAnchor } from '../../../src/components/toast';
import { MobileComposerMentionStrip } from '../../../src/components/MobileComposerMentionStrip';
import { MobileMentionPalette } from '../../../src/components/MobileMentionPalette';
import { Reicon } from '../../../src/components/Reicon';
import { useAdaptiveLayout } from '../../../src/components/ResponsiveLayout';
import { useRemoteActions } from '../../../src/context/RemoteAppContext';
import type { MobileBotSummary, MobileChatAttachment } from '../../../src/features/bots/botChatStore';
import { useMobileGroupConversationShare } from '../../../src/features/bots/useMobileConversationShare';
import { useGroupAttachmentPreview } from '../../../src/features/groups/useGroupAttachmentPreview';
import {
  resolveComposerInputMetrics,
  resolveComposerMentionSegmentColors,
} from '../../../src/features/composer/composerInputMetrics';
import { makeGroupDraftKey } from '../../../src/features/composer/draftStore';
import { usePersistedDraft } from '../../../src/features/composer/usePersistedDraft';
import { useMobileComposerKit } from '../../../src/features/composer/useMobileComposerKit';
import { useKeyCommand } from '../../../src/features/keyboard/useKeyCommand';
import {
  buildGroupFallbackMentionItems,
  formatGroupHeaderTitle,
  selectNextGroupSessionAfterDelete,
} from '../../../src/features/groups/group-chat-helpers';
import { renderMobileMentionText, type MobileGroupMessage } from '../../../src/features/groups/groupChatStore';
import { startSystemVoiceDictation, type VoiceDictationSession } from '../../../src/features/media/voiceInput';
import {
  canChatInGroup,
  canDownloadAttachmentsOnHost,
  formatRemoteErrorMessage,
  isOwnerAcl,
} from '../../../src/features/security/aclPermissions';
import { sendGroupMessageWithRollback } from '../../../src/features/groups/groupSendHelper';
import { useAutoMarkSessionRead } from '../../../src/features/inbox/useAutoMarkSessionRead';
import { createInitialBottomScrollTracker } from '../../../src/features/bots/initialScrollBottom';
import { createSessionSwitchGuard, type SessionSwitchGuard } from '../../../src/features/bots/sessionSwitchGuard';
import { useMobileChatNavigation } from '../../../src/features/bots/useMobileChatNavigation';
import { tMobile, translateMobile } from '../../../src/i18n';
import {
  useGroupMessages,
  useGroupSessions,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
} from '../../../src/stores/remoteStores';
import { useMobileTheme } from '../../../src/theme/ThemeProvider';

const groupMessageKeyExtractor = (item: MobileGroupMessage) => item.id;
const groupMessageItemType = (item: MobileGroupMessage) => item.sender.kind;

/**
 * Multi-BOT Group Chat screen upgraded in Phase 0 (BUG-2 fix):
 * - Virtualized LegendList with pull-to-refresh;
 * - Live per-member streaming (`activeRunsByGroupSession`) with reasoning/tool steps & skip;
 * - Rich Markdown + A2UI block rendering for BOT replies;
 * - Inline group approval cards (`AttentionCard`), voice input, bottom message action bar & dual-mode share;
 * - Group Inspector modal (overview, members, archive/restore, session switcher/creator).
 */
export default function GroupChatScreen() {
  const { groupId, sessionId: initialSessionParam } = useLocalSearchParams<{ groupId: string; sessionId?: string }>();
  const router = useRouter();
  const isFocused = useIsFocused();
  const insets = useSafeAreaInsets();
  const adaptive = useAdaptiveLayout();
  const shell = useTabletShell();
  useSplitDetailRoot();
  const { theme } = useMobileTheme();
  const { height: windowHeight } = useWindowDimensions();
  const { language, connectionState, effectiveAcl, hostCapabilities, activeHostId } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      connectionState: s.connectionState,
      effectiveAcl: s.effectiveAcl,
      hostCapabilities: s.hostCapabilities,
      activeHostId: s.activeHost?.hostId,
    })),
  );
  const { bots, botGroups, groupChats } = useRosterStore(
    useShallow((s) => ({
      bots: s.bots,
      botGroups: s.botGroups,
      groupChats: s.groupChats,
    })),
  );
  const {
    loadGroupConversation,
    sendGroupMessage,
    getMentionCatalog,
    markGroupSessionRead,
    cancelGroupRound,
    cancelGroupMemberRun,
    retryGroupMemberRun,
    updateGroupChat,
    updateGroupChatMembers,
    archiveGroupChat,
    restoreGroupChat,
    createGroupSession,
    renameGroupSession,
    setGroupSessionPinned,
    archiveGroupSession,
    restoreGroupSession,
    deleteGroupSession,
    respondAttention,
    getAttentionFullPayload,
    respondSwitchOffer,
    submitA2uiAction,
    downloadAttachment,
  } = useRemoteActions();

  const decodedId = typeof groupId === 'string' ? decodeURIComponent(groupId) : '';
  const initialSessionId =
    typeof initialSessionParam === 'string' && initialSessionParam.trim() ? initialSessionParam.trim() : undefined;
  const groupChat = useMemo(() => groupChats.find((g) => g.id === decodedId), [groupChats, decodedId]);
  const [sessionId, setSessionId] = useState<string | undefined>(initialSessionId);
  const [replyTo, setReplyTo] = useState<MobileGroupMessage | null>(null);
  const [showInspector, setShowInspector] = useState(false);
  const [inspectorMode, setInspectorMode] = useState<'inspector' | 'sessions'>('inspector');
  const [sending, setSending] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [voiceListening, setVoiceListening] = useState(false);
  const [composerFocused, setComposerFocused] = useState(false);
  const composerInputMetrics = useMemo(
    () => resolveComposerInputMetrics(theme.typography.base, Platform.OS),
    [theme.typography.base],
  );

  const listRef = useRef<LegendListRef | null>(null);
  const inputRef = useRef<TextInput | null>(null);
  const nearBottomRef = useRef(true);
  const initialScrollRef = useRef(createInitialBottomScrollTracker());
  const voiceSessionRef = useRef<VoiceDictationSession | null>(null);
  const sessionGuardRef = useRef<SessionSwitchGuard | null>(null);
  if (!sessionGuardRef.current) {
    sessionGuardRef.current = createSessionSwitchGuard();
  }

  useEffect(() => {
    return () => {
      sessionGuardRef.current?.invalidate();
      voiceSessionRef.current?.stop();
      voiceSessionRef.current = null;
    };
  }, []);

  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const memberBots = useMemo(
    () =>
      (groupChat?.memberBotIds ?? []).map((id) => botsById.get(id)).filter((b): b is MobileBotSummary => Boolean(b)),
    [groupChat, botsById],
  );

  const ownerAccess = isOwnerAcl(effectiveAcl);
  const writable = canChatInGroup(effectiveAcl, decodedId) && !groupChat?.archived;
  const allowDownloadAttach = canDownloadAttachmentsOnHost(effectiveAcl, hostCapabilities);

  useEffect(() => {
    if (!decodedId) return;
    const guard = sessionGuardRef.current!;
    const init = guard.beginRouteInit(decodedId);
    if (!init) return;
    if (init.routeChanged) {
      setSessionId(initialSessionId);
    }
    let active = true;
    void loadGroupConversation(decodedId, initialSessionId)
      .then((sid) => {
        if (!active || !guard.isCurrent(init.seq)) return;
        if (sid) {
          guard.markInitSettled(init.seq, decodedId);
          setSessionId(sid);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [decodedId, initialSessionId, loadGroupConversation]);

  const sessions = useGroupSessions(decodedId);
  const activeSessionId = sessionId ?? sessions.find((s) => !s.archived)?.id ?? sessions[0]?.id;
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const draftKey = useMemo(
    () => (decodedId ? makeGroupDraftKey(decodedId, activeSessionId) : ''),
    [decodedId, activeSessionId],
  );
  const [draft, setDraft] = usePersistedDraft(activeHostId, draftKey);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const activeSession = useMemo(() => sessions.find((s) => s.id === activeSessionId), [activeSessionId, sessions]);
  const messages = useGroupMessages(activeSessionId);
  // Select only the primitive roundId so token deltas never re-render GroupChatScreen.
  const activeRoundId = useRunStreamStore((s) =>
    activeSessionId ? s.activeRunsByGroupSession[activeSessionId]?.find((entry) => entry.roundId)?.roundId : undefined,
  );

  const fallbackMentionItems = useMemo(
    () => buildGroupFallbackMentionItems(memberBots, groupChat?.leadBotId),
    [memberBots, groupChat?.leadBotId],
  );

  const composerKit = useMobileComposerKit({
    hostId: activeHostId ?? undefined,
    groupChatId: decodedId,
    isGroupChat: true,
    draft,
    setDraft,
    fallbackItems: fallbackMentionItems,
    fetchCatalog: getMentionCatalog,
  });
  const trayContextRefsCountRef = useRef(composerKit.trayContextRefs.length);
  trayContextRefsCountRef.current = composerKit.trayContextRefs.length;

  useAutoMarkSessionRead({
    isFocused,
    online: connectionState.kind === 'online',
    entityId: decodedId,
    sessionId: activeSessionId,
    session: activeSession,
    markRead: markGroupSessionRead,
  });

  const [composerDockHeight, setComposerDockHeight] = useState(72);
  const composerClosedBottom = Math.max(insets.bottom - 2, 12) + composerDockHeight;
  useMobileToastKeyboardAnchor('group-chat', isFocused ? composerClosedBottom : 0, isFocused ? composerDockHeight : 0);

  const flashNotice = useCallback((text: string) => {
    mobileToast.neutral(text);
  }, []);

  function handleSelectSlashCommand(cmd: SlashCommandSpec) {
    if (cmd.id === 'new') {
      setDraft('');
      composerKit.clearComposerState();
      if (decodedId) {
        void createGroupSession(decodedId)
          .then((created) => {
            if (created) setSessionId(created.id);
          })
          .catch((err) => flashNotice(formatRemoteErrorMessage(err, language)));
      }
      return;
    }
    if (cmd.id === 'help') {
      setDraft('');
      composerKit.clearComposerState();
      flashNotice('/new · /help · @');
      return;
    }
    setDraft(`/${cmd.id} `);
  }

  async function handleRefresh() {
    if (!decodedId) return;
    setRefreshing(true);
    try {
      await loadGroupConversation(decodedId, activeSessionId);
    } finally {
      setRefreshing(false);
    }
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

  async function handleSend() {
    const hasContent = draft.trim().length > 0 || composerKit.trayContextRefs.length > 0;
    if (!writable || sending || !hasContent) return;
    const { wireText, contextRefs, slashInvocation } = composerKit.serializeForSend();
    if (slashInvocation) {
      const matched = composerKit.slashItems.find((c) => c.id === slashInvocation.id);
      if (matched) {
        handleSelectSlashCommand(matched);
        return;
      }
    }
    const wire = wireText.trim();
    if (!wire && contextRefs.length === 0) return;
    const sessionIdAtSend = activeSessionId;
    const rollbackSnapshot = {
      draft,
      trackedMentions: [...composerKit.trackedMentions],
      trayContextRefs: [...composerKit.trayContextRefs],
      replyTo,
    };
    const replyId = replyTo?.id;
    setSending(true);
    try {
      const sent = await sendGroupMessageWithRollback({
        snapshot: rollbackSnapshot,
        sessionIdAtSend,
        getCurrentSessionId: () => activeSessionIdRef.current,
        clearComposer: () => {
          setDraft('');
          draftRef.current = '';
          trayContextRefsCountRef.current = 0;
          composerKit.clearComposerState();
          setReplyTo(null);
        },
        getCurrentDraft: () => draftRef.current,
        getCurrentTrayRefCount: () => trayContextRefsCountRef.current,
        restoreComposer: (snap) => {
          draftRef.current = snap.draft;
          trayContextRefsCountRef.current = snap.trayContextRefs.length;
          composerKit.restoreComposerState(snap.draft, snap.trackedMentions, snap.trayContextRefs);
          setReplyTo(snap.replyTo);
        },
        dispatch: async () => {
          if (Platform.OS === 'ios') {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
          }
          await sendGroupMessage(
            decodedId,
            sessionIdAtSend,
            wire,
            replyId,
            contextRefs.length ? contextRefs : undefined,
          );
        },
        onError: (err) => {
          flashNotice(formatRemoteErrorMessage(err, language));
        },
      });
      if (sent) {
        setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 80);
      }
    } finally {
      setSending(false);
    }
  }

  const groupScrollKey = decodedId && activeSessionId ? `${decodedId}:${activeSessionId}` : undefined;

  // Land at the latest message when opening a group chat or switching sessions.
  useEffect(() => {
    const tracker = initialScrollRef.current;
    if (!tracker.onMessagesChange(groupScrollKey, messages.length)) return;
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
  }, [groupScrollKey, messages.length]);

  const { controller: groupShare, handleShareMessage: handleShareGroupMessage } = useMobileGroupConversationShare({
    messages,
    groupId: decodedId,
    groupName: groupChat?.name,
    sessionTitle: activeSession?.title,
    sessionId: activeSessionId,
    language,
    onNotice: flashNotice,
  });

  const anyModalOpen = showInspector || groupShare.choiceVisible;
  const chatKeyboardHeight = useKeyboardHeight(!anyModalOpen);

  useEffect(() => {
    if (anyModalOpen && composerFocused) {
      setComposerFocused(false);
    }
  }, [anyModalOpen, composerFocused]);
  useEffect(() => {
    if (chatKeyboardHeight > 0 && nearBottomRef.current) {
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
  }, [chatKeyboardHeight]);

  const topChromeHeight = insets.top + 56;
  const bottomComposerClearance = (chatKeyboardHeight > 0 ? 86 : Math.max(insets.bottom, 12) + 96) + (replyTo ? 40 : 0);

  const navSourceMessages = useMemo(
    () =>
      messages.map((m) => ({
        id: m.id,
        role:
          m.sender.kind === 'user'
            ? ('user' as const)
            : m.sender.kind === 'system'
              ? ('system' as const)
              : ('assistant' as const),
        text: m.text,
        createdAt: m.createdAt,
        senderLabel: m.sender.kind === 'user' ? m.sender.displayName || undefined : undefined,
      })),
    [messages],
  );

  const handleBeforeGroupNavigate = useCallback(() => {
    initialScrollRef.current.onUserDrag();
    nearBottomRef.current = false;
  }, []);

  const chatNav = useMobileChatNavigation({
    sessionKey: groupScrollKey,
    messages: navSourceMessages,
    listRef,
    topChromeHeight,
    topPadding: topChromeHeight + 12,
    bottomClearance: bottomComposerClearance,
    keyboardVisible: chatKeyboardHeight > 0 || anyModalOpen,
    reduceMotion: theme.reduceMotion,
    onBeforeNavigate: handleBeforeGroupNavigate,
  });

  const handleListScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (initialScrollRef.current.isSettling()) {
        nearBottomRef.current = true;
        chatNav.onScroll(e, { wake: false });
        return;
      }
      const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
      const distanceFromBottom = contentSize.height - (contentOffset.y + layoutMeasurement.height);
      nearBottomRef.current = distanceFromBottom < 120;
      chatNav.onScroll(e);
    },
    [chatNav],
  );

  const handleListScrollBeginDrag = useCallback(() => {
    initialScrollRef.current.onUserDrag();
    chatNav.onScrollBeginDrag();
  }, [chatNav]);

  const handleListContentSizeChange = useCallback(() => {
    if (!initialScrollRef.current.onContentSizeChange(messages.length)) return;
    nearBottomRef.current = true;
    listRef.current?.scrollToEnd({ animated: false });
  }, [messages.length]);

  const handleCopiedMessage = useCallback(
    () => flashNotice(tMobile(language, 'mobile.bots.messageCopied')),
    [flashNotice, language],
  );
  const handleShareErrorMessage = useCallback(
    () => flashNotice(tMobile(language, 'mobile.workspace.couldNotOpenShareSheet')),
    [flashNotice, language],
  );
  const handleQuoteReplyMessage = useCallback((targetMsg: MobileGroupMessage) => {
    setReplyTo(targetMsg);
    inputRef.current?.focus();
  }, []);
  const handleRetryBotReply = useCallback(
    (rid: string) => {
      void retryGroupMemberRun(rid).catch((err) => flashNotice(formatRemoteErrorMessage(err, language)));
    },
    [flashNotice, language, retryGroupMemberRun],
  );

  const centeredColumnStyle = useMemo(
    () => ({
      width: '100%' as const,
      maxWidth: adaptive.isWide ? adaptive.readingMaxWidth : undefined,
      alignSelf: 'center' as const,
    }),
    [adaptive.isWide, adaptive.readingMaxWidth],
  );

  const {
    artifactPreview,
    setArtifactPreview,
    resolveImageUri: handleResolveGroupImageUri,
    openAttachment: handleOpenGroupAttachment,
  } = useGroupAttachmentPreview({
    activeHostId,
    allowDownloadAttach,
    language,
    downloadAttachment,
    flashNotice,
  });

  const handleOpenGroupAttachmentRow = useCallback(
    (att: MobileChatAttachment, uri?: string) => {
      void handleOpenGroupAttachment(att, uri);
    },
    [handleOpenGroupAttachment],
  );

  const renderMessage = useCallback(
    ({ item: msg }: { item: MobileGroupMessage }) => {
      const trackOutline = msg.sender.kind === 'bot' && chatNav.getOutlineForMessage(msg.id).length >= 2;
      return (
        <View style={centeredColumnStyle} onLayout={(e) => chatNav.onRowLayout(msg.id, e.nativeEvent.layout.height)}>
          <GroupChatMessageRow
            msg={msg}
            groupChatId={decodedId}
            groupSessionId={activeSessionId}
            language={language}
            writable={writable}
            allowDownloadAttach={allowDownloadAttach}
            onCopied={handleCopiedMessage}
            onShareMessage={handleShareGroupMessage}
            onShareError={handleShareErrorMessage}
            shareSelection={groupShare.shareSelection}
            onQuoteReply={handleQuoteReplyMessage}
            onRetryBotReply={handleRetryBotReply}
            onDownloadAttachment={downloadAttachment}
            onResolveImageUri={handleResolveGroupImageUri}
            onOpenAttachment={handleOpenGroupAttachmentRow}
            onSubmitA2ui={submitA2uiAction}
            trackOutline={trackOutline}
            onContentTopLayout={chatNav.onContentTopLayout}
            onHeadingLayout={chatNav.onHeadingLayout}
            onFoldChange={chatNav.onMessageFoldChange}
          />
        </View>
      );
    },
    [
      activeSessionId,
      allowDownloadAttach,
      centeredColumnStyle,
      chatNav,
      decodedId,
      downloadAttachment,
      groupShare.shareSelection,
      handleCopiedMessage,
      handleOpenGroupAttachmentRow,
      handleQuoteReplyMessage,
      handleResolveGroupImageUri,
      handleRetryBotReply,
      handleShareErrorMessage,
      handleShareGroupMessage,
      language,
      submitA2uiAction,
      writable,
    ],
  );

  // Keep LegendList contentContainer full-width so touch/trackpad scrolling anywhere
  // across the wide side gutters stays responsive on iPad and Android Tablet.
  const listContentContainerStyle = useMemo(
    () => ({
      paddingTop: topChromeHeight + 12,
      paddingBottom: bottomComposerClearance,
      paddingHorizontal: adaptive.horizontalPadding,
    }),
    [adaptive.horizontalPadding, bottomComposerClearance, topChromeHeight],
  );

  const listFooter = useMemo(
    () => (
      <View style={centeredColumnStyle}>
        <GroupLiveStreamFooter
          groupChatId={decodedId}
          sessionId={activeSessionId}
          messages={messages}
          botsById={botsById}
          language={language}
          allowDownloadAttach={allowDownloadAttach}
          onCancelMemberRun={cancelGroupMemberRun}
          onDownloadAttachment={downloadAttachment}
          onSubmitA2ui={submitA2uiAction}
          onRespondAttention={respondAttention}
          onLoadFullPayload={getAttentionFullPayload}
          onRespondSwitchOffer={respondSwitchOffer}
        />
      </View>
    ),
    [
      activeSessionId,
      allowDownloadAttach,
      botsById,
      cancelGroupMemberRun,
      centeredColumnStyle,
      decodedId,
      downloadAttachment,
      getAttentionFullPayload,
      language,
      messages,
      respondAttention,
      respondSwitchOffer,
      submitA2uiAction,
    ],
  );

  const drawDistance = Math.max(480, Math.round(windowHeight * 1.2));

  useKeyCommand(
    'send',
    () => {
      const hasContent = draft.trim().length > 0 || composerKit.trayContextRefs.length > 0;
      if (!isFocused || anyModalOpen || !writable || sending || !hasContent) return false;
      void handleSend();
      return true;
    },
    isFocused && !anyModalOpen && writable,
  );

  useKeyCommand(
    'newSession',
    () => {
      if (!isFocused || anyModalOpen || !writable || !decodedId) return false;
      const guard = sessionGuardRef.current!;
      const seq = guard.beginManualSwitch();
      void createGroupSession(decodedId)
        .then((created) => {
          if (!guard.isCurrent(seq)) return;
          if (created) {
            setSessionId(created.id);
          }
        })
        .catch((err) => {
          if (!guard.isCurrent(seq)) return;
          flashNotice(formatRemoteErrorMessage(err, language));
        });
      return true;
    },
    isFocused && !anyModalOpen && writable,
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
          <LegendList
            ref={listRef}
            data={messages as MobileGroupMessage[]}
            extraData={groupShare.shareSelection}
            keyExtractor={groupMessageKeyExtractor}
            getItemType={groupMessageItemType}
            renderItem={renderMessage}
            recycleItems={false}
            estimatedItemSize={96}
            initialScrollIndex={messages.length > 0 ? messages.length - 1 : undefined}
            drawDistance={drawDistance}
            maintainScrollAtEnd
            maintainScrollAtEndThreshold={0.2}
            maintainVisibleContentPosition
            onScroll={handleListScroll}
            onScrollBeginDrag={handleListScrollBeginDrag}
            onContentSizeChange={handleListContentSizeChange}
            scrollEventThrottle={32}
            keyboardDismissMode="interactive"
            keyboardShouldPersistTaps="handled"
            refreshControl={
              <RefreshControl
                refreshing={refreshing}
                onRefresh={() => void handleRefresh()}
                progressViewOffset={resolveMobileChatTopScrimHeight(topChromeHeight)}
              />
            }
            style={{ flex: 1 }}
            contentContainerStyle={listContentContainerStyle}
            ListFooterComponent={listFooter}
          />
        </View>

        {/* Lightweight top scrim matching 1:1 BOT chat */}
        <MobileChatTopScrim height={resolveMobileChatTopScrimHeight(topChromeHeight)} />

        {/* Floating glass top chrome matching 1:1 BOT chat */}
        <View pointerEvents="box-none" style={[styles.floatingHeader, { top: insets.top + 8 }]}>
          <Pressable
            onPress={() => {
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
            <Pressable
              onPress={() => {
                setInspectorMode('sessions');
                setShowInspector(true);
              }}
              style={styles.titlePillWrap}
            >
              <LiquidGlassSurface
                cornerRadius={999}
                glassStyle="regular"
                tintColor={theme.glass.tintStrong}
                contentStyle={styles.titlePillContent}
              >
                {groupChat ? <GroupHeaderAvatar groupChat={groupChat} members={memberBots} /> : null}
                <ConnectionDot status={resolveClientConnectionIndicator(connectionState).status} size={8} />
                <Text
                  style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600', flexShrink: 1 }}
                  numberOfLines={1}
                >
                  {formatGroupHeaderTitle({
                    groupName: groupChat?.name,
                    fallbackGroupLabel: tMobile(language, 'mobile.bots.group'),
                    activeSessionTitle: activeSession?.title,
                    sessionCount: sessions.length,
                    memberCount: memberBots.length,
                  })}
                </Text>
                <Reicon name="chevronDown" color={theme.colors.muted} size={13} boxSize={15} />
              </LiquidGlassSurface>
            </Pressable>
          </View>

          <View style={styles.headerEdgeControl}>
            <Pressable
              onPress={() => {
                setInspectorMode('inspector');
                setShowInspector(true);
              }}
              hitSlop={8}
              accessibilityLabel={tMobile(language, 'mobile.bots.groupDetails')}
              testID="group.headerMoreButton"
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

        {/* Floating composer dock — hidden while selecting messages for long-image sharing */}
        {groupShare.selectMode ? null : (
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
            <View
              style={{
                width: '100%',
                maxWidth: adaptive.isWide ? adaptive.readingMaxWidth : undefined,
                gap: 8,
              }}
            >
              {composerKit.trigger && writable ? (
                <MobileMentionPalette
                  mode={composerKit.trigger.mode}
                  isGroupChat
                  hasWorkspace={composerKit.hasWorkspace}
                  language={language}
                  category={composerKit.category}
                  onCategoryChange={composerKit.setCategory}
                  drillDir={composerKit.drillDir}
                  onStepBackDir={composerKit.stepBackDir}
                  onDrillDir={composerKit.setDrillDir}
                  mentionItems={composerKit.mentionItems}
                  slashItems={composerKit.slashItems}
                  loading={composerKit.loading}
                  onSelectMention={composerKit.selectMention}
                  onSelectSlash={handleSelectSlashCommand}
                  onDismiss={composerKit.dismissPalette}
                />
              ) : null}

              {composerKit.trayContextRefs.length > 0 && writable ? (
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
                        {ctx.label}
                      </Text>
                      <Pressable onPress={() => composerKit.removeTrayRef(ctx.kind, ctx.id)} hitSlop={6}>
                        <Reicon name="x" color={theme.colors.muted} size={12} boxSize={14} />
                      </Pressable>
                    </View>
                  ))}
                </ScrollView>
              ) : null}

              {replyTo ? (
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
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 12, flex: 1 }} numberOfLines={1}>
                    {tMobile(language, 'mobile.bots.replyingTo', { displayName: replyTo.sender.displayName })}
                    {renderMobileMentionText(replyTo.text)}
                  </Text>
                  <Pressable onPress={() => setReplyTo(null)} hitSlop={6}>
                    <Reicon name="x" color={theme.colors.muted} size={13} boxSize={16} />
                  </Pressable>
                </View>
              ) : null}

              {writable && composerKit.trackedMentions.length > 0 ? (
                <MobileComposerMentionStrip mentions={composerKit.trackedMentions} />
              ) : null}

              {!writable ? (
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
                    {groupChat?.archived
                      ? tMobile(language, 'mobile.bots.thisGroupChatIsArchived')
                      : tMobile(language, 'mobile.bots.readOnlyAccess')}
                  </Text>
                </LiquidGlassSurface>
              ) : (
                <LiquidGlassSurface
                  cornerRadius={28}
                  glassStyle="regular"
                  interactive
                  contentStyle={styles.composerInner}
                >
                  <Pressable
                    onPress={() => {
                      void Haptics.selectionAsync().catch(() => {});
                      composerKit.insertAtTrigger();
                      inputRef.current?.focus();
                    }}
                    accessibilityLabel={tMobile(language, 'common.composer.mention.title')}
                    style={[styles.iconBtn, { backgroundColor: theme.colors.quiet }]}
                  >
                    <Text allowFontScaling={false} style={[styles.mentionBtnText, { color: theme.colors.accent }]}>
                      @
                    </Text>
                  </Pressable>

                  <TextInput
                    ref={inputRef}
                    value={composerKit.trackedMentions.length === 0 ? draft : undefined}
                    style={[styles.input, composerInputMetrics, { color: theme.colors.text }]}
                    onFocus={() => setComposerFocused(true)}
                    onBlur={() => setComposerFocused(false)}
                    onChangeText={composerKit.onChangeText}
                    onSelectionChange={(e) => {
                      const { start, end } = e.nativeEvent.selection;
                      composerKit.onSelectionChange(start, end);
                    }}
                    multiline
                    placeholder={
                      voiceListening
                        ? translateMobile(language, 'chatVoiceListening')
                        : tMobile(language, 'mobile.bots.messageGroupToMention')
                    }
                    placeholderTextColor={voiceListening ? theme.colors.accent : theme.colors.muted}
                  >
                    {composerKit.trackedMentions.length > 0
                      ? composerKit.draftSegments.map((seg, idx) =>
                          seg.kind === 'mention' ? (
                            <Text
                              key={idx}
                              style={{
                                fontSize: composerInputMetrics.fontSize,
                                lineHeight: composerInputMetrics.lineHeight,
                                ...resolveComposerMentionSegmentColors(seg.mention.kind, theme),
                                fontWeight: '600',
                              }}
                            >
                              {seg.text}
                            </Text>
                          ) : (
                            <Text
                              key={idx}
                              style={{
                                color: theme.colors.text,
                                fontSize: composerInputMetrics.fontSize,
                                lineHeight: composerInputMetrics.lineHeight,
                              }}
                            >
                              {seg.text}
                            </Text>
                          ),
                        )
                      : null}
                  </TextInput>

                  <Pressable
                    onPress={() => void handleVoiceToggle()}
                    style={[
                      styles.iconBtn,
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

                  {!draft.trim() && composerKit.trayContextRefs.length === 0 && activeRoundId ? (
                    <Pressable
                      onPress={() => void cancelGroupRound(activeRoundId)}
                      style={[styles.sendCircle, { backgroundColor: theme.colors.text }]}
                    >
                      <Reicon name="stop" color={theme.colors.background} size={15} boxSize={20} />
                    </Pressable>
                  ) : (
                    <Pressable
                      onPress={() => void handleSend()}
                      disabled={sending || (!draft.trim() && composerKit.trayContextRefs.length === 0)}
                      style={[
                        styles.sendCircle,
                        {
                          backgroundColor:
                            draft.trim() || composerKit.trayContextRefs.length > 0
                              ? theme.colors.action
                              : theme.colors.quiet,
                        },
                      ]}
                    >
                      <Reicon
                        name="arrowUp"
                        color={
                          draft.trim() || composerKit.trayContextRefs.length > 0
                            ? theme.colors.onAction
                            : theme.colors.muted
                        }
                        size={16}
                        boxSize={20}
                      />
                    </Pressable>
                  )}
                </LiquidGlassSurface>
              )}
            </View>
          </KeyboardStickyView>
        )}
      </View>

      <GroupInspectorModal
        visible={showInspector}
        initialTab={inspectorMode === 'sessions' ? 'sessions' : 'overview'}
        sessionsOnly={inspectorMode === 'sessions'}
        language={language}
        groupChat={groupChat}
        allBots={bots}
        botGroups={botGroups}
        sessions={sessions}
        activeSessionId={activeSessionId}
        canManage={ownerAccess}
        canCreateSession={writable}
        onSavePatch={async (patch) => {
          if (!groupChat) return;
          await updateGroupChat(groupChat.id, groupChat.version, patch);
        }}
        onUpdateMembers={async (patch) => {
          if (!groupChat) return;
          await updateGroupChatMembers(groupChat.id, groupChat.version, patch);
        }}
        onToggleArchive={async () => {
          if (!groupChat) return;
          if (groupChat.archived) {
            await restoreGroupChat(groupChat.id, groupChat.version);
          } else {
            await archiveGroupChat(groupChat.id, groupChat.version);
          }
        }}
        onSelectSession={(sid) => {
          setShowInspector(false);
          const guard = sessionGuardRef.current!;
          const seq = guard.beginManualSwitch();
          setSessionId(sid);
          void loadGroupConversation(decodedId, sid)
            .then((resolved) => {
              if (!guard.isCurrent(seq)) return;
              if (resolved && resolved !== sid) {
                setSessionId(resolved);
              }
            })
            .catch((err) => {
              if (!guard.isCurrent(seq)) return;
              flashNotice(formatRemoteErrorMessage(err, language));
            });
        }}
        onCreateSession={async () => {
          const guard = sessionGuardRef.current!;
          const seq = guard.beginManualSwitch();
          try {
            const created = await createGroupSession(decodedId);
            if (!guard.isCurrent(seq)) return;
            if (created) {
              setSessionId(created.id);
              setShowInspector(false);
            }
          } catch (err) {
            if (!guard.isCurrent(seq)) return;
            flashNotice(formatRemoteErrorMessage(err, language));
          }
        }}
        onRenameSession={async (sid, title) => {
          await renameGroupSession(decodedId, sid, title);
        }}
        onTogglePinSession={async (sid, nextPinned) => {
          await setGroupSessionPinned(decodedId, sid, nextPinned);
        }}
        onArchiveSession={async (sid) => {
          await archiveGroupSession(decodedId, sid);
        }}
        onRestoreSession={async (sid) => {
          await restoreGroupSession(decodedId, sid);
        }}
        onDeleteSession={async (sid) => {
          await deleteGroupSession(decodedId, sid);
          if (sid === activeSessionId) {
            setSessionId(selectNextGroupSessionAfterDelete(sessions, sid));
          }
        }}
        onClose={() => setShowInspector(false)}
      />

      <ChatNavigationSheet controller={chatNav} language={language} />
      <ArtifactPreviewModal payload={artifactPreview} language={language} onClose={() => setArtifactPreview(null)} />
      <MobileConversationShareHost
        controller={groupShare}
        language={language}
        onResolveImageUri={handleResolveGroupImageUri}
      />
    </View>
  );
}
