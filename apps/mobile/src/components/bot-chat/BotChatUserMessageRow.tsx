import React, { useCallback, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import {
  COLLAPSED_USER_LINES_MOBILE,
  LONG_USER_LINES_MOBILE,
  renderMentionDisplayText,
  shouldAutoCollapseUserMessage,
} from '@tidehand/composer-kit';
import { createCardActionDisplayOptions } from '@tidehand/i18n';
import {
  buildOpenMapsActionForLocation,
  resolveUserMessageCardActionView,
  resolveUserMessagePlainDisplayText,
  type A2uiSurfaceLookupBlock,
} from '@tidehand/remote-protocol';
import { executeMobileHandoffAction } from '../../features/actions/mobileActionExecutor';
import type { MobileChatAttachment, MobileChatMessage } from '../../features/bots/botChatStore';
import { resolveUserBubbleTypography } from '../../features/bots/inlineTextLayout';
import { buildBotMessageActions } from '../../features/bots/messageActionBarModel';
import type { MobileShareSelectionState } from '../../features/bots/mobileConversationShareModel';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { ChatAttachmentGallery } from '../ChatAttachmentGallery';
import { MobileMentionText } from '../MobileMentionText';
import { Reicon } from '../Reicon';
import { MessageActionBar } from './MessageActionBar';
import { MobileCardActionUserBubble } from './MobileCardActionUserBubble';
import { OutboxMessageStatus } from './OutboxMessageStatus';
import { ShareSelectableRow } from './ShareSelectableRow';

export interface BotChatUserMessageRowProps {
  msg: MobileChatMessage;
  language: MobileLanguage;
  allowDownloadAttach: boolean;
  userBubbleMaxWidth: number;
  canChat: boolean;
  canCreateSession: boolean;
  allowManageV1: boolean;
  isStreaming: boolean;
  hasBotAndSession: boolean;
  onCopied: () => void;
  onNotice?: (text: string) => void;
  onQuoteMessage: (msg: MobileChatMessage) => void;
  onEditMessage: (msg: MobileChatMessage) => void;
  onOpenMore: (msg: MobileChatMessage) => void;
  onResolveImageUri: (att: MobileChatAttachment) => Promise<string | undefined>;
  onOpenLocalPath?: (path: string) => Promise<boolean> | boolean;
  onOpenAttachment: (
    att: MobileChatAttachment,
    resolvedUri?: string,
    siblingImages?: readonly MobileChatAttachment[],
  ) => void;
  onRetryOutboxMessage?: (entryId: string) => void;
  onCancelOutboxMessage?: (entryId: string) => void;
  shareSelection?: MobileShareSelectionState;
  sessionA2uiBlocks?: readonly A2uiSurfaceLookupBlock[];
}

/**
 * Right-aligned user prompt pill with attachment gallery, collapsible long-message disclosure,
 * calm inline durable-outbox status, and a quiet desktop-aligned bottom action bar.
 */
export const BotChatUserMessageRow = React.memo(function BotChatUserMessageRow(props: BotChatUserMessageRowProps) {
  const { theme } = useMobileTheme();
  const { msg, language } = props;
  const userTypography = resolveUserBubbleTypography(theme.typography.base);
  const [userExpanded, setUserExpanded] = useState(false);
  const [measuredUserLines, setMeasuredUserLines] = useState<number | undefined>(undefined);

  const cardActionMeta = useMemo(
    () =>
      resolveUserMessageCardActionView(msg, {
        ...createCardActionDisplayOptions(language),
        surfaceBlocks: props.sessionA2uiBlocks,
      }),
    [language, msg, props.sessionA2uiBlocks],
  );
  const resolvedPlainText = useMemo(
    () =>
      resolveUserMessagePlainDisplayText(msg, {
        ...createCardActionDisplayOptions(language),
        surfaceBlocks: props.sessionA2uiBlocks,
      }),
    [language, msg, props.sessionA2uiBlocks],
  );
  const plainUserText = renderMentionDisplayText(resolvedPlainText);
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

  const { primary: primaryActions } = useMemo(
    () =>
      buildBotMessageActions({
        message: msg,
        canChat: props.canChat,
        canCreateSession: props.canCreateSession,
        allowManageV1: props.allowManageV1,
        isStreaming: props.isStreaming,
        hasBotAndSession: props.hasBotAndSession,
      }),
    [msg, props.allowManageV1, props.canChat, props.canCreateSession, props.hasBotAndSession, props.isStreaming],
  );

  const onQuoteMessage = props.onQuoteMessage;
  const onEditMessage = props.onEditMessage;
  const onOpenMore = props.onOpenMore;
  const onNotice = props.onNotice;
  const handleReplyPress = useCallback(() => onQuoteMessage(msg), [msg, onQuoteMessage]);
  const handleEditPress = useCallback(() => onEditMessage(msg), [msg, onEditMessage]);
  const handleMorePress = useCallback(() => onOpenMore(msg), [msg, onOpenMore]);

  const isShareSelecting = Boolean(props.shareSelection?.active);
  const location = msg.location;
  const hasBubbleBody = Boolean(msg.attachments?.length || msg.text.trim().length > 0);
  const locationLabel = location
    ? tMobile(
        language,
        location.precision === 'precise' ? 'mobile.bots.locationAttachedPrecise' : 'mobile.bots.locationAttachedCity',
        { label: location.label },
      )
    : '';
  const handleOpenLocation = useCallback(() => {
    if (!location || isShareSelecting) return;
    const action = buildOpenMapsActionForLocation(location, `msg-loc-${msg.id}`);
    if (!action) return;
    void Haptics.selectionAsync().catch(() => {});
    void executeMobileHandoffAction(action).then((res) => {
      if (!res.ok) {
        onNotice?.(tMobile(language, 'mobile.bots.mobileActionFailed'));
      }
    });
  }, [isShareSelecting, language, location, msg.id, onNotice]);
  const canShareSelect =
    !msg.pending &&
    !msg.outboxEntryId &&
    !msg.outboxStatus &&
    (msg.text.trim().length > 0 || Boolean(msg.attachments?.length));

  return (
    <ShareSelectableRow messageId={msg.id} selection={props.shareSelection} selectable={canShareSelect}>
      <View style={styles.messageRow}>
        {hasBubbleBody ? (
          <View style={styles.rowAlign}>
            <View
              style={[
                styles.userBubble,
                { backgroundColor: theme.colors.selected, borderRadius: 20, maxWidth: props.userBubbleMaxWidth },
              ]}
            >
              {msg.steered ? (
                <View
                  testID={`botUserSteeredTag.${msg.id}`}
                  style={[
                    styles.steeredTag,
                    { backgroundColor: theme.colors.accentWash, borderColor: theme.colors.accent },
                  ]}
                >
                  <Text style={[styles.steeredTagText, { color: theme.colors.accent }]} numberOfLines={1}>
                    {tMobile(language, 'mobile.bots.steered')}
                  </Text>
                </View>
              ) : null}
              {msg.attachments?.length ? (
                <ChatAttachmentGallery
                  attachments={msg.attachments}
                  canDownload={props.allowDownloadAttach}
                  onResolveImageUri={props.onResolveImageUri}
                  onOpenAttachment={props.onOpenAttachment}
                />
              ) : null}
              {cardActionMeta ? (
                <MobileCardActionUserBubble
                  meta={cardActionMeta}
                  language={language}
                  selectable={!isShareSelecting}
                  isShareSelecting={isShareSelecting}
                />
              ) : msg.text.trim().length > 0 ? (
                <>
                  <View style={styles.textWrap}>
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
                        style={[
                          styles.measureText,
                          { fontSize: userTypography.fontSize, lineHeight: userTypography.lineHeight },
                        ]}
                      >
                        {plainUserText}
                      </Text>
                    ) : null}
                    <MobileMentionText
                      text={msg.text}
                      selectable={!isUserCollapsed && !isShareSelecting}
                      numberOfLines={isUserCollapsed ? COLLAPSED_USER_LINES_MOBILE : undefined}
                      onOpenLocalPath={props.onOpenLocalPath}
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
                      style={[
                        styles.foldPill,
                        { borderColor: theme.colors.border, backgroundColor: theme.colors.raised },
                      ]}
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
        ) : location ? (
          <View style={styles.rowAlign}>
            <Pressable
              testID={`botUserLocationBubble.${msg.id}`}
              accessibilityRole="button"
              accessibilityLabel={`${locationLabel} · ${tMobile(language, 'mobile.bots.locationOpenInMaps')}`}
              disabled={isShareSelecting}
              onPress={handleOpenLocation}
              style={({ pressed }) => [
                styles.userBubble,
                styles.locationOnlyBubble,
                {
                  backgroundColor: theme.colors.selected,
                  borderRadius: 20,
                  maxWidth: props.userBubbleMaxWidth,
                  opacity: pressed ? 0.72 : 1,
                },
              ]}
            >
              <Reicon name="mapPin" color={theme.colors.textSecondary} size={14} boxSize={16} />
              <Text
                style={{
                  color: theme.colors.text,
                  fontSize: theme.typography.base,
                  lineHeight: 20,
                  fontWeight: '500',
                  flexShrink: 1,
                }}
                numberOfLines={2}
              >
                {locationLabel}
              </Text>
              <Reicon name="chevronRight" color={theme.colors.muted} size={12} boxSize={14} />
            </Pressable>
          </View>
        ) : null}
        {hasBubbleBody && location && !isShareSelecting ? (
          <View style={styles.locationRowWrap}>
            <Pressable
              testID={`botUserLocationRow.${msg.id}`}
              accessibilityRole="button"
              accessibilityLabel={`${locationLabel} · ${tMobile(language, 'mobile.bots.locationOpenInMaps')}`}
              hitSlop={6}
              onPress={handleOpenLocation}
              style={({ pressed }) => [
                styles.locationRow,
                { maxWidth: props.userBubbleMaxWidth, opacity: pressed ? 0.65 : 1 },
              ]}
            >
              <Reicon name="mapPin" color={theme.colors.textSecondary} size={12} boxSize={14} />
              <Text style={[styles.locationRowText, { color: theme.colors.textSecondary }]} numberOfLines={1}>
                {locationLabel}
              </Text>
              <Reicon name="chevronRight" color={theme.colors.muted} size={11} boxSize={12} />
            </Pressable>
          </View>
        ) : null}
        {msg.outboxStatus ? (
          <OutboxMessageStatus
            message={msg}
            language={language}
            maxWidth={props.userBubbleMaxWidth}
            onRetry={props.onRetryOutboxMessage}
            onCancel={props.onCancelOutboxMessage}
          />
        ) : !isShareSelecting ? (
          <MessageActionBar
            actions={primaryActions}
            align="right"
            rawText={resolvedPlainText.trim() ? resolvedPlainText : (location?.label ?? '')}
            language={language}
            testIDPrefix={`botUserAction.${msg.id}`}
            onCopied={props.onCopied}
            onReply={handleReplyPress}
            onEdit={handleEditPress}
            onMore={handleMorePress}
          />
        ) : null}
      </View>
    </ShareSelectableRow>
  );
});

const styles = StyleSheet.create({
  messageRow: { marginBottom: 18 },
  rowAlign: { flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'flex-start' },
  userBubble: {
    alignSelf: 'flex-end',
    maxWidth: '84%',
    paddingHorizontal: 16,
    paddingVertical: 11,
    gap: 8,
  },
  steeredTag: {
    alignSelf: 'flex-start',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  steeredTagText: {
    fontSize: 11,
    fontWeight: '600',
    lineHeight: 14,
  },
  locationOnlyBubble: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  locationRowWrap: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    marginTop: 5,
    paddingRight: 4,
  },
  locationRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    minHeight: 20,
    paddingVertical: 1,
  },
  locationRowText: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '500',
    flexShrink: 1,
  },
  textWrap: { position: 'relative' },
  measureText: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    opacity: 0,
  },
  foldPill: {
    alignSelf: 'flex-end',
    marginTop: 6,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
