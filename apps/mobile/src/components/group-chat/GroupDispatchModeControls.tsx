import { Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import type { MobileGroupDispatchMode } from '../../features/groups/groupChatStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';

const HOP_OPTIONS = [2, 3, 4, 5] as const;

/**
 * Compact, zero-nested-box Turn order + Max hops + Dynamic handoff controls shared
 * by Mobile `GroupCreateModal` and `GroupInspectorModal`.
 */
export function GroupDispatchModeControls(props: {
  language: MobileLanguage;
  dispatchMode: MobileGroupDispatchMode;
  maxHops: number;
  allowHandoff: boolean;
  disabled?: boolean;
  onChangeDispatchMode: (next: MobileGroupDispatchMode) => void;
  onChangeMaxHops: (next: number) => void;
  onChangeAllowHandoff: (next: boolean) => void;
}) {
  const { theme } = useMobileTheme();
  const clampedHops = Math.min(5, Math.max(2, Math.trunc(props.maxHops || 4)));

  return (
    <View style={{ gap: 10 }}>
      <View style={{ gap: 6 }}>
        <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
          {tMobile(props.language, 'mobile.bots.turnOrder')}
        </Text>
        <View style={[styles.segTrack, { backgroundColor: theme.colors.quiet }]}>
          {(
            [
              ['parallel', tMobile(props.language, 'mobile.bots.dispatchParallel')],
              ['sequential', tMobile(props.language, 'mobile.bots.dispatchSequential')],
            ] as const
          ).map(([mode, label]) => {
            const active = props.dispatchMode === mode;
            return (
              <Pressable
                key={mode}
                disabled={props.disabled}
                onPress={() => props.onChangeDispatchMode(mode)}
                style={[styles.segBtn, { backgroundColor: active ? theme.colors.surface : 'transparent' }]}
              >
                <Text
                  style={{
                    color: active ? theme.colors.text : theme.colors.muted,
                    fontSize: 12.5,
                    fontWeight: active ? '600' : '500',
                  }}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {props.dispatchMode === 'sequential' || props.allowHandoff ? (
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
    </View>
  );
}

const styles = StyleSheet.create({
  segTrack: {
    flexDirection: 'row',
    borderRadius: 10,
    padding: 3,
    gap: 3,
  },
  segBtn: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 7,
    borderRadius: 8,
  },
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
