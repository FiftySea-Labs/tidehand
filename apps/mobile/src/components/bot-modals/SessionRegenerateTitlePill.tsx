import { Pressable, StyleSheet, Text } from 'react-native';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';

/**
 * Shared compact pill button for inline session-row AI title regeneration
 * in BOT SessionSwitcherModal and GroupInspectorModal.
 */
export function SessionRegenerateTitlePill(props: {
  testID?: string;
  language: MobileLanguage;
  theme: MobileTheme;
  onPress: () => void;
}) {
  const { theme } = props;
  return (
    <Pressable
      testID={props.testID}
      onPress={props.onPress}
      style={[styles.pill, { backgroundColor: theme.colors.raised, borderColor: theme.colors.border }]}
    >
      <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
        {tMobile(props.language, 'common.session.actionRegenerateTitle')}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  pill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
