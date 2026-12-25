import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { formatRemoteScheduleHuman } from '@tidehand/remote-protocol';
import type { MobileScheduleSummary } from '../features/flows/flowStore';
import {
  formatScheduleNextTime,
  resolveScheduleArchivedReasonKey,
  resolveScheduleIssueBadge,
  type ScheduleTargetResolution,
} from '../features/schedules/schedulePresentation';
import { tMobile, translateMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { CompactSwitch } from './CompactSwitch';
import { MobileBotAvatar, MobileFlowAvatar } from './EntityAvatar';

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
 * (transparent companion vs rounded-square Flow badge) + explicit neutral target attribution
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
  toggleDisabled?: boolean;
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
    toggleDisabled = false,
    onPress,
    onLongPress,
    onToggle,
  } = props;

  const isSidebar = variant === 'sidebar';
  const avatarSize = isSidebar ? 30 : 34;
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
    typeof rule.maxRuns === 'number'
      ? tMobile(language, 'mobile.flows.scheduleRunsProgress', {
          completed: rule.completedRuns ?? 0,
          max: rule.maxRuns,
        })
      : null,
    rule.archived
      ? tMobile(language, resolveScheduleArchivedReasonKey(rule))
      : rule.enabled
        ? nextLabel
          ? `${translateMobile(language, 'scheduleNextRun')}: ${nextLabel}`
          : null
        : rule.terminalIssue
          ? null
          : tMobile(language, 'common.state.paused'),
    !isSidebar && showTz ? rule.timeZone : null,
  ].filter(Boolean);

  const identity = { id: target.targetId, name: target.targetName };
  const avatar =
    target.mode === 'bot' ? (
      <MobileBotAvatar bot={target.bot ?? identity} size={avatarSize} state={paused ? 'offline' : 'idle'} />
    ) : (
      <MobileFlowAvatar
        flow={target.flow ?? identity}
        size={avatarSize}
        state={paused || target.flowPaused ? 'offline' : 'idle'}
      />
    );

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
                borderTopLeftRadius: isFirst ? 16 : 0,
                borderTopRightRadius: isFirst ? 16 : 0,
                borderBottomLeftRadius: isLast ? 16 : 0,
                borderBottomRightRadius: isLast ? 16 : 0,
                borderCurve: 'continuous',
              },
            ]
      }
    >
      {isSidebar ? (
        <View style={[styles.activeDot, { backgroundColor: selected ? theme.colors.accent : 'transparent' }]} />
      ) : null}

      {avatar}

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

      {allowToggle && !rule.archived && !rule.terminalIssue ? (
        <CompactSwitch
          testID={`schedule.toggle.${rule.id}`}
          size="sm"
          accessibilityLabel={rule.name}
          value={rule.enabled}
          disabled={toggleDisabled}
          onValueChange={() => onToggle(rule)}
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
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  sidebarRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 10,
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
