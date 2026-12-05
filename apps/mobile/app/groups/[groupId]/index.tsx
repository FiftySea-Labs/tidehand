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
import { useIsFocused } from '@react-navigation/native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { KeyboardStickyView } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';
import {
  buildAssistantFoldSummary,
  COLLAPSED_USER_LINES_MOBILE,
  isAssistantMessageCollapsible,
  LONG_USER_LINES_MOBILE,
  shouldAutoCollapseUserMessage,
  type MentionCandidate,
  type SlashCommandSpec,
} from '@tidehand/composer-kit';
import { resolveClientConnectionIndicator } from '@tidehand/remote-protocol';
import { useSplitDetailRoot, useTabletShell } from '../../../src/components/AdaptiveTabletShell';
import { AttentionCard, InteractiveUiBlockCard } from '../../../src/components/AttentionCard';
import { ChatNavigationSheet } from '../../../src/components/ChatNavigationSheet';
import { ConnectionDot } from '../../../src/components/ConnectionDot';
import { GroupInspectorModal } from '../../../src/components/GroupChatModals';
import { KeyboardAwareBottomSheet, useKeyboardHeight } from '../../../src/components/KeyboardAwareBottomSheet';
import { LiquidGlassSurface } from '../../../src/components/LiquidGlassSurface';
import { MobileChatNavPill } from '../../../src/components/MobileChatNavPill';
import { MobileComposerMentionStrip } from '../../../src/components/MobileComposerMentionStrip';
import { MobileMentionPalette } from '../../../src/components/MobileMentionPalette';
import { MobileMentionText } from '../../../src/components/MobileMentionText';
import { Reicon } from '../../../src/components/Reicon';
import { useAdaptiveLayout } from '../../../src/components/ResponsiveLayout';
import { RichMessageContent } from '../../../src/components/RichMessageContent';
import { RunActivityPanel } from '../../../src/components/RunActivityPanel';
import { useRetainedModalValue } from '../../../src/components/SafeModal';
import { useRemoteActions } from '../../../src/context/RemoteAppContext';
import { createModalTransitionController } from '../../../src/features/ui/modalTransition';
import type { MobileBotSummary } from '../../../src/features/bots/botChatStore';
import { makeGroupDraftKey } from '../../../src/features/composer/draftStore';
import { usePersistedDraft } from '../../../src/features/composer/usePersistedDraft';
import { useMobileComposerKit } from '../../../src/features/composer/useMobileComposerKit';
import { useKeyCommand } from '../../../src/features/keyboard/useKeyCommand';
import { renderMobileMentionText, type MobileGroupMessage } from '../../../src/features/groups/groupChatStore';
import { startSystemVoiceDictation, type VoiceDictationSession } from '../../../src/features/media/voiceInput';
import {
  canChatInGroup,
  canDownloadAttachmentsOnHost,
  formatRemoteErrorMessage,
  isOwnerAcl,
} from '../../../src/features/security/aclPermissions';
import { createInitialBottomScrollTracker } from '../../../src/features/bots/initialScrollBottom';
import { createSessionSwitchGuard, type SessionSwitchGuard } from '../../../src/features/bots/sessionSwitchGuard';
import { useMobileChatNavigation } from '../../../src/features/bots/useMobileChatNavigation';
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
              active
              hasFinalText={Boolean(entry.stream.text?.trim())}
              runId={entry.stream.runId}
            />
            {entry.stream.text ? <RichMessageContent text={entry.stream.text} language={props.language} /> : null}
            {(entry.stream.uiBlocks ?? []).map((block, idx) => (
              <InteractiveUiBlockCard
                key={`grp-live-ui-${entry.stream.runId}-${idx}`}
                block={block}
                language={props.language}
                runId={entry.stream.runId}
                groupChatId={props.groupChatId}
                groupSessionId={props.sessionId}
                disabled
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
  groupChatId: string;
  groupSessionId: string | undefined;
  language: MobileLanguage;
  allowDownloadAttach: boolean;
  onLongPress: (msg: MobileGroupMessage) => void;
  onDownloadAttachment: (
    attachmentId: string,
    owner?: { kind: 'bot' | 'flow'; id: string },
  ) => Promise<{ name: string; mimeType: string; bytes: Uint8Array; sha256: string; localUri?: string }>;
  onSubmitA2ui: GroupFooterActions['submitA2uiAction'];
  trackOutline?: boolean;
  onContentTopLayout?: (messageId: string, y: number) => void;
  onHeadingLayout?: (messageId: string, blockIndex: number, y: number) => void;
  onFoldChange?: (messageId: string, folded: boolean) => void;
}) {
  const { theme } = useMobileTheme();
  const adaptive = useAdaptiveLayout();
  const { msg, language, onContentTopLayout, onHeadingLayout, onFoldChange } = props;
  const [userExpanded, setUserExpanded] = useState(false);
  const [measuredUserLines, setMeasuredUserLines] = useState<number | undefined>(undefined);
  const [botFolded, setBotFolded] = useState(false);

  const handleToggleBotFolded = useCallback(
    (next: boolean) => {
      setBotFolded(next);
      onFoldChange?.(msg.id, next);
    },
    [msg.id, onFoldChange],
  );

  const handleContentRootLayout = useCallback(
    (y: number) => {
      onContentTopLayout?.(msg.id, y);
    },
    [msg.id, onContentTopLayout],
  );

  const handleHeadingLayout = useCallback(
    (blockIndex: number, y: number) => {
      onHeadingLayout?.(msg.id, blockIndex, y);
    },
    [msg.id, onHeadingLayout],
  );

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
    const plainUserText = renderMobileMentionText(msg.text);
    const foldInfo = shouldAutoCollapseUserMessage(plainUserText, { platform: 'mobile' });
    const actualLines =
      measuredUserLines !== undefined && measuredUserLines > LONG_USER_LINES_MOBILE
        ? Math.max(measuredUserLines, foldInfo.estimatedLines)
        : (measuredUserLines ?? foldInfo.estimatedLines);
    const canFoldUser =
      measuredUserLines !== undefined ? measuredUserLines > LONG_USER_LINES_MOBILE : foldInfo.shouldCollapse;
    const isUserCollapsed = canFoldUser && !userExpanded;
    return (
      <Pressable onLongPress={() => props.onLongPress(msg)} style={styles.userRow}>
        <View style={{ flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'flex-start', gap: 6 }}>
          {adaptive.isWide ? (
            <Pressable
              onPress={() => props.onLongPress(msg)}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'common.action.moreActions')}
              style={{
                width: 26,
                height: 24,
                marginTop: 8,
                borderRadius: 999,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: theme.colors.quiet,
              }}
            >
              <Reicon name="moreHorizontal" color={theme.colors.muted} size={14} boxSize={16} />
            </Pressable>
          ) : null}
          <View
            style={[
              styles.userBubble,
              { backgroundColor: theme.colors.selected, maxWidth: adaptive.userBubbleMaxWidth },
            ]}
          >
            {msg.replyPreview ? (
              <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                {msg.replyPreview}
              </Text>
            ) : null}
            <View style={{ position: 'relative' }}>
              {measuredUserLines === undefined && (foldInfo.shouldCollapse || plainUserText.length > 140) ? (
                <Text
                  pointerEvents="none"
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                  numberOfLines={LONG_USER_LINES_MOBILE + 1}
                  onTextLayout={(e) => {
                    const count = e.nativeEvent.lines?.length ?? 0;
                    if (count > 0) setMeasuredUserLines(count);
                  }}
                  style={{
                    position: 'absolute',
                    left: 0,
                    right: 0,
                    top: 0,
                    opacity: 0,
                    fontSize: theme.typography.base + 1,
                    lineHeight: 22,
                  }}
                >
                  {plainUserText}
                </Text>
              ) : null}
              <MobileMentionText
                text={msg.text}
                highlightAllBroadcast
                numberOfLines={isUserCollapsed ? COLLAPSED_USER_LINES_MOBILE : undefined}
                style={{ color: theme.colors.text, fontSize: theme.typography.base + 1, lineHeight: 22 }}
              />
            </View>
            {canFoldUser ? (
              <Pressable
                onPress={() => setUserExpanded((v) => !v)}
                hitSlop={6}
                style={{
                  alignSelf: 'flex-end',
                  marginTop: 6,
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: 4,
                  paddingHorizontal: 10,
                  paddingVertical: 4,
                  borderRadius: 999,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.raised,
                }}
              >
                <Text
                  style={{ color: theme.colors.textSecondary, fontSize: 11.5, fontWeight: '600' }}
                  numberOfLines={1}
                >
                  {userExpanded
                    ? tMobile(language, 'common.longMsg.collapse')
                    : tMobile(language, 'common.longMsg.expandAll', { lines: actualLines })}
                </Text>
                <Reicon
                  name={userExpanded ? 'chevronUp' : 'chevronDown'}
                  color={theme.colors.textSecondary}
                  size={12}
                  boxSize={14}
                />
              </Pressable>
            ) : null}
          </View>
        </View>
      </Pressable>
    );
  }

  const uiBlocks = (msg as MobileGroupMessage & { uiBlocks?: Array<Record<string, unknown>> }).uiBlocks ?? [];
  const canFoldBot = isAssistantMessageCollapsible(msg.text);
  const botSummary = canFoldBot && botFolded ? buildAssistantFoldSummary(msg.text) : undefined;

  return (
    <Pressable onLongPress={() => props.onLongPress(msg)} style={styles.botFlow}>
      {botSummary ? (
        <Pressable
          onPress={() => handleToggleBotFolded(false)}
          onLongPress={() => props.onLongPress(msg)}
          accessibilityRole="button"
          style={({ pressed }) => ({
            flexDirection: 'row',
            alignItems: 'center',
            gap: 10,
            minHeight: 52,
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderRadius: 14,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: theme.colors.border,
            backgroundColor: pressed ? theme.colors.selected : theme.colors.quiet,
          })}
        >
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600' }} numberOfLines={1}>
              {msg.sender.displayName} · {botSummary.headline}
            </Text>
            <Text style={{ color: theme.colors.muted, fontSize: 11.5 }} numberOfLines={1}>
              {botSummary.codeBlockCount > 0
                ? tMobile(language, 'common.longMsg.foldedMetaWithCode', {
                    chars: botSummary.charCount.toLocaleString(),
                    blocks: botSummary.codeBlockCount,
                  })
                : tMobile(language, 'common.longMsg.foldedMeta', {
                    chars: botSummary.charCount.toLocaleString(),
                  })}
            </Text>
          </View>
          <View
            style={{
              flexShrink: 0,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 3,
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 999,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.raised,
            }}
          >
            <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '600' }} numberOfLines={1}>
              {tMobile(language, 'common.longMsg.expandReply')}
            </Text>
            <Reicon name="chevronDown" color={theme.colors.text} size={12} boxSize={14} />
          </View>
        </Pressable>
      ) : (
        <>
          <View style={styles.botHeader}>
            <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '700' }}>
              {msg.sender.displayName}
            </Text>
            {msg.routingMeta?.reason === 'lead' ? (
              <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>{tMobile(language, 'mobile.bots.lead')}</Text>
            ) : msg.routingMeta?.reason === 'mention' ? (
              <Text style={{ color: theme.colors.accent, fontSize: 11.5 }}>@</Text>
            ) : null}
            <View style={{ marginLeft: 'auto', flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              {canFoldBot ? (
                <Pressable
                  onPress={() => handleToggleBotFolded(true)}
                  hitSlop={6}
                  style={{
                    paddingHorizontal: 9,
                    paddingVertical: 3,
                    borderRadius: 999,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface,
                  }}
                >
                  <Text style={{ color: theme.colors.muted, fontSize: 11, fontWeight: '600' }}>
                    {tMobile(language, 'common.longMsg.collapseReply')}
                  </Text>
                </Pressable>
              ) : null}
              {adaptive.isWide ? (
                <Pressable
                  onPress={() => props.onLongPress(msg)}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={tMobile(language, 'common.action.moreActions')}
                  style={{
                    width: 26,
                    height: 24,
                    borderRadius: 999,
                    alignItems: 'center',
                    justifyContent: 'center',
                    backgroundColor: theme.colors.quiet,
                  }}
                >
                  <Reicon name="moreHorizontal" color={theme.colors.muted} size={14} boxSize={16} />
                </Pressable>
              ) : null}
            </View>
          </View>
          <RichMessageContent
            text={msg.text}
            language={language}
            onRootLayout={props.trackOutline ? handleContentRootLayout : undefined}
            onHeadingLayout={props.trackOutline ? handleHeadingLayout : undefined}
          />
        </>
      )}
      {uiBlocks.map((block, idx) => (
        <InteractiveUiBlockCard
          key={`${msg.id}-ui-${idx}`}
          block={block}
          language={language}
          runId={msg.runId}
          messageId={msg.id}
          groupChatId={props.groupChatId}
          groupSessionId={props.groupSessionId}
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
  const [actionMsg, setActionMsg] = useState<MobileGroupMessage | null>(null);
  const [showInspector, setShowInspector] = useState(false);
  const [sending, setSending] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [voiceListening, setVoiceListening] = useState(false);
  const [composerFocused, setComposerFocused] = useState(false);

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
  const draftKey = useMemo(
    () => (decodedId ? makeGroupDraftKey(decodedId, activeSessionId) : ''),
    [decodedId, activeSessionId],
  );
  const [draft, setDraft] = usePersistedDraft(activeHostId, draftKey);
  const activeSession = useMemo(() => sessions.find((s) => s.id === activeSessionId), [activeSessionId, sessions]);
  const messages = useGroupMessages(activeSessionId);
  // Select only the primitive roundId so token deltas never re-render GroupChatScreen.
  const activeRoundId = useRunStreamStore((s) =>
    activeSessionId ? s.activeRunsByGroupSession[activeSessionId]?.find((entry) => entry.roundId)?.roundId : undefined,
  );

  const fallbackMentionItems = useMemo<MentionCandidate[]>(() => {
    const out: MentionCandidate[] = [{ kind: 'all', id: '__all__', label: 'all', subtitle: String(memberBots.length) }];
    for (const bot of memberBots) {
      out.push({
        kind: 'bot',
        id: bot.id,
        label: bot.name,
        subtitle: bot.summary || bot.role,
        groupMember: true,
        lead: groupChat?.leadBotId === bot.id,
      });
    }
    return out;
  }, [memberBots, groupChat?.leadBotId]);

  const composerKit = useMobileComposerKit({
    hostId: activeHostId ?? undefined,
    groupChatId: decodedId,
    isGroupChat: true,
    draft,
    setDraft,
    fallbackItems: fallbackMentionItems,
    fetchCatalog: getMentionCatalog,
  });

  // Automatically mark unread completed group sessions as read when viewed.
  useEffect(() => {
    if (!decodedId || !activeSessionId || !activeSession?.runtimeSummary?.unreadDone) return;
    void markGroupSessionRead(decodedId, activeSessionId);
  }, [decodedId, activeSessionId, activeSession?.runtimeSummary?.unreadDone, markGroupSessionRead]);

  function flashNotice(text: string) {
    setNotice(text);
    setTimeout(() => setNotice((cur) => (cur === text ? null : cur)), 2_400);
  }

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
    setSending(true);
    setDraft('');
    composerKit.clearComposerState();
    const replyId = replyTo?.id;
    setReplyTo(null);
    try {
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      }
      await sendGroupMessage(decodedId, activeSessionId, wire, replyId, contextRefs.length ? contextRefs : undefined);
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

  const anyModalOpen = showInspector || Boolean(actionMsg);
  const chatKeyboardHeight = useKeyboardHeight(!anyModalOpen);

  useEffect(() => {
    if (anyModalOpen && composerFocused) {
      setComposerFocused(false);
    }
  }, [anyModalOpen, composerFocused]);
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

  const handleLongPressMsg = useCallback((msg: MobileGroupMessage) => {
    setActionMsg(msg);
  }, []);

  const centeredColumnStyle = useMemo(
    () => ({
      width: '100%' as const,
      maxWidth: adaptive.isWide ? adaptive.readingMaxWidth : undefined,
      alignSelf: 'center' as const,
    }),
    [adaptive.isWide, adaptive.readingMaxWidth],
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
            allowDownloadAttach={allowDownloadAttach}
            onLongPress={handleLongPressMsg}
            onDownloadAttachment={downloadAttachment}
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
      handleLongPressMsg,
      language,
      submitA2uiAction,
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
          onLoadAttentionFullPayload={getAttentionFullPayload}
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
              tintColor={theme.scheme === 'dark' ? 'rgba(28, 27, 26, 0.72)' : 'rgba(255, 255, 255, 0.74)'}
              contentStyle={styles.circleGlassBtn}
            >
              <Reicon name={shell.geometry.showRail ? 'sidebar' : 'back'} color={theme.colors.text} size={18} />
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
                <ConnectionDot status={resolveClientConnectionIndicator(connectionState).status} size={8} />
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

        <MobileChatNavPill controller={chatNav} topOffset={topChromeHeight} language={language} />

        {/* Floating composer dock — toggle KeyboardStickyView `enabled` instead of swapping container types */}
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
            {notice ? (
              <View
                style={[styles.noticePill, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
              >
                <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '500' }}>{notice}</Text>
              </View>
            ) : null}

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
                  <Text style={{ color: theme.colors.accent, fontSize: 15, fontWeight: '700' }}>@</Text>
                </Pressable>

                <TextInput
                  ref={inputRef}
                  value={composerKit.trackedMentions.length === 0 ? draft : undefined}
                  style={[styles.input, { color: theme.colors.text, fontSize: theme.typography.base + 1 }]}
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
      </View>

      {/* Group message action menu (Copy / Quote / Retry) */}
      <KeyboardAwareBottomSheet
        visible={Boolean(actionMsg)}
        onClose={() => setActionMsg(null)}
        onDismiss={() => {
          clearRetainedActionMsg();
          modalTransitionRef.current.notifyDismissed();
        }}
        maxWidth={460}
        maxHeightRatio={0.65}
      >
        {(() => {
          const menuMsg = retainedActionMsg;
          return (
            <ScrollView style={{ flexShrink: 1 }} nestedScrollEnabled>
              <Pressable
                onPress={async () => {
                  if (menuMsg?.text) {
                    await Clipboard.setStringAsync(renderMobileMentionText(menuMsg.text)).catch(() => {});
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
                    void retryGroupMemberRun(rid).catch((err) => flashNotice(formatRemoteErrorMessage(err, language)));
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
            </ScrollView>
          );
        })()}
      </KeyboardAwareBottomSheet>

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
            const nextSess = sessions.find((s) => s.id !== sid && !s.archived);
            setSessionId(nextSess?.id);
          }
        }}
        onClose={() => setShowInspector(false)}
      />

      <ChatNavigationSheet controller={chatNav} language={language} />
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
  contextTray: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 4,
    paddingBottom: 2,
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
