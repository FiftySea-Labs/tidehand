import React from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { resolveInboxNavBadge } from '@tidehand/remote-protocol';
import type { TabletDomain } from '../features/navigation/tabletShell';
import { tMobile, translateMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { ClaspTideMark } from './ClaspTideMark';
import { Reicon, type ReiconName } from './Reicon';

interface RailDestination {
  domain: Exclude<TabletDomain, 'modal'>;
  icon: ReiconName;
  label: string;
  accessibilityLabel?: string;
  badge?: number;
  badgeDot?: boolean;
  testID: string;
}

/**
 * Calm 68pt leading Navigation Rail for iPad and Android Tablet (`medium` and `expanded`).
 * Follows TideHand Stone minimalist hierarchy: foreground-only Clasp Tide mark at top,
 * primary domains in the upper group, and Settings anchored at the bottom.
 */
export const TabletNavigationRail = React.memo(function TabletNavigationRail(props: {
  activeDomain: TabletDomain;
  language: MobileLanguage;
  pendingAttentionCount: number;
  inboxUnreadCount?: number;
  showLibrary: boolean;
  showProjects?: boolean;
  onSelectDomain: (domain: Exclude<TabletDomain, 'modal'>) => void;
}) {
  const { theme } = useMobileTheme();
  const insets = useSafeAreaInsets();
  const {
    activeDomain,
    language,
    pendingAttentionCount,
    inboxUnreadCount = 0,
    showLibrary,
    showProjects = true,
    onSelectDomain,
  } = props;
  const inboxBadge = resolveInboxNavBadge({ actionable: pendingAttentionCount, unread: inboxUnreadCount });
  const inboxAccessibilityLabel = inboxBadge.count
    ? tMobile(language, 'inbox.badge.aria', { count: inboxBadge.count })
    : inboxBadge.dot
      ? tMobile(language, 'inbox.badge.unreadAria', { count: inboxBadge.unread })
      : translateMobile(language, 'tabInbox');

  const primaryDestinations: RailDestination[] = [
    {
      domain: 'sessions',
      icon: 'messageSquare',
      label: tMobile(language, 'mobile.base.tabSessions'),
      testID: 'tabletRail.sessions',
    },
    {
      domain: 'bots',
      icon: 'bots',
      label: translateMobile(language, 'tabBots'),
      testID: 'tabletRail.bots',
    },
    {
      domain: 'flows',
      icon: 'flows',
      label: translateMobile(language, 'tabFlows'),
      testID: 'tabletRail.flows',
    },
    ...(showProjects
      ? [
          {
            domain: 'projects' as const,
            icon: 'folder' as const,
            label: tMobile(language, 'mobile.projects.title'),
            testID: 'tabletRail.projects',
          },
        ]
      : []),
    {
      domain: 'schedules',
      icon: 'clock',
      label: tMobile(language, 'mobile.base.tabSchedules'),
      testID: 'tabletRail.schedules',
    },
    {
      domain: 'runs',
      icon: 'activity',
      label: tMobile(language, 'mobile.base.tabRuns'),
      testID: 'tabletRail.runs',
    },
    {
      domain: 'inbox',
      icon: 'inbox',
      label: translateMobile(language, 'tabInbox'),
      accessibilityLabel: inboxAccessibilityLabel,
      badge: inboxBadge.count,
      badgeDot: inboxBadge.dot,
      testID: 'tabletRail.inbox',
    },
  ];

  if (showLibrary) {
    primaryDestinations.push({
      domain: 'library',
      icon: 'library',
      label: tMobile(language, 'mobile.library.title'),
      testID: 'tabletRail.library',
    });
  }

  const settingsDestination: RailDestination = {
    domain: 'settings',
    icon: 'settings',
    label: translateMobile(language, 'tabSettings'),
    testID: 'tabletRail.settings',
  };

  function renderRailButton(item: RailDestination) {
    const active = activeDomain === item.domain;
    const tint = active ? theme.colors.accent : theme.colors.muted;
    return (
      <Pressable
        key={item.domain}
        testID={item.testID}
        accessibilityRole="button"
        accessibilityState={active ? { selected: true } : {}}
        accessibilityLabel={item.accessibilityLabel ?? item.label}
        onPress={() => {
          if (Platform.OS === 'ios') {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
          }
          onSelectDomain(item.domain);
        }}
        style={({ pressed }) => [
          styles.railItem,
          {
            backgroundColor: active ? theme.colors.selected : pressed ? theme.colors.quiet : 'transparent',
          },
        ]}
      >
        {active ? <View style={[styles.activeIndicator, { backgroundColor: theme.colors.accent }]} /> : null}
        <View style={styles.iconWrap}>
          <Reicon name={item.icon} color={tint} size={18} strokeWidth={active ? 1.75 : 1.5} />
          {item.badge !== undefined && item.badge > 0 ? (
            <View
              style={[
                styles.badge,
                {
                  backgroundColor: theme.colors.action,
                  borderColor: theme.colors.surface,
                },
              ]}
            >
              <Text style={[styles.badgeText, { color: theme.colors.onAction }]}>
                {item.badge > 99 ? '99+' : String(item.badge)}
              </Text>
            </View>
          ) : item.badgeDot ? (
            <View
              style={[
                styles.badgeDot,
                {
                  backgroundColor: theme.colors.action,
                  borderColor: theme.colors.surface,
                },
              ]}
            />
          ) : null}
        </View>
        <Text
          numberOfLines={1}
          adjustsFontSizeToFit
          minimumFontScale={0.78}
          style={[
            styles.label,
            {
              color: active ? theme.colors.text : theme.colors.muted,
              fontWeight: active ? '600' : '500',
            },
          ]}
        >
          {item.label}
        </Text>
      </Pressable>
    );
  }

  return (
    <View
      testID="tablet.navigationRail"
      style={[
        styles.rail,
        {
          width: 68 + Math.max(0, insets.left),
          paddingLeft: Math.max(0, insets.left),
          paddingTop: Math.max(insets.top, 12) + 8,
          paddingBottom: Math.max(insets.bottom, 12) + 8,
          backgroundColor: theme.colors.surface,
          borderRightColor: theme.colors.border,
        },
      ]}
    >
      <View style={styles.brandSlot}>
        <ClaspTideMark size={28} />
      </View>

      <View style={styles.primaryGroup}>{primaryDestinations.map(renderRailButton)}</View>

      <View style={styles.bottomGroup}>
        <View style={[styles.separator, { backgroundColor: theme.colors.border }]} />
        {renderRailButton(settingsDestination)}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  rail: {
    flex: 1,
    borderRightWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  brandSlot: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
  },
  primaryGroup: {
    flex: 1,
    width: '100%',
    alignItems: 'center',
    gap: 8,
  },
  bottomGroup: {
    width: '100%',
    alignItems: 'center',
    gap: 10,
  },
  separator: {
    width: 32,
    height: StyleSheet.hairlineWidth,
  },
  railItem: {
    width: 60,
    paddingVertical: 8,
    paddingHorizontal: 2,
    borderRadius: 14,
    borderCurve: 'continuous',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
    position: 'relative',
  },
  activeIndicator: {
    position: 'absolute',
    left: 2,
    top: 14,
    bottom: 14,
    width: 3,
    borderRadius: 2,
  },
  iconWrap: {
    width: 24,
    height: 24,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  badge: {
    position: 'absolute',
    top: -4,
    right: -8,
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    paddingHorizontal: 4,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1.5,
  },
  badgeText: {
    fontSize: 9.5,
    fontWeight: '700',
  },
  badgeDot: {
    position: 'absolute',
    top: -1,
    right: -3,
    width: 9,
    height: 9,
    borderRadius: 999,
    borderWidth: 1.5,
  },
  label: {
    fontSize: 10.5,
    letterSpacing: -0.1,
  },
});
