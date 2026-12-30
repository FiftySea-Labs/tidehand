import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import {
  collectA2uiBlocksFromMessages,
  normalizeMessageTriggerMeta,
  resolveAssistantTurnBoundary,
  type MessageTriggerMeta,
} from '@tidehand/remote-protocol';
import * as Haptics from 'expo-haptics';
import { LegendList } from '@legendapp/list';
import { useShallow } from 'zustand/react/shallow';
import type { MobileAttentionItem } from '../features/attention/attentionStore';
import { resolveBotAttentionUpgradeTargetId } from '../features/attention/trustUpgradeEligibility';
import type { MobileChatMessage, MobileFailedRunSummary } from '../features/bots/botChatStore';
import {
  mobileFailedTurnPresentation,
  resolveMobileFailedTurnEditableUserMessage,
} from '../features/bots/failedTurnRecovery';
import { estimateMobileMessageHeight } from '../features/bots/initialScrollBottom';
import {
  buildDisplayBotMessages,
  isMobileActiveStreamingStatus,
  type MobileLiveBotRowIdentity,
} from '../features/bots/streamSettleProjection';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, translateMobile, type MobileLanguage } from '../i18n';
import {
  useAttentionStore,
  useFlowStore,
  useRosterStore,
  useRunStreamStore,
  useSessionFailedRun,
  useSessionQueued,
} from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';
import { useAdaptiveLayout } from './ResponsiveLayout';
import { isReadonlyDelegatedApproval } from '@tidehand/remote-protocol';
import { AttentionCard } from './AttentionCard';
import { MobileReadonlyApprovalBar, useMobileReadonlyApprovalTransitions } from './MobileReadonlyApprovalBar';
import { ChatTurnErrorCard, DismissedReplyRow } from './ChatTurnErrorCard';
import { Reicon } from './Reicon';
import { MobileUnreadDivider } from './MobileUnreadDivider';
import { BotChatMessageRow } from './bot-chat/BotChatMessageRow';
import { BotChatTriggerBoundary } from './bot-chat/BotChatTriggerBoundary';

const messageKeyExtractor = (item: MobileChatMessage) => item.id;

const estimateBotMessageItemSize = (_index: number, item: MobileChatMessage) => estimateMobileMessageHeight(item);

const messageItemType = (item: MobileChatMessage): string => {
  if (item.kind === 'delegation_result') return 'delegation-result';
  if (item.kind === 'compaction' || item.role === 'system') return 'system-marker';
  if (item.role === 'user') {
    return item.attachments?.length ? 'user-media' : 'user-text';
  }
  // Keep a single stable item type across streaming and settled assistant turns
  // so LegendList never tears down the row when uiBlocks or trigger metadata settles.
  return 'assistant';
};

/**
 * Isolated tail chrome component for failed turns, inline approvals/inputs, and queued
 * messages. Active streaming text now lives in the unified `LegendList` row (`run:<runId>`)
 * so completion transitions in place with zero unmount/remount.
 */
const BotLiveStreamFooter = React.memo(function BotLiveStreamFooter(props: {
  botId: string;
  sessionId: string | undefined;
  messages: readonly MobileChatMessage[];
  lastMessage?: MobileChatMessage;
  editableScheduleIds?: ReadonlySet<string>;
  language: MobileLanguage;
  isStreaming: boolean;
  activeRunId?: string;
  inlineAttentions: readonly MobileAttentionItem[];
  inlineAttentionOmitThroughRunIds?: ReadonlySet<string> | readonly string[];
  onRespondAttention: (
    attentionId: string,
    decision: 'allow' | 'deny',
    options?: { answer?: string; confirmedHighRisk?: boolean; rememberForRun?: boolean; rememberForSession?: boolean },
  ) => Promise<void>;
  onUpgradeTrusted?: (attentionId: string, targetBotId?: string) => Promise<void>;
  onLoadAttentionFullPayload?: (attentionId: string) => Promise<{
    attentionId: string;
    rawArguments: string;
    fullByteLength: number;
    truncated: boolean;
    capped?: boolean;
  } | null>;
  onCancelAttentionRequest?: (
    attentionId: string,
  ) => Promise<{ cancelled: boolean; status: 'cancelled' | 'already_settled'; errorCode?: string } | undefined>;
  onRespondSwitchOffer: (params: { runId: string; accept: boolean; candidateIndex?: number }) => Promise<void>;
  onUpdateQueuedMessage: (sessionId: string, runId: string, text: string) => Promise<void>;
  onPromoteQueuedToSteer: BotChatMessageListProps['onPromoteQueuedToSteer'];
  onSplitQueuedToNewSession?: (runId: string) => Promise<void>;
  onResumePausedQueue?: (sessionId: string, runId: string) => Promise<void>;
  onPauseQueuedRun?: (sessionId: string, runId: string) => Promise<void>;
  onMergeQueuedRuns?: (sessionId: string, runIds: string[]) => Promise<void>;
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
}) {
  const { theme } = useMobileTheme();
  const adaptive = useAdaptiveLayout();
  const rosterBots = useRosterStore((s) => s.bots);
  const allAttentions = useAttentionStore((s) => s.attentions);
  const failedRun = useSessionFailedRun(props.sessionId);
  const rawQueuedItems = useSessionQueued(props.sessionId);
  const queuedItems = useMemo(
    () => (props.activeRunId ? rawQueuedItems.filter((q) => q.runId !== props.activeRunId) : rawQueuedItems),
    [props.activeRunId, rawQueuedItems],
  );
  const lastNotifiedFailedRunRef = useRef<string | null>(null);
  const [editingQueuedRunId, setEditingQueuedRunId] = useState<string | null>(null);
  const [editingQueuedDraft, setEditingQueuedDraft] = useState('');
  const [attentionsCollapsed, setAttentionsCollapsed] = useState(false);
  const [activeAttentionIdx, setActiveAttentionIdx] = useState(0);
  const prevAttentionIdsRef = useRef<string>('');

  const actionableAttentions = useMemo(
    () => props.inlineAttentions.filter((a) => !isReadonlyDelegatedApproval(a)),
    [props.inlineAttentions],
  );
  const readonlyAttentions = useMemo(
    () => props.inlineAttentions.filter((a) => isReadonlyDelegatedApproval(a)),
    [props.inlineAttentions],
  );
  const settledReadonlyTransitions = useMobileReadonlyApprovalTransitions(
    allAttentions,
    readonlyAttentions,
    props.sessionId,
  );

  const attentionIdsKey = actionableAttentions.map((a) => a.id).join(',');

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

  const attentionCount = actionableAttentions.length;
  const clampedIdx = attentionCount > 0 ? Math.min(activeAttentionIdx, attentionCount - 1) : 0;
  const activeAttention = attentionCount > 0 ? actionableAttentions[clampedIdx] : undefined;

  useEffect(() => {
    if (
      failedRun &&
      !failedRun.errorDismissed &&
      failedRun.source === 'live' &&
      failedRun.runId !== lastNotifiedFailedRunRef.current
    ) {
      lastNotifiedFailedRunRef.current = failedRun.runId;
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {});
    }
  }, [failedRun]);

  const presentation = mobileFailedTurnPresentation(failedRun, props.lastMessage, props.isStreaming);
  const showFailedCard = presentation === 'card';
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

  if (presentation === 'hidden' && props.inlineAttentions.length === 0 && queuedItems.length === 0) {
    return null;
  }

  return (
    <View style={{ gap: 14, marginTop: 4 }}>
      {presentation === 'compact' && failedRun ? (
        <DismissedReplyRow
          failedRun={failedRun}
          language={props.language}
          retrying={props.retryingFailedRunId === failedRun.runId}
          onRetry={props.onRetryFailedRun}
        />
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

      {readonlyAttentions.length > 0 || settledReadonlyTransitions.length > 0 ? (
        <View style={{ gap: 8 }}>
          {readonlyAttentions.map((att) => (
            <MobileReadonlyApprovalBar
              key={att.id}
              item={att}
              language={props.language}
              onCancelRequest={att.canCancelRequest ? props.onCancelAttentionRequest : undefined}
            />
          ))}
          {settledReadonlyTransitions.map((entry) => (
            <MobileReadonlyApprovalBar
              key={`settled-${entry.item.id}`}
              item={entry.item}
              language={props.language}
              outcome={entry.outcome}
            />
          ))}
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
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
              {translateMobile(props.language, 'chatQueuedMessages')} ({queuedItems.length})
            </Text>
            {(() => {
              const mergeableIds = queuedItems
                .filter((item) => !item.runId.startsWith('optimistic:'))
                .map((item) => item.runId);
              if (!props.sessionId || !props.onMergeQueuedRuns || mergeableIds.length < 2) return null;
              return (
                <Pressable
                  onPress={() =>
                    void props.onMergeQueuedRuns!(props.sessionId!, mergeableIds)
                      .then(() =>
                        props.onNotice(
                          tMobile(props.language, 'mobile.bots.mergedQueuedMessages', { count: mergeableIds.length }),
                        ),
                      )
                      .catch((err) => props.onNotice(formatRemoteErrorMessage(err, props.language)))
                  }
                  hitSlop={6}
                >
                  <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: '600' }}>
                    {tMobile(props.language, 'mobile.bots.mergeQueued')}
                  </Text>
                </Pressable>
              );
            })()}
          </View>
          {queuedItems.map((q, qIdx) => {
            const isPaused = Boolean(q.restorePaused || q.userPaused);
            const isOptimistic = q.runId.startsWith('optimistic:');
            const pausedBadge = isPaused ? (
              <View
                style={[
                  styles.queuePausedBadge,
                  { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                ]}
              >
                <View style={[styles.queuePausedDot, { backgroundColor: theme.colors.warning }]} />
                <Text style={{ color: theme.colors.textSecondary, fontSize: 11, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.bots.pausedQueuedShort')}
                </Text>
              </View>
            ) : null;
            const actionsNode = (
              <>
                {props.sessionId && !isOptimistic ? (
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
                {props.sessionId && !isOptimistic && isPaused && props.onResumePausedQueue ? (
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
                ) : props.sessionId && !isOptimistic ? (
                  <>
                    {props.onPauseQueuedRun ? (
                      <Pressable
                        onPress={() =>
                          void props.onPauseQueuedRun!(props.sessionId!, q.runId)
                            .then(() => props.onNotice(tMobile(props.language, 'mobile.bots.pausedQueuedMessage')))
                            .catch((err) => props.onNotice(formatRemoteErrorMessage(err, props.language)))
                        }
                        hitSlop={6}
                        accessibilityLabel={tMobile(props.language, 'mobile.bots.pauseQueuedMessage')}
                      >
                        <Reicon name="pause" color={theme.colors.textSecondary} size={13} boxSize={16} />
                      </Pressable>
                    ) : null}
                    <Pressable
                      onPress={() =>
                        void props
                          .onPromoteQueuedToSteer(props.sessionId!, q.runId)
                          .then((res) => {
                            if (!res) return;
                            if (res.delivery === 'steered') {
                              props.onNotice(translateMobile(props.language, 'chatSteeredHint'));
                            } else if (res.reason === 'STEER_UNSUPPORTED') {
                              props.onNotice(tMobile(props.language, 'mobile.bots.prioritizedToNextTurnEngine'));
                            } else if (res.reason === 'CROSS_PRINCIPAL_ACTIVE_TURN') {
                              props.onNotice(translateMobile(props.language, 'chatQueuedHint'));
                            } else {
                              props.onNotice(tMobile(props.language, 'mobile.bots.queuedFirstForNextTurn'));
                            }
                          })
                          .catch((err) => props.onNotice(formatRemoteErrorMessage(err, props.language)))
                      }
                      hitSlop={6}
                    >
                      <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: '600' }}>
                        {tMobile(props.language, 'mobile.bots.steer')}
                      </Text>
                    </Pressable>
                  </>
                ) : null}
                {props.onSplitQueuedToNewSession && !isOptimistic ? (
                  <Pressable
                    onPress={() =>
                      void props.onSplitQueuedToNewSession!(q.runId).catch((err) =>
                        props.onNotice(formatRemoteErrorMessage(err, props.language)),
                      )
                    }
                    hitSlop={6}
                    accessibilityLabel={tMobile(props.language, 'common.session.splitQueuedToNew')}
                  >
                    <Reicon name="squarePen" color={theme.colors.textSecondary} size={13} boxSize={16} />
                  </Pressable>
                ) : null}
                {qIdx > 0 && props.sessionId && !isOptimistic ? (
                  <Pressable
                    onPress={() => {
                      const nextOrder = queuedItems
                        .filter((item) => !item.runId.startsWith('optimistic:'))
                        .map((item) => item.runId);
                      const idxInAuth = nextOrder.indexOf(q.runId);
                      if (idxInAuth <= 0) return;
                      const [moved] = nextOrder.splice(idxInAuth, 1);
                      nextOrder.splice(idxInAuth - 1, 0, moved!);
                      void props.onReorderQueuedMessages(props.sessionId!, nextOrder).catch(() => {});
                    }}
                    hitSlop={6}
                  >
                    <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>↑</Text>
                  </Pressable>
                ) : null}
                {!isOptimistic ? (
                  <Pressable onPress={() => void props.onCancelRun(q.runId)} hitSlop={8}>
                    <Reicon name="x" color={theme.colors.muted} size={14} boxSize={18} />
                  </Pressable>
                ) : null}
              </>
            );
            return (
              <View
                key={q.runId}
                style={[
                  { gap: 6 },
                  qIdx > 0 && !adaptive.isWide
                    ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border, paddingTop: 8 }
                    : undefined,
                ]}
              >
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
                ) : adaptive.isWide ? (
                  <View style={styles.queueRow}>
                    {pausedBadge}
                    <Text
                      style={{
                        color: isPaused ? theme.colors.textSecondary : theme.colors.text,
                        fontSize: 13,
                        flex: 1,
                      }}
                      numberOfLines={1}
                    >
                      {q.text}
                    </Text>
                    {actionsNode}
                  </View>
                ) : (
                  <View style={styles.queueItemCompact}>
                    <Text
                      style={{
                        color: isPaused ? theme.colors.textSecondary : theme.colors.text,
                        fontSize: 13.5,
                        lineHeight: 19,
                      }}
                      numberOfLines={2}
                    >
                      {q.text}
                    </Text>
                    <View style={styles.queueCompactMetaRow}>
                      {pausedBadge}
                      <View style={styles.queueCompactActions}>{actionsNode}</View>
                    </View>
                  </View>
                )}
              </View>
            );
          })}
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
  const drawDistance = Math.max(480, Math.round(adaptive.height * 1.2));
  const schedules = useFlowStore((s) => s.schedules);
  const editableScheduleIds = useMemo(
    () => (props.allowEditSchedule ? new Set(schedules.map((s) => s.id)) : undefined),
    [props.allowEditSchedule, schedules],
  );

  // Subscribe only to stable active-run identity (never text/reasoning/steps) so per-token
  // streaming deltas never re-render the list container or historical rows.
  const liveRowIdentity = useRunStreamStore(
    useShallow((s): MobileLiveBotRowIdentity | null => {
      const stream = props.sessionId ? s.activeRunsBySession[props.sessionId] : undefined;
      if (!stream || !isMobileActiveStreamingStatus(stream.status)) return null;
      return {
        runId: stream.runId,
        startedAt: stream.startedAt,
        trigger: stream.trigger,
      };
    }),
  );
  const displayMessages = useMemo(
    () => buildDisplayBotMessages(props.messages, liveRowIdentity),
    [liveRowIdentity, props.messages],
  );
  const sessionA2uiBlocks = useMemo(() => collectA2uiBlocksFromMessages(displayMessages), [displayMessages]);
  const hasInlineAttentions = props.inlineAttentions.length > 0;

  const isShowingEmptySlot = displayMessages.length === 0 && Boolean(props.emptyStateSlot) && !props.isStreaming;

  const contentContainerStyle = useMemo(
    () => ({
      paddingTop: props.topPadding,
      paddingBottom: props.bottomPadding,
      paddingHorizontal: adaptive.horizontalPadding,
      ...(isShowingEmptySlot ? { flexGrow: 1, justifyContent: 'center' as const } : {}),
    }),
    [adaptive.horizontalPadding, isShowingEmptySlot, props.bottomPadding, props.topPadding],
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
      const prevMsg = index > 0 ? displayMessages[index - 1] : undefined;
      const msgArtifacts = msg.runId ? props.artifactsByRun[msg.runId] : undefined;
      const downloadingForRow =
        props.artifactDownloadProgress && msgArtifacts?.some((a) => a.id === props.artifactDownloadProgress?.artifactId)
          ? props.artifactDownloadProgress
          : null;
      const trackOutline = Boolean(
        !msg.streaming &&
          navController &&
          msg.role === 'assistant' &&
          navController.getOutlineForMessage(msg.id).length >= 2,
      );
      return (
        <View
          style={centeredColumnStyle}
          onLayout={
            !msg.streaming && navController
              ? (e) => navController.onRowLayout(msg.id, e.nativeEvent.layout.height)
              : undefined
          }
        >
          {props.unreadDividerMessageId === msg.id ? <MobileUnreadDivider language={props.language} /> : null}
          <BotChatMessageRow
            msg={msg}
            prevMsg={prevMsg}
            suppressTopDivider={props.unreadDividerMessageId === msg.id}
            botId={props.botId}
            botName={props.botName}
            sessionId={props.sessionId}
            language={props.language}
            ownerAccess={props.ownerAccess}
            canChat={props.canChat}
            canCreateSession={props.canCreateSession}
            allowManageV1={props.allowManageV1}
            isStreaming={props.isStreaming}
            streamingMode={props.streamingMode}
            hasInlineAttentions={hasInlineAttentions}
            allowDownloadAttach={props.allowDownloadAttach}
            editableScheduleIds={editableScheduleIds}
            artifacts={msgArtifacts}
            changes={props.changesByMessageId.get(msg.id)}
            actions={msg.runId ? props.actionsByRunId.get(msg.runId) : undefined}
            downloadingArtifactId={downloadingForRow?.artifactId}
            downloadingArtifactPercent={downloadingForRow?.percent}
            userBubbleMaxWidth={adaptive.userBubbleMaxWidth}
            onQuoteMessage={props.onQuoteMessage}
            onQuoteSelection={props.onQuoteSelection}
            onSideQuestionSelection={props.onSideQuestionSelection}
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
            onOpenMemoryReads={props.onOpenMemoryReads}
            onInspectMemory={props.onInspectMemory}
            onOpenExecutorInspector={props.onOpenExecutorInspector}
            onRetryOutboxMessage={props.onRetryOutboxMessage}
            onCancelOutboxMessage={props.onCancelOutboxMessage}
            onOpenTriggerDetail={props.onOpenTriggerDetail}
            onNotice={props.onNotice}
            trackOutline={trackOutline}
            onContentTopLayout={navController?.onContentTopLayout}
            onHeadingLayout={navController?.onHeadingLayout}
            onFoldChange={navController?.onMessageFoldChange}
            onOpenPdfCitation={props.onOpenPdfCitation}
            onOpenLocalPath={props.onOpenLocalPath}
            sessionA2uiBlocks={sessionA2uiBlocks}
          />
        </View>
      );
    },
    [
      adaptive.userBubbleMaxWidth,
      centeredColumnStyle,
      displayMessages,
      editableScheduleIds,
      hasInlineAttentions,
      navController,
      props.actionsByRunId,
      props.allowDownloadAttach,
      props.allowManageV1,
      props.artifactDownloadProgress,
      props.artifactsByRun,
      props.botId,
      props.botName,
      props.onOpenPdfCitation,
      props.onOpenLocalPath,
      props.canChat,
      props.canCreateSession,
      props.changesByMessageId,
      props.isStreaming,
      props.language,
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
      props.onQuoteSelection,
      props.onSideQuestionSelection,
      props.onRegenerateMessage,
      props.onResolveImageUri,
      props.onResolveLocalImage,
      props.onSubmitA2ui,
      props.onUndoControlAction,
      props.onOpenMemoryReads,
      props.onInspectMemory,
      props.onOpenExecutorInspector,
      props.onRetryOutboxMessage,
      props.onCancelOutboxMessage,
      props.ownerAccess,
      props.sessionId,
      props.shareSelection,
      props.streamingMode,
      props.unreadDividerMessageId,
      sessionA2uiBlocks,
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
    if (props.emptyStateSlot) {
      return props.isStreaming ? null : <View style={centeredColumnStyle}>{props.emptyStateSlot}</View>;
    }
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
    props.emptyStateSlot,
    props.isStreaming,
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
          isStreaming={props.isStreaming}
          activeRunId={liveRowIdentity?.runId}
          inlineAttentions={props.inlineAttentions}
          inlineAttentionOmitThroughRunIds={props.inlineAttentionOmitThroughRunIds}
          onRespondAttention={props.onRespondAttention}
          onUpgradeTrusted={props.onUpgradeTrusted}
          onLoadAttentionFullPayload={props.onLoadAttentionFullPayload}
          onCancelAttentionRequest={props.onCancelAttentionRequest}
          onRespondSwitchOffer={props.onRespondSwitchOffer}
          onUpdateQueuedMessage={props.onUpdateQueuedMessage}
          onPromoteQueuedToSteer={props.onPromoteQueuedToSteer}
          onSplitQueuedToNewSession={props.onSplitQueuedToNewSession}
          onResumePausedQueue={props.onResumePausedQueue}
          onPauseQueuedRun={props.onPauseQueuedRun}
          onMergeQueuedRuns={props.onMergeQueuedRuns}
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
      liveRowIdentity?.runId,
      props.botId,
      props.inlineAttentions,
      props.inlineAttentionOmitThroughRunIds,
      props.isStreaming,
      props.language,
      props.messages,
      props.onCancelRun,
      props.onDismissFailedRun,
      props.onEditFailedUserMessage,
      props.onInspectFailedRun,
      props.onLoadAttentionFullPayload,
      props.onCancelAttentionRequest,
      props.onNotice,
      props.onOpenSchedule,
      props.onOpenTriggerDetail,
      props.onPromoteQueuedToSteer,
      props.onSplitQueuedToNewSession,
      props.onResumePausedQueue,
      props.onPauseQueuedRun,
      props.onMergeQueuedRuns,
      props.onReorderQueuedMessages,
      props.onRespondAttention,
      props.onRespondSwitchOffer,
      props.hasSessionModelOverride,
      props.onResetModelAndRetryFailedRun,
      props.onRetryFailedRun,
      props.onUpdateQueuedMessage,
      props.onUpgradeTrusted,
      props.retryingFailedRunId,
      props.sessionId,
    ],
  );

  const effectiveInitialScrollIndex =
    props.initialScrollIndex !== undefined
      ? props.initialScrollIndex
      : displayMessages.length > 0
        ? displayMessages.length - 1
        : undefined;
  const shouldMaintainScrollAtEnd = props.maintainScrollAtEnd ?? displayMessages.length > 0;

  return (
    <LegendList
      key={props.listInstanceKey}
      ref={props.listRef}
      data={displayMessages as MobileChatMessage[]}
      extraData={props.shareSelection}
      keyExtractor={messageKeyExtractor}
      getItemType={messageItemType}
      renderItem={renderMessage}
      recycleItems={false}
      estimatedItemSize={96}
      getEstimatedItemSize={estimateBotMessageItemSize}
      initialScrollIndex={effectiveInitialScrollIndex}
      drawDistance={drawDistance}
      maintainScrollAtEnd={shouldMaintainScrollAtEnd}
      maintainScrollAtEndThreshold={0.2}
      maintainVisibleContentPosition={displayMessages.length > 0}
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
  queueItemCompact: {
    gap: 6,
  },
  queueCompactMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  queueCompactActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginLeft: 'auto',
  },
  queuePausedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  queuePausedDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
});
