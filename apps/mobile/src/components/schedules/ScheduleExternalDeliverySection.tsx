import { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import {
  normalizeScheduleChannelDelivery,
  type ScheduleChannelDelivery,
  type ScheduleChannelDeliveryReceipt,
} from '@tidehand/remote-protocol';
import type { MobileChannelSummary } from '../../features/bots/controlAndInsightsStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';

export function resolveLocalTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
}

export function useScheduleExternalDelivery(
  visible: boolean,
  listChannels: () => Promise<MobileChannelSummary[]>,
  options: {
    ruleId?: string;
    ruleChannelDelivery?: unknown;
    mode: 'bot' | 'flow';
    deliveryMode: 'conversation' | 'background';
    sessionId: string;
    sessions: ReadonlyArray<{ id: string; purpose?: string }>;
  },
) {
  const [mode, setMode] = useState<'none' | 'bound_channel' | 'selected'>('none');
  const [selectedChannelIds, setSelectedChannelIds] = useState<string[]>([]);
  const [availableChannels, setAvailableChannels] = useState<MobileChannelSummary[]>([]);
  const [allChannels, setAllChannels] = useState<MobileChannelSummary[]>([]);
  const [touched, setTouched] = useState(false);

  const isSelectedSessionChannel = useMemo(
    () =>
      options.mode === 'bot' &&
      options.deliveryMode === 'conversation' &&
      options.sessions.some((s) => s.id === options.sessionId && s.purpose === 'channel'),
    [options.mode, options.deliveryMode, options.sessions, options.sessionId],
  );

  useEffect(() => {
    if (!visible) return;
    const normalized = normalizeScheduleChannelDelivery(options.ruleChannelDelivery);
    setTouched(false);
    setMode(normalized?.mode ?? 'none');
    setSelectedChannelIds(normalized?.mode === 'selected' ? normalized.channelIds : []);
  }, [visible, options.ruleId, options.ruleChannelDelivery]);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    void listChannels()
      .then((items) => {
        if (!cancelled) {
          setAllChannels(items);
          setAvailableChannels(items.filter((ch) => ch.enabled && (ch.hasOwnerDm ?? ch.ownerBound)));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setAllChannels([]);
          setAvailableChannels([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [visible, listChannels]);

  useEffect(() => {
    if (!visible || touched) return;
    if (isSelectedSessionChannel && !options.ruleChannelDelivery) {
      setMode('bound_channel');
    }
  }, [visible, touched, isSelectedSessionChannel, options.ruleChannelDelivery]);

  const onChange = useCallback((nextMode: 'none' | 'bound_channel' | 'selected', nextIds: string[]) => {
    setTouched(true);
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

  return {
    mode,
    selectedChannelIds,
    availableChannels,
    allChannels,
    isSelectedSessionChannel,
    onChange,
    toPayload,
  };
}

export function ScheduleExternalDeliverySection(props: {
  language: MobileLanguage;
  availableChannels: MobileChannelSummary[];
  allChannels?: MobileChannelSummary[];
  isSelectedSessionChannel?: boolean;
  mode: 'none' | 'bound_channel' | 'selected';
  selectedChannelIds: string[];
  onChange: (mode: 'none' | 'bound_channel' | 'selected', channelIds: string[]) => void;
}) {
  const { theme } = useMobileTheme();
  const unavailableSelected = useMemo(() => {
    const pushable = new Set(props.availableChannels.map((ch) => ch.id));
    const byId = new Map((props.allChannels ?? props.availableChannels).map((ch) => [ch.id, ch]));
    return props.selectedChannelIds
      .filter((id) => !pushable.has(id))
      .map((id) => {
        const known = byId.get(id);
        return { id, name: known?.name || known?.platform || id, platform: known?.platform };
      });
  }, [props.availableChannels, props.allChannels, props.selectedChannelIds]);

  const showBoundOption = Boolean(props.isSelectedSessionChannel || props.mode === 'bound_channel');
  if (props.availableChannels.length === 0 && unavailableSelected.length === 0 && !showBoundOption) {
    return null;
  }
  const hasWeixinSelected =
    props.mode === 'selected' &&
    props.selectedChannelIds.some((id) =>
      (props.allChannels ?? props.availableChannels).some((ch) => ch.id === id && ch.platform === 'weixin'),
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
        {showBoundOption ? (
          <Pressable
            onPress={() =>
              props.mode === 'bound_channel' ? props.onChange('none', []) : props.onChange('bound_channel', [])
            }
            style={[
              styles.chip,
              {
                backgroundColor: props.mode === 'bound_channel' ? theme.colors.selected : theme.colors.quiet,
                borderColor: props.mode === 'bound_channel' ? theme.colors.accent : 'transparent',
              },
            ]}
          >
            <Text
              style={{
                color: props.mode === 'bound_channel' ? theme.colors.accent : theme.colors.text,
                fontSize: 12,
              }}
            >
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
        {unavailableSelected.map((ch) => (
          <Pressable
            key={ch.id}
            onPress={() => {
              const next = props.selectedChannelIds.filter((id) => id !== ch.id);
              props.onChange(next.length > 0 ? 'selected' : 'none', next);
            }}
            style={[
              styles.chip,
              {
                backgroundColor: theme.colors.selected,
                borderColor: theme.colors.accent,
              },
            ]}
          >
            <Text style={{ color: theme.colors.accent, fontSize: 12 }}>
              {tMobile(props.language, 'common.channelDelivery.unavailableChannel', { name: ch.name })}
            </Text>
          </Pressable>
        ))}
      </View>
      {hasWeixinSelected ? (
        <Text style={[styles.hint, { color: theme.colors.muted }]}>
          {tMobile(props.language, 'mobile.flows.externalChannelWeixinHint')}
        </Text>
      ) : null}
    </View>
  );
}

function resolveMobileDeliveryErrorKey(errorCode?: string) {
  switch (errorCode) {
    case 'WEIXIN_REPLY_WINDOW_EXPIRED':
      return 'common.channelDelivery.errWeixinWindow' as const;
    case 'WEIXIN_SESSION_EXPIRED':
      return 'common.channelDelivery.errWeixinSession' as const;
    case 'CHANNEL_NOT_CONNECTED':
    case 'CHANNEL_DISABLED':
      return 'common.channelDelivery.errNotConnected' as const;
    case 'CHANNEL_REBOUND':
      return 'common.channelDelivery.errRebound' as const;
    default:
      return 'common.channelDelivery.errGeneric' as const;
  }
}

export function ScheduleDeliveryReceiptsRow(props: {
  language: MobileLanguage;
  deliveries?: ScheduleChannelDeliveryReceipt[];
}) {
  const { theme } = useMobileTheme();
  if (!props.deliveries?.length) return null;
  return (
    <View style={styles.receiptList}>
      {props.deliveries.map((delivery) => {
        const chName = delivery.channelName || delivery.platform || delivery.channelId;
        const dotColor =
          delivery.status === 'failed'
            ? theme.colors.danger
            : delivery.status === 'sending'
              ? theme.colors.warning
              : theme.colors.success;
        const text =
          delivery.status === 'failed'
            ? tMobile(props.language, 'common.channelDelivery.failed', {
                channel: chName,
                reason: tMobile(props.language, resolveMobileDeliveryErrorKey(delivery.errorCode)),
              })
            : delivery.status === 'sending'
              ? tMobile(props.language, 'common.channelDelivery.sending', { channel: chName })
              : tMobile(props.language, 'common.channelDelivery.sent', { channel: chName });
        return (
          <View key={`${delivery.channelId}:${delivery.status}`} style={styles.receiptItem}>
            <View style={[styles.receiptDot, { backgroundColor: dotColor }]} />
            <Text style={[styles.receiptText, { color: theme.colors.muted }]} numberOfLines={2}>
              {text}
            </Text>
          </View>
        );
      })}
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
  receiptList: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 4,
    marginTop: 2,
  },
  receiptItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginRight: 8,
  },
  receiptDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  receiptText: {
    fontSize: 11.5,
    lineHeight: 16,
  },
});
