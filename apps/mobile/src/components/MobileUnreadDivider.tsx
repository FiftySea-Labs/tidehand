import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';

/**
 * Quiet L1 hairline divider rendered directly above the first unread message
 * upon opening an unread BOT or Group conversation.
 */
export const MobileUnreadDivider = React.memo(function MobileUnreadDivider(props: { language: MobileLanguage }) {
  const { theme } = useMobileTheme();
  const label = tMobile(props.language, 'common.chat.unreadDivider');

  return (
    <View style={styles.row} accessible accessibilityRole="text" accessibilityLabel={label}>
      <View style={[styles.hairline, { backgroundColor: theme.colors.accent }]} />
      <Text style={[styles.label, { color: theme.colors.accent }]} numberOfLines={1}>
        {label}
      </Text>
      <View style={[styles.hairline, { backgroundColor: theme.colors.accent }]} />
    </View>
  );
});

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 4,
    marginBottom: 12,
  },
  hairline: {
    flex: 1,
    height: StyleSheet.hairlineWidth,
    opacity: 0.35,
  },
  label: {
    fontSize: 12,
    fontWeight: '500',
    lineHeight: 16,
  },
});
