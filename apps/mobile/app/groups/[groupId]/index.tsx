import { GroupHeaderAvatar } from '../../../src/components/avatar/GroupHeaderAvatar';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Platform,
  Pressable,
  RefreshControl,
  Text,
  type TextInput,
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
import { collectA2uiBlocksFromMessages, resolveClientConnectionIndicator } from '@tidehand/remote-protocol';
import { useSplitDetailRoot, useTabletShell } from '../../../src/components/AdaptiveTabletShell';
import { ArtifactPreviewModal } from '../../../src/components/ArtifactPreviewModal';
import { ChatNavigationSheet } from '../../../src/components/ChatNavigationSheet';
import { ConnectionDot } from '../../../src/components/ConnectionDot';
import { GroupInspectorModal } from '../../../src/components/GroupChatModals';
import { MobileConversationShareHost } from '../../../src/components/bot-chat/MobileConversationShareHost';
import {
  GroupChatFloatingComposer,
  GroupComposerShortcutSheet,
} from '../../../src/components/group-chat/GroupChatFloatingComposer';
import { GroupChatMessageRow } from '../../../src/components/group-chat/GroupChatMessageRow';
import { GroupLiveStreamFooter } from '../../../src/components/group-chat/GroupLiveStreamFooter';
import { groupChatScreenStyles as styles } from '../../../src/components/group-chat/groupChatScreenStyles';
import { useKeyboardHeight } from '../../../src/components/KeyboardAwareBottomSheet';
import { LiquidGlassSurface } from '../../../src/components/LiquidGlassSurface';
import { MobileChatNavPill } from '../../../src/components/MobileChatNavPill';
import { MobileScrollToBottomButton } from '../../../src/components/MobileScrollToBottomButton';
import { MobileChatTopScrim } from '../../../src/components/MobileChatTopScrim';
import { useMobileScrollToBottom } from '../../../src/features/chat/useMobileScrollToBottom';
import { resolveMobileChatTopScrimHeight } from '../../../src/features/bots/mobileChatChromeLayers';
import { mobileToast, useMobileToastKeyboardAnchor } from '../../../src/components/toast';
import { Reicon } from '../../../src/components/Reicon';
import { useAdaptiveLayout } from '../../../src/components/ResponsiveLayout';
import { useRemoteActions } from '../../../src/context/RemoteAppContext';
import { shouldSettleRouteInit } from '../../../src/context/remote-app/activeRunSyncHelpers';
import { registerActiveGroupViewSession } from '../../../src/context/remote-app/hydrateHostSnapshot';
import type { MobileBotSummary, MobileChatAttachment } from '../../../src/features/bots/botChatStore';
import {
  buildDisplayGroupMessages,
  type MobileLiveGroupRowIdentity,
} from '../../../src/features/bots/streamSettleProjection';
import { useMobileGroupConversationShare } from '../../../src/features/bots/useMobileConversationShare';
import { useGroupAttachmentPreview } from '../../../src/features/groups/useGroupAttachmentPreview';
import { resolveBottomComposerClearance } from '../../../src/features/composer/composerMultilineLayout';
import { makeGroupDraftKey } from '../../../src/features/composer/draftStore';
import { usePersistedDraft } from '../../../src/features/composer/usePersistedDraft';
import { useMobileComposerKit } from '../../../src/features/composer/useMobileComposerKit';
import { useKeyCommand } from '../../../src/features/keyboard/useKeyCommand';
import {
  buildGroupFallbackMentionItems,
  formatGroupHeaderTitle,
  selectNextGroupSessionAfterDelete,
} from '../../../src/features/groups/group-chat-helpers';
import type { MobileGroupMessage } from '../../../src/features/groups/groupChatStore';
import { stopMobileSpeechTts } from '../../../src/features/media/mobileSpeechTts';
import { createVoiceDictationController, type VoiceDictationController } from '../../../src/features/media/voiceInput';
import {
  createPostSendClearGuard,
  createSendSubmissionGate,
  type PostSendClearGuard,
  type SendSubmissionGate,
} from '../../../src/features/bots/postSendClearGuard';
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
import { createModalTransitionController } from '../../../src/features/ui/modalTransition';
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
    downloadAttachmentPreview,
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

  const listRef = useRef<LegendListRef | null>(null);
  const inputRef = useRef<TextInput | null>(null);
  const nearBottomRef = useRef(true);
  const initialScrollRef = useRef(createInitialBottomScrollTracker());
  const voiceCtrlRef = useRef<VoiceDictationController | null>(null);
  const postSendGuardRef = useRef<PostSendClearGuard | null>(null);
  if (!postSendGuardRef.current) {
    postSendGuardRef.current = createPostSendClearGuard({ windowMs: 600 });
  }
  const sendGateRef = useRef<SendSubmissionGate | null>(null);
  if (!sendGateRef.current) {
    sendGateRef.current = createSendSubmissionGate();
  }
  const sessionGuardRef = useRef<SessionSwitchGuard | null>(null);
  if (!sessionGuardRef.current) {
    sessionGuardRef.current = createSessionSwitchGuard();
  }

  useEffect(() => {
    voiceCtrlRef.current = createVoiceDictationController({
      onListeningChange: setVoiceListening,
      onBeforeStart: stopMobileSpeechTts,
    });
    return () => {
      sessionGuardRef.current?.invalidate();
      voiceCtrlRef.current?.dispose();
      voiceCtrlRef.current = null;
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

  const isConnectionOnline = connectionState.kind === 'online';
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
          if (shouldSettleRouteInit({ sessionId: sid, isOnline: isConnectionOnline })) {
            guard.markInitSettled(init.seq, decodedId);
          }
          setSessionId(sid);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [decodedId, initialSessionId, isConnectionOnline, loadGroupConversation]);

  const sessions = useGroupSessions(decodedId);
  const activeSessionId = sessionId ?? sessions.find((s) => !s.archived)?.id ?? sessions[0]?.id;
  useEffect(
    () => (decodedId ? registerActiveGroupViewSession(decodedId, activeSessionId) : undefined),
    [decodedId, activeSessionId],
  );
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const prevScopeRef = useRef({ groupId: decodedId, sessionId: activeSessionId });
  useEffect(() => {
    const prev = prevScopeRef.current;
    prevScopeRef.current = { groupId: decodedId, sessionId: activeSessionId };
    if (prev.groupId === decodedId && prev.sessionId === activeSessionId) return;
    // Initial binding from undefined -> loaded/default session for the same group must NOT
    // clear freshly armed send guards or interrupt active voice dictation.
    if (prev.groupId === decodedId && !prev.sessionId && activeSessionId) return;
    voiceCtrlRef.current?.stop();
    sendGateRef.current?.reset();
    postSendGuardRef.current?.disarm();
  }, [decodedId, activeSessionId]);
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
  // Subscribe only to active member run identities (never text/reasoning/steps) so per-token
  // streaming deltas never re-render GroupChatScreen or historical message rows.
  const liveGroupRunSignature = useRunStreamStore((s) => {
    const entries = activeSessionId ? s.activeRunsByGroupSession[activeSessionId] : undefined;
    if (!entries || entries.length === 0) return '';
    return entries
      .map(
        (entry) =>
          `${entry.stream.runId}\u0001${entry.botId ?? ''}\u0001${entry.roundId ?? ''}\u0001${entry.stream.startedAt ?? ''}`,
      )
      .join('\u0000');
  });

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
  const [composerCardHeight, setComposerCardHeight] = useState(0);
  const composerClosedBottom = Math.max(insets.bottom - 2, 12) + composerDockHeight;
  useMobileToastKeyboardAnchor('group-chat', isFocused ? composerClosedBottom : 0, isFocused ? composerDockHeight : 0);

  const flashNotice = useCallback(
    (text: string, tone: 'neutral' | 'info' | 'success' | 'warning' | 'error' = 'neutral') => {
      mobileToast.show(text, { tone });
    },
    [],
  );

  function handleSelectSlashCommand(cmd: SlashCommandSpec, options?: { preserveDraft?: boolean }) {
    const keepDraft = Boolean(options?.preserveDraft) && cmd.id !== 'new';
    if (cmd.id === 'new') {
      voiceCtrlRef.current?.stop();
      setDraft('');
      composerKit.clearComposerState();
      if (decodedId) {
        void createGroupSession(decodedId)
          .then((created) => {
            if (created) setSessionId(created.id);
          })
          .catch((err) => flashNotice(formatRemoteErrorMessage(err, language), 'error'));
      }
      return;
    }
    if (cmd.id === 'help') {
      if (keepDraft) {
        composerKit.dismissPalette();
      } else {
        setDraft('');
        composerKit.clearComposerState();
      }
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
    const ctrl = voiceCtrlRef.current;
    if (!ctrl) return;
    await ctrl.toggle({
      language,
      onTranscript: (text) => setDraft(text),
      onKeyboardFallback: () => {
        inputRef.current?.focus();
        flashNotice(translateMobile(language, 'chatVoiceKeyboardHint'));
      },
      onError: (err) => {
        if (err instanceof Error) {
          flashNotice(err.message || translateMobile(language, 'chatVoiceKeyboardHint'), 'error');
          return;
        }
        if (err.error !== 'aborted' && err.error !== 'no-speech') {
          mobileToast.error(err.message || translateMobile(language, 'chatVoiceKeyboardHint'));
        }
      },
    });
  }

  async function handleSend() {
    const hasContent = draft.trim().length > 0 || composerKit.trayContextRefs.length > 0;
    if (!writable || sending || !hasContent) return;
    const sendGate = sendGateRef.current!;
    if (!sendGate.beginCommit()) return;
    let commitReleased = false;
    const releaseCommit = () => {
      if (commitReleased) return;
      commitReleased = true;
      sendGate.finishCommit();
    };

    try {
      voiceCtrlRef.current?.stop();
      const { wireText, contextRefs, slashInvocation } = composerKit.serializeForSend();
      if (slashInvocation) {
        const matched = composerKit.slashItems.find((c) => c.id === slashInvocation.id);
        if (matched) {
          releaseCommit();
          handleSelectSlashCommand(matched);
          return;
        }
      }
      const wire = wireText.trim();
      if (!wire && contextRefs.length === 0) {
        releaseCommit();
        return;
      }
      const sessionIdAtSend = activeSessionId;
      const rollbackSnapshot = {
        draft,
        trackedMentions: [...composerKit.trackedMentions],
        trayContextRefs: [...composerKit.trayContextRefs],
        replyTo,
      };
      const committedDraftText = rollbackSnapshot.draft.trim();
      const hasPayloadExtras = Boolean(contextRefs.length > 0 || replyTo);
      const gateDecision = sendGate.commitPayload({
        text: committedDraftText || wire,
        hasPayloadExtras,
      });
      if (!gateDecision.allowed) {
        if (gateDecision.reason === 'echo') {
          if (Platform.OS === 'ios') {
            postSendGuardRef.current?.arm(committedDraftText);
            inputRef.current?.clear?.();
            inputRef.current?.setNativeProps?.({ text: '' });
          }
          setDraft('');
          draftRef.current = '';
          composerKit.clearComposerState();
        }
        releaseCommit();
        return;
      }
      const replyId = replyTo?.id;
      setSending(true);
      try {
        await sendGroupMessageWithRollback({
          snapshot: rollbackSnapshot,
          sessionIdAtSend,
          getCurrentSessionId: () => activeSessionIdRef.current,
          clearComposer: () => {
            if (Platform.OS === 'ios') {
              if (committedDraftText) {
                postSendGuardRef.current?.arm(committedDraftText);
              }
              inputRef.current?.clear?.();
              inputRef.current?.setNativeProps?.({ text: '' });
            }
            setDraft('');
            draftRef.current = '';
            trayContextRefsCountRef.current = 0;
            composerKit.clearComposerState();
            setReplyTo(null);
            scrollToBottomRef.current?.onUserSend();
            releaseCommit();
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
            if (sendGate.rollback(gateDecision.token)) {
              postSendGuardRef.current?.disarm();
            }
            flashNotice(formatRemoteErrorMessage(err, language), 'error');
          },
        });
      } finally {
        setSending(false);
      }
    } finally {
      releaseCommit();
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

  const [showShortcutSheet, setShowShortcutSheet] = useState(false);
  const modalTransitionRef = useRef(createModalTransitionController());
  useEffect(() => {
    const controller = modalTransitionRef.current;
    return () => controller.cancel();
  }, []);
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
    downloadAttachmentPreview,
    flashNotice,
  });

  const anyModalOpen = showInspector || groupShare.choiceVisible || showShortcutSheet || Boolean(artifactPreview);
  const chatKeyboardHeight = useKeyboardHeight(!anyModalOpen);
  const showGroupShortcutStrip = writable && !anyModalOpen && (chatKeyboardHeight > 0 || composerFocused);

  useEffect(() => {
    if (anyModalOpen && composerFocused) {
      setComposerFocused(false);
    }
  }, [anyModalOpen, composerFocused]);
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
  }, [chatKeyboardHeight]);

  const topChromeHeight = insets.top + 56;
  const bottomComposerClearance = resolveBottomComposerClearance({
    keyboardHeight: chatKeyboardHeight,
    bottomInset: insets.bottom,
    composerCardHeight: writable ? composerCardHeight : 0,
    fallbackExtraHeight: (replyTo ? 40 : 0) + (showGroupShortcutStrip ? 36 : 0),
    closedBasePadding: 96,
  });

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

  const tailMessageKey = messages.length > 0 ? messages[messages.length - 1]!.id : undefined;
  const scrollToBottom = useMobileScrollToBottom({
    sessionKey: groupScrollKey,
    tailKey: tailMessageKey,
    isStreaming: Boolean(liveGroupRunSignature || activeRoundId),
    suppressed: Boolean(anyModalOpen || composerKit.trigger || groupShare.selectMode || messages.length === 0),
    reduceMotion: theme.reduceMotion,
    nearBottomThresholdPx: 120,
    listRef,
    nearBottomRef,
    initialScrollRef,
  });
  const scrollToBottomRef = useRef(scrollToBottom);
  scrollToBottomRef.current = scrollToBottom;

  const handleBeforeGroupNavigate = useCallback(() => {
    initialScrollRef.current.onUserDrag();
    nearBottomRef.current = false;
    scrollToBottom.onProgrammaticJumpAway();
  }, [scrollToBottom]);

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
        scrollToBottom.onScroll(e);
        chatNav.onScroll(e, { wake: false });
        return;
      }
      const { nearBottom } = scrollToBottom.onScroll(e);
      nearBottomRef.current = nearBottom;
      chatNav.onScroll(e);
    },
    [chatNav, scrollToBottom],
  );

  const handleListScrollBeginDrag = useCallback(() => {
    initialScrollRef.current.onUserDrag();
    scrollToBottom.onScrollBeginDrag();
    chatNav.onScrollBeginDrag();
  }, [chatNav, scrollToBottom]);

  const handleListContentSizeChange = useCallback(
    (width: number, height: number) => {
      scrollToBottom.onContentSizeChange(width, height);
      if (!initialScrollRef.current.onContentSizeChange(messages.length)) return;
      nearBottomRef.current = true;
      listRef.current?.scrollToEnd({ animated: false });
    },
    [messages.length, scrollToBottom],
  );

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
      void retryGroupMemberRun(rid).catch((err) => flashNotice(formatRemoteErrorMessage(err, language), 'error'));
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

  const handleOpenGroupAttachmentRow = useCallback(
    (att: MobileChatAttachment, uri?: string, siblingImages?: readonly MobileChatAttachment[]) => {
      void handleOpenGroupAttachment(att, uri, siblingImages);
    },
    [handleOpenGroupAttachment],
  );
  const handleReadAloudUnavailable = useCallback(() => {
    flashNotice(tMobile(language, 'mobile.bots.readAloudUnavailable'));
  }, [flashNotice, language]);

  const displayMessages = useMemo(() => {
    if (!liveGroupRunSignature) return messages;
    const liveEntries: MobileLiveGroupRowIdentity[] = liveGroupRunSignature.split('\u0000').map((part) => {
      const [runId, botId, roundId, startedAtRaw] = part.split('\u0001');
      const resolvedBotId = botId || undefined;
      const startedAt = startedAtRaw ? Number(startedAtRaw) : undefined;
      return {
        runId: runId!,
        botId: resolvedBotId,
        botName: resolvedBotId ? botsById.get(resolvedBotId)?.name : undefined,
        roundId: roundId || undefined,
        startedAt: Number.isFinite(startedAt) ? startedAt : undefined,
      };
    });
    return buildDisplayGroupMessages(messages, liveEntries);
  }, [botsById, liveGroupRunSignature, messages]);

  const sessionA2uiBlocks = useMemo(() => collectA2uiBlocksFromMessages(messages), [messages]);

  const renderMessage = useCallback(
    ({ item: msg }: { item: MobileGroupMessage }) => {
      const trackOutline =
        !msg.streaming && msg.sender.kind === 'bot' && chatNav.getOutlineForMessage(msg.id).length >= 2;
      return (
        <View
          style={centeredColumnStyle}
          onLayout={!msg.streaming ? (e) => chatNav.onRowLayout(msg.id, e.nativeEvent.layout.height) : undefined}
        >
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
            onCancelMemberRun={cancelGroupMemberRun}
            onDownloadAttachment={downloadAttachment}
            onResolveImageUri={handleResolveGroupImageUri}
            onOpenAttachment={handleOpenGroupAttachmentRow}
            onReadAloudUnavailable={handleReadAloudUnavailable}
            onSubmitA2ui={submitA2uiAction}
            trackOutline={trackOutline}
            onContentTopLayout={chatNav.onContentTopLayout}
            onHeadingLayout={chatNav.onHeadingLayout}
            onFoldChange={chatNav.onMessageFoldChange}
            sessionA2uiBlocks={sessionA2uiBlocks}
          />
        </View>
      );
    },
    [
      activeSessionId,
      allowDownloadAttach,
      cancelGroupMemberRun,
      centeredColumnStyle,
      chatNav,
      decodedId,
      downloadAttachment,
      groupShare.shareSelection,
      handleCopiedMessage,
      handleOpenGroupAttachmentRow,
      handleReadAloudUnavailable,
      handleQuoteReplyMessage,
      handleResolveGroupImageUri,
      handleRetryBotReply,
      handleShareErrorMessage,
      handleShareGroupMessage,
      language,
      sessionA2uiBlocks,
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
          language={language}
          onRespondAttention={respondAttention}
          onLoadFullPayload={getAttentionFullPayload}
          onRespondSwitchOffer={respondSwitchOffer}
        />
      </View>
    ),
    [
      activeSessionId,
      centeredColumnStyle,
      decodedId,
      getAttentionFullPayload,
      language,
      messages,
      respondAttention,
      respondSwitchOffer,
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
            data={displayMessages as MobileGroupMessage[]}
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

        <MobileScrollToBottomButton
          controller={scrollToBottom}
          language={language}
          composerClosedBottom={composerClosedBottom}
          keyboardOpenedOffset={Math.max(insets.bottom - 10, 0)}
          keyboardTrackingEnabled={!anyModalOpen}
          testID="group.scrollToBottomButton"
          dotTestID="group.scrollToBottomDot"
        />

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
            <GroupChatFloatingComposer
              maxWidth={adaptive.isWide ? adaptive.readingMaxWidth : undefined}
              language={language}
              writable={writable}
              groupChat={groupChat}
              draft={draft}
              sending={sending}
              activeRoundId={activeRoundId}
              voiceListening={voiceListening}
              replyTo={replyTo}
              sessionA2uiBlocks={sessionA2uiBlocks}
              showGroupShortcutStrip={showGroupShortcutStrip}
              inputRef={inputRef}
              postSendGuard={postSendGuardRef.current}
              composerFocused={composerFocused}
              onComposerCardHeightChange={setComposerCardHeight}
              composerKit={composerKit}
              onClearReply={() => setReplyTo(null)}
              onSelectSlashCommand={handleSelectSlashCommand}
              onOpenShortcutSheet={() => setShowShortcutSheet(true)}
              onComposerFocusChange={setComposerFocused}
              onToggleVoice={() => void handleVoiceToggle()}
              onCancelRound={(roundId) => void cancelGroupRound(roundId)}
              onSend={() => void handleSend()}
            />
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
              flashNotice(formatRemoteErrorMessage(err, language), 'error');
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
            flashNotice(formatRemoteErrorMessage(err, language), 'error');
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

      <GroupComposerShortcutSheet
        visible={showShortcutSheet}
        language={language}
        onClose={() => setShowShortcutSheet(false)}
        onDismiss={() => modalTransitionRef.current.notifyDismissed()}
        onTriggerMention={() => {
          modalTransitionRef.current.scheduleAfterDismiss(() => {
            const res = composerKit.openMentionTrigger();
            if (res.opened) inputRef.current?.focus();
          });
        }}
        onTriggerSlash={() => {
          modalTransitionRef.current.scheduleAfterDismiss(() => {
            const res = composerKit.openSlashTrigger();
            if (res.opened && !res.synthetic) inputRef.current?.focus();
          });
        }}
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
