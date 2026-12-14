import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import {
  normalizeMessageTriggerMeta,
  resolveAssistantTurnBoundary,
  type MessageTriggerMeta,
} from '@tidehand/remote-protocol';
import * as Haptics from 'expo-haptics';
import { LegendList } from '@legendapp/list';
import type { A2uiSurfaceActionInput, MobileAttentionItem } from '../features/attention/attentionStore';
import { resolveBotAttentionUpgradeTargetId } from '../features/attention/trustUpgradeEligibility';
import type { MobileChatMessage, MobileFailedRunSummary } from '../features/bots/botChatStore';
import { resolveMobileFailedTurnEditableUserMessage } from '../features/bots/failedTurnRecovery';
import type { MobileStreamingMode } from '../features/bots/modelSelection';
import type { MobileChatNavController } from '../features/bots/useMobileChatNavigation';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, translateMobile, type MobileLanguage } from '../i18n';
import {
  useFlowStore,
  useRosterStore,
  useSessionFailedRun,
  useSessionQueued,
  useSessionStream,
} from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';
import { useAdaptiveLayout } from './ResponsiveLayout';
import { AttentionCard, InteractiveUiBlockCard } from './AttentionCard';
import { ChatTurnErrorCard } from './ChatTurnErrorCard';
import { Reicon } from './Reicon';
import { RichMessageContent } from './RichMessageContent';
import { RunActivityPanel } from './RunActivityPanel';
import { StreamingIndicator } from './StreamingIndicator';
import { BotChatMessageRow } from './bot-chat/BotChatMessageRow';
import { BotChatTriggerBoundary } from './bot-chat/BotChatTriggerBoundary';

const messageKeyExtractor = (item: MobileChatMessage) => item.id;

const messageItemType = (item: MobileChatMessage): string => {
  if (item.kind === 'delegation_result') return 'delegation-result';
  if (item.kind === 'compaction' || item.role === 'system') return 'system-marker';
  if (item.role === 'user') {
    return item.attachments?.length ? 'user-media' : 'user-text';
  }
  if (item.trigger) return item.uiBlocks?.length ? 'assistant-triggered-rich' : 'assistant-triggered';
  return item.uiBlocks?.length ? 'assistant-rich' : 'assistant-text';
};

/**
 * Isolated streaming & queue tail component subscribing directly to Zustand so
 * live token deltas never re-render historical message rows or the composer.
 */
const BotLiveStreamFooter = React.memo(function BotLiveStreamFooter(props: {
  botId: string;
  sessionId: string | undefined;
  messages: readonly MobileChatMessage[];
  lastMessage?: MobileChatMessage;
  editableScheduleIds?: ReadonlySet<string>;
  language: MobileLanguage;
  streamingMode?: MobileStreamingMode;
  allowDownloadAttach: boolean;
  inlineAttentions: readonly MobileAttentionItem[];
  inlineAttentionOmitThroughRunIds?: ReadonlySet<string> | readonly string[];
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
  onUpgradeTrusted?: (attentionId: string, targetBotId?: string) => Promise<void>;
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
  onResumePausedQueue?: (sessionId: string, runId: string) => Promise<void>;
  onReorderQueuedMessages: (sessionId: string, runIds: string[]) => Promise<void>;
  onCancelRun: (runId: string) => Promise<void>;
  retryingFailedRunId?: string | null;
  hasSessionModelOverride?: boolean;
  onResetModelAndRetryFailedRun?: (failedRun: MobileFailedRunSummary) => void;
  onRetryFailedRun?: (failedRun: MobileFailedRunSummary) => void;
  onEditFailedUserMessage?: (msg: MobileChatMessage) => void;
  onOpenSchedule?: (scheduleId: string) => void;
  onInspectFailedRun?: (runId: string) => void;
  onDismissFailedRun?: (runId: string) => void;
  onOpenTriggerDetail?: (info: { trigger: MessageTriggerMeta; runId?: string }) => void;
  onNotice: (text: string) => void;
  navController?: MobileChatNavController;
}) {
  const { theme } = useMobileTheme();
  const rosterBots = useRosterStore((s) => s.bots);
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

  const isWaiting = sessionStream?.status === 'waiting_approval' || sessionStream?.status === 'waiting_input';
  const isStreaming =
    sessionStream?.status === 'running' ||
    sessionStream?.status === 'queued' ||
    sessionStream?.status === 'preparing' ||
    isWaiting;

  const hasLiveBody = Boolean(
    sessionStream &&
      isStreaming &&
      (sessionStream.text ||
        sessionStream.reasoningText ||
        sessionStream.steps.length > 0 ||
        (sessionStream.stepNotes?.length ?? 0) > 0 ||
        sessionStream.uiBlocks?.length),
  );

  const showStreamingWait = Boolean(isStreaming && !isWaiting && attentionCount === 0 && !hasLiveBody);
  const showFailedCard = Boolean(failedRun && !isStreaming);
  const editableFailedUserMessage = useMemo(
    () => (showFailedCard && failedRun ? resolveMobileFailedTurnEditableUserMessage(failedRun, props.messages) : null),
    [failedRun, props.messages, showFailedCard],
  );
  const canOpenFailedSchedule = Boolean(
    showFailedCard &&
      failedRun?.scheduleId &&
      props.onOpenSchedule &&
      props.editableScheduleIds?.has(failedRun.scheduleId),
  );
  const failedTrigger = showFailedCard && failedRun ? normalizeMessageTriggerMeta(failedRun.trigger) : undefined;
  const failedBoundary =
    showFailedCard && failedRun && failedTrigger
      ? resolveAssistantTurnBoundary({
          prevMessage: props.lastMessage,
          trigger: failedTrigger,
          hasPrecedingMessage: Boolean(props.lastMessage),
        })
      : null;
  const canOpenFailedTrigger = Boolean(props.onOpenTriggerDetail && failedTrigger && failedRun?.runId);
  const liveTrigger = sessionStream ? normalizeMessageTriggerMeta(sessionStream.trigger) : undefined;
  const isDuplicateSettledTail = Boolean(
    sessionStream && props.lastMessage?.role === 'assistant' && props.lastMessage.runId === sessionStream.runId,
  );
  const showLiveTriggerHeaderOnly = Boolean(
    isStreaming && !showStreamingWait && !hasLiveBody && sessionStream && liveTrigger && !isDuplicateSettledTail,
  );
  const liveBoundary =
    (showStreamingWait || hasLiveBody || showLiveTriggerHeaderOnly) && sessionStream && !isDuplicateSettledTail
      ? resolveAssistantTurnBoundary({
          prevMessage: props.lastMessage,
          trigger: liveTrigger,
          hasPrecedingMessage: Boolean(props.lastMessage),
        })
      : null;
  const canOpenLiveTrigger = Boolean(props.onOpenTriggerDetail && liveTrigger && sessionStream?.runId);

  if (
    !hasLiveBody &&
    !showStreamingWait &&
    !showLiveTriggerHeaderOnly &&
    !showFailedCard &&
    props.inlineAttentions.length === 0 &&
    queuedItems.length === 0
  ) {
    return null;
  }

  return (
    <View style={{ gap: 14, marginTop: 4 }}>
      {showStreamingWait || hasLiveBody || showLiveTriggerHeaderOnly ? (
        <View style={styles.assistantFlow}>
          {liveBoundary?.showBoundary ? (
            <BotChatTriggerBoundary
              boundary={liveBoundary}
              language={props.language}
              timestampMs={sessionStream?.startedAt}
              active={isStreaming}
              onPressTrigger={
                canOpenLiveTrigger && sessionStream
                  ? (trigger) => props.onOpenTriggerDetail?.({ trigger, runId: sessionStream.runId })
                  : undefined
              }
            />
          ) : null}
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
            <>
              <RunActivityPanel
                language={props.language}
                reasoningText={sessionStream.reasoningText}
                steps={sessionStream.steps}
                stepNotes={sessionStream.stepNotes}
                active={isStreaming}
                hasFinalText={Boolean(sessionStream.text?.trim())}
                runId={sessionStream.runId}
              />
              {sessionStream.text ? (
                <RichMessageContent text={sessionStream.text} language={props.language} selectable={false} />
              ) : null}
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
            </>
          ) : null}
        </View>
      ) : null}

      {showFailedCard && failedRun ? (
        <View style={{ gap: 10 }}>
          {failedBoundary?.showBoundary ? (
            <BotChatTriggerBoundary
              boundary={failedBoundary}
              language={props.language}
              timestampMs={failedRun.startedAt ?? failedRun.endedAt}
              onPressTrigger={
                canOpenFailedTrigger
                  ? (trigger) => props.onOpenTriggerDetail?.({ trigger, runId: failedRun.runId })
                  : undefined
              }
            />
          ) : null}
          <ChatTurnErrorCard
            failedRun={failedRun}
            language={props.language}
            retrying={props.retryingFailedRunId === failedRun.runId}
            hasSessionModelOverride={props.hasSessionModelOverride}
            onResetModelAndRetry={
              props.onResetModelAndRetryFailedRun ? () => props.onResetModelAndRetryFailedRun?.(failedRun) : undefined
            }
            onRetry={props.onRetryFailedRun ? () => props.onRetryFailedRun?.(failedRun) : undefined}
            onEditAndResend={
              props.onEditFailedUserMessage && editableFailedUserMessage
                ? () => props.onEditFailedUserMessage?.(editableFailedUserMessage)
                : undefined
            }
            onOpenSchedule={canOpenFailedSchedule ? props.onOpenSchedule : undefined}
            onInspectRun={props.onInspectFailedRun}
            onDismiss={props.onDismissFailedRun}
            onNotice={props.onNotice}
          />
        </View>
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

          {!attentionsCollapsed && activeAttention
            ? (() => {
                const upgradeTargetBotId = resolveBotAttentionUpgradeTargetId(activeAttention.details, props.botId);
                const targetBot = upgradeTargetBotId
                  ? rosterBots.find((candidate) => candidate.id === upgradeTargetBotId)
                  : undefined;
                const canUpgradeTargetBot = Boolean(
                  props.onUpgradeTrusted &&
                    upgradeTargetBotId &&
                    (!targetBot ||
                      (!targetBot.archived &&
                        typeof targetBot.version === 'number' &&
                        targetBot.permissionPolicy !== 'trusted')) &&
                    (upgradeTargetBotId === props.botId || Boolean(targetBot)),
                );
                return (
                  <AttentionCard
                    key={activeAttention.id}
                    item={activeAttention}
                    language={props.language}
                    compact
                    omitThroughRunIds={props.inlineAttentionOmitThroughRunIds}
                    onRespond={props.onRespondAttention}
                    onUpgradeTrusted={
                      canUpgradeTargetBot
                        ? () => props.onUpgradeTrusted!(activeAttention.id, upgradeTargetBotId)
                        : undefined
                    }
                    onLoadFullPayload={props.onLoadAttentionFullPayload}
                    onRespondSwitchOffer={props.onRespondSwitchOffer}
                  />
                );
              })()
            : null}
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
                  {props.sessionId && q.restorePaused && props.onResumePausedQueue ? (
                    <Pressable
                      onPress={() =>
                        void props.onResumePausedQueue!(props.sessionId!, q.runId).catch((err) =>
                          props.onNotice(formatRemoteErrorMessage(err, props.language)),
                        )
                      }
                      hitSlop={6}
                    >
                      <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: '600' }}>
                        {tMobile(props.language, 'common.action.resume')}
                      </Text>
                    </Pressable>
                  ) : props.sessionId ? (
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

import type { BotChatMessageListProps } from '../features/bots/botChatStreamTypes';
export type { BotChatMessageListProps };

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
  const schedules = useFlowStore((s) => s.schedules);
  const editableScheduleIds = useMemo(
    () => (props.allowEditSchedule ? new Set(schedules.map((s) => s.id)) : undefined),
    [props.allowEditSchedule, schedules],
  );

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
    ({ item: msg, index }: { item: MobileChatMessage; index: number }) => {
      const prevMsg = index > 0 ? props.messages[index - 1] : undefined;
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
            prevMsg={prevMsg}
            botId={props.botId}
            botName={props.botName}
            sessionId={props.sessionId}
            language={props.language}
            ownerAccess={props.ownerAccess}
            canChat={props.canChat}
            canCreateSession={props.canCreateSession}
            allowManageV1={props.allowManageV1}
            isStreaming={props.isStreaming}
            allowDownloadAttach={props.allowDownloadAttach}
            editableScheduleIds={editableScheduleIds}
            artifacts={msgArtifacts}
            changes={props.changesByMessageId.get(msg.id)}
            actions={msg.runId ? props.actionsByRunId.get(msg.runId) : undefined}
            downloadingArtifactId={downloadingForRow?.artifactId}
            downloadingArtifactPercent={downloadingForRow?.percent}
            userBubbleMaxWidth={adaptive.userBubbleMaxWidth}
            onQuoteMessage={props.onQuoteMessage}
            onEditMessage={props.onEditMessage}
            onRegenerateMessage={props.onRegenerateMessage}
            onOpenMessageMore={props.onOpenMessageMore}
            onShareMessage={props.onShareMessage}
            shareSelection={props.shareSelection}
            onResolveImageUri={props.onResolveImageUri}
            onResolveLocalImage={props.onResolveLocalImage}
            onOpenAttachment={props.onOpenAttachment}
            onDownloadAttachment={props.onDownloadAttachment}
            onSubmitA2ui={props.onSubmitA2ui}
            onProactiveFeedbackAction={props.onProactiveFeedbackAction}
            onPreviewArtifact={props.onPreviewArtifact}
            onOpenDiff={props.onOpenDiff}
            onUndoControlAction={props.onUndoControlAction}
            onOpenExecutorInspector={props.onOpenExecutorInspector}
            onRetryOutboxMessage={props.onRetryOutboxMessage}
            onCancelOutboxMessage={props.onCancelOutboxMessage}
            onOpenTriggerDetail={props.onOpenTriggerDetail}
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
      adaptive.userBubbleMaxWidth,
      centeredColumnStyle,
      editableScheduleIds,
      navController,
      props.actionsByRunId,
      props.allowDownloadAttach,
      props.allowManageV1,
      props.artifactDownloadProgress,
      props.artifactsByRun,
      props.botId,
      props.botName,
      props.canChat,
      props.canCreateSession,
      props.changesByMessageId,
      props.isStreaming,
      props.language,
      props.messages,
      props.onDownloadAttachment,
      props.onEditMessage,
      props.onNotice,
      props.onOpenAttachment,
      props.onOpenDiff,
      props.onOpenMessageMore,
      props.onShareMessage,
      props.onOpenTriggerDetail,
      props.onPreviewArtifact,
      props.onProactiveFeedbackAction,
      props.onQuoteMessage,
      props.onRegenerateMessage,
      props.onResolveImageUri,
      props.onResolveLocalImage,
      props.onSubmitA2ui,
      props.onUndoControlAction,
      props.onOpenExecutorInspector,
      props.onRetryOutboxMessage,
      props.onCancelOutboxMessage,
      props.ownerAccess,
      props.sessionId,
      props.shareSelection,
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

  const lastMessage = props.messages.length > 0 ? props.messages[props.messages.length - 1] : undefined;

  const listFooter = useMemo(
    () => (
      <View style={centeredColumnStyle}>
        <BotLiveStreamFooter
          botId={props.botId}
          sessionId={props.sessionId}
          messages={props.messages}
          lastMessage={lastMessage}
          editableScheduleIds={editableScheduleIds}
          language={props.language}
          streamingMode={props.streamingMode}
          allowDownloadAttach={props.allowDownloadAttach}
          inlineAttentions={props.inlineAttentions}
          inlineAttentionOmitThroughRunIds={props.inlineAttentionOmitThroughRunIds}
          onDownloadAttachment={props.onDownloadAttachment}
          onSubmitA2ui={props.onSubmitA2ui}
          onRespondAttention={props.onRespondAttention}
          onUpgradeTrusted={props.onUpgradeTrusted}
          onLoadAttentionFullPayload={props.onLoadAttentionFullPayload}
          onRespondSwitchOffer={props.onRespondSwitchOffer}
          onUpdateQueuedMessage={props.onUpdateQueuedMessage}
          onPromoteQueuedToSteer={props.onPromoteQueuedToSteer}
          onResumePausedQueue={props.onResumePausedQueue}
          onReorderQueuedMessages={props.onReorderQueuedMessages}
          onCancelRun={props.onCancelRun}
          retryingFailedRunId={props.retryingFailedRunId}
          hasSessionModelOverride={props.hasSessionModelOverride}
          onResetModelAndRetryFailedRun={props.onResetModelAndRetryFailedRun}
          onRetryFailedRun={props.onRetryFailedRun}
          onEditFailedUserMessage={props.onEditFailedUserMessage}
          onOpenSchedule={props.onOpenSchedule}
          onInspectFailedRun={props.onInspectFailedRun}
          onDismissFailedRun={props.onDismissFailedRun}
          onOpenTriggerDetail={props.onOpenTriggerDetail}
          onNotice={props.onNotice}
        />
      </View>
    ),
    [
      centeredColumnStyle,
      editableScheduleIds,
      lastMessage,
      props.allowDownloadAttach,
      props.botId,
      props.inlineAttentions,
      props.inlineAttentionOmitThroughRunIds,
      props.language,
      props.messages,
      props.onCancelRun,
      props.onDismissFailedRun,
      props.onDownloadAttachment,
      props.onEditFailedUserMessage,
      props.onInspectFailedRun,
      props.onLoadAttentionFullPayload,
      props.onNotice,
      props.onOpenSchedule,
      props.onOpenTriggerDetail,
      props.onPromoteQueuedToSteer,
      props.onResumePausedQueue,
      props.onReorderQueuedMessages,
      props.onRespondAttention,
      props.onRespondSwitchOffer,
      props.hasSessionModelOverride,
      props.onResetModelAndRetryFailedRun,
      props.onRetryFailedRun,
      props.onSubmitA2ui,
      props.onUpdateQueuedMessage,
      props.onUpgradeTrusted,
      props.retryingFailedRunId,
      props.sessionId,
      props.streamingMode,
    ],
  );

  return (
    <LegendList
      ref={props.listRef}
      data={props.messages as MobileChatMessage[]}
      extraData={props.shareSelection}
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
  assistantFlow: {
    gap: 10,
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
