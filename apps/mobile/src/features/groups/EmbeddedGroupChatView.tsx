import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Platform,
  RefreshControl,
  type TextInput,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { LegendList, type LegendListRef } from '@legendapp/list';
import { useIsFocused } from '@react-navigation/native';
import * as Haptics from 'expo-haptics';
import { useRouter } from 'expo-router';
import { KeyboardStickyView } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import type { SlashCommandSpec, StructuredContextRef } from '@tidehand/composer-kit';
import { collectA2uiBlocksFromMessages } from '@tidehand/remote-protocol';
import { useTabletShell } from '../../components/AdaptiveTabletShell';
import { ArtifactPreviewModal } from '../../components/ArtifactPreviewModal';
import { ChatNavigationSheet } from '../../components/ChatNavigationSheet';
import { GroupInspectorModal } from '../../components/GroupChatModals';
import { MobileConversationShareHost } from '../../components/bot-chat/MobileConversationShareHost';
import {
  GroupChatFloatingComposer,
  GroupComposerShortcutSheet,
  type GroupChatReplyTarget,
} from '../../components/group-chat/GroupChatFloatingComposer';
import { MobileTextSelectionSheet } from '../../components/selection/MobileTextSelectionSheet';
import { useGroupChatKeyCommands } from './useGroupChatKeyCommands';
import { useGroupTextSelection } from './useGroupTextSelection';
import { GroupChatFloatingHeader } from '../../components/group-chat/GroupChatFloatingHeader';
import { GroupChatMessageRow } from '../../components/group-chat/GroupChatMessageRow';
import { GroupLiveStreamFooter } from '../../components/group-chat/GroupLiveStreamFooter';
import { groupChatScreenStyles as styles } from '../../components/group-chat/groupChatScreenStyles';
import { useKeyboardHeight } from '../../components/KeyboardAwareBottomSheet';
import { MobileChatNavPill } from '../../components/MobileChatNavPill';
import { MobileScrollToBottomButton } from '../../components/MobileScrollToBottomButton';
import { useMobileScrollToBottom } from '../../features/chat/useMobileScrollToBottom';
import { resolveMobileChatTopScrimHeight } from '../../features/bots/mobileChatChromeLayers';
import { mobileToast, useMobileToastKeyboardAnchor } from '../../components/toast';
import { useAdaptiveLayout } from '../../components/ResponsiveLayout';
import { useRemoteActions } from '../../context/RemoteAppContext';
import { shouldSettleRouteInit } from '../../context/remote-app/activeRunSyncHelpers';
import { registerActiveGroupViewSession } from '../../context/remote-app/hydrateHostSnapshot';
import type { MobileBotSummary, MobileChatAttachment } from '../../features/bots/botChatStore';
import { buildDisplayGroupMessages, type MobileLiveGroupRowIdentity } from '../../features/bots/streamSettleProjection';
import { useMobileGroupConversationShare } from '../../features/bots/useMobileConversationShare';
import { useGroupAttachmentPreview } from '../../features/groups/useGroupAttachmentPreview';
import { resolveBottomComposerClearance } from '../../features/composer/composerMultilineLayout';
import { makeGroupDraftKey } from '../../features/composer/draftStore';
import { usePersistedDraft } from '../../features/composer/usePersistedDraft';
import { useMobileComposerKit } from '../../features/composer/useMobileComposerKit';
import {
  buildGroupFallbackMentionItems,
  selectNextGroupSessionAfterDelete,
} from '../../features/groups/group-chat-helpers';
import type { MobileGroupMessage } from '../../features/groups/groupChatStore';
import { stopMobileSpeechTts } from '../../features/media/mobileSpeechTts';
import { createVoiceDictationController, type VoiceDictationController } from '../../features/media/voiceInput';
import {
  createPostSendClearGuard,
  createSendSubmissionGate,
  type PostSendClearGuard,
  type SendSubmissionGate,
} from '../../features/bots/postSendClearGuard';
import {
  canChatInGroup,
  canDownloadAttachmentsOnHost,
  canRegenerateMobileGroupSessionTitle,
  formatRemoteErrorMessage,
  isOwnerAcl,
} from '../../features/security/aclPermissions';
import { sendGroupMessageWithRollback } from '../../features/groups/groupSendHelper';
import { useAutoMarkSessionRead } from '../../features/inbox/useAutoMarkSessionRead';
import { estimateMobileMessageHeight } from '../../features/bots/initialScrollBottom';
import { useMobileInitialBottomScroll } from '../../features/chat/useMobileInitialBottomScroll';
import { createSessionSwitchGuard, type SessionSwitchGuard } from '../../features/bots/sessionSwitchGuard';
import { useGuardedGroupSessionCreate } from './useGuardedGroupSessionCreate';
import { createModalTransitionController } from '../../features/ui/modalTransition';
import { useMobileChatNavigation } from '../../features/bots/useMobileChatNavigation';
import { tMobile, translateMobile } from '../../i18n';
import {
  useGroupMessages,
  useGroupSessions,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
} from '../../stores/remoteStores';
import { useMobileTheme } from '../../theme/ThemeProvider';

const groupMessageKeyExtractor = (item: MobileGroupMessage) => item.id;
const groupMessageItemType = (item: MobileGroupMessage) => item.sender.kind;
const estimateGroupMessageItemSize = (_index: number, item: MobileGroupMessage) => estimateMobileMessageHeight(item);

/** Multi-BOT Group Chat view (virtualized LegendList, live per-member streaming, A2UI, share, and inspector). */
export interface EmbeddedGroupChatViewProps {
  groupId: string;
  sessionId?: string;
  /** When true, omits full-screen floating header, top scrim, and top safe-area inset for embedding inside Projects. */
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
  consumeDispatchModeOverride?: () => 'parallel' | 'sequential' | undefined;
  onDraftCleared?: () => void;
}

export function EmbeddedGroupChatView(props: EmbeddedGroupChatViewProps) {
  const {
    groupId,
    sessionId: initialSessionParam,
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
  const { theme } = useMobileTheme();
  const windowHeight = adaptive.height;
  const { language, connectionState, effectiveAcl, hostCapabilities, activeHostId } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      connectionState: s.connectionState,
      effectiveAcl: s.effectiveAcl,
      hostCapabilities: s.hostCapabilities,
      activeHostId: s.activeHost?.hostId,
    })),
  );
  const { bots, botGroups, groupChats, projects } = useRosterStore(
    useShallow((s) => ({
      bots: s.bots,
      botGroups: s.botGroups,
      groupChats: s.groupChats,
      projects: s.projects,
    })),
  );
  const projectNamesById = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);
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
    regenerateGroupSessionTitle,
    setGroupSessionPinned,
    archiveGroupSession,
    restoreGroupSession,
    deleteGroupSession,
    respondAttention,
    getAttentionFullPayload,
    cancelAttentionRequest,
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
  const [replyTo, setReplyTo] = useState<GroupChatReplyTarget | null>(null);
  const [showInspector, setShowInspector] = useState(false);
  const [inspectorMode, setInspectorMode] = useState<'inspector' | 'sessions'>('inspector');
  const [sending, setSending] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [voiceListening, setVoiceListening] = useState(false);
  const [composerFocused, setComposerFocused] = useState(false);

  const listRef = useRef<LegendListRef | null>(null);
  const inputRef = useRef<TextInput | null>(null);
  const nearBottomRef = useRef(true);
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

  const isProjectScoped = Boolean(embedded && projectId);
  const isConnectionOnline = connectionState.kind === 'online';
  useEffect(() => {
    if (!decodedId) return;
    if (isProjectScoped && !initialSessionId) {
      setSessionId(undefined);
      return;
    }
    const guard = sessionGuardRef.current!;
    const routeKey = `${projectId ?? ''}::${decodedId}::${initialSessionId ?? ''}`;
    const init = guard.beginRouteInit(routeKey);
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
            guard.markInitSettled(init.seq, routeKey);
          }
          setSessionId(sid);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [decodedId, initialSessionId, isConnectionOnline, isProjectScoped, loadGroupConversation, projectId]);

  const sessions = useGroupSessions(decodedId);
  const activeSessionId = isProjectScoped
    ? (sessionId ?? initialSessionId)
    : (sessionId ?? sessions.find((s) => !s.archived)?.id ?? sessions[0]?.id);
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
  const prevNonEmptyDraftRef = useRef(false);
  useEffect(() => {
    const hasDraft = draft.trim().length > 0;
    if (prevNonEmptyDraftRef.current && !hasDraft && !sending) props.onDraftCleared?.();
    prevNonEmptyDraftRef.current = hasDraft;
  }, [draft, props.onDraftCleared, sending]);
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
    projectId: props.projectId,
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
    (text: string, tone: 'neutral' | 'info' | 'success' | 'warning' | 'error' = 'neutral') =>
      mobileToast.show(text, { tone }),
    [],
  );
  const createFreshGroupSessionGuarded = useGuardedGroupSessionCreate({
    groupId: decodedId,
    projectId,
    activeSessionId,
    activeSession,
    hasActiveRun: Boolean(liveGroupRunSignature || activeRoundId),
    language,
    sessionGuardRef,
    createGroupSession,
    setSessionId,
    onSessionResolved,
    onCreated: () => (setReplyTo(null), composerKit.clearComposerState()),
    flashNotice,
  });

  function handleSelectSlashCommand(cmd: SlashCommandSpec, options?: { preserveDraft?: boolean }) {
    const keepDraft = Boolean(options?.preserveDraft) && cmd.id !== 'new';
    if (cmd.id === 'new') {
      voiceCtrlRef.current?.stop();
      setDraft('');
      void createFreshGroupSessionGuarded();
      return;
    }
    if (cmd.id === 'help') {
      if (keepDraft) composerKit.dismissPalette();
      else {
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
      const outgoingWire = replyTo?.quotedExcerpt?.trim()
        ? `> ${replyTo.quotedExcerpt
            .trim()
            .replace(/\s*\n+\s*/g, ' ')
            .slice(0, 280)}\n\n${wire}`
        : wire;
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
            const mergedRefs: StructuredContextRef[] = [];
            const seenKeys = new Set<string>();
            for (const ref of [...contextRefs, ...(extraContextRefs ?? [])]) {
              const key = `${ref.kind}:${ref.id}`;
              if (seenKeys.has(key)) continue;
              seenKeys.add(key);
              mergedRefs.push(ref);
            }
            const sent = await sendGroupMessage(
              decodedId,
              sessionIdAtSend,
              outgoingWire,
              replyId,
              mergedRefs.length ? mergedRefs : undefined,
              undefined,
              projectId,
              props.consumeDispatchModeOverride?.(),
            );
            const nextSid = sent?.groupSessionId ?? sent?.sessionId ?? sessionIdAtSend;
            if (nextSid && nextSid !== sessionIdAtSend) {
              setSessionId(nextSid);
            }
            if (nextSid) {
              onSessionResolved?.(
                nextSid,
                sent?.rolledOverFromSessionId
                  ? {
                      rolledOverFromSessionId: sent.rolledOverFromSessionId,
                      rolloverReason: sent.rolloverReason,
                    }
                  : undefined,
              );
            }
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

  const groupScrollKey = decodedId && activeSessionId ? `${decodedId}:${activeSessionId}` : undefined;
  const groupTailActivityKey = useMemo(() => {
    const lastId = displayMessages.length > 0 ? displayMessages[displayMessages.length - 1]!.id : '';
    const combined = [lastId, liveGroupRunSignature].filter(Boolean).join('|');
    return combined || undefined;
  }, [displayMessages, liveGroupRunSignature]);

  // Land cleanly at the latest message when opening a group chat, switching sessions,
  // or syncing newer tail messages after cached hydration.
  const initialBottom = useMobileInitialBottomScroll({
    entityId: decodedId || undefined,
    sessionId: activeSessionId,
    sessionScrollKey: groupScrollKey,
    displayCount: displayMessages.length,
    tailKey: groupTailActivityKey,
    listRef,
    nearBottomRef,
  });
  const initialScrollRef = initialBottom.initialScrollRef;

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

  const sessionA2uiBlocks = useMemo(() => collectA2uiBlocksFromMessages(messages), [messages]);
  const handleQuoteSelectionMessage = useCallback((targetMsg: MobileGroupMessage, excerpt: string) => {
    const clean = excerpt.trim();
    if (!clean) return;
    setReplyTo({ ...targetMsg, quotedExcerpt: clean });
    inputRef.current?.focus();
  }, []);
  const groupSelection = useGroupTextSelection({
    language,
    writable,
    messages,
    sessionA2uiBlocks,
    onQuoteSelection: handleQuoteSelectionMessage,
    scheduleAfterDismiss: (openNext) => modalTransitionRef.current.scheduleAfterDismiss(openNext),
  });

  const anyModalOpen =
    showInspector ||
    groupShare.choiceVisible ||
    showShortcutSheet ||
    Boolean(artifactPreview) ||
    Boolean(groupSelection.selectionSheetRequest);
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

  // Sync controlled sessionId prop changes when embedded inside Projects.
  useEffect(() => {
    if (!embedded) return;
    if (initialSessionId !== undefined && initialSessionId !== sessionId) {
      setSessionId(initialSessionId);
      if (decodedId) {
        void loadGroupConversation(decodedId, initialSessionId).catch(() => {});
      }
    }
  }, [decodedId, embedded, initialSessionId, loadGroupConversation, sessionId]);

  useEffect(() => {
    if (!onRegisterDraftSetter) return;
    onRegisterDraftSetter((next: string) => {
      setDraft(next);
      composerKit.onChangeText(next);
      setTimeout(() => inputRef.current?.focus(), 40);
    });
  }, [composerKit, onRegisterDraftSetter, setDraft]);

  const topChromeHeight = embedded ? 0 : insets.top + 56;
  const bottomComposerClearance = resolveBottomComposerClearance({
    keyboardHeight: chatKeyboardHeight,
    bottomInset: insets.bottom,
    composerCardHeight: writable ? composerCardHeight : 0,
    fallbackExtraHeight:
      (replyTo ? 40 : 0) +
      (showGroupShortcutStrip ? 36 : 0) +
      (composerCollarSlot ? 40 : 0) +
      (quickActionsSlot ? 36 : 0),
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
    initialBottom.onBeforeNavigate();
    nearBottomRef.current = false;
    scrollToBottom.onProgrammaticJumpAway();
  }, [initialBottom, scrollToBottom]);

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
      initialBottom.onScroll(e);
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
    [chatNav, initialBottom, initialScrollRef, scrollToBottom],
  );

  const handleListScrollBeginDrag = useCallback(() => {
    initialBottom.onUserDrag();
    scrollToBottom.onScrollBeginDrag();
    chatNav.onScrollBeginDrag();
  }, [chatNav, initialBottom, scrollToBottom]);

  const handleListContentSizeChange = useCallback(
    (width: number, height: number) => {
      scrollToBottom.onContentSizeChange(width, height);
      initialBottom.onContentSizeChange(width, height);
    },
    [initialBottom, scrollToBottom],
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
            onQuoteSelection={handleQuoteSelectionMessage}
            onSelectText={groupSelection.handleOpenSelectTextMessage}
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
            onOpenPdfCitation={props.onOpenPdfCitation}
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
      props.onOpenPdfCitation,
      handleOpenGroupAttachmentRow,
      groupSelection.handleOpenSelectTextMessage,
      handleReadAloudUnavailable,
      handleQuoteReplyMessage,
      handleQuoteSelectionMessage,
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

  const isShowingEmptySlot = Boolean(
    emptyStateSlot && displayMessages.length === 0 && !liveGroupRunSignature && !activeRoundId,
  );
  const showQuickActionsInComposer = Boolean(quickActionsSlot && !isShowingEmptySlot);
  const listContentContainerStyle = useMemo(
    () => ({
      paddingTop: topChromeHeight + 12,
      paddingBottom: bottomComposerClearance,
      paddingHorizontal: adaptive.horizontalPadding,
      ...(isShowingEmptySlot ? { flexGrow: 1, justifyContent: 'center' as const } : {}),
    }),
    [adaptive.horizontalPadding, bottomComposerClearance, isShowingEmptySlot, topChromeHeight],
  );

  const listFooter = useMemo(
    () => (
      <View style={centeredColumnStyle}>
        <GroupLiveStreamFooter
          groupChatId={decodedId}
          sessionId={activeSessionId}
          messages={messages}
          language={language}
          readOnly={!writable}
          onRespondAttention={respondAttention}
          onLoadFullPayload={getAttentionFullPayload}
          onCancelAttentionRequest={cancelAttentionRequest}
          onRespondSwitchOffer={respondSwitchOffer}
        />
      </View>
    ),
    [
      activeSessionId,
      centeredColumnStyle,
      decodedId,
      getAttentionFullPayload,
      cancelAttentionRequest,
      language,
      messages,
      respondAttention,
      respondSwitchOffer,
    ],
  );

  const drawDistance = Math.max(480, Math.round(windowHeight * 1.2));

  useGroupChatKeyCommands({
    isFocused,
    anyModalOpen,
    writable,
    sending,
    composerFocused,
    decodedId,
    hasDraftOrRefs: draft.trim().length > 0 || composerKit.trayContextRefs.length > 0,
    chatNav,
    onSend: () => void handleSend(),
    onCreateSession: () => void createFreshGroupSessionGuarded(),
  });

  return (
    <View style={[styles.screen, { backgroundColor: theme.colors.background }]}>
      <View style={{ flex: 1 }}>
        {rolloverNoticeSlot ? <View style={{ paddingHorizontal: 14, paddingTop: 8 }}>{rolloverNoticeSlot}</View> : null}
        <View style={{ flex: 1, marginBottom: chatKeyboardHeight }}>
          <LegendList
            key={initialBottom.listInstanceKey}
            ref={listRef}
            data={displayMessages as MobileGroupMessage[]}
            extraData={groupShare.shareSelection}
            keyExtractor={groupMessageKeyExtractor}
            getItemType={groupMessageItemType}
            renderItem={renderMessage}
            recycleItems={false}
            estimatedItemSize={96}
            getEstimatedItemSize={estimateGroupMessageItemSize}
            initialScrollIndex={displayMessages.length > 0 ? displayMessages.length - 1 : undefined}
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
            ListEmptyComponent={
              emptyStateSlot && !liveGroupRunSignature && !activeRoundId ? (
                <View
                  style={
                    adaptive.isWide
                      ? { width: '100%', maxWidth: adaptive.readingMaxWidth, alignSelf: 'center' }
                      : undefined
                  }
                >
                  {emptyStateSlot}
                </View>
              ) : undefined
            }
            ListFooterComponent={listFooter}
          />
        </View>

        {/* Lightweight top scrim & floating glass header omitted when embedded inside Projects */}
        {embedded ? null : (
          <GroupChatFloatingHeader
            topInset={insets.top}
            topChromeHeight={topChromeHeight}
            showRail={shell.geometry.showRail}
            language={language}
            groupChat={groupChat}
            memberBots={memberBots}
            activeSession={activeSession}
            sessionsCount={sessions.length}
            connectionState={connectionState}
            canCreateSession={writable}
            onBackOrToggleSidebar={() => (shell.geometry.showRail ? shell.toggleSidebar() : router.back())}
            onOpenSessions={() => {
              setInspectorMode('sessions');
              setShowInspector(true);
            }}
            onCreateSession={() => void createFreshGroupSessionGuarded()}
            onOpenInspector={() => {
              setInspectorMode('inspector');
              setShowInspector(true);
            }}
          />
        )}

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
                bottom: embedded ? Math.max(insets.bottom, 8) : Math.max(insets.bottom - 2, 12),
                left: 0,
                right: 0,
                paddingHorizontal: embedded ? 12 : adaptive.isWide ? adaptive.horizontalPadding : 16,
                alignItems: 'center',
              },
            ]}
          >
            <GroupChatFloatingComposer
              maxWidth={embedded ? undefined : adaptive.isWide ? adaptive.readingMaxWidth : undefined}
              quickActionsSlot={showQuickActionsInComposer ? quickActionsSlot : null}
              composerCollarSlot={composerCollarSlot}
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
        projectNamesById={isProjectScoped ? undefined : projectNamesById}
        activeSessionId={activeSessionId}
        canManage={ownerAccess}
        canCreateSession={writable}
        onSavePatch={async (patch) => {
          if (groupChat) await updateGroupChat(groupChat.id, groupChat.version, patch);
        }}
        onUpdateMembers={async (patch) => {
          if (groupChat) await updateGroupChatMembers(groupChat.id, groupChat.version, patch);
        }}
        onToggleArchive={async () => {
          if (!groupChat) return;
          if (groupChat.archived) await restoreGroupChat(groupChat.id, groupChat.version);
          else await archiveGroupChat(groupChat.id, groupChat.version);
        }}
        onSelectSession={(sid) => {
          setShowInspector(false);
          const guard = sessionGuardRef.current!;
          const seq = guard.beginManualSwitch();
          setSessionId(sid);
          void loadGroupConversation(decodedId, sid)
            .then((resolved) => {
              if (guard.isCurrent(seq) && resolved && resolved !== sid) setSessionId(resolved);
            })
            .catch((err) => {
              if (guard.isCurrent(seq)) flashNotice(formatRemoteErrorMessage(err, language), 'error');
            });
        }}
        onCreateSession={async () => {
          setShowInspector(false);
          await createFreshGroupSessionGuarded();
        }}
        onRenameSession={(sid, title) => renameGroupSession(decodedId, sid, title)}
        canRegenerateSessionTitle={(sess) =>
          canRegenerateMobileGroupSessionTitle(effectiveAcl, groupChat?.archived, sess)
        }
        onRegenerateSessionTitle={async (sid) => {
          await regenerateGroupSessionTitle(decodedId, sid);
          flashNotice(tMobile(language, 'common.session.titleRegenerated'), 'success');
        }}
        onTogglePinSession={(sid, nextPinned) => setGroupSessionPinned(decodedId, sid, nextPinned)}
        onArchiveSession={(sid) => archiveGroupSession(decodedId, sid)}
        onRestoreSession={(sid) => restoreGroupSession(decodedId, sid)}
        onDeleteSession={async (sid) => {
          await deleteGroupSession(decodedId, sid);
          if (sid === activeSessionId) setSessionId(selectNextGroupSessionAfterDelete(sessions, sid));
        }}
        onClose={() => setShowInspector(false)}
      />

      <GroupComposerShortcutSheet
        visible={showShortcutSheet}
        onNewConversation={writable ? () => void createFreshGroupSessionGuarded() : undefined}
        language={language}
        onClose={() => setShowShortcutSheet(false)}
        onDismiss={() => modalTransitionRef.current.notifyDismissed()}
        onTriggerMention={() =>
          modalTransitionRef.current.scheduleAfterDismiss(() => {
            if (composerKit.openMentionTrigger().opened) inputRef.current?.focus();
          })
        }
        onTriggerSlash={() =>
          modalTransitionRef.current.scheduleAfterDismiss(() => {
            const res = composerKit.openSlashTrigger();
            if (res.opened && !res.synthetic) inputRef.current?.focus();
          })
        }
      />

      <ChatNavigationSheet controller={chatNav} language={language} />
      <ArtifactPreviewModal payload={artifactPreview} language={language} onClose={() => setArtifactPreview(null)} />
      <MobileConversationShareHost
        controller={groupShare}
        language={language}
        onResolveImageUri={handleResolveGroupImageUri}
      />
      <MobileTextSelectionSheet
        request={isFocused ? groupSelection.selectionSheetRequest : null}
        language={language}
        onClose={groupSelection.closeSelectionSheet}
        onDismiss={() => modalTransitionRef.current.notifyDismissed()}
        onQuoteSelection={groupSelection.handleQuoteSelectionFromSheet}
        onNotice={flashNotice}
      />
    </View>
  );
}
