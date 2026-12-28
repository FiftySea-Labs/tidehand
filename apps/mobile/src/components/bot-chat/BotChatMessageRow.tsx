import React, { useCallback, useMemo, useState } from 'react';
import { Pressable, Share, StyleSheet, Text, View } from 'react-native';
import { hasVisibleRunActivity, renderMentionDisplayText, shouldShowStreamingWait } from '@tidehand/composer-kit';
import { formatLocalizedSystemNotice, type SystemNoticePayload } from '@tidehand/i18n';
import {
  normalizeMessageTriggerMeta,
  resolveAssistantTurnBoundary,
  type A2uiSurfaceLookupBlock,
  type MemoryReadReceipt,
  type MessageTriggerMeta,
} from '@tidehand/remote-protocol';
import type { A2uiSurfaceActionInput } from '../../features/attention/attentionStore';
import type { MobileChatAttachment, MobileChatMessage } from '../../features/bots/botChatStore';
import type { MobileControlActionRecord } from '../../features/bots/controlAndInsightsStore';
import { resolveMobileProseRhythm } from '../../features/bots/inlineTextLayout';
import { buildBotMessageActions } from '../../features/bots/messageActionBarModel';
import { buildMobileSelectionActionPlan } from '../../features/selection/selectionActionPlan';
import {
  MobileInlineSelectionContext,
  type MobileInlineSelectionContextValue,
} from '../../features/selection/selectionContext';
import type { MobileShareSelectionState } from '../../features/bots/mobileConversationShareModel';
import type { MobileStreamingMode } from '../../features/bots/modelSelection';
import { deriveSettledMessageRenderMeta } from '../../features/bots/streamProjection';
import { isMobileActiveStreamingStatus } from '../../features/bots/streamSettleProjection';
import { useStreamingReveal } from '../../features/bots/useStreamingReveal';
import type { MobileArtifactRecord, MobileTurnChangeSetSummary } from '../../features/files/diffAndFilesStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useRunStreamStore } from '../../stores/remoteStores';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { AppliedActionList, type MobileExecutorInspectorTarget } from '../AppliedActionList';
import { MemoryReadsFooter } from '../MemoryReadsFooter';
import { InteractiveUiBlockCard } from '../AttentionCard';
import { ChatAttachmentGallery } from '../ChatAttachmentGallery';
import { Reicon } from '../Reicon';
import { RichMessageContent } from '../RichMessageContent';
import type { MobileResolvedLocalImage } from '../rich-content/MobileMarkdownImage';
import { RunActivityPanel } from '../RunActivityPanel';
import { StreamingIndicator } from '../StreamingIndicator';
import { TurnChangesCard } from '../TurnChangesAndDiff';
import { BotChatCompactionDivider } from './BotChatCompactionDivider';
import { BotChatTriggerBoundary } from './BotChatTriggerBoundary';
import { BotChatUserMessageRow } from './BotChatUserMessageRow';
import { BotDelegationResultCard } from './BotDelegationResultCard';
import { MessageActionBar } from './MessageActionBar';
import { ShareSelectableRow } from './ShareSelectableRow';

export interface BotChatMessageRowProps {
  msg: MobileChatMessage;
  prevMsg?: MobileChatMessage;
  /** Suppresses the trigger/consecutive hairline when `MobileUnreadDivider` sits directly above this row. */
  suppressTopDivider?: boolean;
  botId: string;
  botName?: string;
  sessionId: string | undefined;
  language: MobileLanguage;
  ownerAccess: boolean;
  canChat: boolean;
  canCreateSession: boolean;
  allowManageV1: boolean;
  isStreaming: boolean;
  streamingMode?: MobileStreamingMode;
  hasInlineAttentions?: boolean;
  allowDownloadAttach: boolean;
  editableScheduleIds?: ReadonlySet<string>;
  artifacts: readonly MobileArtifactRecord[] | undefined;
  changes: readonly MobileTurnChangeSetSummary[] | undefined;
  actions: readonly MobileControlActionRecord[] | undefined;
  downloadingArtifactId: string | undefined;
  downloadingArtifactPercent: number | undefined;
  userBubbleMaxWidth: number;
  onQuoteMessage: (msg: MobileChatMessage) => void;
  onQuoteSelection?: (msg: MobileChatMessage, selectedText: string) => void;
  onSideQuestionSelection?: (msg: MobileChatMessage, selectedText: string) => void;
  onEditMessage: (msg: MobileChatMessage) => void;
  onRegenerateMessage: (msg: MobileChatMessage) => void;
  onOpenMessageMore: (msg: MobileChatMessage) => void;
  onShareMessage?: (msg: MobileChatMessage) => void;
  shareSelection?: MobileShareSelectionState;
  onResolveImageUri: (att: MobileChatAttachment) => Promise<string | undefined>;
  onResolveLocalImage?: (path: string) => Promise<MobileResolvedLocalImage | null>;
  onOpenAttachment: (
    att: MobileChatAttachment,
    resolvedUri?: string,
    siblingImages?: readonly MobileChatAttachment[],
  ) => void;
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
  onOpenMemoryReads?: (reads: readonly MemoryReadReceipt[]) => void;
  onInspectMemory?: (botId: string, memoryId: string) => void;
  onOpenExecutorInspector?: (target: MobileExecutorInspectorTarget) => void;
  onRetryOutboxMessage?: (entryId: string) => void;
  onCancelOutboxMessage?: (entryId: string) => void;
  onOpenTriggerDetail?: (info: { trigger: MessageTriggerMeta; runId?: string }) => void;
  onNotice: (text: string) => void;
  trackOutline?: boolean;
  onContentTopLayout?: (messageId: string, y: number) => void;
  onHeadingLayout?: (messageId: string, blockIndex: number, y: number) => void;
  onFoldChange?: (messageId: string, folded: boolean) => void;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenLocalPath?: (path: string) => Promise<boolean> | boolean;
  sessionA2uiBlocks?: readonly A2uiSurfaceLookupBlock[];
}

/**
 * Renders a single settled 1:1 BOT transcript row (system notice, compaction divider,
 * delegation result card, user prompt bubble, or assistant reply) with a calm bottom
 * `MessageActionBar` and native selectable text.
 */
export const BotChatMessageRow = React.memo(function BotChatMessageRow(props: BotChatMessageRowProps) {
  const { theme } = useMobileTheme();
  const { msg, language, onContentTopLayout, onHeadingLayout, onFoldChange } = props;
  const [assistantFolded, setAssistantFolded] = useState(false);

  // Leaf-level Zustand subscription keyed strictly by `msg.runId` so only the matching active
  // streaming row subscribes to live deltas and handoffs between runs never cross-read.
  const liveStream = useRunStreamStore((s) => (msg.streaming && msg.runId ? s.activeRuns[msg.runId] : undefined));
  const settledActivity = useRunStreamStore((s) =>
    !msg.streaming && msg.runId ? s.settledRunActivityByRunId[msg.runId] : undefined,
  );
  const isLiveRow = Boolean(msg.streaming && liveStream && isMobileActiveStreamingStatus(liveStream.status));
  const rawAssistantText = isLiveRow && liveStream ? liveStream.text : msg.text;
  const effectiveUiBlocks = isLiveRow && liveStream ? (liveStream.uiBlocks ?? []) : (msg.uiBlocks ?? []);
  const effectiveTriggerRaw = isLiveRow && liveStream ? (liveStream.trigger ?? msg.trigger) : msg.trigger;
  const activitySource = isLiveRow && liveStream ? liveStream : settledActivity;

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

  const onOpenTriggerDetail = props.onOpenTriggerDetail;
  const handlePressTrigger = useCallback(
    (trigger: MessageTriggerMeta) => {
      onOpenTriggerDetail?.({ trigger, runId: msg.runId });
    },
    [msg.runId, onOpenTriggerDetail],
  );

  const onNotice = props.onNotice;
  const handleCopiedNotice = useCallback(() => {
    onNotice(tMobile(language, 'mobile.bots.messageCopied'));
  }, [language, onNotice]);
  const handleShareErrorNotice = useCallback(() => {
    onNotice(tMobile(language, 'mobile.workspace.couldNotOpenShareSheet'));
  }, [language, onNotice]);

  const displayText = useMemo(
    () =>
      msg.role === 'assistant'
        ? isLiveRow
          ? rawAssistantText
          : formatLocalizedSystemNotice(
              rawAssistantText,
              (msg as { systemNotice?: SystemNoticePayload }).systemNotice,
              language,
            )
        : msg.text,
    [isLiveRow, language, msg, rawAssistantText],
  );
  const revealed = useStreamingReveal(
    msg.role === 'assistant' ? displayText : '',
    Boolean(msg.role === 'assistant' && isLiveRow),
    {
      reduceMotion: theme.reduceMotion,
    },
  );
  const effectiveLiveVisual = isLiveRow || revealed.draining;

  const hasBotAndSession = Boolean(props.botId && props.sessionId);
  const { primary: assistantPrimaryActions } = useMemo(
    () =>
      buildBotMessageActions({
        message: displayText === msg.text ? msg : { ...msg, text: displayText },
        canChat: props.canChat,
        canCreateSession: props.canCreateSession,
        allowManageV1: props.allowManageV1,
        isStreaming: props.isStreaming,
        hasBotAndSession,
      }),
    [displayText, hasBotAndSession, msg, props.allowManageV1, props.canChat, props.canCreateSession, props.isStreaming],
  );

  const onQuoteMessage = props.onQuoteMessage;
  const onQuoteSelection = props.onQuoteSelection;
  const onSideQuestionSelection = props.onSideQuestionSelection;
  const onRegenerateMessage = props.onRegenerateMessage;
  const onOpenMessageMore = props.onOpenMessageMore;
  const onShareMessage = props.onShareMessage;
  const handleReplyPress = useCallback(() => onQuoteMessage(msg), [msg, onQuoteMessage]);
  const handleRegeneratePress = useCallback(() => onRegenerateMessage(msg), [msg, onRegenerateMessage]);
  const handleMorePress = useCallback(() => onOpenMessageMore(msg), [msg, onOpenMessageMore]);
  const handleSharePress = useCallback(() => onShareMessage?.(msg), [msg, onShareMessage]);

  const isShareSelecting = Boolean(props.shareSelection?.active);
  const inlineSelectionCtx = useMemo<MobileInlineSelectionContextValue | null>(() => {
    if (effectiveLiveVisual || isShareSelecting || msg.pending || msg.outboxEntryId) return null;
    const plan = buildMobileSelectionActionPlan(
      {
        surface: 'bot_chat',
        canChat: props.canChat,
        allowManageV1: props.allowManageV1,
        hasBotAndSession,
      },
      language,
    );
    if (plan.nativeMenuActions.length === 0) return null;
    return {
      menuActions: plan.nativeMenuActions,
      onSelectionAction: (actionId, selectedText) => {
        if (actionId === 'quote') {
          onQuoteSelection?.(msg, selectedText);
        } else if (actionId === 'side_question') {
          onSideQuestionSelection?.(msg, selectedText);
        } else if (actionId === 'share') {
          void Share.share(
            props.botName ? { message: selectedText, title: props.botName } : { message: selectedText },
          ).catch(() => {
            handleShareErrorNotice();
          });
        }
      },
    };
  }, [
    effectiveLiveVisual,
    handleShareErrorNotice,
    hasBotAndSession,
    isShareSelecting,
    language,
    msg,
    onQuoteSelection,
    onSideQuestionSelection,
    props.allowManageV1,
    props.botName,
    props.canChat,
  ]);

  if (msg.kind === 'delegation_result' && msg.delegation) {
    return (
      <ShareSelectableRow messageId={msg.id} selection={props.shareSelection} selectable={false}>
        <BotDelegationResultCard msg={msg} language={language} />
      </ShareSelectableRow>
    );
  }

  if (msg.kind === 'compaction') {
    return (
      <ShareSelectableRow messageId={msg.id} selection={props.shareSelection} selectable={false}>
        <BotChatCompactionDivider msg={msg} language={language} />
      </ShareSelectableRow>
    );
  }

  if (msg.role === 'system') {
    return (
      <ShareSelectableRow messageId={msg.id} selection={props.shareSelection} selectable={false}>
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
              {msg.text}
            </Text>
          </View>
        </View>
      </ShareSelectableRow>
    );
  }

  if (msg.role === 'user') {
    return (
      <MobileInlineSelectionContext.Provider value={inlineSelectionCtx}>
        <BotChatUserMessageRow
          msg={msg}
          language={language}
          allowDownloadAttach={props.allowDownloadAttach}
          userBubbleMaxWidth={props.userBubbleMaxWidth}
          canChat={props.canChat}
          canCreateSession={props.canCreateSession}
          allowManageV1={props.allowManageV1}
          onOpenLocalPath={props.onOpenLocalPath}
          isStreaming={props.isStreaming}
          hasBotAndSession={hasBotAndSession}
          onCopied={handleCopiedNotice}
          onNotice={props.onNotice}
          onQuoteMessage={props.onQuoteMessage}
          onEditMessage={props.onEditMessage}
          onOpenMore={props.onOpenMessageMore}
          onResolveImageUri={props.onResolveImageUri}
          onOpenAttachment={props.onOpenAttachment}
          onRetryOutboxMessage={props.onRetryOutboxMessage}
          onCancelOutboxMessage={props.onCancelOutboxMessage}
          shareSelection={props.shareSelection}
          sessionA2uiBlocks={props.sessionA2uiBlocks}
        />
      </MobileInlineSelectionContext.Provider>
    );
  }

  const msgArtifacts = props.artifacts;
  const msgChanges = props.changes;
  const msgActions = props.actions;
  const settledRenderMeta = !isLiveRow ? deriveSettledMessageRenderMeta(msg) : undefined;
  const canFoldAssistant = settledRenderMeta ? settledRenderMeta.canFoldAssistant : false;
  const assistantSummary = canFoldAssistant && assistantFolded ? settledRenderMeta?.foldSummary : undefined;
  const normalizedTrigger =
    settledRenderMeta && effectiveTriggerRaw === msg.trigger
      ? settledRenderMeta.normalizedTrigger
      : normalizeMessageTriggerMeta(effectiveTriggerRaw);
  const turnBoundary = resolveAssistantTurnBoundary({
    prevMessage: props.prevMsg,
    trigger: normalizedTrigger,
    hasPrecedingMessage: Boolean(props.prevMsg),
  });
  const canOpenTrigger = Boolean(
    props.onOpenTriggerDetail &&
      normalizedTrigger &&
      (msg.runId ||
        ((normalizedTrigger.kind === 'schedule' || normalizedTrigger.kind === 'schedule_trial') &&
          normalizedTrigger.sourceId &&
          props.editableScheduleIds?.has(normalizedTrigger.sourceId))),
  );

  const activeToolPreparing = isLiveRow ? liveStream?.toolPreparing : undefined;
  const hasActivity = Boolean(
    activitySource &&
      hasVisibleRunActivity({
        reasoning: activitySource.reasoningText,
        steps: activitySource.steps,
        stepNotes: activitySource.stepNotes,
        toolPreparing: activeToolPreparing,
      }),
  );
  const showStreamingWait = shouldShowStreamingWait({
    streaming: isLiveRow,
    runStatus: liveStream?.status,
    hasVisibleBodyText: Boolean(revealed.text.trim()),
    hasBlockingUiBlock: effectiveUiBlocks.length > 0,
    hasInlineAttentions: Boolean(props.hasInlineAttentions),
    reasoning: activitySource?.reasoningText,
    steps: activitySource?.steps,
    stepNotes: activitySource?.stepNotes,
    toolPreparing: activeToolPreparing,
  });

  const canShareSelect = !isLiveRow && (displayText.trim().length > 0 || Boolean(msg.attachments?.length));
  return (
    <MobileInlineSelectionContext.Provider value={inlineSelectionCtx}>
      <ShareSelectableRow messageId={msg.id} selection={props.shareSelection} selectable={canShareSelect}>
        <View style={[styles.messageRow, styles.assistantFlow]}>
          {turnBoundary.showBoundary ? (
            <BotChatTriggerBoundary
              boundary={turnBoundary}
              language={language}
              timestampMs={isLiveRow ? (liveStream?.startedAt ?? msg.createdAt) : msg.createdAt}
              active={isLiveRow}
              suppressTopDivider={props.suppressTopDivider}
              onPressTrigger={canOpenTrigger ? handlePressTrigger : undefined}
            />
          ) : null}
          {showStreamingWait ? (
            <View style={styles.streamingWaitRow} testID="chat.streamingWait">
              <StreamingIndicator
                label={
                  props.streamingMode === 'step-committed'
                    ? tMobile(language, 'mobile.bots.stepCommittedWaiting')
                    : undefined
                }
              />
            </View>
          ) : null}
          {hasActivity && activitySource && !assistantSummary ? (
            <RunActivityPanel
              language={language}
              reasoningText={activitySource.reasoningText}
              steps={activitySource.steps}
              stepNotes={activitySource.stepNotes}
              toolPreparing={activeToolPreparing}
              active={isLiveRow}
              hasFinalText={isLiveRow ? Boolean(rawAssistantText.trim()) : undefined}
              runId={msg.runId}
            />
          ) : null}
          {assistantSummary ? (
            <Pressable
              onPress={() => handleToggleAssistantFolded(false)}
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
              {canFoldAssistant ? (
                <View
                  style={{
                    flexDirection: 'row',
                    justifyContent: 'flex-end',
                    alignItems: 'center',
                    gap: 6,
                    marginBottom: -4,
                  }}
                >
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
                </View>
              ) : null}
              {revealed.text.trim() ? (
                <RichMessageContent
                  text={revealed.text}
                  language={language}
                  streaming={revealed.revealing}
                  selectable={!effectiveLiveVisual && !isShareSelecting}
                  onResolveLocalImage={props.onResolveLocalImage}
                  onSubmitA2ui={props.onSubmitA2ui}
                  onOpenPdfCitation={props.onOpenPdfCitation}
                  onOpenLocalPath={props.onOpenLocalPath}
                  onRootLayout={!effectiveLiveVisual && props.trackOutline ? handleContentRootLayout : undefined}
                  onHeadingLayout={!effectiveLiveVisual && props.trackOutline ? handleHeadingLayout : undefined}
                />
              ) : null}
              {isLiveRow && (liveStream?.steeredInputs?.length ?? 0) > 0 ? (
                <View
                  testID={`botLiveSteerRail.${msg.id}`}
                  style={[styles.liveSteerRail, { borderLeftColor: theme.colors.accent }]}
                >
                  {liveStream!.steeredInputs!.map((entry) => (
                    <View key={entry.id} style={styles.liveSteerRow}>
                      <Text style={[styles.liveSteerLabel, { color: theme.colors.accent }]} numberOfLines={1}>
                        {tMobile(language, 'mobile.bots.liveSteerInjected')}
                      </Text>
                      <Text style={[styles.liveSteerText, { color: theme.colors.textSecondary }]} numberOfLines={1}>
                        {renderMentionDisplayText(entry.text)}
                      </Text>
                    </View>
                  ))}
                </View>
              ) : null}
            </>
          )}
          {!isLiveRow && msg.attachments?.length ? (
            <ChatAttachmentGallery
              attachments={msg.attachments}
              variant="assistant"
              canDownload={props.allowDownloadAttach}
              onResolveImageUri={props.onResolveImageUri}
              onOpenAttachment={props.onOpenAttachment}
            />
          ) : null}
          {effectiveUiBlocks.length > 0 ? (
            <View
              style={
                revealed.text.trim()
                  ? { marginTop: Math.max(0, resolveMobileProseRhythm(theme.density).cardTopGap - 10), gap: 10 }
                  : { gap: 10 }
              }
            >
              {effectiveUiBlocks.map((block, idx) => (
                <InteractiveUiBlockCard
                  key={typeof block.id === 'string' && block.id ? block.id : `${msg.id}-ui-${idx}`}
                  block={block}
                  language={language}
                  runId={msg.runId}
                  messageId={msg.id}
                  botId={props.botId}
                  sessionId={props.sessionId}
                  disabled={isLiveRow}
                  canDownloadAttachments={props.allowDownloadAttach}
                  onDownloadAttachment={props.onDownloadAttachment}
                  onSubmitA2ui={props.onSubmitA2ui}
                  onProactiveFeedbackAction={props.onProactiveFeedbackAction}
                />
              ))}
            </View>
          ) : null}
          {!isLiveRow && msg.runId && msgArtifacts && msgArtifacts.length > 0 ? (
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
          {!isLiveRow
            ? msgChanges?.map((cs) => (
                <TurnChangesCard key={cs.id} summary={cs} language={language} onOpenDiff={props.onOpenDiff} />
              ))
            : null}
          {!isLiveRow && msg.runId && msgActions && msgActions.length > 0 ? (
            <AppliedActionList
              actions={msgActions}
              language={language}
              canUndo={props.ownerAccess}
              canInspectMemory={props.allowManageV1 && Boolean(props.onInspectMemory)}
              onUndo={props.onUndoControlAction}
              onInspectMemory={props.onInspectMemory}
              onOpenExecutorInspector={props.onOpenExecutorInspector}
              onNotice={props.onNotice}
            />
          ) : null}
          {!isLiveRow && msg.memoryReads && msg.memoryReads.length > 0 && props.onOpenMemoryReads ? (
            <MemoryReadsFooter reads={msg.memoryReads} language={language} onPress={props.onOpenMemoryReads} />
          ) : null}
          {!effectiveLiveVisual && !assistantSummary && !isShareSelecting ? (
            <MessageActionBar
              actions={assistantPrimaryActions}
              align="left"
              rawText={displayText}
              shareTitle={props.botName}
              language={language}
              testIDPrefix={`botMsgAction.${msg.id}`}
              onCopied={handleCopiedNotice}
              onShare={onShareMessage ? handleSharePress : undefined}
              onShareError={handleShareErrorNotice}
              onReply={handleReplyPress}
              onRegenerate={handleRegeneratePress}
              onMore={handleMorePress}
            />
          ) : null}
        </View>
      </ShareSelectableRow>
    </MobileInlineSelectionContext.Provider>
  );
});

const styles = StyleSheet.create({
  messageRow: { marginBottom: 18 },
  streamingWaitRow: { paddingVertical: 8 },
  assistantFlow: {
    gap: 10,
  },
  liveSteerRail: {
    borderLeftWidth: 1.5,
    paddingLeft: 10,
    marginTop: 4,
    gap: 4,
  },
  liveSteerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  liveSteerLabel: {
    fontSize: 11.5,
    fontWeight: '600',
    lineHeight: 16,
    flexShrink: 0,
  },
  liveSteerText: {
    fontSize: 12.5,
    lineHeight: 17,
    flex: 1,
    minWidth: 0,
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
});
