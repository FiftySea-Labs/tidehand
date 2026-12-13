import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { MobileBotGroup } from '../../features/groups/groupChatStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';

/**
 * In-sheet group selection subview inside `BotEditorModal`.
 * Scales cleanly to any number of sidebar groups without wrapping chip sprawl.
 */
export function BotEditorGroupSubView(props: {
  language: MobileLanguage;
  groups: readonly MobileBotGroup[];
  selectedGroupId: string;
  busy: boolean;
  onSelect: (groupId: string) => void;
}) {
  const { theme } = useMobileTheme();

  const items: Array<{ id: string; label: string }> = [
    { id: '', label: tMobile(props.language, 'mobile.bots.ungrouped') },
    ...props.groups.map((g) => ({ id: g.id, label: g.name })),
  ];

  return (
    <ScrollView
      style={styles.scroll}
      contentContainerStyle={styles.scrollContent}
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
    >
      <View style={[styles.card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
        {items.map((item, idx) => {
          const active = props.selectedGroupId === item.id;
          return (
            <View key={item.id || '__ungrouped__'}>
              {idx > 0 ? <View style={[styles.divider, { backgroundColor: theme.colors.border }]} /> : null}
              <Pressable
                disabled={props.busy}
                onPress={() => props.onSelect(item.id)}
                testID={`botEditor.groupOption.${item.id || 'ungrouped'}`}
                accessibilityRole="radio"
                accessibilityState={{ selected: active }}
                style={({ pressed }) => [
                  styles.row,
                  active ? { backgroundColor: theme.colors.surfaceL2 } : null,
                  pressed ? styles.pressed : null,
                ]}
              >
                <Text
                  style={{
                    color: active ? theme.colors.text : theme.colors.textSecondary,
                    fontSize: 15,
                    fontWeight: active ? '600' : '400',
                    flex: 1,
                    minWidth: 0,
                  }}
                  numberOfLines={1}
                >
                  {item.label}
                </Text>
                {active ? <Reicon name="check" color={theme.colors.accent} size={16} boxSize={20} /> : null}
              </Pressable>
            </View>
          );
        })}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 32,
  },
  card: {
    borderRadius: 14,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 14,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    minHeight: 48,
    gap: 12,
  },
  pressed: {
    opacity: 0.72,
  },
});
