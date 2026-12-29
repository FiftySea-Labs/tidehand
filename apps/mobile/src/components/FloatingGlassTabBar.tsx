import React, { useEffect, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';
import type { BottomTabBarProps } from '@react-navigation/bottom-tabs';
import * as Haptics from 'expo-haptics';
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { shouldReserveFloatingTabBarToastClearance } from '../features/navigation/tabletShell';
import { useMobileTheme } from '../theme/ThemeProvider';
import { useTabletShell } from './AdaptiveTabletShell';
import { LiquidGlassSurface } from './LiquidGlassSurface';
import { Reicon, type ReiconName } from './Reicon';
import { useMobileToastClearance } from './toast';

const ROUTE_ICONS: Record<string, ReiconName> = {
  sessions: 'messageSquare',
  bots: 'bots',
  flows: 'flows',
  projects: 'folder',
  settings: 'settings',
};

/**
 * Floating iOS 26+ Liquid Glass capsule tab bar (Scheme B).
 * Uses native `UIGlassEffect` backdrop, Reanimated spring pill indicator, and Reicon stroke icons.
 */
export const FloatingGlassTabBar = React.memo(function FloatingGlassTabBar({
  state,
  descriptors,
  navigation,
}: BottomTabBarProps) {
  const { theme } = useMobileTheme();
  const insets = useSafeAreaInsets();
  const shell = useTabletShell();
  const [innerWidth, setInnerWidth] = useState(0);
  const count = Math.max(state.routes.length, 1);
  const activeIndex = useSharedValue(state.index);

  useEffect(() => {
    if (theme.reduceMotion) {
      activeIndex.value = state.index;
      return;
    }
    activeIndex.value = withSpring(state.index, {
      damping: 22,
      stiffness: 260,
      mass: 0.75,
    });
  }, [activeIndex, state.index, theme.reduceMotion]);

  const itemWidth = innerWidth > 0 ? innerWidth / count : 0;

  const indicatorStyle = useAnimatedStyle(() => ({
    width: itemWidth > 0 ? itemWidth : 0,
    transform: [{ translateX: activeIndex.value * itemWidth }],
  }));

  function handleInnerLayout(e: LayoutChangeEvent) {
    setInnerWidth(e.nativeEvent.layout.width);
  }

  const bottomOffset = Math.max(insets.bottom - 4, 12);
  const { activePillBg, tabBorder, badgeCutout } = theme.glass;
  const reserveTabBarClearance = shouldReserveFloatingTabBarToastClearance(shell.geometry.showRail, shell.routeContext);
  useMobileToastClearance('tab-bar', reserveTabBarClearance ? FLOATING_TAB_BAR_CLEARANCE : 0);

  // Hide the bottom floating capsule whenever the left Navigation Rail is active (`width >= 700`).
  if (shell.geometry.showRail) {
    return null;
  }

  return (
    <View pointerEvents="box-none" style={[styles.dockHost, { bottom: bottomOffset }]}>
      <LiquidGlassSurface
        cornerRadius={32}
        glassStyle="regular"
        interactive
        style={styles.pillShell}
        contentStyle={styles.pillContent}
      >
        <View style={styles.track} onLayout={handleInnerLayout}>
          {itemWidth > 0 ? (
            <Animated.View
              pointerEvents="none"
              style={[
                styles.activeLens,
                {
                  backgroundColor: activePillBg,
                  borderColor: tabBorder,
                },
                indicatorStyle,
              ]}
            />
          ) : null}

          {state.routes.map((route, idx) => {
            const { options } = descriptors[route.key]!;
            const focused = state.index === idx;
            const label =
              typeof options.tabBarLabel === 'string'
                ? options.tabBarLabel
                : typeof options.title === 'string'
                  ? options.title
                  : route.name;
            const badge = options.tabBarBadge;
            const iconName = ROUTE_ICONS[route.name] ?? 'bots';
            const tint = focused ? theme.colors.accent : theme.colors.muted;

            const onPress = () => {
              if (Platform.OS === 'ios') {
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
              }
              const event = navigation.emit({
                type: 'tabPress',
                target: route.key,
                canPreventDefault: true,
              });
              if (!focused && !event.defaultPrevented) {
                navigation.navigate(route.name, route.params);
              }
            };

            const onLongPress = () => {
              navigation.emit({ type: 'tabLongPress', target: route.key });
            };

            return (
              <Pressable
                key={route.key}
                testID={`tab.${route.name}`}
                accessibilityRole="button"
                accessibilityState={focused ? { selected: true } : {}}
                accessibilityLabel={options.tabBarAccessibilityLabel ?? label}
                onPress={onPress}
                onLongPress={onLongPress}
                style={styles.tabItem}
              >
                <View style={styles.iconWrap}>
                  <Reicon name={iconName} color={tint} size={18} strokeWidth={focused ? 1.75 : 1.5} />
                  {typeof badge === 'number' && badge > 0 ? (
                    <View
                      style={[
                        styles.badge,
                        {
                          backgroundColor: theme.colors.action,
                          borderColor: badgeCutout,
                        },
                      ]}
                    >
                      <Text style={[styles.badgeText, { color: theme.colors.onAction }]}>
                        {badge > 99 ? '99+' : String(badge)}
                      </Text>
                    </View>
                  ) : badge === '' ? (
                    <View
                      style={[
                        styles.badgeDot,
                        {
                          backgroundColor: theme.colors.action,
                          borderColor: badgeCutout,
                        },
                      ]}
                    />
                  ) : null}
                </View>
                <Text
                  numberOfLines={1}
                  style={[
                    styles.label,
                    {
                      color: tint,
                      fontWeight: focused ? '600' : '500',
                    },
                  ]}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </LiquidGlassSurface>
    </View>
  );
});

export const FLOATING_TAB_BAR_CLEARANCE = 108;

const styles = StyleSheet.create({
  dockHost: {
    position: 'absolute',
    left: 20,
    right: 20,
    alignItems: 'center',
  },
  pillShell: {
    width: '100%',
    maxWidth: 420,
  },
  pillContent: {
    padding: 5,
  },
  track: {
    flexDirection: 'row',
    alignItems: 'center',
    position: 'relative',
    height: 54,
  },
  activeLens: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    borderRadius: 27,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
  },
  tabItem: {
    flex: 1,
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
  },
  iconWrap: {
    position: 'relative',
    width: 24,
    height: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  label: {
    fontSize: 10.5,
    letterSpacing: 0.1,
  },
  badge: {
    position: 'absolute',
    top: -3,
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
    lineHeight: 11,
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
});
