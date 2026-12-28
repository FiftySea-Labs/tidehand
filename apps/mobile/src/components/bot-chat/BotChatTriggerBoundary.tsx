import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import {
  formatCompactTurnTime,
  type AssistantBoundaryDecision,
  type MessageTriggerKind,
  type MessageTriggerMeta,
} from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon, type ReiconName } from '../Reicon';

const TRIGGER_KIND_I18N = {
  schedule: 'common.trigger.schedule',
  schedule_trial: 'common.trigger.scheduleTrial',
  schedule_push: 'common.trigger.schedulePush',
  proactive_heartbeat: 'common.trigger.proactiveHeartbeat',
  proactive_watcher: 'common.trigger.proactiveWatcher',
  proactive_notice: 'common.trigger.proactiveNotice',
  follow_up: 'common.trigger.followUp',
  delegation_wakeup: 'common.trigger.delegationWakeup',
} as const satisfies Record<MessageTriggerKind, string>;

const TRIGGER_KIND_ICON: Readonly<Record<MessageTriggerKind, ReiconName>> = {
  schedule: 'clock',
  schedule_trial: 'play',
  schedule_push: 'clock',
  proactive_heartbeat: 'sparkles',
  proactive_watcher: 'folder',
  proactive_notice: 'sparkles',
  follow_up: 'refresh',
  delegation_wakeup: 'bots',
};

export interface BotChatTriggerBoundaryProps {
  boundary: AssistantBoundaryDecision;
  language: MobileLanguage;
  timestampMs?: number;
  active?: boolean;
  /** When true (e.g. directly beneath `MobileUnreadDivider`), omit the redundant top hairline rule. */
  suppressTopDivider?: boolean;
  onPressTrigger?: (trigger: MessageTriggerMeta) => void;
}

/**
 * Frameless L1 turn boundary for Mobile 1:1 BOT conversations:
 * - Renders a hairline rule + single-line trigger attribution row (icon, trigger kind,
 *   source label, tabular-nums timestamp, and tap-to-inspect chevron) for automated turns.
 * - Falls back to a quiet hairline rule + timestamp divider when two non-automated
 *   assistant turns appear back-to-back.
 */
export const BotChatTriggerBoundary = React.memo(function BotChatTriggerBoundary(props: BotChatTriggerBoundaryProps) {
  const { theme } = useMobileTheme();
  const { boundary, language, timestampMs, active, suppressTopDivider, onPressTrigger } = props;

  if (!boundary.showBoundary) return null;

  const timeLabel = formatCompactTurnTime(timestampMs);

  if (boundary.trigger) {
    const trigger = boundary.trigger;
    const kindLabel = tMobile(language, TRIGGER_KIND_I18N[trigger.kind]);
    const displayLabel = trigger.label ? `${kindLabel} · ${trigger.label}` : kindLabel;
    const iconName = TRIGGER_KIND_ICON[trigger.kind];
    const interactive = Boolean(onPressTrigger);

    const rowContent = (
      <>
        <View style={styles.triggerLeft}>
          {active ? (
            <View style={[styles.liveDot, { backgroundColor: theme.colors.accent }]} testID="chat.triggerLiveDot" />
          ) : null}
          <Reicon name={iconName} color={active ? theme.colors.accent : theme.colors.muted} size={14} boxSize={16} />
          <Text
            style={[styles.triggerLabel, { color: theme.colors.textSecondary }]}
            numberOfLines={1}
            ellipsizeMode="tail"
          >
            {displayLabel}
          </Text>
        </View>
        {timeLabel || interactive ? (
          <View style={styles.triggerRight}>
            {timeLabel ? (
              <Text style={[styles.timeText, { color: theme.colors.muted }]} numberOfLines={1}>
                {timeLabel}
              </Text>
            ) : null}
            {interactive ? <Reicon name="chevronRight" color={theme.colors.muted} size={12} boxSize={14} /> : null}
          </View>
        ) : null}
      </>
    );

    return (
      <View
        style={[
          styles.triggerWrap,
          boundary.showDivider &&
            !suppressTopDivider && {
              marginTop: 6,
              paddingTop: 14,
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: theme.colors.border,
            },
        ]}
        testID={`chat.triggerBoundary.${trigger.kind}`}
      >
        {interactive ? (
          <Pressable
            onPress={() => onPressTrigger?.(trigger)}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={timeLabel ? `${displayLabel}, ${timeLabel}` : displayLabel}
            style={({ pressed }) => [styles.triggerRow, pressed && { opacity: 0.65 }]}
          >
            {rowContent}
          </Pressable>
        ) : (
          <View
            accessible
            accessibilityLabel={timeLabel ? `${displayLabel}, ${timeLabel}` : displayLabel}
            style={styles.triggerRow}
          >
            {rowContent}
          </View>
        )}
      </View>
    );
  }

  // Generic consecutive-assistant fallback boundary (quiet hairline + optional timestamp).
  // Omit when `MobileUnreadDivider` already provides the visual boundary directly above.
  if (suppressTopDivider) return null;
  return (
    <View style={styles.fallbackWrap} testID="chat.consecutiveAssistantDivider">
      <View style={[styles.hairline, { backgroundColor: theme.colors.border }]} />
      {timeLabel ? (
        <>
          <Text style={[styles.fallbackTime, { color: theme.colors.muted }]} numberOfLines={1}>
            {timeLabel}
          </Text>
          <View style={[styles.hairline, { backgroundColor: theme.colors.border }]} />
        </>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  triggerWrap: {
    marginBottom: 4,
  },
  triggerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    minHeight: 20,
  },
  triggerLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  liveDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  triggerLabel: {
    flexShrink: 1,
    fontSize: 12,
    fontWeight: '500',
    lineHeight: 16,
  },
  triggerRight: {
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  timeText: {
    fontSize: 11.5,
    fontWeight: '400',
    lineHeight: 16,
    fontVariant: ['tabular-nums'],
  },
  fallbackWrap: {
    marginTop: 6,
    marginBottom: 4,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  hairline: {
    flex: 1,
    height: StyleSheet.hairlineWidth,
  },
  fallbackTime: {
    fontSize: 11,
    fontWeight: '400',
    lineHeight: 14,
    fontVariant: ['tabular-nums'],
  },
});
