import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { LegendList, type LegendListRef } from '@legendapp/list';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { KeyboardStickyView } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import { AttentionCard, InteractiveUiBlockCard } from '../../../src/components/AttentionCard';
import { GroupInspectorModal } from '../../../src/components/GroupChatModals';
import { useKeyboardHeight } from '../../../src/components/KeyboardAwareBottomSheet';
import { LiquidGlassSurface } from '../../../src/components/LiquidGlassSurface';
import { Reicon } from '../../../src/components/Reicon';
import { RichMessageContent } from '../../../src/components/RichMessageContent';
import { RunActivityPanel } from '../../../src/components/RunActivityPanel';
import { SafeModal, useRetainedModalValue } from '../../../src/components/SafeModal';
import { useRemoteActions } from '../../../src/context/RemoteAppContext';
import { createModalTransitionController } from '../../../src/features/ui/modalTransition';
import type { MobileBotSummary } from '../../../src/features/bots/botChatStore';
import {
  formatMobileBotMentionToken,
  renderMobileMentionText,
  type MobileGroupMessage,
} from '../../../src/features/groups/groupChatStore';
import { startSystemVoiceDictation, type VoiceDictationSession } from '../../../src/features/media/voiceInput';
import {
  canChatInGroup,
  canDownloadAttachmentsOnHost,
  formatRemoteErrorMessage,
  isOwnerAcl,
} from '../../../src/features/security/aclPermissions';
import { createInitialBottomScrollTracker } from '../../../src/features/bots/initialScrollBottom';
import { createSessionSwitchGuard, type SessionSwitchGuard } from '../../../src/features/bots/sessionSwitchGuard';
import { tMobile, translateMobile, type MobileLanguage } from '../../../src/i18n';
import {
  useAttentionStore,
  useGroupMessages,
  useGroupSessions,
  useGroupSessionStreams,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
} from '../../../src/stores/remoteStores';
import { useMobileTheme } from '../../../src/theme/ThemeProvider';

const groupMessageKeyExtractor = (item: MobileGroupMessage) => item.id;
const groupMessageItemType = (item: MobileGroupMessage) => item.sender.kind;

/**
 * Isolated streaming footer for group chats: subscribes directly to `useGroupSessionStreams`
 * and `useAttentionStore` so per-token updates never re-render `GroupChatScreen` or `LegendList`.
 */
type GroupFooterActions = ReturnType<typeof useRemoteActions>;

const GroupLiveStreamFooter = React.memo(function GroupLiveStreamFooter(props: {
  groupChatId: string;
  sessionId: string | undefined;
  messages: readonly MobileGroupMessage[];
  botsById: ReadonlyMap<string, MobileBotSummary>;
  language: MobileLanguage;
  allowDownloadAttach: boolean;
  onCancelMemberRun: GroupFooterActions['cancelGroupMemberRun'];
  onDownloadAttachment: GroupFooterActions['downloadAttachment'];
  onSubmitA2ui: GroupFooterActions['submitA2uiAction'];
  onRespondAttention: GroupFooterActions['respondAttention'];
  onLoadAttentionFullPayload: GroupFooterActions['getAttentionFullPayload'];
  onRespondSwitchOffer: GroupFooterActions['respondSwitchOffer'];
}) {
  const { theme } = useMobileTheme();
  const liveMemberRuns = useGroupSessionStreams(props.sessionId);
  const attentions = useAttentionStore((s) => s.attentions);
  const [attentionsCollapsed, setAttentionsCollapsed] = useState(false);
  const [activeAttentionIdx, setActiveAttentionIdx] = useState(0);
  const prevAttentionIdsRef = useRef<string>('');

  const inlineAttentions = useMemo(() => {
    const runIdSet = new Set<string>(liveMemberRuns.map((r) => r.stream.runId));
    for (const msg of props.messages) {
      if (msg.runId) runIdSet.add(msg.runId);
    }
    return attentions.filter(
      (item) =>
        item.status === 'pending' && (runIdSet.has(item.runId) || item.details?.groupChatId === props.groupChatId),
    );
  }, [attentions, props.groupChatId, liveMemberRuns, props.messages]);

  const attentionCount = inlineAttentions.length;
  const clampedIdx = attentionCount > 0 ? Math.min(activeAttentionIdx, attentionCount - 1) : 0;
  const activeAttention = attentionCount > 0 ? inlineAttentions[clampedIdx] : undefined;
  const attentionIdsKey = inlineAttentions.map((a) => a.id).join(',');

  useEffect(() => {
    setActiveAttentionIdx(0);
    setAttentionsCollapsed(false);
  }, [props.sessionId]);

  useEffect(() => {
    if (attentionIdsKey && attentionIdsKey !== prevAttentionIdsRef.current) {
      setAttentionsCollapsed(false);
    }
    prevAttentionIdsRef.current = attentionIdsKey;
  }, [attentionIdsKey]);

  if (liveMemberRuns.length === 0 && inlineAttentions.length === 0) return null;

  return (
    <View style={{ gap: 14, marginTop: 4 }}>
      {liveMemberRuns.map((entry) => {
        const speaker = entry.botId ? props.botsById.get(entry.botId)?.name : undefined;
        return (
          <View
            key={entry.stream.runId}
            style={[styles.liveCard, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
          >
            <View style={styles.liveHeader}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 }}>
                <View style={[styles.liveDot, { backgroundColor: theme.colors.accent }]} />
                <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '700' }} numberOfLines={1}>
                  {speaker ?? tMobile(props.language, 'mobile.bots.botResponding')}
                </Text>
              </View>
              <Pressable
                onPress={() => void props.onCancelMemberRun(entry.stream.runId)}
                hitSlop={8}
                style={[styles.skipBtn, { backgroundColor: theme.colors.quiet }]}
              >
                <Text style={{ color: theme.colors.textSecondary, fontSize: 11.5, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.bots.skip')}
                </Text>
              </Pressable>
            </View>
            <RunActivityPanel
              language={props.language}
              reasoningText={entry.stream.reasoningText}
              steps={entry.stream.steps}
            />
            {entry.stream.text ? <RichMessageContent text={entry.stream.text} language={props.language} /> : null}
            {(entry.stream.uiBlocks ?? []).map((block, idx) => (
              <InteractiveUiBlockCard
                key={`grp-live-ui-${entry.stream.runId}-${idx}`}
                block={block}
                language={props.language}
                runId={entry.stream.runId}
                canDownloadAttachments={props.allowDownloadAttach}
                onDownloadAttachment={props.onDownloadAttachment}
                onSubmitA2ui={props.onSubmitA2ui}
              />
            ))}
          </View>
        );
      })}

      {attentionCount > 0 ? (
        <View style={{ gap: 8 }}>
          <Pressable
            onPress={() => setAttentionsCollapsed((v) => !v)}
            style={[
              styles.liveCard,
              {
                backgroundColor: theme.colors.surface,
                borderColor: theme.colors.border,
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                paddingVertical: 8,
              },
            ]}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '600' }}>
                {attentionsCollapsed
                  ? tMobile(props.language, 'attention.ui.expandQueue', { count: attentionCount })
                  : tMobile(props.language, 'attention.ui.queueSummary', {
                      current: clampedIdx + 1,
                      total: attentionCount,
                    })}
              </Text>
              {!attentionsCollapsed && attentionCount > 1 ? (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <Pressable
                    hitSlop={8}
                    onPress={() => setActiveAttentionIdx((idx) => (idx - 1 + attentionCount) % attentionCount)}
                  >
                    <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: '700' }}>‹</Text>
                  </Pressable>
                  <Pressable hitSlop={8} onPress={() => setActiveAttentionIdx((idx) => (idx + 1) % attentionCount)}>
                    <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: '700' }}>›</Text>
                  </Pressable>
                </View>
              ) : null}
            </View>
            <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
              {attentionsCollapsed ? '⌃' : `${tMobile(props.language, 'attention.ui.collapseQueue')} ⌄`}
            </Text>
          </Pressable>

          {!attentionsCollapsed && activeAttention ? (
            <AttentionCard
              key={activeAttention.id}
              item={activeAttention}
              language={props.language}
              compact
              onRespond={props.onRespondAttention}
              onLoadFullPayload={props.onLoadAttentionFullPayload}
              onRespondSwitchOffer={props.onRespondSwitchOffer}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

const GroupChatMessageRow = React.memo(function GroupChatMessageRow(props: {
  msg: MobileGroupMessage;
  language: MobileLanguage;
  allowDownloadAttach: boolean;
  onLongPress: (msg: MobileGroupMessage) => void;
  onDownloadAttachment: (
    attachmentId: string,
    owner?: { kind: 'bot' | 'flow'; id: string },
  ) => Promise<{ name: string; mimeType: string; bytes: Uint8Array; sha256: string; localUri?: string }>;
  onSubmitA2ui: (input: {
    blockId: string;
    actionName: string;
    values?: Record<string, unknown>;
    summary?: string;
    runId?: string;
    messageId?: string;
  }) => Promise<void>;
}) {
  const { theme } = useMobileTheme();
  const { msg, language } = props;

  if (msg.sender.kind === 'system') {
    return (
      <View style={styles.systemRow}>
        <Text style={[styles.systemPill, { backgroundColor: theme.colors.quiet, color: theme.colors.muted }]}>
          {msg.text}
        </Text>
      </View>
    );
  }
  if (msg.sender.kind === 'user') {
    return (
      <Pressable onLongPress={() => props.onLongPress(msg)} style={styles.userRow}>
        <View style={[styles.userBubble, { backgroundColor: theme.colors.selected }]}>
          {msg.replyPreview ? (
            <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
              {msg.replyPreview}
            </Text>
          ) : null}
          <Text style={{ color: theme.colors.text, fontSize: theme.typography.base + 1, lineHeight: 22 }}>
            {renderMobileMentionText(msg.text)}
          </Text>
        </View>
      </Pressable>
    );
  }

  const uiBlocks = (msg as MobileGroupMessage & { uiBlocks?: Array<Record<string, unknown>> }).uiBlocks ?? [];

  return (
    <Pressable onLongPress={() => props.onLongPress(msg)} style={styles.botFlow}>
      <View style={styles.botHeader}>
        <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '700' }}>{msg.sender.displayName}</Text>
        {msg.routingMeta?.reason === 'lead' ? (
          <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>{tMobile(language, 'mobile.bots.lead')}</Text>
        ) : msg.routingMeta?.reason === 'mention' ? (
          <Text style={{ color: theme.colors.accent, fontSize: 11.5 }}>@</Text>
        ) : null}
      </View>
      <RichMessageContent text={msg.text} language={language} />
      {uiBlocks.map((block, idx) => (
        <InteractiveUiBlockCard
          key={`${msg.id}-ui-${idx}`}
          block={block}
          language={language}
          runId={msg.runId}
          messageId={msg.id}
          canDownloadAttachments={props.allowDownloadAttach}
          onDownloadAttachment={props.onDownloadAttachment}
          onSubmitA2ui={props.onSubmitA2ui}
        />
      ))}
    </Pressable>
  );
});

/**
 * Multi-BOT Group Chat screen upgraded in Phase 0 (BUG-2 fix):
 * - Virtualized LegendList with pull-to-refresh;
 * - Live per-member streaming (`activeRunsByGroupSession`) with reasoning/tool steps & skip;
 * - Rich Markdown + A2UI block rendering for BOT replies;
 * - Inline group approval cards (`AttentionCard`), voice input, message action sheet (Copy/Quote/Retry);
 * - Group Inspector modal (overview, members, archive/restore, session switcher/creator).
 */
export default function GroupChatScreen() {
  const { groupId } = useLocalSearchParams<{ groupId: string }>();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { theme } = useMobileTheme();
  const { height: windowHeight } = useWindowDimensions();
  const { language, connectionState, effectiveAcl, hostCapabilities } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      connectionState: s.connectionState,
      effectiveAcl: s.effectiveAcl,
      hostCapabilities: s.hostCapabilities,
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
    cancelGroupRound,
    cancelGroupMemberRun,
    retryGroupMemberRun,
    updateGroupChat,
    updateGroupChatMembers,
    archiveGroupChat,
    restoreGroupChat,
    createGroupSession,
    respondAttention,
    getAttentionFullPayload,
    respondSwitchOffer,
    submitA2uiAction,
    downloadAttachment,
  } = useRemoteActions();

  const decodedId = typeof groupId === 'string' ? decodeURIComponent(groupId) : '';
  const groupChat = useMemo(() => groupChats.find((g) => g.id === decodedId), [groupChats, decodedId]);
  const [sessionId, setSessionId] = useState<string | undefined>();
  const [draft, setDraft] = useState('');
  const [pickedMentions, setPickedMentions] = useState<Array<{ label: string; botId: string }>>([]);
  const [replyTo, setReplyTo] = useState<MobileGroupMessage | null>(null);
  const [actionMsg, setActionMsg] = useState<MobileGroupMessage | null>(null);
  const [showInspector, setShowInspector] = useState(false);
  const [sending, setSending] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [voiceListening, setVoiceListening] = useState(false);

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
  const isOnline = connectionState.kind === 'online';
  const allowDownloadAttach = canDownloadAttachmentsOnHost(effectiveAcl, hostCapabilities);

  useEffect(() => {
    if (!decodedId) return;
    const guard = sessionGuardRef.current!;
    const init = guard.beginRouteInit(decodedId);
    if (!init) return;
    if (init.routeChanged) {
      setSessionId(undefined);
    }
    let active = true;
    void loadGroupConversation(decodedId)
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
  }, [decodedId, loadGroupConversation]);

  const sessions = useGroupSessions(decodedId);
  const activeSessionId = sessionId ?? sessions[0]?.id;
  const activeSession = useMemo(() => sessions.find((s) => s.id === activeSessionId), [activeSessionId, sessions]);
  const messages = useGroupMessages(activeSessionId);
  // Select only the primitive roundId so token deltas never re-render GroupChatScreen.
  const activeRoundId = useRunStreamStore((s) =>
    activeSessionId ? s.activeRunsByGroupSession[activeSessionId]?.find((entry) => entry.roundId)?.roundId : undefined,
  );

  const mentionQuery = useMemo(() => {
    const match = /(?:^|\s)@([^\s]*)$/.exec(draft);
    return match ? (match[1] ?? '').toLowerCase() : null;
  }, [draft]);

  const mentionSuggestions = useMemo(() => {
    if (mentionQuery === null) return [];
    return memberBots.filter((b) => !mentionQuery || b.name.toLowerCase().includes(mentionQuery));
  }, [mentionQuery, memberBots]);

  function flashNotice(text: string) {
    setNotice(text);
    setTimeout(() => setNotice((cur) => (cur === text ? null : cur)), 2_400);
  }

  function insertMention(bot?: MobileBotSummary) {
    const replacement = bot ? `@${bot.name} ` : '@all ';
    setDraft((prev) => prev.replace(/(^|\s)@[^\s]*$/, `$1${replacement}`));
    if (bot) {
      setPickedMentions((prev) =>
        prev.some((p) => p.botId === bot.id && p.label === bot.name)
          ? prev
          : [...prev, { label: bot.name, botId: bot.id }],
      );
    }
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
    if (!writable || sending || !draft.trim()) return;
    let wire = draft.trim();
    const sorted = [...pickedMentions].sort((a, b) => b.label.length - a.label.length);
    for (const pick of sorted) {
      const token = formatMobileBotMentionToken({ id: pick.botId, name: pick.label });
      const escaped = pick.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      wire = wire.replace(new RegExp(`@${escaped}(?=$|[\\s,，.。!！?？:：;；)）\\]】])`, 'g'), token);
    }
    setSending(true);
    setDraft('');
    setPickedMentions([]);
    const replyId = replyTo?.id;
    setReplyTo(null);
    try {
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      }
      await sendGroupMessage(decodedId, activeSessionId, wire, replyId);
      setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 80);
    } catch (err) {
      flashNotice(formatRemoteErrorMessage(err, language));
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

  const handleListScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (initialScrollRef.current.isSettling()) {
      nearBottomRef.current = true;
      return;
    }
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    const distanceFromBottom = contentSize.height - (contentOffset.y + layoutMeasurement.height);
    nearBottomRef.current = distanceFromBottom < 120;
  }, []);

  const handleListScrollBeginDrag = useCallback(() => {
    initialScrollRef.current.onUserDrag();
  }, []);

  const handleListContentSizeChange = useCallback(() => {
    if (!initialScrollRef.current.onContentSizeChange(messages.length)) return;
    nearBottomRef.current = true;
    listRef.current?.scrollToEnd({ animated: false });
  }, [messages.length]);

  const anyModalOpen = showInspector || Boolean(actionMsg);
  const chatKeyboardHeight = useKeyboardHeight(!anyModalOpen);
  const modalTransitionRef = useRef(createModalTransitionController());
  const [retainedActionMsg, clearRetainedActionMsg] = useRetainedModalValue(actionMsg);
  useEffect(() => {
    const controller = modalTransitionRef.current;
    return () => {
      controller.cancel();
    };
  }, []);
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

  const handleLongPressMsg = useCallback((msg: MobileGroupMessage) => {
    setActionMsg(msg);
  }, []);

  const renderMessage = useCallback(
    ({ item: msg }: { item: MobileGroupMessage }) => (
      <GroupChatMessageRow
        msg={msg}
        language={language}
        allowDownloadAttach={allowDownloadAttach}
        onLongPress={handleLongPressMsg}
        onDownloadAttachment={downloadAttachment}
        onSubmitA2ui={submitA2uiAction}
      />
    ),
    [allowDownloadAttach, downloadAttachment, handleLongPressMsg, language, submitA2uiAction],
  );

  const listContentContainerStyle = useMemo(
    () => ({
      paddingTop: topChromeHeight + 12,
      paddingBottom: bottomComposerClearance,
      paddingHorizontal: 20,
    }),
    [bottomComposerClearance, topChromeHeight],
  );

  const listFooter = useMemo(
    () => (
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
        onLoadAttentionFullPayload={getAttentionFullPayload}
        onRespondSwitchOffer={respondSwitchOffer}
      />
    ),
    [
      activeSessionId,
      allowDownloadAttach,
      botsById,
      cancelGroupMemberRun,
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

  return (
    <View style={[styles.screen, { backgroundColor: theme.colors.background }]}>
      <View style={{ flex: 1 }}>
        <View style={{ flex: 1, marginBottom: chatKeyboardHeight }}>
          <LegendList
            ref={listRef}
            data={messages as MobileGroupMessage[]}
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
                progressViewOffset={topChromeHeight}
              />
            }
            style={{ flex: 1 }}
            contentContainerStyle={listContentContainerStyle}
            ListFooterComponent={listFooter}
          />
        </View>

        {/* Lightweight top edge scrim (no full-width SVG gradient over scrolling list) */}
        <View
          pointerEvents="none"
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            height: topChromeHeight + 10,
            backgroundColor: theme.colors.background,
            opacity: 0.92,
          }}
        />

        {/* Floating glass top chrome matching 1:1 BOT chat */}
        <View pointerEvents="box-none" style={[styles.floatingHeader, { top: insets.top + 8 }]}>
          <Pressable onPress={() => router.back()} hitSlop={8} style={styles.headerEdgeControl}>
            <LiquidGlassSurface
              cornerRadius={22}
              glassStyle="regular"
              tintColor={theme.scheme === 'dark' ? 'rgba(28, 27, 26, 0.72)' : 'rgba(255, 255, 255, 0.74)'}
              contentStyle={styles.circleGlassBtn}
            >
              <Reicon name="back" color={theme.colors.text} size={18} />
            </LiquidGlassSurface>
          </Pressable>

          <View pointerEvents="box-none" style={[styles.titlePillCenterLayer, { paddingHorizontal: 56 }]}>
            <Pressable onPress={() => setShowInspector(true)} style={styles.titlePillWrap}>
              <LiquidGlassSurface
                cornerRadius={999}
                glassStyle="regular"
                tintColor={theme.scheme === 'dark' ? 'rgba(28, 27, 26, 0.78)' : 'rgba(255, 255, 255, 0.82)'}
                contentStyle={styles.titlePillContent}
              >
                <View
                  style={[styles.titleDot, { backgroundColor: isOnline ? theme.colors.success : theme.colors.muted }]}
                />
                <Text
                  style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600', flexShrink: 1 }}
                  numberOfLines={1}
                >
                  {activeSession?.title && sessions.length > 1
                    ? `${groupChat?.name ?? 'Group'} · ${activeSession.title}`
                    : `${groupChat?.name ?? tMobile(language, 'mobile.bots.group')} (${memberBots.length})`}
                </Text>
                <Reicon name="chevronDown" color={theme.colors.muted} size={13} boxSize={15} />
              </LiquidGlassSurface>
            </Pressable>
          </View>

          <View style={styles.headerEdgeControl}>
            <Pressable
              onPress={() => setShowInspector(true)}
              hitSlop={8}
              accessibilityLabel={tMobile(language, 'mobile.bots.groupDetails')}
              testID="group.headerMoreButton"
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

        {/* Floating composer dock — toggle KeyboardStickyView `enabled` instead of swapping container types */}
        <KeyboardStickyView
          enabled={!anyModalOpen}
          offset={{ closed: 0, opened: Math.max(insets.bottom - 10, 0) }}
          style={[styles.composerDock, { bottom: Math.max(insets.bottom - 2, 12) }]}
        >
          {notice ? (
            <View
              style={[styles.noticePill, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
            >
              <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '500' }}>{notice}</Text>
            </View>
          ) : null}

          {mentionQuery !== null && writable ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={[
                styles.mentionBar,
                { borderColor: theme.colors.border, backgroundColor: theme.colors.surface },
              ]}
            >
              <Pressable
                onPress={() => insertMention(undefined)}
                style={[styles.mentionChip, { backgroundColor: theme.colors.quiet }]}
              >
                <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: '600' }}>@all</Text>
              </Pressable>
              {mentionSuggestions.map((bot) => (
                <Pressable
                  key={bot.id}
                  onPress={() => insertMention(bot)}
                  style={[styles.mentionChip, { backgroundColor: theme.colors.quiet }]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '500' }}>@{bot.name}</Text>
                </Pressable>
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
            <LiquidGlassSurface cornerRadius={28} glassStyle="regular" interactive contentStyle={styles.composerInner}>
              <TextInput
                ref={inputRef}
                style={[styles.input, { color: theme.colors.text, fontSize: theme.typography.base + 1 }]}
                value={draft}
                onChangeText={setDraft}
                multiline
                placeholder={
                  voiceListening
                    ? translateMobile(language, 'chatVoiceListening')
                    : tMobile(language, 'mobile.bots.messageGroupToMention')
                }
                placeholderTextColor={voiceListening ? theme.colors.accent : theme.colors.muted}
              />

              <Pressable
                onPress={() => void handleVoiceToggle()}
                style={[styles.iconBtn, { backgroundColor: voiceListening ? theme.colors.selected : 'transparent' }]}
              >
                <Reicon
                  name="mic"
                  color={voiceListening ? theme.colors.accent : theme.colors.textSecondary}
                  size={17}
                  boxSize={22}
                />
              </Pressable>

              {!draft.trim() && activeRoundId ? (
                <Pressable
                  onPress={() => void cancelGroupRound(activeRoundId)}
                  style={[styles.sendCircle, { backgroundColor: theme.colors.text }]}
                >
                  <Reicon name="stop" color={theme.colors.background} size={15} boxSize={20} />
                </Pressable>
              ) : (
                <Pressable
                  onPress={() => void handleSend()}
                  disabled={sending || !draft.trim()}
                  style={[
                    styles.sendCircle,
                    { backgroundColor: draft.trim() ? theme.colors.action : theme.colors.quiet },
                  ]}
                >
                  <Reicon
                    name="arrowUp"
                    color={draft.trim() ? theme.colors.onAction : theme.colors.muted}
                    size={16}
                    boxSize={20}
                  />
                </Pressable>
              )}
            </LiquidGlassSurface>
          )}
        </KeyboardStickyView>
      </View>

      {/* Group message action menu (Copy / Quote / Retry) */}
      <SafeModal
        visible={Boolean(actionMsg)}
        transparent
        animationType="fade"
        onRequestClose={() => setActionMsg(null)}
        onDismiss={() => {
          clearRetainedActionMsg();
          modalTransitionRef.current.notifyDismissed();
        }}
      >
        {() => {
          const menuMsg = retainedActionMsg;
          return (
            <Pressable style={styles.sheetBackdrop} onPress={() => setActionMsg(null)}>
              <Pressable
                onPress={() => {}}
                style={[styles.sheet, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
              >
                <Pressable
                  onPress={async () => {
                    if (menuMsg?.text) {
                      await Clipboard.setStringAsync(menuMsg.text).catch(() => {});
                      flashNotice(tMobile(language, 'mobile.bots.messageCopied'));
                    }
                    setActionMsg(null);
                  }}
                  style={styles.sheetRow}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                    {tMobile(language, 'mobile.bots.copyText')}
                  </Text>
                </Pressable>
                {writable && menuMsg ? (
                  <Pressable
                    onPress={() => {
                      setReplyTo(menuMsg);
                      setActionMsg(null);
                      modalTransitionRef.current.scheduleAfterDismiss(() => inputRef.current?.focus());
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
                {writable && menuMsg?.sender.kind === 'bot' && menuMsg.runId ? (
                  <Pressable
                    onPress={() => {
                      const rid = menuMsg.runId!;
                      setActionMsg(null);
                      void retryGroupMemberRun(rid).catch((err) =>
                        flashNotice(formatRemoteErrorMessage(err, language)),
                      );
                    }}
                    style={[
                      styles.sheetRow,
                      { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                    ]}
                  >
                    <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                      {tMobile(language, 'mobile.bots.retryThisBotReply')}
                    </Text>
                  </Pressable>
                ) : null}
              </Pressable>
            </Pressable>
          );
        }}
      </SafeModal>

      <GroupInspectorModal
        visible={showInspector}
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
        onClose={() => setShowInspector(false)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  floatingHeader: {
    position: 'absolute',
    left: 16,
    right: 16,
    minHeight: 40,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  headerEdgeControl: { zIndex: 2 },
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
  titlePillWrap: { maxWidth: '100%', alignItems: 'center' },
  titlePillContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 9,
    maxWidth: '100%',
  },
  titleDot: { width: 7, height: 7, borderRadius: 4 },
  systemRow: { alignItems: 'center', marginVertical: 8 },
  systemPill: {
    fontSize: 12,
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 999,
    overflow: 'hidden',
  },
  userRow: { alignItems: 'flex-end', marginBottom: 16 },
  userBubble: {
    maxWidth: '84%',
    paddingHorizontal: 16,
    paddingVertical: 11,
    borderRadius: 20,
    borderCurve: 'continuous',
    gap: 4,
  },
  botFlow: {
    marginBottom: 18,
    gap: 6,
  },
  botHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  liveCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 18,
    borderCurve: 'continuous',
    padding: 14,
    gap: 10,
  },
  liveHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  liveDot: { width: 7, height: 7, borderRadius: 4 },
  skipBtn: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
  },
  composerDock: {
    position: 'absolute',
    left: 16,
    right: 16,
    gap: 8,
  },
  noticePill: {
    alignSelf: 'center',
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  mentionBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
  mentionChip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
  },
  composerInner: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  input: {
    flex: 1,
    minHeight: 36,
    maxHeight: 110,
    paddingHorizontal: 6,
    paddingVertical: 7,
  },
  iconBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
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
  sheet: {
    borderRadius: 22,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  sheetRow: {
    paddingHorizontal: 18,
    paddingVertical: 15,
  },
});
