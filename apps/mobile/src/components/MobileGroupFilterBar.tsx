/**
 * Horizontal Group Filter Pill strip shared across Phone & Tablet Assistant and Flow lists.
 * Mirrors Desktop's `SidebarGroupFilterBar` mental model with touch-first horizontal scrolling,
 * `decide > fix > unread` semantic indicator dots, and neutral inverse active selection tokens.
 */

import React from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import type { MobileGroupFilterPillEntry } from '../features/groups/mobileListRedesignHelpers';
import { tMobile, type MobileLanguage } from '../i18n';
import type { MobileTheme } from '../theme/tokens';

export const MobileGroupFilterBar = React.memo(function MobileGroupFilterBar(props: {
  groups: readonly MobileGroupFilterPillEntry[];
  activeGroupId: string | null;
  onSelectGroup: (groupId: string | null) => void;
  language: MobileLanguage;
  theme: MobileTheme;
  /** Compact spacing for iPad sidebar master pane vs slightly taller touch targets on Phone. */
  compact?: boolean;
  /** Horizontal inset aligned to the parent list padding. */
  horizontalInset?: number;
  /** Optional max content width matching centered wide-phone layouts. */
  maxWidth?: number;
  testIDPrefix?: string;
}) {
  const {
    groups,
    activeGroupId,
    onSelectGroup,
    language,
    theme,
    compact = false,
    horizontalInset = 0,
    maxWidth,
    testIDPrefix = 'mobileGroupFilter',
  } = props;

  if (groups.length === 0) return null;

  const handleSelect = (nextId: string | null) => {
    if (Platform.OS === 'ios') {
      void Haptics.selectionAsync().catch(() => {});
    }
    onSelectGroup(nextId);
  };

  // Both Phone and Tablet master panes sit on `theme.colors.background`; use `surface` in Light
  // and `quiet` in Dark with a hairline border so inactive pills stay crisp across all 5 presets.
  const inactiveBg = theme.scheme === 'dark' ? theme.colors.quiet : theme.colors.surface;
  const inactiveBorder = theme.colors.border;

  return (
    <View
      accessibilityLabel={tMobile(language, 'common.list.filterByGroup')}
      style={[
        styles.wrap,
        compact ? styles.wrapCompact : styles.wrapPhone,
        maxWidth ? { maxWidth, alignSelf: 'center' } : null,
      ]}
    >
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={[styles.scrollContent, { paddingHorizontal: horizontalInset }]}
      >
        <Pressable
          testID={`${testIDPrefix}.all`}
          accessibilityRole="button"
          accessibilityState={{ selected: activeGroupId === null }}
          onPress={() => handleSelect(null)}
          style={({ pressed }) => [
            styles.pill,
            compact ? styles.pillCompact : styles.pillPhone,
            {
              backgroundColor:
                activeGroupId === null ? theme.colors.ctaNeutral : pressed ? theme.colors.selected : inactiveBg,
              borderColor: activeGroupId === null ? theme.colors.ctaNeutral : inactiveBorder,
            },
          ]}
        >
          <Text
            style={[
              styles.pillLabel,
              compact && styles.pillLabelCompact,
              {
                color: activeGroupId === null ? theme.colors.onCtaNeutral : theme.colors.textSecondary,
                fontWeight: activeGroupId === null ? '600' : '500',
              },
            ]}
            numberOfLines={1}
          >
            {tMobile(language, 'common.list.filterAll')}
          </Text>
        </Pressable>

        {groups.map((group) => {
          const active = activeGroupId === group.id;
          const dotColor =
            group.attentionTier === 'decide'
              ? theme.colors.warning
              : group.attentionTier === 'fix'
                ? theme.colors.danger
                : group.unreadCount > 0
                  ? theme.colors.action
                  : null;
          return (
            <Pressable
              key={group.id}
              testID={`${testIDPrefix}.${group.id}`}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              accessibilityLabel={
                group.unreadCount > 0
                  ? `${group.name}, ${tMobile(language, 'common.list.collapsedGroupUnread', { count: group.unreadCount })}`
                  : group.name
              }
              onPress={() => handleSelect(active ? null : group.id)}
              style={({ pressed }) => [
                styles.pill,
                compact ? styles.pillCompact : styles.pillPhone,
                {
                  backgroundColor: active ? theme.colors.ctaNeutral : pressed ? theme.colors.selected : inactiveBg,
                  borderColor: active ? theme.colors.ctaNeutral : inactiveBorder,
                },
              ]}
            >
              <Text
                style={[
                  styles.pillLabel,
                  compact && styles.pillLabelCompact,
                  {
                    color: active ? theme.colors.onCtaNeutral : theme.colors.textSecondary,
                    fontWeight: active ? '600' : '500',
                  },
                ]}
                numberOfLines={1}
              >
                {group.name}
              </Text>
              {dotColor && !active ? <View style={[styles.signalDot, { backgroundColor: dotColor }]} /> : null}
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
});

const styles = StyleSheet.create({
  wrap: {
    width: '100%',
  },
  wrapPhone: {
    paddingTop: 2,
    paddingBottom: 8,
  },
  wrapCompact: {
    paddingTop: 8,
    paddingBottom: 6,
  },
  scrollContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 164,
  },
  pillPhone: {
    height: 32,
    paddingHorizontal: 12,
  },
  pillCompact: {
    height: 28,
    paddingHorizontal: 10,
  },
  pillLabel: {
    fontSize: 13,
    flexShrink: 1,
  },
  pillLabelCompact: {
    fontSize: 12,
  },
  signalDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
});
