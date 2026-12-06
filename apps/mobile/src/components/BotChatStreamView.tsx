import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import {
  buildAssistantFoldSummary,
  COLLAPSED_USER_LINES_MOBILE,
  isAssistantMessageCollapsible,
  LONG_USER_LINES_MOBILE,
  renderMentionDisplayText,
  shouldAutoCollapseUserMessage,
} from '@tidehand/composer-kit';
import * as Haptics from 'expo-haptics';
import { LegendList, type LegendListRef } from '@legendapp/list';
import type { A2uiSurfaceActionInput, MobileAttentionItem } from '../features/attention/attentionStore';
import type { MobileChatAttachment, MobileChatMessage, MobileFailedRunSummary } from '../features/bots/botChatStore';
import type { MobileControlActionRecord } from '../features/bots/controlAndInsightsStore';
import type { MobileStreamingMode } from '../features/bots/modelSelection';
import type { MobileChatNavController } from '../features/bots/useMobileChatNavigation';
import type { MobileArtifactRecord, MobileTurnChangeSetSummary } from '../features/files/diffAndFilesStore';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, translateMobile, type MobileLanguage } from '../i18n';
import { useSessionFailedRun, useSessionQueued, useSessionStream } from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';
import { useAdaptiveLayout } from './ResponsiveLayout';
import { AppliedActionList, type MobileExecutorInspectorTarget } from './AppliedActionList';
import { AttentionCard, InteractiveUiBlockCard } from './AttentionCard';
import { ChatAttachmentGallery } from './ChatAttachmentGallery';
import { ChatTurnErrorCard } from './ChatTurnErrorCard';
import { MobileMentionText } from './MobileMentionText';
import { Reicon } from './Reicon';
import { RichMessageContent } from './RichMessageContent';
import { RunActivityPanel } from './RunActivityPanel';
import { StreamingIndicator } from './StreamingIndicator';
import { TurnChangesCard } from './TurnChangesAndDiff';

const messageKeyExtractor = (item: MobileChatMessage) => item.id;

const messageItemType = (item: MobileChatMessage): string => {
  if (item.kind === 'delegation_result') return 'delegation-result';
  if (item.role === 'system') return 'system-marker';
  if (item.role === 'user') {
    return item.attachments?.length ? 'user-media' : 'user-text';
  }
  return item.uiBlocks?.length ? 'assistant-rich' : 'assistant-text';
};

const BotChatMessageRow = React.memo(function BotChatMessageRow(props: {
  msg: MobileChatMessage;
  botId: string;
  sessionId: string | undefined;
  language: MobileLanguage;
  ownerAccess: boolean;
  allowDownloadAttach: boolean;
  artifacts: readonly MobileArtifactRecord[] | undefined;
  changes: readonly MobileTurnChangeSetSummary[] | undefined;
  actions: readonly MobileControlActionRecord[] | undefined;
  downloadingArtifactId: string | undefined;
  downloadingArtifactPercent: number | undefined;
  isWide: boolean;
  userBubbleMaxWidth: number;
  onLongPress: (msg: MobileChatMessage) => void;
  onResolveImageUri: (att: MobileChatAttachment) => Promise<string | undefined>;
  onOpenAttachment: (att: MobileChatAttachment, resolvedUri?: string) => void;
  onDownloadAttachment: (
    attachmentId: string,
    owner?: { kind: 'bot' | 'flow'; id: string },
  ) => Promise<{ name: string; mimeType: string; bytes: Uint8Array; sha256: string; localUri?: string }>;
  onSubmitA2ui: (input: A2uiSurfaceActionInput) => Promise<void>;
  onProactiveFeedbackAction?: (input: {
    blockId: string;
    messageId?: string;
    action: 'act' | 'dismiss' | 'throttle' | 'pause';
    actionId?: string;
    prompt?: string;
  }) => Promise<void>;
  onPreviewArtifact: (runId: string, artifact: MobileArtifactRecord) => void;
  onOpenDiff: (changeSetId: string) => void;
  onUndoControlAction: (actionId: string) => Promise<void>;
  onOpenExecutorInspector?: (target: MobileExecutorInspectorTarget) => void;
  onNotice: (text: string) => void;
  trackOutline?: boolean;
  onContentTopLayout?: (messageId: string, y: number) => void;
  onHeadingLayout?: (messageId: string, blockIndex: number, y: number) => void;
  onFoldChange?: (messageId: string, folded: boolean) => void;
}) {
  const { theme } = useMobileTheme();
  const { msg, language, onContentTopLayout, onHeadingLayout, onFoldChange } = props;
  const [delegationExpanded, setDelegationExpanded] = useState(false);
  const [userExpanded, setUserExpanded] = useState(false);
  const [measuredUserLines, setMeasuredUserLines] = useState<number | undefined>(undefined);
  const [assistantFolded, setAssistantFolded] = useState(false);

  const handleToggleAssistantFolded = useCallback(
    (next: boolean) => {
      setAssistantFolded(next);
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

  if (msg.kind === 'delegation_result' && msg.delegation) {
    const d = msg.delegation;
    const isErr = Boolean(d.error && !d.resultExcerpt);
    const summaryText = d.resultExcerpt?.trim() || d.error?.trim() || d.requestSummary;
    const durLabel =
      typeof d.durationMs === 'number'
        ? d.durationMs < 1000
          ? `${d.durationMs}ms`
          : `${Math.round(d.durationMs / 1000)}s`
        : undefined;
    const statusText =
      d.status === 'succeeded'
        ? tMobile(language, 'mobile.bots.done')
        : d.status === 'cancelled'
          ? tMobile(language, 'domain.status.cancelled')
          : d.status === 'failed'
            ? tMobile(language, 'domain.status.failed')
            : d.status;
    return (
      <Pressable onLongPress={() => props.onLongPress(msg)} style={styles.messageRow}>
        <View
          style={{
            borderLeftWidth: 2,
            borderLeftColor: isErr ? theme.colors.danger : theme.colors.fieldBorder,
            paddingLeft: 12,
            paddingVertical: 3,
            gap: 5,
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 }}>
              <Reicon name="bots" color={theme.colors.muted} size={14} boxSize={16} />
              <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }} numberOfLines={1}>
                {d.targetBotName}
              </Text>
              <Text
                style={{
                  color: isErr ? theme.colors.dangerFg : theme.colors.muted,
                  fontSize: 11.5,
                  fontWeight: '500',
                }}
              >
                · {statusText}
                {durLabel ? ` · ${durLabel}` : ''}
              </Text>
            </View>
          </View>
          {summaryText ? (
            <>
              <Text
                style={{
                  color: isErr ? theme.colors.dangerFg : theme.colors.textSecondary,
                  fontSize: 13,
                  lineHeight: 19,
                }}
                numberOfLines={delegationExpanded ? undefined : 6}
              >
                {summaryText}
              </Text>
              {summaryText.length > 200 || summaryText.split('\n').length > 6 ? (
                <Pressable
                  onPress={() => setDelegationExpanded((v) => !v)}
                  hitSlop={6}
                  style={{ alignSelf: 'flex-start', paddingTop: 2 }}
                >
                  <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
                    {delegationExpanded
                      ? tMobile(language, 'common.longMsg.collapse')
                      : tMobile(language, 'common.longMsg.expandReply')}
                  </Text>
                </Pressable>
              ) : null}
            </>
          ) : null}
        </View>
      </Pressable>
    );
  }

  if (msg.role === 'system') {
    return (
      <View style={[styles.messageRow, { alignItems: 'center' }]}>
        <View
          style={{
            paddingHorizontal: 12,
            paddingVertical: 4,
            borderRadius: 999,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface,
          }}
        >
          <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
            {msg.kind === 'compaction' ? tMobile(language, 'mobile.bots.contextCompacted') : msg.text}
          </Text>
        </View>
      </View>
    );
  }

  if (msg.role === 'user') {
    const plainUserText = renderMentionDisplayText(msg.text);
    const foldInfo = shouldAutoCollapseUserMessage(plainUserText, { platform: 'mobile' });
    const actualLines =
      measuredUserLines !== undefined && measuredUserLines > LONG_USER_LINES_MOBILE
        ? Math.max(measuredUserLines, foldInfo.estimatedLines)
        : (measuredUserLines ?? foldInfo.estimatedLines);
    const canFoldUser =
      measuredUserLines !== undefined ? measuredUserLines > LONG_USER_LINES_MOBILE : foldInfo.shouldCollapse;
    const isUserCollapsed = canFoldUser && !userExpanded;
    return (
      <Pressable onLongPress={() => props.onLongPress(msg)} style={styles.messageRow}>
        <View style={{ flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'flex-start', gap: 6 }}>
          {props.isWide ? (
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
              { backgroundColor: theme.colors.selected, borderRadius: 20, maxWidth: props.userBubbleMaxWidth },
            ]}
          >
            {msg.attachments?.length ? (
              <ChatAttachmentGallery
                attachments={msg.attachments}
                canDownload={props.allowDownloadAttach}
                onResolveImageUri={props.onResolveImageUri}
                onOpenAttachment={props.onOpenAttachment}
              />
            ) : null}
            {msg.text.trim().length > 0 ? (
              <>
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
              </>
            ) : null}
          </View>
        </View>
      </Pressable>
    );
  }

  const msgArtifacts = props.artifacts;
  const msgChanges = props.changes;
  const msgActions = props.actions;
  const canFoldAssistant = isAssistantMessageCollapsible(msg.text);
  const assistantSummary = canFoldAssistant && assistantFolded ? buildAssistantFoldSummary(msg.text) : undefined;

  return (
    <Pressable onLongPress={() => props.onLongPress(msg)} style={[styles.messageRow, styles.assistantFlow]}>
      {assistantSummary ? (
        <Pressable
          onPress={() => handleToggleAssistantFolded(false)}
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
              {assistantSummary.headline}
            </Text>
            <Text style={{ color: theme.colors.muted, fontSize: 11.5 }} numberOfLines={1}>
              {assistantSummary.codeBlockCount > 0
                ? tMobile(language, 'common.longMsg.foldedMetaWithCode', {
                    chars: assistantSummary.charCount.toLocaleString(),
                    blocks: assistantSummary.codeBlockCount,
                  })
                : tMobile(language, 'common.longMsg.foldedMeta', {
                    chars: assistantSummary.charCount.toLocaleString(),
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
          {canFoldAssistant || props.isWide ? (
            <View
              style={{
                flexDirection: 'row',
                justifyContent: 'flex-end',
                alignItems: 'center',
                gap: 6,
                marginBottom: -4,
              }}
            >
              {canFoldAssistant ? (
                <Pressable
                  onPress={() => handleToggleAssistantFolded(true)}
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
              {props.isWide ? (
                <Pressable
                  onPress={() => props.onLongPress(msg)}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={tMobile(language, 'common.action.moreActions')}
                  style={{
                    width: 26,
                    height: 22,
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
          ) : null}
          <RichMessageContent
            text={msg.text}
            language={language}
            onRootLayout={props.trackOutline ? handleContentRootLayout : undefined}
            onHeadingLayout={props.trackOutline ? handleHeadingLayout : undefined}
          />
        </>
      )}
      {(msg.uiBlocks ?? []).map((block, idx) => (
        <InteractiveUiBlockCard
          key={`${msg.id}-ui-${idx}`}
          block={block}
          language={language}
          runId={msg.runId}
          messageId={msg.id}
          botId={props.botId}
          sessionId={props.sessionId}
          canDownloadAttachments={props.allowDownloadAttach}
          onDownloadAttachment={props.onDownloadAttachment}
          onSubmitA2ui={props.onSubmitA2ui}
          onProactiveFeedbackAction={props.onProactiveFeedbackAction}
        />
      ))}
      {msg.runId && msgArtifacts && msgArtifacts.length > 0 ? (
        <View style={styles.inlineChipRow}>
          {msgArtifacts.map((art) => (
            <Pressable
              key={art.id}
              onPress={() => props.onPreviewArtifact(msg.runId!, art)}
              style={[styles.miniChip, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
            >
              <Reicon name="fileText" color={theme.colors.accent} size={12} boxSize={14} />
              <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }} numberOfLines={1}>
                {art.name}
                {props.downloadingArtifactId === art.id ? ` (${props.downloadingArtifactPercent ?? 0}%)` : ''}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {msgChanges?.map((cs) => (
        <TurnChangesCard key={cs.id} summary={cs} language={language} onOpenDiff={props.onOpenDiff} />
      ))}
      {msg.runId && msgActions && msgActions.length > 0 ? (
        <AppliedActionList
          actions={msgActions}
          language={language}
          canUndo={props.ownerAccess}
          onUndo={props.onUndoControlAction}
          onOpenExecutorInspector={props.onOpenExecutorInspector}
          onNotice={props.onNotice}
        />
      ) : null}
    </Pressable>
  );
});

/**
 * Isolated streaming & queue tail component subscribing directly to Zustand so
 * live token deltas never re-render historical message rows or the composer.
 */
const BotLiveStreamFooter = React.memo(function BotLiveStreamFooter(props: {
  botId: string;
  sessionId: string | undefined;
  language: MobileLanguage;
  streamingMode?: MobileStreamingMode;
  allowDownloadAttach: boolean;
  inlineAttentions: readonly MobileAttentionItem[];
  onDownloadAttachment: (
    attachmentId: string,
    owner?: { kind: 'bot' | 'flow'; id: string },
  ) => Promise<{ name: string; mimeType: string; bytes: Uint8Array; sha256: string; localUri?: string }>;
  onSubmitA2ui: (input: A2uiSurfaceActionInput) => Promise<void>;
  onRespondAttention: (
    attentionId: string,
    decision: 'allow' | 'deny',
    options?: { answer?: string; confirmedHighRisk?: boolean; rememberForSession?: boolean },
  ) => Promise<void>;
  onLoadAttentionFullPayload?: (attentionId: string) => Promise<{
    attentionId: string;
    rawArguments: string;
    fullByteLength: number;
    truncated: boolean;
    capped?: boolean;
  } | null>;
  onRespondSwitchOffer: (params: { runId: string; accept: boolean; candidateIndex?: number }) => Promise<void>;
  onUpdateQueuedMessage: (sessionId: string, runId: string, text: string) => Promise<void>;
  onPromoteQueuedToSteer: (sessionId: string, runId: string) => Promise<void>;
  onReorderQueuedMessages: (sessionId: string, runIds: string[]) => Promise<void>;
  onCancelRun: (runId: string) => Promise<void>;
  retryingFailedRunId?: string | null;
  onRetryFailedRun?: (failedRun: MobileFailedRunSummary) => void;
  onEditLastMessage?: () => void;
  onInspectFailedRun?: (runId: string) => void;
  onDismissFailedRun?: (runId: string) => void;
  onNotice: (text: string) => void;
  navController?: MobileChatNavController;
}) {
  const { theme } = useMobileTheme();
  const sessionStream = useSessionStream(props.sessionId);
  const failedRun = useSessionFailedRun(props.sessionId);
  const queuedItems = useSessionQueued(props.sessionId);
  const lastNotifiedFailedRunRef = useRef<string | null>(null);
  const [editingQueuedRunId, setEditingQueuedRunId] = useState<string | null>(null);
  const [editingQueuedDraft, setEditingQueuedDraft] = useState('');
  const [attentionsCollapsed, setAttentionsCollapsed] = useState(false);
  const [activeAttentionIdx, setActiveAttentionIdx] = useState(0);
  const prevAttentionIdsRef = useRef<string>('');

  const attentionIdsKey = props.inlineAttentions.map((a) => a.id).join(',');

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

  const attentionCount = props.inlineAttentions.length;
  const clampedIdx = attentionCount > 0 ? Math.min(activeAttentionIdx, attentionCount - 1) : 0;
  const activeAttention = attentionCount > 0 ? props.inlineAttentions[clampedIdx] : undefined;

  useEffect(() => {
    if (failedRun && failedRun.source === 'live' && failedRun.runId !== lastNotifiedFailedRunRef.current) {
      lastNotifiedFailedRunRef.current = failedRun.runId;
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {});
    }
  }, [failedRun]);

  const isStreaming =
    sessionStream?.status === 'running' || sessionStream?.status === 'queued' || sessionStream?.status === 'preparing';

  const hasLiveBody = Boolean(
    sessionStream &&
      isStreaming &&
      (sessionStream.text ||
        sessionStream.reasoningText ||
        sessionStream.steps.length > 0 ||
        sessionStream.uiBlocks?.length),
  );

  const showStreamingWait = Boolean(isStreaming && !hasLiveBody);
  const showFailedCard = Boolean(failedRun && !isStreaming);

  if (
    !hasLiveBody &&
    !showStreamingWait &&
    !showFailedCard &&
    props.inlineAttentions.length === 0 &&
    queuedItems.length === 0
  ) {
    return null;
  }

  return (
    <View style={{ gap: 14, marginTop: 4 }}>
      {showStreamingWait ? (
        <View style={styles.streamingWaitRow} testID="chat.streamingWait">
          <StreamingIndicator
            label={
              props.streamingMode === 'step-committed'
                ? tMobile(props.language, 'mobile.bots.stepCommittedWaiting')
                : undefined
            }
          />
        </View>
      ) : null}
      {hasLiveBody && sessionStream ? (
        <View style={styles.assistantFlow}>
          <RunActivityPanel
            language={props.language}
            reasoningText={sessionStream.reasoningText}
            steps={sessionStream.steps}
            active={isStreaming}
            hasFinalText={Boolean(sessionStream.text?.trim())}
            runId={sessionStream.runId}
          />
          {sessionStream.text ? <RichMessageContent text={sessionStream.text} language={props.language} /> : null}
          {(sessionStream.uiBlocks ?? []).map((block, idx) => (
            <InteractiveUiBlockCard
              key={`live-ui-${idx}`}
              block={block}
              language={props.language}
              runId={sessionStream.runId}
              botId={props.botId}
              sessionId={props.sessionId}
              disabled={isStreaming}
              canDownloadAttachments={props.allowDownloadAttach}
              onDownloadAttachment={props.onDownloadAttachment}
              onSubmitA2ui={props.onSubmitA2ui}
            />
          ))}
        </View>
      ) : null}

      {showFailedCard && failedRun ? (
        <ChatTurnErrorCard
          failedRun={failedRun}
          language={props.language}
          retrying={props.retryingFailedRunId === failedRun.runId}
          onRetry={props.onRetryFailedRun ? () => props.onRetryFailedRun?.(failedRun) : undefined}
          onEditAndResend={props.onEditLastMessage}
          onInspectRun={props.onInspectFailedRun}
          onDismiss={props.onDismissFailedRun}
          onNotice={props.onNotice}
        />
      ) : null}

      {attentionCount > 0 ? (
        <View style={{ gap: 8 }}>
          <Pressable
            onPress={() => setAttentionsCollapsed((v) => !v)}
            style={[
              styles.queueBox,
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

      {queuedItems.length > 0 ? (
        <View style={[styles.queueBox, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}>
          <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
            {translateMobile(props.language, 'chatQueuedMessages')} ({queuedItems.length})
          </Text>
          {queuedItems.map((q, qIdx) => (
            <View key={q.runId} style={{ gap: 6 }}>
              {editingQueuedRunId === q.runId && props.sessionId ? (
                <View style={styles.queueRow}>
                  <TextInput
                    value={editingQueuedDraft}
                    onChangeText={setEditingQueuedDraft}
                    autoFocus
                    style={{
                      flex: 1,
                      color: theme.colors.text,
                      backgroundColor: theme.colors.surface,
                      borderColor: theme.colors.border,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderRadius: 10,
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      fontSize: 13,
                    }}
                  />
                  <Pressable
                    onPress={() => {
                      const nextText = editingQueuedDraft.trim();
                      setEditingQueuedRunId(null);
                      if (!nextText || !props.sessionId) return;
                      void props
                        .onUpdateQueuedMessage(props.sessionId, q.runId, nextText)
                        .then(() => props.onNotice(tMobile(props.language, 'mobile.bots.queuedMessageUpdated')))
                        .catch((err) => props.onNotice(formatRemoteErrorMessage(err, props.language)));
                    }}
                    hitSlop={6}
                  >
                    <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
                      {tMobile(props.language, 'common.action.save')}
                    </Text>
                  </Pressable>
                  <Pressable onPress={() => setEditingQueuedRunId(null)} hitSlop={6}>
                    <Reicon name="x" color={theme.colors.muted} size={14} boxSize={18} />
                  </Pressable>
                </View>
              ) : (
                <View style={styles.queueRow}>
                  <Text style={{ color: theme.colors.text, fontSize: 13, flex: 1 }} numberOfLines={1}>
                    {q.text}
                  </Text>
                  {props.sessionId ? (
                    <Pressable
                      onPress={() => {
                        setEditingQueuedRunId(q.runId);
                        setEditingQueuedDraft(q.text);
                      }}
                      hitSlop={6}
                    >
                      <Text style={{ color: theme.colors.textSecondary, fontSize: 11.5, fontWeight: '600' }}>
                        {tMobile(props.language, 'common.action.edit')}
                      </Text>
                    </Pressable>
                  ) : null}
                  {props.sessionId ? (
                    <Pressable
                      onPress={() =>
                        void props
                          .onPromoteQueuedToSteer(props.sessionId!, q.runId)
                          .then(() => props.onNotice(translateMobile(props.language, 'chatSteeredHint')))
                          .catch((err) => props.onNotice(formatRemoteErrorMessage(err, props.language)))
                      }
                      hitSlop={6}
                    >
                      <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: '600' }}>
                        {tMobile(props.language, 'mobile.bots.steer')}
                      </Text>
                    </Pressable>
                  ) : null}
                  {qIdx > 0 && props.sessionId ? (
                    <Pressable
                      onPress={() => {
                        const nextOrder = queuedItems.map((item) => item.runId);
                        const [moved] = nextOrder.splice(qIdx, 1);
                        nextOrder.splice(qIdx - 1, 0, moved!);
                        void props.onReorderQueuedMessages(props.sessionId!, nextOrder).catch(() => {});
                      }}
                      hitSlop={6}
                    >
                      <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>↑</Text>
                    </Pressable>
                  ) : null}
                  <Pressable onPress={() => void props.onCancelRun(q.runId)} hitSlop={8}>
                    <Reicon name="x" color={theme.colors.muted} size={14} boxSize={18} />
                  </Pressable>
                </View>
              )}
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
});

export interface BotChatMessageListProps {
  listRef: React.RefObject<LegendListRef | null>;
  botId: string;
  sessionId: string | undefined;
  messages: readonly MobileChatMessage[];
  initialScrollIndex?: number;
  hasMore: boolean;
  loadingOlder: boolean;
  starterPrompts: readonly string[] | undefined;
  language: MobileLanguage;
  streamingMode?: MobileStreamingMode;
  ownerAccess: boolean;
  allowDownloadAttach: boolean;
  topPadding: number;
  bottomPadding: number;
  artifactsByRun: Record<string, MobileArtifactRecord[]>;
  artifactDownloadProgress: { artifactId: string; percent: number } | null;
  changesByMessageId: Map<string, MobileTurnChangeSetSummary[]>;
  actionsByRunId: Map<string, MobileControlActionRecord[]>;
  inlineAttentions: readonly MobileAttentionItem[];
  onScroll: (ev: NativeSyntheticEvent<NativeScrollEvent>) => void;
  onScrollBeginDrag?: () => void;
  onContentSizeChange?: (width: number, height: number) => void;
  onLoadOlder: () => void;
  onPickStarterPrompt: (prompt: string) => void;
  onLongPressMessage: (msg: MobileChatMessage) => void;
  onResolveImageUri: (att: MobileChatAttachment) => Promise<string | undefined>;
  onOpenAttachment: (att: MobileChatAttachment, resolvedUri?: string) => void;
  onDownloadAttachment: (
    attachmentId: string,
    owner?: { kind: 'bot' | 'flow'; id: string },
  ) => Promise<{ name: string; mimeType: string; bytes: Uint8Array; sha256: string; localUri?: string }>;
  onSubmitA2ui: (input: A2uiSurfaceActionInput) => Promise<void>;
  onProactiveFeedbackAction?: (input: {
    blockId: string;
    messageId?: string;
    action: 'act' | 'dismiss' | 'throttle' | 'pause';
    actionId?: string;
    prompt?: string;
  }) => Promise<void>;
  onPreviewArtifact: (runId: string, artifact: MobileArtifactRecord) => void;
  onOpenDiff: (changeSetId: string) => void;
  onUndoControlAction: (actionId: string) => Promise<void>;
  onOpenExecutorInspector?: (target: MobileExecutorInspectorTarget) => void;
  onRespondAttention: (
    attentionId: string,
    decision: 'allow' | 'deny',
    options?: { answer?: string; confirmedHighRisk?: boolean; rememberForSession?: boolean },
  ) => Promise<void>;
  onLoadAttentionFullPayload?: (attentionId: string) => Promise<{
    attentionId: string;
    rawArguments: string;
    fullByteLength: number;
    truncated: boolean;
    capped?: boolean;
  } | null>;
  onRespondSwitchOffer: (params: { runId: string; accept: boolean; candidateIndex?: number }) => Promise<void>;
  onUpdateQueuedMessage: (sessionId: string, runId: string, text: string) => Promise<void>;
  onPromoteQueuedToSteer: (sessionId: string, runId: string) => Promise<void>;
  onReorderQueuedMessages: (sessionId: string, runIds: string[]) => Promise<void>;
  onCancelRun: (runId: string) => Promise<void>;
  retryingFailedRunId?: string | null;
  onRetryFailedRun?: (failedRun: MobileFailedRunSummary) => void;
  onEditLastMessage?: () => void;
  onInspectFailedRun?: (runId: string) => void;
  onDismissFailedRun?: (runId: string) => void;
  onNotice: (text: string) => void;
  navController?: MobileChatNavController;
}

/**
 * Memoized virtualized chat stream backed by `@legendapp/list` v2.
 * Decoupled from composer `draft` state and live token deltas so typing and
 * streaming never trigger historical message re-renders.
 */
export const BotChatMessageList = React.memo(function BotChatMessageList(props: BotChatMessageListProps) {
  const { theme } = useMobileTheme();
  const adaptive = useAdaptiveLayout();
  const { height: windowHeight } = useWindowDimensions();
  const drawDistance = Math.max(480, Math.round(windowHeight * 1.2));

  const contentContainerStyle = useMemo(
    () => ({
      paddingTop: props.topPadding,
      paddingBottom: props.bottomPadding,
      paddingHorizontal: adaptive.horizontalPadding,
    }),
    [adaptive.horizontalPadding, props.bottomPadding, props.topPadding],
  );

  const centeredColumnStyle = useMemo(
    () =>
      adaptive.isWide
        ? {
            width: '100%' as const,
            maxWidth: adaptive.readingMaxWidth,
            alignSelf: 'center' as const,
          }
        : undefined,
    [adaptive.isWide, adaptive.readingMaxWidth],
  );

  const navController = props.navController;

  useEffect(() => {
    if (!props.hasMore) {
      navController?.onListHeaderLayout(0);
    }
  }, [navController, props.hasMore]);

  const renderMessage = useCallback(
    ({ item: msg }: { item: MobileChatMessage }) => {
      const msgArtifacts = msg.runId ? props.artifactsByRun[msg.runId] : undefined;
      const downloadingForRow =
        props.artifactDownloadProgress && msgArtifacts?.some((a) => a.id === props.artifactDownloadProgress?.artifactId)
          ? props.artifactDownloadProgress
          : null;
      const trackOutline = Boolean(
        navController && msg.role === 'assistant' && navController.getOutlineForMessage(msg.id).length >= 2,
      );
      return (
        <View
          style={centeredColumnStyle}
          onLayout={navController ? (e) => navController.onRowLayout(msg.id, e.nativeEvent.layout.height) : undefined}
        >
          <BotChatMessageRow
            msg={msg}
            botId={props.botId}
            sessionId={props.sessionId}
            language={props.language}
            ownerAccess={props.ownerAccess}
            allowDownloadAttach={props.allowDownloadAttach}
            artifacts={msgArtifacts}
            changes={props.changesByMessageId.get(msg.id)}
            actions={msg.runId ? props.actionsByRunId.get(msg.runId) : undefined}
            downloadingArtifactId={downloadingForRow?.artifactId}
            downloadingArtifactPercent={downloadingForRow?.percent}
            isWide={adaptive.isWide}
            userBubbleMaxWidth={adaptive.userBubbleMaxWidth}
            onLongPress={props.onLongPressMessage}
            onResolveImageUri={props.onResolveImageUri}
            onOpenAttachment={props.onOpenAttachment}
            onDownloadAttachment={props.onDownloadAttachment}
            onSubmitA2ui={props.onSubmitA2ui}
            onProactiveFeedbackAction={props.onProactiveFeedbackAction}
            onPreviewArtifact={props.onPreviewArtifact}
            onOpenDiff={props.onOpenDiff}
            onUndoControlAction={props.onUndoControlAction}
            onOpenExecutorInspector={props.onOpenExecutorInspector}
            onNotice={props.onNotice}
            trackOutline={trackOutline}
            onContentTopLayout={navController?.onContentTopLayout}
            onHeadingLayout={navController?.onHeadingLayout}
            onFoldChange={navController?.onMessageFoldChange}
          />
        </View>
      );
    },
    [
      adaptive.isWide,
      adaptive.userBubbleMaxWidth,
      centeredColumnStyle,
      navController,
      props.actionsByRunId,
      props.allowDownloadAttach,
      props.artifactDownloadProgress,
      props.artifactsByRun,
      props.botId,
      props.changesByMessageId,
      props.language,
      props.onDownloadAttachment,
      props.onLongPressMessage,
      props.onNotice,
      props.onOpenAttachment,
      props.onOpenDiff,
      props.onPreviewArtifact,
      props.onProactiveFeedbackAction,
      props.onResolveImageUri,
      props.onSubmitA2ui,
      props.onUndoControlAction,
      props.onOpenExecutorInspector,
      props.ownerAccess,
      props.sessionId,
    ],
  );

  const listHeader = useMemo(() => {
    if (!props.hasMore) return null;
    return (
      <View
        style={centeredColumnStyle}
        onLayout={navController ? (e) => navController.onListHeaderLayout(e.nativeEvent.layout.height) : undefined}
      >
        <Pressable
          onPress={props.onLoadOlder}
          disabled={props.loadingOlder}
          style={[styles.loadMoreBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
        >
          <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '600' }}>
            {props.loadingOlder ? '…' : translateMobile(props.language, 'chatLoadEarlier')}
          </Text>
        </Pressable>
      </View>
    );
  }, [
    centeredColumnStyle,
    navController,
    props.hasMore,
    props.language,
    props.loadingOlder,
    props.onLoadOlder,
    theme.colors.border,
    theme.colors.quiet,
    theme.colors.textSecondary,
  ]);

  const listEmpty = useMemo(() => {
    if (!props.starterPrompts?.length) return null;
    return (
      <View style={[styles.starterWrap, centeredColumnStyle]}>
        {props.starterPrompts.map((prompt) => (
          <Pressable
            key={prompt}
            onPress={() => props.onPickStarterPrompt(prompt)}
            style={[styles.starterChip, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
          >
            <Text style={{ color: theme.colors.text, fontSize: 13.5, lineHeight: 20 }}>{prompt}</Text>
          </Pressable>
        ))}
      </View>
    );
  }, [
    centeredColumnStyle,
    props.onPickStarterPrompt,
    props.starterPrompts,
    theme.colors.border,
    theme.colors.surface,
    theme.colors.text,
  ]);

  const listFooter = useMemo(
    () => (
      <View style={centeredColumnStyle}>
        <BotLiveStreamFooter
          botId={props.botId}
          sessionId={props.sessionId}
          language={props.language}
          streamingMode={props.streamingMode}
          allowDownloadAttach={props.allowDownloadAttach}
          inlineAttentions={props.inlineAttentions}
          onDownloadAttachment={props.onDownloadAttachment}
          onSubmitA2ui={props.onSubmitA2ui}
          onRespondAttention={props.onRespondAttention}
          onLoadAttentionFullPayload={props.onLoadAttentionFullPayload}
          onRespondSwitchOffer={props.onRespondSwitchOffer}
          onUpdateQueuedMessage={props.onUpdateQueuedMessage}
          onPromoteQueuedToSteer={props.onPromoteQueuedToSteer}
          onReorderQueuedMessages={props.onReorderQueuedMessages}
          onCancelRun={props.onCancelRun}
          retryingFailedRunId={props.retryingFailedRunId}
          onRetryFailedRun={props.onRetryFailedRun}
          onEditLastMessage={props.onEditLastMessage}
          onInspectFailedRun={props.onInspectFailedRun}
          onDismissFailedRun={props.onDismissFailedRun}
          onNotice={props.onNotice}
        />
      </View>
    ),
    [
      centeredColumnStyle,
      props.allowDownloadAttach,
      props.botId,
      props.inlineAttentions,
      props.language,
      props.onCancelRun,
      props.onDismissFailedRun,
      props.onDownloadAttachment,
      props.onEditLastMessage,
      props.onInspectFailedRun,
      props.onLoadAttentionFullPayload,
      props.onNotice,
      props.onPromoteQueuedToSteer,
      props.onReorderQueuedMessages,
      props.onRespondAttention,
      props.onRespondSwitchOffer,
      props.onRetryFailedRun,
      props.onSubmitA2ui,
      props.onUpdateQueuedMessage,
      props.retryingFailedRunId,
      props.sessionId,
      props.streamingMode,
    ],
  );

  return (
    <LegendList
      ref={props.listRef}
      data={props.messages as MobileChatMessage[]}
      keyExtractor={messageKeyExtractor}
      getItemType={messageItemType}
      renderItem={renderMessage}
      recycleItems={false}
      estimatedItemSize={96}
      initialScrollIndex={props.initialScrollIndex}
      drawDistance={drawDistance}
      maintainScrollAtEnd
      maintainScrollAtEndThreshold={0.2}
      maintainVisibleContentPosition
      scrollEventThrottle={32}
      keyboardDismissMode="interactive"
      keyboardShouldPersistTaps="handled"
      onScroll={props.onScroll}
      onScrollBeginDrag={props.onScrollBeginDrag}
      onContentSizeChange={props.onContentSizeChange}
      style={styles.stream}
      contentContainerStyle={contentContainerStyle}
      ListHeaderComponent={listHeader}
      ListEmptyComponent={listEmpty}
      ListFooterComponent={listFooter}
    />
  );
});

const styles = StyleSheet.create({
  stream: { flex: 1 },
  streamingWaitRow: { paddingVertical: 8 },
  messageRow: { marginBottom: 18 },
  userBubble: {
    alignSelf: 'flex-end',
    maxWidth: '84%',
    paddingHorizontal: 16,
    paddingVertical: 11,
    gap: 8,
  },
  assistantFlow: {
    gap: 10,
  },
  inlineChipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  miniChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 220,
  },
  loadMoreBtn: {
    alignSelf: 'center',
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: 18,
  },
  starterWrap: {
    gap: 10,
    paddingTop: 24,
  },
  starterChip: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    paddingHorizontal: 16,
    paddingVertical: 13,
  },
  queueBox: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 8,
  },
  queueRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
});
