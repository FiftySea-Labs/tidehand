import React from 'react';
import * as Clipboard from 'expo-clipboard';
import { Pressable, ScrollView, StyleSheet, Text } from 'react-native';
import { renderMobileMentionText, type MobileGroupMessage } from '../../features/groups/groupChatStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from '../KeyboardAwareBottomSheet';
import { groupChatScreenStyles as styles } from './groupChatScreenStyles';

export interface GroupMessageActionSheetProps {
  visible: boolean;
  message: MobileGroupMessage | null;
  language: MobileLanguage;
  writable: boolean;
  onClose: () => void;
  onDismiss: () => void;
  onCopied: () => void;
  onQuoteReply: (message: MobileGroupMessage) => void;
  onRetryBotReply: (runId: string) => void;
}

export const GroupMessageActionSheet = React.memo(function GroupMessageActionSheet(
  props: GroupMessageActionSheetProps,
) {
  const { theme } = useMobileTheme();
  const { visible, message, language, writable, onClose, onDismiss, onCopied, onQuoteReply, onRetryBotReply } = props;

  return (
    <KeyboardAwareBottomSheet
      visible={visible}
      onClose={onClose}
      onDismiss={onDismiss}
      maxWidth={460}
      maxHeightRatio={0.65}
    >
      <ScrollView style={{ flexShrink: 1 }} nestedScrollEnabled>
        <Pressable
          onPress={async () => {
            try {
              if (message?.text) {
                await Clipboard.setStringAsync(renderMobileMentionText(message.text));
                onCopied();
              }
            } catch {
              // Ignore clipboard write errors so sheet always dismisses cleanly.
            } finally {
              onClose();
            }
          }}
          style={styles.sheetRow}
        >
          <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
            {tMobile(language, 'mobile.bots.copyText')}
          </Text>
        </Pressable>
        {writable && message ? (
          <Pressable
            onPress={() => {
              onClose();
              onQuoteReply(message);
            }}
            style={[styles.sheetRow, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border }]}
          >
            <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
              {tMobile(language, 'mobile.bots.quoteReply')}
            </Text>
          </Pressable>
        ) : null}
        {writable && message?.sender.kind === 'bot' && message.runId ? (
          <Pressable
            onPress={() => {
              onClose();
              onRetryBotReply(message.runId!);
            }}
            style={[styles.sheetRow, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border }]}
          >
            <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
              {tMobile(language, 'mobile.bots.retryThisBotReply')}
            </Text>
          </Pressable>
        ) : null}
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
});
