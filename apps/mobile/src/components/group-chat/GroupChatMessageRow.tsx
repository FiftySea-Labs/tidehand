import { AvatarReference } from '../avatar/AvatarReference';
import React, { useCallback, useMemo, useState } from 'react';
import { Pressable, Share, StyleSheet, Text, View } from 'react-native';
import { createCardActionDisplayOptions } from '@tidehand/i18n';
import {
  formatCardActionDisplayText,
  resolveUserMessageCardActionView,
  type A2uiSurfaceLookupBlock,
} from '@tidehand/remote-protocol';
import {
  buildAssistantFoldSummary,
  COLLAPSED_USER_LINES_MOBILE,
  hasVisibleRunActivity,
  isAssistantMessageCollapsible,
  LONG_USER_LINES_MOBILE,
  shouldAutoCollapseUserMessage,
  shouldShowStreamingWait,
} from '@tidehand/composer-kit';
import type { useRemoteActions } from '../../context/RemoteAppContext';
import type { A2uiSurfaceActionInput } from '../../features/attention/attentionStore';
import type { MobileChatAttachment } from '../../features/bots/botChatStore';
import { resolveMobileProseRhythm, resolveUserBubbleTypography } from '../../features/bots/inlineTextLayout';
import { buildGroupMessageActions } from '../../features/bots/messageActionBarModel';
import { buildMobileSelectionActionPlan } from '../../features/selection/selectionActionPlan';
import {
  MobileInlineSelectionContext,
  type MobileInlineSelectionContextValue,
} from '../../features/selection/selectionContext';
import type { MobileShareSelectionState } from '../../features/bots/mobileConversationShareModel';
import { isMobileActiveStreamingStatus } from '../../features/bots/streamSettleProjection';
import { useStreamingReveal } from '../../features/bots/useStreamingReveal';
import { renderMobileMentionText, type MobileGroupMessage } from '../../features/groups/groupChatStore';
import { toggleMobileSpeakMessage, useMobileSpeechTtsStore } from '../../features/media/mobileSpeechTts';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useRosterStore, useRunStreamStore } from '../../stores/remoteStores';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { InteractiveUiBlockCard } from '../AttentionCard';
import { MessageActionBar } from '../bot-chat/MessageActionBar';
import { MobileCardActionUserBubble } from '../bot-chat/MobileCardActionUserBubble';
import { ShareSelectableRow } from '../bot-chat/ShareSelectableRow';
import { ChatAttachmentGallery } from '../ChatAttachmentGallery';
import { ChatTurnErrorCard } from '../ChatTurnErrorCard';
import { MobileMentionText } from '../MobileMentionText';
import { Reicon } from '../Reicon';
import { useAdaptiveLayout } from '../ResponsiveLayout';
import { RichMessageContent } from '../RichMessageContent';
import { RunActivityPanel } from '../RunActivityPanel';
import { StreamingIndicator } from '../StreamingIndicator';
import { groupChatScreenStyles as styles } from './groupChatScreenStyles';

type GroupRowActions = Pick<ReturnType<typeof useRemoteActions>, 'downloadAttachment' | 'submitA2uiAction'>;

export const GroupChatMessageRow = React.memo(function GroupChatMessageRow(props: {
  msg: MobileGroupMessage;
  groupChatId: string;
  groupSessionId: string | undefined;
  language: MobileLanguage;
  writable: boolean;
  allowDownloadAttach: boolean;
  onCopied: () => void;
  onShareMessage?: (msg: MobileGroupMessage) => void;
  onShareError: () => void;
  shareSelection?: MobileShareSelectionState;
  onQuoteReply: (msg: MobileGroupMessage) => void;
  onQuoteSelection?: (msg: MobileGroupMessage, selectedText: string) => void;
  onSelectText?: (msg: MobileGroupMessage) => void;
  onRetryBotReply: (runId: string) => void;
  onDismissFailedRun?: (botId: string | undefined, runId: string) => void;
  onInspectFailedRun?: (runId: string) => void;
  retryingFailedRunId?: string | null;
  onCancelMemberRun?: (runId: string) => Promise<void> | void;
  onDownloadAttachment: GroupRowActions['downloadAttachment'];
  onResolveImageUri?: (att: MobileChatAttachment) => Promise<string | undefined>;
  onOpenAttachment?: (
    att: MobileChatAttachment,
    resolvedUri?: string,
    siblingImages?: readonly MobileChatAttachment[],
  ) => void;
  onReadAloudUnavailable?: () => void;
  onSubmitA2ui: GroupRowActions['submitA2uiAction'];
  trackOutline?: boolean;
  onContentTopLayout?: (messageId: string, y: number) => void;
  onHeadingLayout?: (messageId: string, blockIndex: number, y: number) => void;
  onFoldChange?: (messageId: string, folded: boolean) => void;
  onOpenPdfCitation?: (cite: { fileName?: string; page: number; endPage?: number }) => void;
  onOpenLocalPath?: (path: string, senderBotId?: string) => Promise<boolean> | boolean;
  sessionA2uiBlocks?: readonly A2uiSurfaceLookupBlock[];
}) {
  const { theme } = useMobileTheme();
  const adaptive = useAdaptiveLayout();
  const { msg, language, onContentTopLayout, onHeadingLayout, onFoldChange } = props;
  const [userExpanded, setUserExpanded] = useState(false);
  const [measuredUserLines, setMeasuredUserLines] = useState<number | undefined>(undefined);
  const [botFolded, setBotFolded] = useState(false);

  // Leaf-level subscription so only actively streaming group rows re-render on token deltas.
  const liveStream = useRunStreamStore((s) => (msg.streaming && msg.runId ? s.activeRuns[msg.runId] : undefined));
  const settledActivity = useRunStreamStore((s) =>
    !msg.streaming && msg.runId ? s.settledRunActivityByRunId[msg.runId] : undefined,
  );
  const isLiveRow = Boolean(msg.streaming && liveStream && isMobileActiveStreamingStatus(liveStream.status));
  const concurrentGroupStreams = useRunStreamStore((s) =>
    msg.streaming && props.groupSessionId ? (s.activeRunsByGroupSession[props.groupSessionId]?.length ?? 1) : 1,
  );
  const effectiveText = isLiveRow && liveStream ? liveStream.text : msg.text;
  const revealed = useStreamingReveal(
    msg.sender.kind === 'bot' ? effectiveText : '',
    Boolean(msg.sender.kind === 'bot' && isLiveRow),
    {
      reduceMotion: theme.reduceMotion,
    },
  );
  const effectiveLiveVisual = isLiveRow || revealed.draining;
  const activitySource = isLiveRow && liveStream ? liveStream : settledActivity;
  const isSpeaking = useMobileSpeechTtsStore((s) => s.status !== 'idle' && s.messageId === msg.id);
  const fromBotName = useRosterStore((s) => {
    const id = msg.routingMeta?.fromBotId;
    return id ? (s.bots.find((b) => b.id === id)?.name ?? id) : undefined;
  });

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

  const { primary: primaryActions } = useMemo(
    () => buildGroupMessageActions({ message: msg, writable: props.writable }),
    [msg, props.writable],
  );

  const onQuoteReply = props.onQuoteReply;
  const onQuoteSelection = props.onQuoteSelection;
  const onSelectText = props.onSelectText;
  const onShareMessage = props.onShareMessage;
  const onRetryBotReply = props.onRetryBotReply;
  const onReadAloudUnavailable = props.onReadAloudUnavailable;
  const onSubmitA2uiProp = props.onSubmitA2ui;
  const handleReplyPress = useCallback(() => onQuoteReply(msg), [msg, onQuoteReply]);
  const handleSelectTextPress = useCallback(() => onSelectText?.(msg), [msg, onSelectText]);
  const handleSharePress = useCallback(() => onShareMessage?.(msg), [msg, onShareMessage]);
  const handleRetryPress = useCallback(() => {
    if (msg.runId) onRetryBotReply(msg.runId);
  }, [msg.runId, onRetryBotReply]);
  const handleSubmitRichA2ui = useCallback(
    (input: A2uiSurfaceActionInput) =>
      onSubmitA2uiProp({
        ...input,
        groupChatId: props.groupChatId,
        groupSessionId: props.groupSessionId,
        messageId: msg.id,
        runId: msg.runId,
      }),
    [msg.id, msg.runId, onSubmitA2uiProp, props.groupChatId, props.groupSessionId],
  );
  const handleReadAloudPress = useCallback(() => {
    const started = toggleMobileSpeakMessage(msg.id, effectiveText, {
      targetKind: 'group',
      entityId: props.groupChatId,
      entityName: msg.sender.displayName,
      sessionId: props.groupSessionId,
    });
    if (!started) {
      onReadAloudUnavailable?.();
    }
  }, [effectiveText, msg.id, msg.sender.displayName, onReadAloudUnavailable, props.groupChatId, props.groupSessionId]);

  const { cardActionMeta, resolvedPlainText } = useMemo(() => {
    if (msg.sender.kind !== 'user') return { cardActionMeta: null, resolvedPlainText: msg.text };
    const cardDisplayOpts = {
      ...createCardActionDisplayOptions(language),
      surfaceBlocks: props.sessionA2uiBlocks,
    };
    const meta = resolveUserMessageCardActionView(msg, cardDisplayOpts);
    if (!meta) return { cardActionMeta: null, resolvedPlainText: msg.text };
    const plain =
      msg.cardAction && msg.text.trim() && !msg.text.startsWith('[A2UI Action] ')
        ? msg.text
        : formatCardActionDisplayText(meta, cardDisplayOpts);
    return { cardActionMeta: meta, resolvedPlainText: plain };
  }, [language, msg, props.sessionA2uiBlocks]);

  const isShareSelecting = Boolean(props.shareSelection?.active);
  const onShareErrorProp = props.onShareError;
  const inlineSelectionCtx = useMemo<MobileInlineSelectionContextValue | null>(() => {
    if (effectiveLiveVisual || isShareSelecting || msg.sender.kind === 'system') return null;
    const plan = buildMobileSelectionActionPlan(
      {
        surface: 'group_chat',
        writable: props.writable,
      },
      language,
    );
    if (plan.nativeMenuActions.length === 0) return null;
    return {
      menuActions: plan.nativeMenuActions,
      onSelectionAction: (actionId, selectedText) => {
        if (actionId === 'quote') {
          onQuoteSelection?.(msg, selectedText);
        } else if (actionId === 'share') {
          void Share.share(
            msg.sender.displayName
              ? { message: selectedText, title: msg.sender.displayName }
              : { message: selectedText },
          ).catch(() => {
            onShareErrorProp();
          });
        }
      },
    };
  }, [effectiveLiveVisual, isShareSelecting, language, msg, onQuoteSelection, onShareErrorProp, props.writable]);
  const failedBotObj = useRosterStore((s) => {
    const id = msg.failedRun?.botId;
    return id ? s.bots.find((b) => b.id === id) : undefined;
  });

  if (msg.failedRun) {
    const failed = msg.failedRun;
    const actorName = failedBotObj?.name ?? failed.botName ?? msg.sender.displayName;
    const canRetryThis = props.writable && failed.retryable !== false;
    return (
      <ShareSelectableRow messageId={msg.id} selection={props.shareSelection} selectable={false}>
        <ChatTurnErrorCard
          failedRun={failed}
          language={language}
          retrying={props.retryingFailedRunId === failed.runId}
          actorName={actorName}
          actorAvatar={<AvatarReference kind="bot" id={failed.botId} size={20} />}
          onRetry={canRetryThis ? () => props.onRetryBotReply(failed.runId) : undefined}
          onInspectRun={props.onInspectFailedRun}
          onDismiss={props.onDismissFailedRun ? () => props.onDismissFailedRun!(failed.botId, failed.runId) : undefined}
        />
      </ShareSelectableRow>
    );
  }
  if (msg.sender.kind === 'system') {
    let label = msg.text;
    if (msg.systemEvent === 'handoff') {
      label = tMobile(language, 'mobile.projects.rolloverShort');
    } else if (msg.systemEvent === 'round_capped') {
      const raw = msg.text ?? '';
      if (/quota/i.test(raw)) {
        label = tMobile(language, 'mobile.bots.groupRoundCappedQuota');
      } else {
        const match = raw.match(/(\d+)-step/);
        if (match?.[1]) {
          label = tMobile(language, 'mobile.bots.groupRoundCappedSteps', { maxHops: match[1] });
        }
      }
    }
    return (
      <ShareSelectableRow messageId={msg.id} selection={props.shareSelection} selectable={false}>
        <View style={styles.systemRow}>
          <Text style={[styles.systemPill, { backgroundColor: theme.colors.quiet, color: theme.colors.muted }]}>
            {label}
          </Text>
        </View>
      </ShareSelectableRow>
    );
  }
  if (msg.sender.kind === 'user') {
    const userTypography = resolveUserBubbleTypography(theme.typography.base);
    const plainUserText = renderMobileMentionText(resolvedPlainText);
    const foldInfo = cardActionMeta
      ? {
          shouldCollapse: false,
          estimatedLines: 1,
          clampLines: COLLAPSED_USER_LINES_MOBILE,
          threshold: LONG_USER_LINES_MOBILE,
        }
      : shouldAutoCollapseUserMessage(plainUserText, { platform: 'mobile' });
    const actualLines =
      measuredUserLines !== undefined && measuredUserLines > LONG_USER_LINES_MOBILE
        ? Math.max(measuredUserLines, foldInfo.estimatedLines)
        : (measuredUserLines ?? foldInfo.estimatedLines);
    const canFoldUser =
      !cardActionMeta &&
      (measuredUserLines !== undefined ? measuredUserLines > LONG_USER_LINES_MOBILE : foldInfo.shouldCollapse);
    const isUserCollapsed = canFoldUser && !userExpanded;
    const canShareSelect = msg.text.trim().length > 0 || Boolean(msg.attachments?.length);
    return (
      <MobileInlineSelectionContext.Provider value={inlineSelectionCtx}>
        <ShareSelectableRow messageId={msg.id} selection={props.shareSelection} selectable={canShareSelect}>
          <View style={styles.userRow}>
            <View style={{ flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'flex-start' }}>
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
                {cardActionMeta ? (
                  <MobileCardActionUserBubble
                    meta={cardActionMeta}
                    language={language}
                    selectable={!isShareSelecting}
                    isShareSelecting={isShareSelecting}
                  />
                ) : (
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
                            fontSize: userTypography.fontSize,
                            lineHeight: userTypography.lineHeight,
                          }}
                        >
                          {plainUserText}
                        </Text>
                      ) : null}
                      <MobileMentionText
                        text={msg.text}
                        selectable={!isUserCollapsed && !isShareSelecting}
                        highlightAllBroadcast
                        onOpenLocalPath={props.onOpenLocalPath ? (p) => props.onOpenLocalPath!(p) : undefined}
                        numberOfLines={isUserCollapsed ? COLLAPSED_USER_LINES_MOBILE : undefined}
                        style={{
                          color: theme.colors.text,
                          fontSize: userTypography.fontSize,
                          lineHeight: userTypography.lineHeight,
                        }}
                      />
                    </View>
                    {canFoldUser && !isShareSelecting ? (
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
                )}
                {msg.attachments?.length && props.onResolveImageUri && props.onOpenAttachment ? (
                  <View style={{ marginTop: 6 }}>
                    <ChatAttachmentGallery
                      attachments={msg.attachments}
                      variant="user"
                      canDownload={props.allowDownloadAttach}
                      onResolveImageUri={props.onResolveImageUri}
                      onOpenAttachment={props.onOpenAttachment}
                    />
                  </View>
                ) : null}
              </View>
            </View>
            {!isShareSelecting ? (
              <MessageActionBar
                actions={primaryActions}
                align="right"
                rawText={resolvedPlainText}
                language={language}
                testIDPrefix={`groupUserAction.${msg.id}`}
                onCopied={props.onCopied}
                onReply={handleReplyPress}
                onSelectText={handleSelectTextPress}
              />
            ) : null}
          </View>
        </ShareSelectableRow>
      </MobileInlineSelectionContext.Provider>
    );
  }

  const uiBlocks = isLiveRow && liveStream ? (liveStream.uiBlocks ?? []) : (msg.uiBlocks ?? []);
  const canFoldBot = !isLiveRow && isAssistantMessageCollapsible(effectiveText);
  const botSummary = canFoldBot && botFolded ? buildAssistantFoldSummary(effectiveText) : undefined;
  const canShareBot = !isLiveRow && (effectiveText.trim().length > 0 || Boolean(msg.attachments?.length));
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
    hasBlockingUiBlock: uiBlocks.length > 0,
    reasoning: activitySource?.reasoningText,
    steps: activitySource?.steps,
    stepNotes: activitySource?.stepNotes,
    toolPreparing: activeToolPreparing,
  });

  return (
    <MobileInlineSelectionContext.Provider value={inlineSelectionCtx}>
      <ShareSelectableRow messageId={msg.id} selection={props.shareSelection} selectable={canShareBot}>
        <View style={styles.botFlow}>
          {botSummary ? (
            <Pressable
              onPress={() => handleToggleBotFolded(false)}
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
              {msg.sender.botId ? <AvatarReference kind="bot" id={msg.sender.botId} size={20} /> : null}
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
                {msg.sender.botId ? <AvatarReference kind="bot" id={msg.sender.botId} size={20} /> : null}
                <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '700' }}>
                  {msg.sender.displayName}
                </Text>
                {!isLiveRow && msg.routingMeta?.reason === 'handoff' ? (
                  <Text style={{ color: theme.colors.muted, fontSize: 11.5 }} numberOfLines={1}>
                    {fromBotName && msg.routingMeta.hopIndex && msg.routingMeta.maxHops
                      ? tMobile(language, 'mobile.bots.handedOffFromStep', {
                          name: fromBotName,
                          step: msg.routingMeta.hopIndex,
                          total: msg.routingMeta.maxHops,
                        })
                      : fromBotName
                        ? tMobile(language, 'mobile.bots.handedOffFrom', { name: fromBotName })
                        : msg.routingMeta.hopIndex && msg.routingMeta.maxHops
                          ? tMobile(language, 'mobile.bots.handoffStep', {
                              step: msg.routingMeta.hopIndex,
                              total: msg.routingMeta.maxHops,
                            })
                          : tMobile(language, 'mobile.bots.handoff')}
                  </Text>
                ) : !isLiveRow && msg.routingMeta?.reason === 'lead' ? (
                  <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                    {msg.routingMeta.hopIndex && msg.routingMeta.maxHops && msg.routingMeta.maxHops > 1
                      ? `${tMobile(language, 'mobile.bots.lead')} · ${tMobile(language, 'mobile.bots.handoffStep', {
                          step: msg.routingMeta.hopIndex,
                          total: msg.routingMeta.maxHops,
                        })}`
                      : tMobile(language, 'mobile.bots.lead')}
                  </Text>
                ) : !isLiveRow && msg.routingMeta?.reason === 'mention' ? (
                  <Text style={{ color: theme.colors.accent, fontSize: 11.5 }}>
                    {msg.routingMeta.hopIndex && msg.routingMeta.maxHops && msg.routingMeta.maxHops > 1
                      ? `@ · ${tMobile(language, 'mobile.bots.handoffStep', {
                          step: msg.routingMeta.hopIndex,
                          total: msg.routingMeta.maxHops,
                        })}`
                      : '@'}
                  </Text>
                ) : !isLiveRow &&
                  msg.routingMeta?.hopIndex &&
                  msg.routingMeta?.maxHops &&
                  msg.routingMeta.maxHops > 1 ? (
                  <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                    {tMobile(language, 'mobile.bots.handoffStep', {
                      step: msg.routingMeta.hopIndex,
                      total: msg.routingMeta.maxHops,
                    })}
                  </Text>
                ) : null}
                {isLiveRow && msg.runId && props.onCancelMemberRun ? (
                  <Pressable
                    onPress={() => void props.onCancelMemberRun?.(msg.runId!)}
                    hitSlop={8}
                    style={[styles.skipBtn, { marginLeft: 'auto', backgroundColor: theme.colors.quiet }]}
                  >
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 11.5, fontWeight: '600' }}>
                      {tMobile(language, 'mobile.bots.skip')}
                    </Text>
                  </Pressable>
                ) : canFoldBot ? (
                  <View style={{ marginLeft: 'auto', flexDirection: 'row', alignItems: 'center', gap: 6 }}>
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
                  </View>
                ) : null}
              </View>
              {hasActivity && activitySource ? (
                <RunActivityPanel
                  language={language}
                  reasoningText={activitySource.reasoningText}
                  steps={activitySource.steps}
                  stepNotes={activitySource.stepNotes}
                  toolPreparing={activeToolPreparing}
                  active={isLiveRow}
                  hasFinalText={isLiveRow ? Boolean(effectiveText.trim()) : undefined}
                  runId={msg.runId}
                />
              ) : null}
              {showStreamingWait ? (
                <View style={{ paddingVertical: 6 }}>
                  <StreamingIndicator />
                </View>
              ) : null}
              {revealed.text.trim() ? (
                <RichMessageContent
                  text={revealed.text}
                  language={language}
                  streaming={revealed.revealing}
                  concurrentStreams={concurrentGroupStreams}
                  selectable={!effectiveLiveVisual && !isShareSelecting}
                  onSubmitA2ui={handleSubmitRichA2ui}
                  onOpenPdfCitation={props.onOpenPdfCitation}
                  onOpenLocalPath={
                    props.onOpenLocalPath ? (p) => props.onOpenLocalPath!(p, msg.sender.botId) : undefined
                  }
                  onRootLayout={!effectiveLiveVisual && props.trackOutline ? handleContentRootLayout : undefined}
                  onHeadingLayout={!effectiveLiveVisual && props.trackOutline ? handleHeadingLayout : undefined}
                />
              ) : null}
            </>
          )}
          {!isLiveRow && msg.attachments?.length && props.onResolveImageUri && props.onOpenAttachment ? (
            <ChatAttachmentGallery
              attachments={msg.attachments}
              variant="assistant"
              canDownload={props.allowDownloadAttach}
              onResolveImageUri={props.onResolveImageUri}
              onOpenAttachment={props.onOpenAttachment}
            />
          ) : null}
          {uiBlocks.length > 0 ? (
            <View
              style={
                revealed.text.trim()
                  ? { marginTop: Math.max(0, resolveMobileProseRhythm(theme.density).cardTopGap - 10), gap: 10 }
                  : { gap: 10 }
              }
            >
              {uiBlocks.map((block, idx) => (
                <InteractiveUiBlockCard
                  key={typeof block.id === 'string' && block.id ? block.id : `${msg.id}-ui-${idx}`}
                  block={block}
                  language={language}
                  runId={msg.runId}
                  messageId={msg.id}
                  groupChatId={props.groupChatId}
                  groupSessionId={props.groupSessionId}
                  disabled={isLiveRow}
                  canDownloadAttachments={props.allowDownloadAttach}
                  onDownloadAttachment={props.onDownloadAttachment}
                  onSubmitA2ui={props.onSubmitA2ui}
                />
              ))}
            </View>
          ) : null}
          {!effectiveLiveVisual && !botSummary && !isShareSelecting ? (
            <MessageActionBar
              actions={primaryActions}
              align="left"
              rawText={effectiveText}
              shareTitle={msg.sender.displayName}
              language={language}
              isSpeaking={isSpeaking}
              testIDPrefix={`groupBotAction.${msg.id}`}
              onCopied={props.onCopied}
              onReadAloud={handleReadAloudPress}
              onShare={onShareMessage ? handleSharePress : undefined}
              onShareError={props.onShareError}
              onReply={handleReplyPress}
              onRetry={handleRetryPress}
              onSelectText={handleSelectTextPress}
            />
          ) : null}
        </View>
      </ShareSelectableRow>
    </MobileInlineSelectionContext.Provider>
  );
});
