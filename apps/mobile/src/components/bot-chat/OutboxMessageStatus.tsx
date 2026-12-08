import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { MobileChatMessage } from '../../features/bots/botChatStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';

export interface OutboxMessageStatusProps {
  message: Pick<MobileChatMessage, 'outboxEntryId' | 'outboxStatus' | 'outboxError'>;
  language: MobileLanguage;
  maxWidth: number;
  onRetry?: (entryId: string) => void;
  onCancel?: (entryId: string) => void;
}

/**
 * Calm, borderless inline outbox delivery status anchored beneath a user prompt pill.
 * Renders offline queue / sending indicators and failed-delivery Retry / Remove actions
 * without introducing nested cards or heavy borders.
 */
export const OutboxMessageStatus = React.memo(function OutboxMessageStatus(props: OutboxMessageStatusProps) {
  const { theme } = useMobileTheme();
  const { message, language, maxWidth, onRetry, onCancel } = props;
  const status = message.outboxStatus;
  if (!status) return null;

  const entryId = message.outboxEntryId;

  if (status === 'failed') {
    const caption = message.outboxError?.trim() || tMobile(language, 'mobile.bots.outboxSendFailed');
    return (
      <View style={[styles.container, { maxWidth }]} testID="chat.outboxStatus.failed">
        <View style={styles.captionRow}>
          <Reicon name="alertCircle" color={theme.colors.danger} size={13} boxSize={15} />
          <Text style={[styles.captionText, { color: theme.colors.textSecondary }]} numberOfLines={2}>
            {caption}
          </Text>
        </View>
        {entryId && (onRetry || onCancel) ? (
          <View style={styles.actionsRow}>
            {onRetry ? (
              <Pressable
                onPress={() => onRetry(entryId)}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={tMobile(language, 'mobile.bots.retry')}
                testID="chat.outboxRetry"
              >
                <Text style={[styles.actionText, { color: theme.colors.accent, fontWeight: '600' }]}>
                  {tMobile(language, 'mobile.bots.retry')}
                </Text>
              </Pressable>
            ) : null}
            {onRetry && onCancel ? <Text style={[styles.dotSeparator, { color: theme.colors.muted }]}>·</Text> : null}
            {onCancel ? (
              <Pressable
                onPress={() => onCancel(entryId)}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={tMobile(language, 'mobile.bots.outboxRemove')}
                testID="chat.outboxRemove"
              >
                <Text style={[styles.actionText, { color: theme.colors.muted, fontWeight: '500' }]}>
                  {tMobile(language, 'mobile.bots.outboxRemove')}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  }

  const label =
    status === 'sending'
      ? tMobile(language, 'mobile.bots.outboxSending')
      : tMobile(language, 'mobile.bots.outboxWaitingForConnection');

  return (
    <View style={[styles.container, { maxWidth }]} testID={`chat.outboxStatus.${status}`}>
      <View style={styles.pendingRow}>
        <Reicon name={status === 'sending' ? 'send' : 'clock'} color={theme.colors.muted} size={12} boxSize={14} />
        <Text style={[styles.pendingText, { color: theme.colors.muted }]} numberOfLines={1}>
          {label}
        </Text>
        {status === 'queued_offline' && entryId && onCancel ? (
          <>
            <Text style={[styles.dotSeparator, { color: theme.colors.muted }]}>·</Text>
            <Pressable
              onPress={() => onCancel(entryId)}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'mobile.bots.outboxRemove')}
              testID="chat.outboxRemove"
            >
              <Text style={[styles.actionText, { color: theme.colors.muted, fontWeight: '500' }]}>
                {tMobile(language, 'mobile.bots.outboxRemove')}
              </Text>
            </Pressable>
          </>
        ) : null}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  container: {
    alignSelf: 'flex-end',
    marginTop: 6,
    paddingHorizontal: 4,
    gap: 4,
    alignItems: 'flex-end',
  },
  pendingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 5,
  },
  pendingText: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '400',
  },
  captionRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'flex-end',
    gap: 5,
  },
  captionText: {
    fontSize: 12,
    lineHeight: 16,
    textAlign: 'right',
    flexShrink: 1,
  },
  actionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 8,
  },
  actionText: {
    fontSize: 12,
    lineHeight: 16,
  },
  dotSeparator: {
    fontSize: 12,
    lineHeight: 16,
  },
});
