import { useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { normalizeScheduleChannelDelivery, type ScheduleChannelDelivery } from '@tidehand/remote-protocol';
import type { MobileChannelSummary } from '../../features/bots/controlAndInsightsStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';

export function useScheduleExternalDelivery(visible: boolean, listChannels: () => Promise<MobileChannelSummary[]>) {
  const [mode, setMode] = useState<'none' | 'bound_channel' | 'selected'>('none');
  const [selectedChannelIds, setSelectedChannelIds] = useState<string[]>([]);
  const [availableChannels, setAvailableChannels] = useState<MobileChannelSummary[]>([]);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    void listChannels()
      .then((items) => {
        if (!cancelled) {
          setAvailableChannels(items.filter((ch) => ch.enabled && (ch.hasOwnerDm ?? ch.ownerBound)));
        }
      })
      .catch(() => {
        if (!cancelled) setAvailableChannels([]);
      });
    return () => {
      cancelled = true;
    };
  }, [visible, listChannels]);

  const hydrate = useCallback((raw: unknown) => {
    const normalized = normalizeScheduleChannelDelivery(raw);
    setMode(normalized?.mode ?? 'none');
    setSelectedChannelIds(normalized?.mode === 'selected' ? normalized.channelIds : []);
  }, []);

  const reset = useCallback(() => {
    setMode('none');
    setSelectedChannelIds([]);
  }, []);

  const onChange = useCallback((nextMode: 'none' | 'bound_channel' | 'selected', nextIds: string[]) => {
    setMode(nextMode);
    setSelectedChannelIds(nextIds);
  }, []);

  const toPayload = useCallback(
    (targetMode: 'bot' | 'flow', deliveryMode: 'conversation' | 'background'): ScheduleChannelDelivery => {
      if (mode === 'bound_channel' && targetMode === 'bot' && deliveryMode === 'conversation') {
        return { mode: 'bound_channel' };
      }
      if (mode === 'selected' && selectedChannelIds.length > 0) {
        return { mode: 'selected', channelIds: selectedChannelIds };
      }
      return { mode: 'none' };
    },
    [mode, selectedChannelIds],
  );

  return { mode, selectedChannelIds, availableChannels, hydrate, reset, onChange, toPayload };
}

export function ScheduleExternalDeliverySection(props: {
  language: MobileLanguage;
  availableChannels: MobileChannelSummary[];
  mode: 'none' | 'bound_channel' | 'selected';
  selectedChannelIds: string[];
  onChange: (mode: 'none' | 'bound_channel' | 'selected', channelIds: string[]) => void;
}) {
  const { theme } = useMobileTheme();
  if (props.availableChannels.length === 0 && props.mode !== 'bound_channel') {
    return null;
  }
  const hasWeixinSelected =
    props.mode === 'selected' &&
    props.selectedChannelIds.some((id) =>
      props.availableChannels.some((ch) => ch.id === id && ch.platform === 'weixin'),
    );

  return (
    <View style={styles.container} testID="scheduleEditor.externalChannelsSection">
      <Text style={[styles.label, { color: theme.colors.muted }]}>
        {tMobile(props.language, 'mobile.flows.externalChannelPush')}
      </Text>
      <View style={styles.chipRow}>
        <Pressable
          onPress={() => props.onChange('none', [])}
          style={[
            styles.chip,
            {
              backgroundColor: props.mode === 'none' ? theme.colors.selected : theme.colors.quiet,
              borderColor: props.mode === 'none' ? theme.colors.accent : 'transparent',
            },
          ]}
        >
          <Text style={{ color: props.mode === 'none' ? theme.colors.accent : theme.colors.text, fontSize: 12 }}>
            {tMobile(props.language, 'mobile.flows.externalChannelAppOnly')}
          </Text>
        </Pressable>
        {props.mode === 'bound_channel' ? (
          <Pressable
            onPress={() => props.onChange('none', [])}
            style={[
              styles.chip,
              {
                backgroundColor: theme.colors.selected,
                borderColor: theme.colors.accent,
              },
            ]}
          >
            <Text style={{ color: theme.colors.accent, fontSize: 12 }}>
              {tMobile(props.language, 'mobile.flows.externalChannelBoundDm')}
            </Text>
          </Pressable>
        ) : null}
        {props.availableChannels.map((ch) => {
          const active = props.mode === 'selected' && props.selectedChannelIds.includes(ch.id);
          return (
            <Pressable
              key={ch.id}
              onPress={() => {
                const next = active
                  ? props.selectedChannelIds.filter((id) => id !== ch.id)
                  : Array.from(new Set([...props.selectedChannelIds, ch.id]));
                props.onChange(next.length > 0 ? 'selected' : 'none', next);
              }}
              style={[
                styles.chip,
                {
                  backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                  borderColor: active ? theme.colors.accent : 'transparent',
                },
              ]}
            >
              <Text style={{ color: active ? theme.colors.accent : theme.colors.text, fontSize: 12 }}>{ch.name}</Text>
            </Pressable>
          );
        })}
      </View>
      {hasWeixinSelected ? (
        <Text style={[styles.hint, { color: theme.colors.muted }]}>
          {tMobile(props.language, 'mobile.flows.externalChannelWeixinHint')}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: 8,
  },
  label: {
    fontSize: 12,
    fontWeight: '600',
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  chip: {
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  hint: {
    fontSize: 11.5,
    lineHeight: 16,
  },
});
