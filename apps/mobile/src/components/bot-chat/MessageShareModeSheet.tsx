import React from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from '../KeyboardAwareBottomSheet';
import { Reicon } from '../Reicon';

export interface MessageShareModeSheetProps {
  visible: boolean;
  language: MobileLanguage;
  onShareText: () => void;
  onShareLongImage: () => void;
  onClose: () => void;
  onDismiss?: () => void;
}

/**
 * Two-option share mode bottom sheet presented when tapping `Share` on a chat message:
 * instant plain-text OS share vs multi-message long-image PNG export.
 */
export const MessageShareModeSheet = React.memo(function MessageShareModeSheet(props: MessageShareModeSheetProps) {
  const { theme } = useMobileTheme();
  const { visible, language, onShareText, onShareLongImage, onClose, onDismiss } = props;

  const trigger = (fn: () => void) => {
    if (Platform.OS === 'ios') {
      void Haptics.selectionAsync().catch(() => {
        // Best-effort haptic feedback.
      });
    }
    onClose();
    fn();
  };

  return (
    <KeyboardAwareBottomSheet visible={visible} onClose={onClose} onDismiss={onDismiss} maxWidth={480}>
      <View style={styles.container} testID="messageShareModeSheet">
        <Text style={[styles.title, { color: theme.colors.muted }]}>{tMobile(language, 'common.action.share')}</Text>

        <Pressable
          onPress={() => trigger(onShareText)}
          accessibilityRole="button"
          testID="messageShareMode.text"
          style={({ pressed }) => [styles.optionRow, pressed ? { backgroundColor: theme.colors.quiet } : undefined]}
        >
          <View style={[styles.iconBadge, { backgroundColor: theme.colors.quiet }]}>
            <Reicon name="fileText" color={theme.colors.text} size={17} boxSize={20} />
          </View>
          <View style={styles.optionCopy}>
            <Text style={[styles.optionTitle, { color: theme.colors.text }]}>
              {tMobile(language, 'common.share.text')}
            </Text>
            <Text style={[styles.optionDesc, { color: theme.colors.muted }]}>
              {tMobile(language, 'common.share.textDesc')}
            </Text>
          </View>
        </Pressable>

        <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />

        <Pressable
          onPress={() => trigger(onShareLongImage)}
          accessibilityRole="button"
          testID="messageShareMode.longImage"
          style={({ pressed }) => [styles.optionRow, pressed ? { backgroundColor: theme.colors.quiet } : undefined]}
        >
          <View style={[styles.iconBadge, { backgroundColor: theme.colors.quiet }]}>
            <Reicon name="image" color={theme.colors.text} size={17} boxSize={20} />
          </View>
          <View style={styles.optionCopy}>
            <Text style={[styles.optionTitle, { color: theme.colors.text }]}>
              {tMobile(language, 'common.share.longImage')}
            </Text>
            <Text style={[styles.optionDesc, { color: theme.colors.muted }]}>
              {tMobile(language, 'common.share.longImageDesc')}
            </Text>
          </View>
        </Pressable>
      </View>
    </KeyboardAwareBottomSheet>
  );
});

const styles = StyleSheet.create({
  container: {
    paddingHorizontal: 16,
    paddingTop: 4,
    paddingBottom: 12,
  },
  title: {
    fontSize: 12.5,
    fontWeight: '600',
    paddingHorizontal: 8,
    paddingBottom: 10,
  },
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 10,
    paddingVertical: 13,
    borderRadius: 14,
  },
  iconBadge: {
    width: 36,
    height: 36,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  optionCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  optionTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  optionDesc: {
    fontSize: 12.5,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 10,
    marginVertical: 2,
  },
});
