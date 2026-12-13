/**
 * Shared mobile list row & section chrome components for Phone & Tablet Assistant and Flow lists.
 * Enforces zero nested card boxes, semantic attention chips, single-line/two-line hierarchy
 * without static BOT bios or Flow goal paragraphs, and restrained UI-thread Reanimated transitions.
 */

import React, { useEffect } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import type { AvatarLiveState } from '@tidehand/avatar-kit';
import type { EntityAttentionEntry } from '@tidehand/remote-protocol';
import type { MobileBotSummary } from '../features/bots/botChatStore';
import type { MobileFlowSummary } from '../features/flows/flowStore';
import type { MobileGroupChat } from '../features/groups/groupChatStore';
import { formatMobileAttentionChip } from '../features/groups/mobileListPresentation';
import { formatMobileUnreadBadgeCount } from '../features/groups/mobileListRedesignHelpers';
import type { MobileRosterEntry } from '../features/groups/rosterLayout';
import { tMobile, type MobileLanguage } from '../i18n';
import { MOBILE_EASE_OUT, MOBILE_MOTION } from '../theme/motion';
import type { MobileTheme } from '../theme/tokens';
import { MobileBotAvatar, MobileFlowAvatar, MobileGroupAvatar } from './EntityAvatar';
import { Reicon } from './Reicon';
import { TactilePressable } from './TactilePressable';

/** Rotating chevron icon driven on UI thread (collapses to 0ms under Reduce Motion). */
export const MobileCollapsibleChevron = React.memo(function MobileCollapsibleChevron(props: {
  collapsed: boolean;
  color: string;
  size?: number;
  reduceMotion: boolean;
}) {
  const { collapsed, color, size = 14, reduceMotion } = props;
  const rotation = useSharedValue(collapsed ? 0 : 90);

  useEffect(() => {
    const target = collapsed ? 0 : 90;
    rotation.value = reduceMotion
      ? target
      : withTiming(target, { duration: MOBILE_MOTION.base, easing: MOBILE_EASE_OUT });
  }, [collapsed, reduceMotion, rotation]);

  const animStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${rotation.value}deg` }],
  }));

  return (
    <Animated.View style={animStyle}>
      <Reicon name="chevronRight" color={color} size={size} boxSize={16} />
    </Animated.View>
  );
});

/** Quiet top-of-list section header for the "Needs attention" section above Pinned. */
export const MobileAttentionSectionHeader = React.memo(function MobileAttentionSectionHeader(props: {
  label: string;
  count: number;
  hasDecide: boolean;
  theme: MobileTheme;
  compact?: boolean;
}) {
  const { label, count, hasDecide, theme, compact } = props;
  return (
    <View style={[styles.attentionHeaderRow, compact && styles.attentionHeaderCompact]}>
      <View
        style={[styles.attentionDot, { backgroundColor: hasDecide ? theme.colors.warning : theme.colors.danger }]}
      />
      <Text
        style={[styles.attentionHeaderLabel, { color: theme.colors.textSecondary, fontSize: compact ? 11.5 : 13 }]}
        numberOfLines={1}
      >
        {label}
      </Text>
      <Text style={[styles.attentionHeaderCount, { color: theme.colors.muted, fontSize: compact ? 11 : 12 }]}>
        {count}
      </Text>
    </View>
  );
});

/** Compact semantic Wait Chip (`Approve` / `Answer` / `Failed` / etc.). */
export const MobileWaitChip = React.memo(function MobileWaitChip(props: {
  attention: EntityAttentionEntry;
  language: MobileLanguage;
  theme: MobileTheme;
}) {
  const { attention, language, theme } = props;
  const isDecide = attention.tier === 'decide';
  return (
    <View style={[styles.waitChip, { backgroundColor: isDecide ? theme.colors.warningBg : theme.colors.dangerBg }]}>
      <Text
        style={[styles.waitChipText, { color: isDecide ? theme.colors.warningFg : theme.colors.dangerFg }]}
        numberOfLines={1}
      >
        {formatMobileAttentionChip(attention, language)}
      </Text>
    </View>
  );
});

/** Compact coral unread count pill (`99+` cap) right-aligned on the subtitle line (or inline on single-line rows). */
export const MobileUnreadBadge = React.memo(function MobileUnreadBadge(props: {
  count: number;
  language: MobileLanguage;
  theme: MobileTheme;
}) {
  const { count, language, theme } = props;
  const label = formatMobileUnreadBadgeCount(count);
  if (!label) return null;
  return (
    <View
      accessibilityLabel={tMobile(language, 'common.list.collapsedGroupUnread', { count })}
      style={[styles.unreadBadge, { backgroundColor: theme.colors.action }]}
    >
      <Text style={[styles.unreadBadgeText, { color: theme.colors.onAction }]} numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
});

/** Compact collapsed-folder unread count pill (`3 unread` / `3 条未读`). */
export const MobileCollapsedGroupUnreadPill = React.memo(function MobileCollapsedGroupUnreadPill(props: {
  count: number;
  language: MobileLanguage;
  theme: MobileTheme;
}) {
  const { count, language, theme } = props;
  if (!Number.isFinite(count) || count <= 0) return null;
  return (
    <View style={[styles.collapsedUnreadPill, { backgroundColor: theme.colors.accentWash }]}>
      <Text style={[styles.collapsedUnreadText, { color: theme.colors.accent }]} numberOfLines={1}>
        {tMobile(language, 'common.list.collapsedGroupUnread', { count })}
      </Text>
    </View>
  );
});

export const PhoneBotRosterRow = React.memo(function PhoneBotRosterRow(props: {
  entry: Extract<MobileRosterEntry, { kind: 'bot' }>;
  isFirst: boolean;
  isLast: boolean;
  avatarState: AvatarLiveState;
  attention?: EntityAttentionEntry;
  subtitle: string;
  timeLabel: string;
  unreadCount?: number;
  pinnedMark: boolean;
  readOnly: boolean;
  language: MobileLanguage;
  theme: MobileTheme;
  onPressBot: (botId: string, sessionId?: string) => void;
  onLongPressEntry: (entry: MobileRosterEntry) => void;
}) {
  const {
    entry,
    isFirst,
    isLast,
    avatarState,
    attention,
    subtitle,
    timeLabel,
    unreadCount = 0,
    pinnedMark,
    readOnly,
    language,
    theme,
  } = props;
  const bot = entry.bot;
  const showInlineUnread = !attention && !subtitle && unreadCount > 0;
  const showTitleMeta = Boolean(showInlineUnread || timeLabel);

  return (
    <Pressable
      onPress={() => props.onPressBot(bot.id, attention?.sessionId)}
      onLongPress={() => props.onLongPressEntry(entry)}
      style={({ pressed }) => [
        styles.phoneRow,
        styles.cardRowFrame,
        {
          backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
          borderColor: theme.colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
          borderBottomWidth: isLast ? StyleSheet.hairlineWidth : 0,
          borderTopLeftRadius: isFirst ? 22 : 0,
          borderTopRightRadius: isFirst ? 22 : 0,
          borderBottomLeftRadius: isLast ? 22 : 0,
          borderBottomRightRadius: isLast ? 22 : 0,
          marginBottom: isLast ? 14 : 0,
        },
      ]}
    >
      <MobileBotAvatar bot={bot} size={42} state={avatarState} cutoutColor={theme.colors.surface} />

      <View style={styles.rowCopy}>
        <View style={styles.titleLine}>
          <View style={styles.titleMain}>
            <Text
              style={{
                color: theme.colors.text,
                fontSize: theme.typography.base + 1.5,
                fontWeight: '600',
                flexShrink: 1,
              }}
              numberOfLines={1}
            >
              {bot.name}
            </Text>
            {pinnedMark ? <Reicon name="pin" color={theme.colors.muted} size={12} boxSize={14} /> : null}
            {readOnly ? (
              <Text
                style={{ color: theme.colors.muted, fontSize: 11, fontWeight: '600', flexShrink: 0 }}
                numberOfLines={1}
              >
                {tMobile(language, 'common.state.readOnly')}
              </Text>
            ) : null}
          </View>
          {attention ? (
            <MobileWaitChip attention={attention} language={language} theme={theme} />
          ) : showTitleMeta ? (
            <View style={styles.titleMeta}>
              {showInlineUnread ? <MobileUnreadBadge count={unreadCount} language={language} theme={theme} /> : null}
              {timeLabel ? <Text style={[styles.timeText, { color: theme.colors.muted }]}>{timeLabel}</Text> : null}
            </View>
          ) : null}
        </View>
        {subtitle ? (
          <View style={styles.subtitleLine}>
            <Text
              style={[
                styles.subtitleText,
                {
                  color: attention ? theme.colors.textSecondary : theme.colors.muted,
                  fontSize: theme.typography.base - 0.5,
                },
              ]}
              numberOfLines={1}
            >
              {subtitle}
            </Text>
            {!attention && unreadCount > 0 ? (
              <MobileUnreadBadge count={unreadCount} language={language} theme={theme} />
            ) : null}
          </View>
        ) : null}
      </View>
    </Pressable>
  );
});

export const PhoneGroupRosterRow = React.memo(function PhoneGroupRosterRow(props: {
  entry: Extract<MobileRosterEntry, { kind: 'group' }>;
  isFirst: boolean;
  isLast: boolean;
  members: readonly MobileBotSummary[];
  avatarState: AvatarLiveState;
  attention?: EntityAttentionEntry;
  subtitle: string;
  timeLabel: string;
  unreadCount?: number;
  pinnedMark: boolean;
  readOnly: boolean;
  language: MobileLanguage;
  theme: MobileTheme;
  onPressGroup: (groupId: string, sessionId?: string) => void;
  onLongPressEntry: (entry: MobileRosterEntry) => void;
}) {
  const {
    entry,
    isFirst,
    isLast,
    members,
    avatarState,
    attention,
    subtitle,
    timeLabel,
    unreadCount = 0,
    pinnedMark,
    readOnly,
    language,
    theme,
  } = props;
  const gc = entry.groupChat;
  const showInlineUnread = !attention && !subtitle && unreadCount > 0;
  const showTitleMeta = Boolean(showInlineUnread || timeLabel);

  return (
    <Pressable
      onPress={() => props.onPressGroup(gc.id, attention?.sessionId)}
      onLongPress={() => props.onLongPressEntry(entry)}
      style={({ pressed }) => [
        styles.phoneRow,
        styles.cardRowFrame,
        {
          backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
          borderColor: theme.colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
          borderBottomWidth: isLast ? StyleSheet.hairlineWidth : 0,
          borderTopLeftRadius: isFirst ? 22 : 0,
          borderTopRightRadius: isFirst ? 22 : 0,
          borderBottomLeftRadius: isLast ? 22 : 0,
          borderBottomRightRadius: isLast ? 22 : 0,
          marginBottom: isLast ? 14 : 0,
        },
      ]}
    >
      <MobileGroupAvatar
        members={members}
        fallbackId={gc.id}
        fallbackName={gc.name}
        size={42}
        state={avatarState}
        cutoutColor={theme.colors.surface}
      />

      <View style={styles.rowCopy}>
        <View style={styles.titleLine}>
          <View style={styles.titleMain}>
            <Text
              style={{
                color: theme.colors.text,
                fontSize: theme.typography.base + 1.5,
                fontWeight: '600',
                flexShrink: 1,
              }}
              numberOfLines={1}
            >
              {gc.name}
            </Text>
            {pinnedMark ? <Reicon name="pin" color={theme.colors.muted} size={12} boxSize={14} /> : null}
            <Text
              style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600', flexShrink: 0 }}
              numberOfLines={1}
            >
              {tMobile(language, 'mobile.bots.bots', { count: gc.memberBotIds.length })}
            </Text>
            {readOnly ? (
              <Text
                style={{ color: theme.colors.muted, fontSize: 11, fontWeight: '600', flexShrink: 0 }}
                numberOfLines={1}
              >
                {tMobile(language, 'common.state.readOnly')}
              </Text>
            ) : null}
          </View>
          {attention ? (
            <MobileWaitChip attention={attention} language={language} theme={theme} />
          ) : showTitleMeta ? (
            <View style={styles.titleMeta}>
              {showInlineUnread ? <MobileUnreadBadge count={unreadCount} language={language} theme={theme} /> : null}
              {timeLabel ? <Text style={[styles.timeText, { color: theme.colors.muted }]}>{timeLabel}</Text> : null}
            </View>
          ) : null}
        </View>
        {subtitle ? (
          <View style={styles.subtitleLine}>
            <Text
              style={[
                styles.subtitleText,
                {
                  color: attention ? theme.colors.textSecondary : theme.colors.muted,
                  fontSize: theme.typography.base - 0.5,
                },
              ]}
              numberOfLines={1}
            >
              {subtitle}
            </Text>
            {!attention && unreadCount > 0 ? (
              <MobileUnreadBadge count={unreadCount} language={language} theme={theme} />
            ) : null}
          </View>
        ) : null}
      </View>
    </Pressable>
  );
});

export const PhoneFlowListRow = React.memo(function PhoneFlowListRow(props: {
  flow: MobileFlowSummary;
  needsInput: boolean;
  runnable: boolean;
  isStarting: boolean;
  avatarState: AvatarLiveState;
  attention?: EntityAttentionEntry;
  pinnedMark: boolean;
  subtitle: string;
  isFirst: boolean;
  isLast: boolean;
  language: MobileLanguage;
  theme: MobileTheme;
  onOpen: (flowId: string, runId?: string) => void;
  onRun: (flow: MobileFlowSummary, needsInput: boolean) => void;
  onLongPress?: (flow: MobileFlowSummary) => void;
}) {
  const {
    flow,
    needsInput,
    runnable,
    isStarting,
    avatarState,
    attention,
    pinnedMark,
    subtitle,
    isFirst,
    isLast,
    language,
    theme,
    onOpen,
    onRun,
    onLongPress,
  } = props;
  const isLiveRunning = avatarState === 'working' || avatarState === 'thinking' || isStarting;

  return (
    <Pressable
      onPress={() => onOpen(flow.id, attention?.runId)}
      onLongPress={onLongPress ? () => onLongPress(flow) : undefined}
      style={({ pressed }) => [
        styles.flowRow,
        {
          backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
          borderColor: theme.colors.border,
          borderTopWidth: StyleSheet.hairlineWidth,
          borderBottomWidth: isLast ? StyleSheet.hairlineWidth : 0,
          borderTopLeftRadius: isFirst ? 22 : 0,
          borderTopRightRadius: isFirst ? 22 : 0,
          borderBottomLeftRadius: isLast ? 22 : 0,
          borderBottomRightRadius: isLast ? 22 : 0,
          borderCurve: 'continuous',
          marginBottom: isLast ? 14 : 0,
        },
      ]}
    >
      <MobileFlowAvatar flow={flow} size={40} state={avatarState} cutoutColor={theme.colors.surface} />

      <View style={styles.rowCopy}>
        <View style={styles.titleLine}>
          <Text
            style={{ color: theme.colors.text, fontSize: theme.typography.base + 1, fontWeight: '600', flexShrink: 1 }}
            numberOfLines={1}
          >
            {flow.name}
          </Text>
          {pinnedMark ? <Reicon name="pin" color={theme.colors.muted} size={12} boxSize={14} /> : null}
          {flow.paused ? (
            <Text style={{ color: theme.colors.warningFg, fontSize: 11, fontWeight: '600' }}>
              {tMobile(language, 'common.state.paused')}
            </Text>
          ) : null}
          {attention ? (
            <View style={styles.titleTrailing}>
              <MobileWaitChip attention={attention} language={language} theme={theme} />
            </View>
          ) : null}
        </View>
        {subtitle ? (
          <Text
            style={{
              color: attention ? theme.colors.textSecondary : theme.colors.muted,
              fontSize: theme.typography.base - 0.5,
              lineHeight: 18,
              marginTop: 3,
            }}
            numberOfLines={1}
          >
            {subtitle}
          </Text>
        ) : null}
      </View>

      {attention ? (
        <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
      ) : runnable ? (
        <TactilePressable
          scaleTo={0.94}
          onPress={(e) => {
            e.stopPropagation();
            if (isLiveRunning) {
              onOpen(flow.id, flow.latestRunId);
              return;
            }
            onRun(flow, needsInput);
          }}
          accessibilityLabel={tMobile(language, 'mobile.flows.run')}
          style={[
            styles.runCircleBtn,
            {
              backgroundColor: isLiveRunning ? theme.colors.action : theme.colors.quiet,
              borderColor: isLiveRunning ? theme.colors.action : theme.colors.border,
            },
          ]}
        >
          <Reicon
            name="play"
            color={isLiveRunning ? theme.colors.onAction : theme.colors.text}
            size={14}
            boxSize={18}
          />
        </TactilePressable>
      ) : (
        <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '500' }}>
          {tMobile(language, 'mobile.flows.viewOnly')}
        </Text>
      )}
    </Pressable>
  );
});

export const PhoneArchivedEntityRow = React.memo(function PhoneArchivedEntityRow(props: {
  name: string;
  subtitle: string;
  language: MobileLanguage;
  theme: MobileTheme;
  onRestore: () => void;
  onDelete: () => void;
}) {
  const { name, subtitle, language, theme, onRestore, onDelete } = props;
  return (
    <View style={[styles.archivedRow, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
      <View style={styles.rowCopy}>
        <Text style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '600' }} numberOfLines={1}>
          {name}
        </Text>
        <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
          {subtitle}
        </Text>
      </View>
      <View style={styles.archivedActions}>
        <Pressable onPress={onRestore} style={[styles.archivedBtn, { backgroundColor: theme.colors.quiet }]}>
          <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '500' }}>
            {tMobile(language, 'common.action.restore')}
          </Text>
        </Pressable>
        <Pressable onPress={onDelete} style={[styles.archivedBtn, { backgroundColor: theme.colors.dangerBg }]}>
          <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5, fontWeight: '500' }}>
            {tMobile(language, 'common.action.delete')}
          </Text>
        </Pressable>
      </View>
    </View>
  );
});

export type { MobileGroupChat };

const styles = StyleSheet.create({
  attentionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 6,
    paddingTop: 4,
    paddingBottom: 8,
  },
  attentionHeaderCompact: {
    paddingHorizontal: 10,
    paddingTop: 10,
    paddingBottom: 4,
  },
  attentionDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  attentionHeaderLabel: {
    fontWeight: '600',
    letterSpacing: 0.2,
  },
  attentionHeaderCount: {
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  waitChip: {
    flexShrink: 0,
    paddingHorizontal: 6,
    height: 19,
    borderRadius: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  waitChipText: {
    fontSize: 11,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  unreadBadge: {
    minWidth: 18,
    height: 18,
    borderRadius: 999,
    paddingHorizontal: 5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  unreadBadgeText: {
    fontSize: 11,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
    lineHeight: 13,
  },
  collapsedUnreadPill: {
    paddingHorizontal: 7,
    height: 19,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  collapsedUnreadText: {
    fontSize: 11,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  phoneRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 72,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  flowRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 72,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  cardRowFrame: {
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderRightWidth: StyleSheet.hairlineWidth,
    borderCurve: 'continuous',
  },
  rowCopy: {
    flex: 1,
    minWidth: 0,
    justifyContent: 'center',
    gap: 3,
  },
  titleLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minWidth: 0,
  },
  titleMain: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  titleMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  subtitleLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minWidth: 0,
  },
  subtitleText: {
    flex: 1,
    minWidth: 0,
    lineHeight: 19,
  },
  titleTrailing: {
    marginLeft: 'auto',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  timeText: {
    fontSize: 11.5,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
  },
  runCircleBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  archivedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    padding: 12,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: 8,
  },
  archivedActions: {
    flexDirection: 'row',
    gap: 8,
  },
  archivedBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
  },
});
