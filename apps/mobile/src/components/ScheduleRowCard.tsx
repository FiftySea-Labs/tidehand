import React from 'react';
import { Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { formatRemoteScheduleHuman } from '@tidehand/remote-protocol';
import type { MobileScheduleSummary } from '../features/flows/flowStore';
import {
  formatScheduleNextTime,
  resolveScheduleIssueBadge,
  type ScheduleTargetResolution,
} from '../features/schedules/schedulePresentation';
import { tMobile, translateMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { MobileBotAvatar, MobileFlowAvatar } from './EntityAvatar';
import { Reicon } from './Reicon';

function resolveLocalTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    return '';
  }
}

const LOCAL_TIME_ZONE = resolveLocalTimeZone();

/**
 * Shared schedule list row supporting both Phone grouped card rows (`variant="card"`)
 * and iPad Master sidebar rows (`variant="sidebar"`).
 *
 * Strictly distinguishes BOT vs Flow schedules via silhouette avatar grammar
 * (circular Tidekin vs rounded-square Flow badge) + explicit neutral target attribution
 * (`BOT · Name · In chat/Background` vs `Flow · Name`).
 */
export const ScheduleRowCard = React.memo(function ScheduleRowCard(props: {
  rule: MobileScheduleSummary;
  target: ScheduleTargetResolution;
  language: MobileLanguage;
  variant?: 'card' | 'sidebar';
  selected?: boolean;
  isFirst?: boolean;
  isLast?: boolean;
  allowToggle: boolean;
  onPress: (rule: MobileScheduleSummary) => void;
  onLongPress?: (rule: MobileScheduleSummary) => void;
  onToggle: (rule: MobileScheduleSummary) => void;
}) {
  const { theme } = useMobileTheme();
  const {
    rule,
    target,
    language,
    variant = 'card',
    selected = false,
    isFirst = false,
    isLast = false,
    allowToggle,
    onPress,
    onLongPress,
    onToggle,
  } = props;

  const isSidebar = variant === 'sidebar';
  const avatarSize = isSidebar ? 32 : 36;
  const paused = !rule.enabled;
  const humanLabel = formatRemoteScheduleHuman(rule, language);
  const nextLabel = rule.enabled ? formatScheduleNextTime(rule.nextAt, language) : null;
  const showTz = Boolean(rule.timeZone && LOCAL_TIME_ZONE && rule.timeZone !== LOCAL_TIME_ZONE);
  const issue = resolveScheduleIssueBadge(rule);

  const modeLabel = tMobile(
    language,
    target.mode === 'bot' ? 'mobile.flows.scheduleFilterBot' : 'mobile.flows.scheduleFilterFlow',
  );
  const targetLabel = target.missing ? tMobile(language, 'mobile.flows.scheduleTargetMissing') : target.targetName;
  const deliveryShort =
    target.mode === 'bot' && !target.missing
      ? tMobile(
          language,
          target.deliveryMode === 'conversation'
            ? 'mobile.flows.scheduleDeliveryConversation'
            : 'mobile.flows.scheduleDeliveryBackground',
        )
      : null;

  const targetLineParts = [
    modeLabel,
    targetLabel,
    deliveryShort,
    target.flowPaused ? tMobile(language, 'mobile.flows.scheduleFlowPaused') : null,
  ].filter(Boolean);

  const timingParts = [
    humanLabel,
    rule.enabled
      ? nextLabel
        ? `${translateMobile(language, 'scheduleNextRun')}: ${nextLabel}`
        : null
      : tMobile(language, 'common.state.paused'),
    !isSidebar && showTz ? rule.timeZone : null,
  ].filter(Boolean);

  const renderLeadingAvatar = () => {
    if (target.mode === 'bot') {
      if (target.bot) {
        return (
          <MobileBotAvatar
            bot={target.bot}
            size={avatarSize}
            state={paused ? 'offline' : 'idle'}
            cutoutColor={theme.colors.surface}
          />
        );
      }
      return (
        <View
          style={[
            styles.fallbackBotAvatar,
            {
              width: avatarSize,
              height: avatarSize,
              borderRadius: avatarSize / 2,
              backgroundColor: theme.colors.quiet,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Reicon name="bots" color={theme.colors.muted} size={16} boxSize={20} />
        </View>
      );
    }

    if (target.flow) {
      return (
        <MobileFlowAvatar
          flow={target.flow}
          size={avatarSize}
          state={paused || target.flowPaused ? 'offline' : 'idle'}
          cutoutColor={theme.colors.surface}
        />
      );
    }
    return (
      <View
        style={[
          styles.fallbackFlowAvatar,
          {
            width: avatarSize,
            height: avatarSize,
            borderRadius: Math.round(avatarSize * 0.28),
            backgroundColor: theme.colors.quiet,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <Reicon name="flows" color={theme.colors.muted} size={16} boxSize={20} />
      </View>
    );
  };

  return (
    <Pressable
      testID={`schedule.row.${rule.id}`}
      onPress={() => onPress(rule)}
      onLongPress={onLongPress ? () => onLongPress(rule) : undefined}
      style={({ pressed }) =>
        isSidebar
          ? [
              styles.sidebarRow,
              {
                backgroundColor: selected ? theme.colors.selected : pressed ? theme.colors.quiet : 'transparent',
                opacity: paused && !selected ? 0.72 : 1,
              },
            ]
          : [
              styles.cardRow,
              {
                backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
                borderColor: theme.colors.border,
                borderTopWidth: StyleSheet.hairlineWidth,
                borderLeftWidth: StyleSheet.hairlineWidth,
                borderRightWidth: StyleSheet.hairlineWidth,
                borderBottomWidth: isLast ? StyleSheet.hairlineWidth : 0,
                borderTopLeftRadius: isFirst ? 22 : 0,
                borderTopRightRadius: isFirst ? 22 : 0,
                borderBottomLeftRadius: isLast ? 22 : 0,
                borderBottomRightRadius: isLast ? 22 : 0,
                borderCurve: 'continuous',
              },
            ]
      }
    >
      {isSidebar ? (
        <View style={[styles.activeDot, { backgroundColor: selected ? theme.colors.accent : 'transparent' }]} />
      ) : null}

      {renderLeadingAvatar()}

      <View style={styles.body}>
        <Text
          style={{
            color: paused ? theme.colors.muted : theme.colors.text,
            fontSize: isSidebar ? 14 : theme.typography.base + 0.5,
            fontWeight: selected ? '600' : isSidebar ? '500' : '600',
          }}
          numberOfLines={1}
        >
          {rule.name}
        </Text>

        <Text
          style={{
            color: target.missing || target.flowPaused ? theme.colors.warningFg : theme.colors.textSecondary,
            fontSize: isSidebar ? 12 : 12.5,
            fontWeight: '500',
          }}
          numberOfLines={1}
        >
          {targetLineParts.join(' · ')}
        </Text>

        <View style={styles.metaRow}>
          <Text
            style={{
              color: theme.colors.muted,
              fontSize: isSidebar ? 11.5 : 12,
              fontVariant: ['tabular-nums'],
              flexShrink: 1,
            }}
            numberOfLines={1}
          >
            {timingParts.join(' · ')}
          </Text>
          {issue ? (
            <View style={styles.issueWrap}>
              <View
                style={[
                  styles.issueDot,
                  { backgroundColor: issue.tone === 'danger' ? theme.colors.danger : theme.colors.warning },
                ]}
              />
              <Text
                style={{
                  color: issue.tone === 'danger' ? theme.colors.dangerFg : theme.colors.warningFg,
                  fontSize: 11.5,
                  fontWeight: '600',
                }}
                numberOfLines={1}
              >
                {tMobile(language, issue.labelKey)}
              </Text>
            </View>
          ) : null}
        </View>
      </View>

      {allowToggle ? (
        <Switch
          value={rule.enabled}
          onValueChange={() => onToggle(rule)}
          trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
        />
      ) : null}
    </Pressable>
  );
});

const styles = StyleSheet.create({
  cardRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  sidebarRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 8,
    paddingVertical: 9,
    borderRadius: 12,
    borderCurve: 'continuous',
  },
  activeDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  fallbackBotAvatar: {
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  fallbackFlowAvatar: {
    borderWidth: StyleSheet.hairlineWidth,
    borderCurve: 'continuous',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  body: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
  },
  issueWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    flexShrink: 0,
  },
  issueDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
});
