import React from 'react';
import { Alert, Platform, Pressable, type StyleProp, StyleSheet, Text, View, type ViewStyle } from 'react-native';
import * as Haptics from 'expo-haptics';
import type { AvatarLiveState } from '@tidehand/avatar-kit';
import type { EntityAttentionEntry } from '@tidehand/remote-protocol';
import { MobileBotAvatar, MobileFlowAvatar, MobileGroupAvatar } from '../../components/EntityAvatar';
import { MobilePinnedDock } from '../../components/MobilePinnedDock';
import {
  MobileAttentionSectionHeader,
  MobileCollapsedGroupUnreadPill,
  MobileCollapsibleChevron,
  MobileUnreadBadge,
  MobileWaitChip,
} from '../../components/MobileRosterRows';
import { Reicon } from '../../components/Reicon';
import { TactilePressable } from '../../components/TactilePressable';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import type { MobileBotSummary } from '../bots/botChatStore';
import type { MobileFlowSummary } from '../flows/flowStore';
import type { MobilePinnedDockItem } from '../groups/mobileListRedesignHelpers';
import type { MobileRosterEntry } from '../groups/rosterLayout';
import { HostModelReadinessStrip } from '../onboarding/HostModelReadinessStrip';
import type { MobileModelReadinessSummary } from '../onboarding/onboardingTypes';

export type RosterSectionChromeRowItem =
  | { kind: 'attentionHeader'; label: string; count: number; hasDecide: boolean }
  | { kind: 'sectionLabel'; label: string }
  | { kind: 'pinnedDock'; items: readonly MobilePinnedDockItem[] }
  | {
      kind: 'groupHeader';
      groupId: string;
      title: string;
      count: number;
      collapsed: boolean;
      unreadCount?: number;
      canManage?: boolean;
    };

function triggerLightHaptic() {
  if (Platform.OS === 'ios') {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {
      // Best-effort haptics
    });
  }
}

/** Shared section chrome renderer (`attentionHeader`, `sectionLabel`, `pinnedDock`, `groupHeader`). */
export const RosterSectionChromeRow = React.memo(function RosterSectionChromeRow(props: {
  item: RosterSectionChromeRowItem;
  variant: 'phone-bots' | 'phone-flows' | 'tablet-bots' | 'tablet-flows';
  language: MobileLanguage;
  theme: MobileTheme;
  pinnedDockTestIDPrefix: string;
  onPressPinnedItem: (item: MobilePinnedDockItem) => void;
  onLongPressPinnedItem?: (item: MobilePinnedDockItem) => void;
  onToggleGroupCollapsed: (groupId: string) => void;
  onManageGroups?: () => void;
}) {
  const {
    item,
    variant,
    language,
    theme,
    pinnedDockTestIDPrefix,
    onPressPinnedItem,
    onLongPressPinnedItem,
    onToggleGroupCollapsed,
    onManageGroups,
  } = props;
  const isTablet = variant === 'tablet-bots' || variant === 'tablet-flows';

  if (item.kind === 'attentionHeader') {
    return (
      <MobileAttentionSectionHeader
        label={item.label}
        count={item.count}
        hasDecide={item.hasDecide}
        theme={theme}
        compact={isTablet}
      />
    );
  }

  if (item.kind === 'sectionLabel') {
    if (variant === 'phone-bots') {
      return (
        <Text style={[styles.phoneBotsTitle, styles.phoneBotsSpacing, { color: theme.colors.muted }]}>
          {item.label}
        </Text>
      );
    }
    if (variant === 'phone-flows') {
      return (
        <View style={styles.phoneFlowsSectionLabel}>
          <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600', letterSpacing: 0.2 }}>
            {item.label}
          </Text>
        </View>
      );
    }
    return (
      <Text
        style={[
          styles.tabletSectionLabel,
          { paddingTop: variant === 'tablet-flows' ? 8 : 10, color: theme.colors.muted },
        ]}
        numberOfLines={1}
      >
        {item.label}
      </Text>
    );
  }

  if (item.kind === 'pinnedDock') {
    return (
      <MobilePinnedDock
        items={item.items}
        variant={isTablet ? 'tablet' : 'phone'}
        language={language}
        theme={theme}
        onPressItem={onPressPinnedItem}
        onLongPressItem={onLongPressPinnedItem}
        testIDPrefix={pinnedDockTestIDPrefix}
      />
    );
  }

  const unreadCount = item.unreadCount ?? 0;
  if (variant === 'phone-bots') {
    return (
      <View style={[styles.phoneBotsHeaderRow, styles.phoneBotsSpacing]}>
        <Pressable onPress={() => onToggleGroupCollapsed(item.groupId)} style={[styles.phoneBotsHeader, { flex: 1 }]}>
          <MobileCollapsibleChevron
            collapsed={item.collapsed}
            color={theme.colors.muted}
            size={14}
            reduceMotion={theme.reduceMotion}
          />
          <Text style={[styles.phoneBotsTitle, { color: theme.colors.muted }]} numberOfLines={1}>
            {item.title}
          </Text>
          {item.collapsed && unreadCount > 0 ? (
            <MobileCollapsedGroupUnreadPill count={unreadCount} language={language} theme={theme} />
          ) : null}
          <Text style={{ color: theme.colors.muted, fontSize: 12 }}>{item.count}</Text>
        </Pressable>
        {item.canManage && onManageGroups ? (
          <Pressable onPress={onManageGroups} hitSlop={8} style={{ padding: 2 }}>
            <Reicon name="moreHorizontal" color={theme.colors.muted} size={15} boxSize={18} />
          </Pressable>
        ) : null}
      </View>
    );
  }

  if (variant === 'phone-flows') {
    return (
      <Pressable onPress={() => onToggleGroupCollapsed(item.groupId)} style={styles.phoneFlowsGroupHeader}>
        <MobileCollapsibleChevron
          collapsed={item.collapsed}
          color={theme.colors.muted}
          size={13}
          reduceMotion={theme.reduceMotion}
        />
        <Text style={{ color: theme.colors.muted, fontSize: 12.5, fontWeight: '600', flex: 1 }} numberOfLines={1}>
          {item.title}
        </Text>
        <Text style={{ color: theme.colors.muted, fontSize: 12 }}>{item.count}</Text>
      </Pressable>
    );
  }

  return (
    <Pressable
      onPress={() => onToggleGroupCollapsed(item.groupId)}
      style={[styles.tabletGroupHeader, { gap: variant === 'tablet-flows' ? 5 : 4 }]}
    >
      <MobileCollapsibleChevron
        collapsed={item.collapsed}
        color={theme.colors.muted}
        size={13}
        reduceMotion={theme.reduceMotion}
      />
      <Text
        style={[
          styles.tabletGroupTitle,
          { fontSize: variant === 'tablet-flows' ? 12 : 11.5, color: theme.colors.muted },
        ]}
        numberOfLines={1}
      >
        {item.title}
      </Text>
      {item.collapsed && unreadCount > 0 ? (
        <MobileCollapsedGroupUnreadPill count={unreadCount} language={language} theme={theme} />
      ) : null}
      <Text style={{ fontSize: variant === 'tablet-flows' ? 11.5 : 11, fontWeight: '500', color: theme.colors.muted }}>
        {item.count}
      </Text>
    </Pressable>
  );
});

/** Shared header icon controls (Search, Plus/Sliders, optional Close Drawer) for Tablet master panes. */
export const TabletMasterHeaderActions = React.memo(function TabletMasterHeaderActions(props: {
  language: MobileLanguage;
  theme: MobileTheme;
  allowGlobalSearch: boolean;
  onOpenSearch: () => void;
  primaryAction?: { icon: 'plus' | 'sliders'; accessibilityLabel: string; onPress: () => void };
  onCloseDrawer?: () => void;
  buttonSize?: number;
}) {
  const { language, theme, allowGlobalSearch, onOpenSearch, primaryAction, onCloseDrawer, buttonSize = 32 } = props;
  const btnStyle = {
    width: buttonSize,
    height: buttonSize,
    borderRadius: buttonSize <= 30 ? 9 : 10,
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
  };
  return (
    <View style={styles.tabletHeaderActions}>
      {allowGlobalSearch ? (
        <Pressable
          onPress={onOpenSearch}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel={tMobile(language, 'mobile.bots.globalSearch')}
          style={({ pressed }) => [btnStyle, { backgroundColor: pressed ? theme.colors.selected : 'transparent' }]}
        >
          <Reicon name="search" color={theme.colors.textSecondary} size={17} />
        </Pressable>
      ) : null}
      {primaryAction ? (
        <Pressable
          onPress={primaryAction.onPress}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel={primaryAction.accessibilityLabel}
          style={({ pressed }) => [btnStyle, { backgroundColor: pressed ? theme.colors.selected : 'transparent' }]}
        >
          <Reicon
            name={primaryAction.icon}
            color={theme.colors.textSecondary}
            size={primaryAction.icon === 'plus' ? 18 : 16}
          />
        </Pressable>
      ) : null}
      {onCloseDrawer ? (
        <Pressable
          onPress={onCloseDrawer}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel={tMobile(language, 'common.action.close')}
          style={({ pressed }) => [btnStyle, { backgroundColor: pressed ? theme.colors.selected : 'transparent' }]}
        >
          <Reicon name="x" color={theme.colors.muted} size={16} />
        </Pressable>
      ) : null}
    </View>
  );
});

/** Shared Tablet master-pane row for BOTs and Group Chats. */
export const TabletRosterEntityRow = React.memo(function TabletRosterEntityRow(props: {
  entry: MobileRosterEntry;
  members?: readonly MobileBotSummary[];
  selected: boolean;
  avatarState: AvatarLiveState;
  attention?: EntityAttentionEntry;
  subtitle: string;
  timeLabel: string;
  unreadCount: number;
  pinnedMark: boolean;
  language: MobileLanguage;
  theme: MobileTheme;
  subLineStyle?: StyleProp<ViewStyle>;
  onPress: () => void;
  onLongPress: (entry: MobileRosterEntry) => void;
}) {
  const {
    entry,
    members = [],
    selected,
    avatarState,
    attention,
    subtitle,
    timeLabel,
    unreadCount,
    pinnedMark,
    language,
    theme,
    subLineStyle,
    onPress,
    onLongPress,
  } = props;
  const selectedRowBg = theme.scheme === 'dark' ? theme.colors.selected : theme.colors.surfaceL3;
  const pressedRowBg = theme.scheme === 'dark' ? theme.colors.raised : theme.colors.quiet;
  const showInlineUnread = !attention && !subtitle && unreadCount > 0;
  const showTitleMeta = Boolean(showInlineUnread || timeLabel);

  return (
    <Pressable
      testID={entry.kind === 'group' ? `tabletMaster.group.${entry.groupChat.id}` : `tabletMaster.bot.${entry.bot.id}`}
      onPress={() => {
        triggerLightHaptic();
        onPress();
      }}
      onLongPress={() => onLongPress(entry)}
      style={({ pressed }) => [
        styles.tabletRow,
        {
          backgroundColor: selected ? selectedRowBg : pressed ? pressedRowBg : 'transparent',
          borderColor: selected ? theme.colors.fieldBorder : 'transparent',
        },
      ]}
    >
      {selected ? <View style={[styles.tabletSelectedBar, { backgroundColor: theme.colors.accent }]} /> : null}
      {entry.kind === 'group' ? (
        <MobileGroupAvatar
          members={members}
          fallbackId={entry.groupChat.id}
          fallbackName={entry.groupChat.name}
          size={40}
          state={avatarState}
          cutoutColor={selected ? selectedRowBg : theme.colors.background}
        />
      ) : (
        <MobileBotAvatar
          bot={entry.bot}
          size={40}
          state={avatarState}
          hero={selected}
          cutoutColor={selected ? selectedRowBg : theme.colors.background}
        />
      )}
      <View style={styles.tabletRowBody}>
        <View style={styles.tabletRowTitleLine}>
          <View style={styles.tabletRowTitleMain}>
            <Text
              style={[styles.tabletRowTitle, { color: theme.colors.text, fontWeight: selected ? '600' : '500' }]}
              numberOfLines={1}
            >
              {entry.kind === 'group' ? entry.groupChat.name : entry.bot.name}
            </Text>
            {pinnedMark ? <Reicon name="pin" color={theme.colors.muted} size={11} boxSize={13} /> : null}
          </View>
          {attention ? (
            <MobileWaitChip attention={attention} language={language} theme={theme} />
          ) : showTitleMeta ? (
            <View style={styles.tabletRowTitleMeta}>
              {showInlineUnread ? <MobileUnreadBadge count={unreadCount} language={language} theme={theme} /> : null}
              {timeLabel ? (
                <Text style={[styles.tabletRowTime, { color: theme.colors.muted }]}>{timeLabel}</Text>
              ) : null}
            </View>
          ) : null}
        </View>
        {subtitle ? (
          <View style={subLineStyle ?? styles.tabletRowSubLine}>
            <Text
              style={[styles.tabletRowSub, { color: attention ? theme.colors.textSecondary : theme.colors.muted }]}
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

/** Shared Tablet master-pane row for Flows with quick-run button and live attention chip. */
export const TabletFlowRosterRow = React.memo(function TabletFlowRosterRow(props: {
  flow: MobileFlowSummary;
  selected: boolean;
  needsInput: boolean;
  runnable: boolean;
  avatarState: AvatarLiveState;
  attention?: EntityAttentionEntry;
  pinnedMark: boolean;
  subtitle: string;
  language: MobileLanguage;
  theme: MobileTheme;
  onSelectFlow: (flowId: string) => void;
  onOpenFlowRun: (flowId: string, runId: string) => void;
  onQuickRun: (flow: MobileFlowSummary, needsInput: boolean) => void;
  onLongPress?: (flow: MobileFlowSummary) => void;
}) {
  const {
    flow,
    selected,
    needsInput,
    runnable,
    avatarState,
    attention,
    pinnedMark,
    subtitle,
    language,
    theme,
    onSelectFlow,
    onOpenFlowRun,
    onQuickRun,
    onLongPress,
  } = props;
  const selectedRowBg = theme.scheme === 'dark' ? theme.colors.selected : theme.colors.surfaceL3;
  const pressedRowBg = theme.scheme === 'dark' ? theme.colors.raised : theme.colors.quiet;
  const isLiveRunning = avatarState === 'working' || avatarState === 'thinking';

  return (
    <Pressable
      testID={`tabletMaster.flow.${flow.id}`}
      onPress={() => {
        triggerLightHaptic();
        if (attention?.runId) onOpenFlowRun(flow.id, attention.runId);
        else onSelectFlow(flow.id);
      }}
      onLongPress={onLongPress ? () => onLongPress(flow) : undefined}
      style={({ pressed }) => [
        styles.tabletRow,
        {
          backgroundColor: selected ? selectedRowBg : pressed ? pressedRowBg : 'transparent',
          borderColor: selected ? theme.colors.fieldBorder : 'transparent',
        },
      ]}
    >
      {selected ? <View style={[styles.tabletSelectedBar, { backgroundColor: theme.colors.accent }]} /> : null}
      <MobileFlowAvatar
        flow={flow}
        size={40}
        state={avatarState}
        hero={selected}
        cutoutColor={selected ? selectedRowBg : theme.colors.background}
      />
      <View style={styles.tabletRowBody}>
        <View style={styles.tabletFlowTitleLine}>
          <Text
            style={[styles.tabletRowTitle, { color: theme.colors.text, fontWeight: selected ? '600' : '500' }]}
            numberOfLines={1}
          >
            {flow.name}
          </Text>
          {pinnedMark ? <Reicon name="pin" color={theme.colors.muted} size={11} boxSize={13} /> : null}
          {attention ? (
            <View style={styles.tabletFlowTrailing}>
              <MobileWaitChip attention={attention} language={language} theme={theme} />
            </View>
          ) : null}
        </View>
        {subtitle ? (
          <Text
            style={{ fontSize: 12, color: attention ? theme.colors.textSecondary : theme.colors.muted }}
            numberOfLines={1}
          >
            {subtitle}
          </Text>
        ) : null}
      </View>
      {attention ? (
        <Reicon name="chevronRight" color={theme.colors.muted} size={13} boxSize={16} />
      ) : runnable ? (
        <TactilePressable
          scaleTo={0.94}
          onPress={() => {
            if (isLiveRunning && flow.latestRunId) onOpenFlowRun(flow.id, flow.latestRunId);
            else onQuickRun(flow, needsInput);
          }}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel={tMobile(language, 'mobile.flows.run')}
          style={[
            styles.runMiniBtn,
            {
              backgroundColor: isLiveRunning
                ? theme.colors.action
                : theme.scheme === 'dark'
                  ? theme.colors.quiet
                  : theme.colors.surface,
              borderWidth: isLiveRunning ? 0 : StyleSheet.hairlineWidth,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Reicon
            name="play"
            color={isLiveRunning ? theme.colors.onAction : theme.colors.accent}
            size={13}
            boxSize={16}
          />
        </TactilePressable>
      ) : null}
    </Pressable>
  );
});

/** Shared Active / Archived filter bar for Phone and Tablet Flow rosters. */
export const FlowArchiveFilterBar = React.memo(function FlowArchiveFilterBar(props: {
  variant: 'phone' | 'tablet';
  flowFilter: 'active' | 'archived';
  activeCount: number;
  archivedCount: number;
  language: MobileLanguage;
  theme: MobileTheme;
  onSelectFilter: (next: 'active' | 'archived') => void;
}) {
  const { variant, flowFilter, activeCount, archivedCount, language, theme, onSelectFilter } = props;
  if (archivedCount === 0) return null;
  const items = [
    ['active', tMobile(language, 'mobile.flows.filterActive'), activeCount],
    ['archived', tMobile(language, 'mobile.flows.filterArchived'), archivedCount],
  ] as const;

  return (
    <View style={variant === 'tablet' ? styles.tabletFilterBar : styles.phoneFilterBar}>
      {items.map(([key, label, count]) => {
        const selected = flowFilter === key;
        const isTablet = variant === 'tablet';
        return (
          <Pressable
            key={key}
            testID={isTablet ? `tabletFlows.filter.${key}` : undefined}
            onPress={() => onSelectFilter(key)}
            style={{
              paddingHorizontal: isTablet ? 10 : 12,
              paddingVertical: isTablet ? 4 : 5,
              borderRadius: 999,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: isTablet
                ? selected
                  ? theme.colors.ctaNeutral
                  : theme.colors.border
                : selected
                  ? theme.colors.accent
                  : 'transparent',
              backgroundColor: isTablet
                ? selected
                  ? theme.colors.ctaNeutral
                  : theme.scheme === 'dark'
                    ? theme.colors.quiet
                    : theme.colors.surface
                : selected
                  ? theme.colors.selected
                  : theme.colors.quiet,
            }}
          >
            <Text
              style={{
                color: isTablet
                  ? selected
                    ? theme.colors.onCtaNeutral
                    : theme.colors.textSecondary
                  : selected
                    ? theme.colors.accent
                    : theme.colors.muted,
                fontSize: isTablet ? 12 : 12.5,
                fontWeight: isTablet || selected ? '600' : '500',
                fontVariant: isTablet ? ['tabular-nums'] : undefined,
              }}
            >
              {`${label} (${count})`}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
});

/** Shared HostModelReadinessStrip wiring used by Phone BOTs and Flows tabs. */
export const RosterModelReadinessStrip = React.memo(function RosterModelReadinessStrip(props: {
  readiness: MobileModelReadinessSummary | null;
  language: MobileLanguage;
  ownerAccess: boolean;
  hostName?: string;
  connectHostFreeOpenCode: () => Promise<unknown>;
  fetchModelReadiness: () => Promise<MobileModelReadinessSummary | null>;
  openDesktopSettings: (path: string) => Promise<void>;
  setModelReadiness: (next: MobileModelReadinessSummary | null) => void;
}) {
  const {
    readiness,
    language,
    ownerAccess,
    hostName,
    connectHostFreeOpenCode,
    fetchModelReadiness,
    openDesktopSettings,
    setModelReadiness,
  } = props;
  return (
    <HostModelReadinessStrip
      readiness={readiness}
      language={language}
      ownerAccess={ownerAccess}
      hostName={hostName}
      onStartFree={async () => {
        await connectHostFreeOpenCode();
        setModelReadiness(await fetchModelReadiness());
      }}
      onOpenMacSettings={() => openDesktopSettings('settings/models')}
      onModelConnected={() => {
        void fetchModelReadiness().then((next) => setModelReadiness(next));
      }}
      onNotice={(msg) => Alert.alert(msg)}
    />
  );
});

/** Shared Phone empty-roster state with optional guided/manual creation CTAs. */
export const PhoneRosterEmptyState = React.memo(function PhoneRosterEmptyState(props: {
  title: string;
  subtitle: string;
  canCreate: boolean;
  language: MobileLanguage;
  theme: MobileTheme;
  onDescribeCreate: () => void;
  onManualCreate: () => void;
  topSlot?: React.ReactNode;
}) {
  const { title, subtitle, canCreate, language, theme, onDescribeCreate, onManualCreate, topSlot } = props;
  return (
    <View style={styles.phoneEmptyWrap}>
      {topSlot}
      <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '600', textAlign: 'center' }}>{title}</Text>
      <Text style={{ color: theme.colors.muted, fontSize: theme.typography.base, textAlign: 'center' }}>
        {subtitle}
      </Text>
      {canCreate ? (
        <View style={styles.emptyActionRow}>
          <Pressable
            onPress={onDescribeCreate}
            style={[styles.emptyPrimaryBtn, { backgroundColor: theme.colors.action }]}
          >
            <Reicon name="sparkles" color={theme.colors.onAction} size={14} boxSize={16} />
            <Text style={{ color: theme.colors.onAction, fontSize: 13.5, fontWeight: '600' }}>
              {tMobile(language, 'mobile.onboarding.describeCreateBtn')}
            </Text>
          </Pressable>
          <Pressable
            onPress={onManualCreate}
            style={[
              styles.emptySecondaryBtn,
              { borderColor: theme.colors.border, backgroundColor: theme.colors.surface },
            ]}
          >
            <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '500' }}>
              {tMobile(language, 'mobile.onboarding.fromTemplateOrBlankBtn')}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  phoneBotsHeaderRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  phoneBotsSpacing: { marginTop: 4, marginBottom: 8 },
  phoneBotsHeader: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 4 },
  phoneBotsTitle: { fontSize: 13, fontWeight: '600' },
  phoneFlowsSectionLabel: { paddingHorizontal: 6, paddingTop: 12, paddingBottom: 6 },
  phoneFlowsGroupHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 6,
    paddingTop: 14,
    paddingBottom: 6,
  },
  tabletSectionLabel: {
    fontSize: 11,
    fontWeight: '600',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
    paddingHorizontal: 10,
    paddingBottom: 4,
  },
  tabletGroupHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingTop: 10,
    paddingBottom: 4,
  },
  tabletGroupTitle: { fontWeight: '600', flex: 1 },
  tabletHeaderActions: { flexDirection: 'row', alignItems: 'center', gap: 2, flexShrink: 0 },
  tabletFilterBar: { flexDirection: 'row', gap: 6, paddingHorizontal: 14, paddingBottom: 8 },
  phoneFilterBar: { flexDirection: 'row', gap: 8 },
  tabletRow: {
    position: 'relative',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 62,
    paddingVertical: 10,
    paddingHorizontal: 10,
    borderRadius: 12,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
  },
  tabletSelectedBar: { position: 'absolute', left: 0, top: 12, bottom: 12, width: 3, borderRadius: 2 },
  tabletRowBody: { flex: 1, minWidth: 0, justifyContent: 'center', gap: 2 },
  tabletRowTitleLine: { flexDirection: 'row', alignItems: 'center', gap: 8, minWidth: 0 },
  tabletRowTitleMain: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 5 },
  tabletRowTitleMeta: { flexDirection: 'row', alignItems: 'center', gap: 5, flexShrink: 0 },
  tabletRowTitle: { fontSize: 14, flexShrink: 1 },
  tabletRowTime: { fontSize: 11, fontWeight: '500', fontVariant: ['tabular-nums'] },
  tabletRowSubLine: { flexDirection: 'row', alignItems: 'center', gap: 8, minWidth: 0 },
  tabletRowSub: { flex: 1, minWidth: 0, fontSize: 12, lineHeight: 18 },
  tabletFlowTitleLine: { flexDirection: 'row', alignItems: 'center', gap: 5, minWidth: 0 },
  tabletFlowTrailing: { marginLeft: 'auto', flexDirection: 'row', alignItems: 'center', flexShrink: 0 },
  runMiniBtn: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  phoneEmptyWrap: { alignItems: 'center', paddingVertical: 56 },
  emptyActionRow: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 10, marginTop: 8 },
  emptyPrimaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 999,
  },
  emptySecondaryBtn: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
