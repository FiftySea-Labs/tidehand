import React, { useCallback, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import {
  COLLAPSED_USER_LINES_MOBILE,
  LONG_USER_LINES_MOBILE,
  renderMentionDisplayText,
  shouldAutoCollapseUserMessage,
} from '@tidehand/composer-kit';
import type { MobileChatAttachment, MobileChatMessage } from '../../features/bots/botChatStore';
import { buildBotMessageActions } from '../../features/bots/messageActionBarModel';
import type { MobileShareSelectionState } from '../../features/bots/mobileConversationShareModel';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { ChatAttachmentGallery } from '../ChatAttachmentGallery';
import { MobileMentionText } from '../MobileMentionText';
import { Reicon } from '../Reicon';
import { MessageActionBar } from './MessageActionBar';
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
  onQuoteMessage: (msg: MobileChatMessage) => void;
  onEditMessage: (msg: MobileChatMessage) => void;
  onOpenMore: (msg: MobileChatMessage) => void;
  onResolveImageUri: (att: MobileChatAttachment) => Promise<string | undefined>;
  onOpenAttachment: (
    att: MobileChatAttachment,
    resolvedUri?: string,
    siblingImages?: readonly MobileChatAttachment[],
  ) => void;
  onRetryOutboxMessage?: (entryId: string) => void;
  onCancelOutboxMessage?: (entryId: string) => void;
  shareSelection?: MobileShareSelectionState;
}

/**
 * Right-aligned user prompt pill with attachment gallery, collapsible long-message disclosure,
 * calm inline durable-outbox status, and a quiet desktop-aligned bottom action bar.
 */
export const BotChatUserMessageRow = React.memo(function BotChatUserMessageRow(props: BotChatUserMessageRowProps) {
  const { theme } = useMobileTheme();
  const { msg, language } = props;
  const [userExpanded, setUserExpanded] = useState(false);
  const [measuredUserLines, setMeasuredUserLines] = useState<number | undefined>(undefined);

  const plainUserText = renderMentionDisplayText(msg.text);
  const foldInfo = shouldAutoCollapseUserMessage(plainUserText, { platform: 'mobile' });
  const actualLines =
    measuredUserLines !== undefined && measuredUserLines > LONG_USER_LINES_MOBILE
      ? Math.max(measuredUserLines, foldInfo.estimatedLines)
      : (measuredUserLines ?? foldInfo.estimatedLines);
  const canFoldUser =
    measuredUserLines !== undefined ? measuredUserLines > LONG_USER_LINES_MOBILE : foldInfo.shouldCollapse;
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
  const handleReplyPress = useCallback(() => onQuoteMessage(msg), [msg, onQuoteMessage]);
  const handleEditPress = useCallback(() => onEditMessage(msg), [msg, onEditMessage]);
  const handleMorePress = useCallback(() => onOpenMore(msg), [msg, onOpenMore]);

  const isShareSelecting = Boolean(props.shareSelection?.active);
  const canShareSelect =
    !msg.pending &&
    !msg.outboxEntryId &&
    !msg.outboxStatus &&
    (msg.text.trim().length > 0 || Boolean(msg.attachments?.length));

  return (
    <ShareSelectableRow messageId={msg.id} selection={props.shareSelection} selectable={canShareSelect}>
      <View style={styles.messageRow}>
        <View style={styles.rowAlign}>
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
                      style={[styles.measureText, { fontSize: theme.typography.base + 1 }]}
                    >
                      {plainUserText}
                    </Text>
                  ) : null}
                  <MobileMentionText
                    text={msg.text}
                    selectable={!isUserCollapsed && !isShareSelecting}
                    numberOfLines={isUserCollapsed ? COLLAPSED_USER_LINES_MOBILE : undefined}
                    style={{ color: theme.colors.text, fontSize: theme.typography.base + 1, lineHeight: 22 }}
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
            rawText={msg.text}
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
  textWrap: { position: 'relative' },
  measureText: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    opacity: 0,
    lineHeight: 22,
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
