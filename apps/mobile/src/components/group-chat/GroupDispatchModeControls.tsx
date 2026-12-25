import { Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';

const HOP_OPTIONS = [2, 3, 4, 5] as const;

/**
 * Compact, zero-nested-box BOT-to-BOT `@mention` relay toggle + Max steps controls shared
 * by Mobile `GroupCreateModal` and `GroupInspectorModal`.
 */
export function GroupDispatchModeControls(props: {
  language: MobileLanguage;
  maxHops: number;
  allowHandoff: boolean;
  disabled?: boolean;
  onChangeMaxHops: (next: number) => void;
  onChangeAllowHandoff: (next: boolean) => void;
}) {
  const { theme } = useMobileTheme();
  const clampedHops = Math.min(5, Math.max(2, Math.trunc(props.maxHops || 4)));

  return (
    <View style={{ gap: 10 }}>
      <View style={styles.switchRow}>
        <Text style={{ color: theme.colors.textSecondary, fontSize: 13, flex: 1, lineHeight: 18 }}>
          {tMobile(props.language, 'mobile.bots.allowBotHandoff')}
        </Text>
        <Switch
          disabled={props.disabled}
          value={props.allowHandoff}
          onValueChange={props.onChangeAllowHandoff}
          trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
        />
      </View>

      {props.allowHandoff ? (
        <View style={styles.inlineRow}>
          <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
            {tMobile(props.language, 'mobile.bots.maxHops')}
          </Text>
          <View style={styles.chipRow}>
            {HOP_OPTIONS.map((count) => {
              const active = clampedHops === count;
              return (
                <Pressable
                  key={count}
                  disabled={props.disabled}
                  onPress={() => props.onChangeMaxHops(count)}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                      borderColor: active ? theme.colors.accent : 'transparent',
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.accent : theme.colors.textSecondary,
                      fontSize: 12,
                      fontWeight: active ? '600' : '500',
                      fontVariant: ['tabular-nums'],
                    }}
                  >
                    {tMobile(props.language, 'mobile.bots.maxHopsOption', { count })}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  inlineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    flexShrink: 1,
    justifyContent: 'flex-end',
    gap: 6,
  },
  chip: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
});
