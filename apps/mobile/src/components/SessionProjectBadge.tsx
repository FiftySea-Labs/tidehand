import { StyleSheet, Text, View } from 'react-native';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';

/** Compact owning-project tag rendered beside a conversation title outside Project views. */
export function SessionProjectBadge(props: { name?: string }) {
  const { theme } = useMobileTheme();
  if (!props.name) return null;
  return (
    <View style={[styles.pill, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}>
      <Reicon name="folder" color={theme.colors.muted} size={11} boxSize={12} />
      <Text style={[styles.label, { color: theme.colors.muted }]} numberOfLines={1}>
        {props.name}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    maxWidth: 108,
    flexShrink: 0,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  label: {
    fontSize: 10.5,
    fontWeight: '500',
    flexShrink: 1,
  },
});
