/**
 * Responsive 48px Pinned Companion Dock shared across Phone & Tablet Assistant and Flow lists.
 * - Phone: 4-column touch grid (adapts to 3 on narrow / 5 on wide) with tap-to-open and long-press sheet.
 * - iPad: 3-column sidebar dock (adapts to 2/4 by master pane width) with elevated selected tile feedback.
 * - Displays top-right unread count pill on avatars while keeping 7-state live micro-badges at bottom-right.
 */

import React, { useCallback, useState } from 'react';
import { type LayoutChangeEvent, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import {
  formatMobileUnreadBadgeCount,
  resolveMobilePinnedDockColumns,
  type MobilePinnedDockItem,
  type MobilePinnedDockVariant,
} from '../features/groups/mobileListRedesignHelpers';
import { tMobile, type MobileLanguage } from '../i18n';
import type { MobileTheme } from '../theme/tokens';
import { MobileBotAvatar, MobileFlowAvatar, MobileGroupAvatar } from './EntityAvatar';

export type { MobilePinnedDockItem };

export const MobilePinnedDock = React.memo(function MobilePinnedDock(props: {
  items: readonly MobilePinnedDockItem[];
  variant: MobilePinnedDockVariant;
  language: MobileLanguage;
  theme: MobileTheme;
  onPressItem: (item: MobilePinnedDockItem) => void;
  onLongPressItem?: (item: MobilePinnedDockItem) => void;
  testIDPrefix?: string;
}) {
  const { items, variant, language, theme, onPressItem, onLongPressItem, testIDPrefix = 'pinnedDock' } = props;
  const [containerWidth, setContainerWidth] = useState(0);

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    setContainerWidth((prev) => (prev === nextWidth ? prev : nextWidth));
  }, []);

  if (items.length === 0) return null;

  const columns = resolveMobilePinnedDockColumns(variant, containerWidth);
  const tileWidthPercent = `${100 / columns}%` as const;
  const isTablet = variant === 'tablet';
  const tileCutoutBase = isTablet ? theme.colors.background : theme.colors.surface;
  const selectedTileBg = theme.scheme === 'dark' ? theme.colors.selected : theme.colors.surfaceL3;
  const pressedTileBg = theme.scheme === 'dark' ? theme.colors.raised : theme.colors.quiet;

  return (
    <View
      onLayout={handleLayout}
      testID={`${testIDPrefix}.container`}
      style={[
        styles.dockFrame,
        isTablet
          ? styles.dockFrameTablet
          : [
              styles.dockFramePhone,
              {
                backgroundColor: theme.colors.surface,
                borderColor: theme.colors.border,
              },
            ],
      ]}
    >
      <View style={styles.grid}>
        {items.map((item) => {
          const unreadLabel = formatMobileUnreadBadgeCount(item.unreadCount);
          const selected = Boolean(item.selected);
          const cutoutColor = selected ? selectedTileBg : tileCutoutBase;
          const a11yLabel =
            item.unreadCount > 0
              ? `${item.name}, ${tMobile(language, 'common.list.collapsedGroupUnread', { count: item.unreadCount })}`
              : item.name;

          return (
            <View key={`${item.kind}:${item.id}`} style={[styles.tileSlot, { width: tileWidthPercent }]}>
              <Pressable
                testID={`${testIDPrefix}.${item.kind}.${item.id}`}
                accessibilityRole="button"
                accessibilityLabel={a11yLabel}
                accessibilityState={isTablet ? { selected } : undefined}
                onPress={() => {
                  if (Platform.OS === 'ios') {
                    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                  }
                  onPressItem(item);
                }}
                onLongPress={
                  onLongPressItem
                    ? () => {
                        if (Platform.OS === 'ios') {
                          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
                        }
                        onLongPressItem(item);
                      }
                    : undefined
                }
                style={({ pressed }) => [
                  styles.tile,
                  isTablet && styles.tileTablet,
                  {
                    backgroundColor: selected ? selectedTileBg : pressed ? pressedTileBg : 'transparent',
                    borderColor: selected ? theme.colors.accent : 'transparent',
                  },
                ]}
              >
                <View style={styles.avatarWrap}>
                  {item.kind === 'bot' ? (
                    <MobileBotAvatar bot={item.bot} size={48} state={item.avatarState} cutoutColor={cutoutColor} />
                  ) : item.kind === 'group' ? (
                    <MobileGroupAvatar
                      members={item.members}
                      fallbackId={item.groupChat.id}
                      fallbackName={item.groupChat.name}
                      size={48}
                      state={item.avatarState}
                      cutoutColor={cutoutColor}
                    />
                  ) : (
                    <MobileFlowAvatar flow={item.flow} size={48} state={item.avatarState} cutoutColor={cutoutColor} />
                  )}

                  {unreadLabel ? (
                    <View
                      pointerEvents="none"
                      style={[
                        styles.unreadPill,
                        {
                          backgroundColor: theme.colors.action,
                          borderColor: cutoutColor,
                        },
                      ]}
                    >
                      <Text style={[styles.unreadText, { color: theme.colors.onAction }]} numberOfLines={1}>
                        {unreadLabel}
                      </Text>
                    </View>
                  ) : null}
                </View>

                <Text
                  style={[
                    styles.tileLabel,
                    {
                      color: selected ? theme.colors.text : theme.colors.textSecondary,
                      fontWeight: selected ? '600' : '500',
                    },
                  ]}
                  numberOfLines={1}
                >
                  {item.name}
                </Text>
              </Pressable>
            </View>
          );
        })}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  dockFrame: {
    width: '100%',
  },
  dockFramePhone: {
    borderRadius: 22,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 8,
    paddingVertical: 10,
    marginBottom: 14,
  },
  dockFrameTablet: {
    paddingHorizontal: 2,
    paddingTop: 2,
    paddingBottom: 6,
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'flex-start',
  },
  tileSlot: {
    padding: 2,
  },
  tile: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 6,
    paddingHorizontal: 4,
    borderRadius: 14,
    borderCurve: 'continuous',
    borderWidth: 1,
  },
  tileTablet: {
    paddingVertical: 7,
    paddingHorizontal: 4,
  },
  avatarWrap: {
    position: 'relative',
    width: 48,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  unreadPill: {
    position: 'absolute',
    top: -4,
    right: -6,
    minWidth: 19,
    height: 19,
    paddingHorizontal: 5,
    borderRadius: 999,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  unreadText: {
    fontSize: 10.5,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
    lineHeight: 13,
  },
  tileLabel: {
    marginTop: 6,
    fontSize: 12,
    lineHeight: 15,
    textAlign: 'center',
    width: '100%',
  },
});
