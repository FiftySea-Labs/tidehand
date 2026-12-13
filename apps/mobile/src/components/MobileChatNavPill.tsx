import React, { useEffect, useRef, useSyncExternalStore } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { MOBILE_CHAT_CHROME_Z } from '../features/bots/mobileChatChromeLayers';
import { MOBILE_NAV_PILL_GAP, MOBILE_NAV_PILL_HEIGHT } from '../features/bots/mobileChatNavigationModel';
import type { MobileChatNavController } from '../features/bots/useMobileChatNavigation';
import { tMobile, type MobileLanguage } from '../i18n';
import { MOBILE_EASE_IN, MOBILE_EASE_OUT, MOBILE_MOTION, useMotionConfig } from '../theme/motion';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';
import { useAdaptiveLayout } from './ResponsiveLayout';

const TOUCH_HIT_SLOP = { top: 6, bottom: 6, left: 6, right: 6 } as const;

/**
 * Single contextual floating navigation pill positioned below the mobile top bar:
 * - In a long structured reply (>=2 headings): `[↑] | [Current section ▾]`
 * - In a long unstructured reply (<2 headings): `[↑ Start of reply]` (plus `| ☰ cur/total` when >=4 turns)
 * - Scrolling through multi-turn history (>=4 turns): right-aligned `[☰ cur/total]` (auto-fades after 2.2s idle)
 * - Short chats / at bottom / keyboard open: completely hidden (0 obstruction).
 *
 * Subscribes directly to `MobileChatNavController` via `useSyncExternalStore` so scrolling
 * never triggers re-renders of the parent chat screen or `LegendList`.
 */
export const MobileChatNavPill = React.memo(function MobileChatNavPill(props: {
  controller: MobileChatNavController;
  topOffset: number;
  language: MobileLanguage;
}) {
  const { controller, topOffset, language } = props;
  const { theme } = useMobileTheme();
  const adaptive = useAdaptiveLayout();
  const { reduceMotion } = useMotionConfig();

  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const visible = snapshot.pillMode !== 'hidden';

  // Keep last visible snapshot during exit transition so text doesn't blank out mid-fade.
  const retainedRef = useRef(snapshot);
  if (visible) {
    retainedRef.current = snapshot;
  }
  const active = visible ? snapshot : retainedRef.current;

  const progress = useSharedValue(visible ? 1 : 0);
  useEffect(() => {
    if (reduceMotion) {
      progress.value = visible ? 1 : 0;
      return;
    }
    progress.value = withTiming(visible ? 1 : 0, {
      duration: visible ? MOBILE_MOTION.fast : MOBILE_MOTION.exit,
      easing: visible ? MOBILE_EASE_OUT : MOBILE_EASE_IN,
    });
  }, [progress, reduceMotion, visible]);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: progress.value,
    transform: reduceMotion ? [] : [{ translateY: (1 - progress.value) * -6 }],
  }));

  if (active.pillMode === 'hidden') {
    return null;
  }

  const isTurnOnly = active.pillMode === 'turn-index';
  const currentSection =
    active.activeSectionIndex >= 0 && active.activeSectionIndex < active.activeOutline.length
      ? active.activeOutline[active.activeSectionIndex]?.text
      : undefined;
  const sectionLabel = currentSection ?? tMobile(language, 'common.reading.outline');
  const turnLabel = `${Math.max(1, active.activeTurnIndex + 1)}/${active.totalTurns}`;
  const turnAria = tMobile(language, 'common.turnNav.turnCount', {
    current: Math.max(1, active.activeTurnIndex + 1),
    total: active.totalTurns,
  });

  return (
    <View
      pointerEvents="box-none"
      style={[
        styles.host,
        {
          top: topOffset + MOBILE_NAV_PILL_GAP,
          paddingHorizontal: adaptive.horizontalPadding,
        },
      ]}
    >
      <View
        pointerEvents="box-none"
        style={[
          styles.column,
          adaptive.isWide ? { maxWidth: adaptive.readingMaxWidth } : undefined,
          { alignItems: isTurnOnly ? 'flex-end' : 'flex-start' },
        ]}
      >
        <Animated.View
          pointerEvents={visible ? 'auto' : 'none'}
          style={[
            styles.pill,
            {
              backgroundColor: theme.colors.raised,
              borderColor: theme.colors.fieldBorder,
              shadowColor: theme.scheme === 'dark' ? theme.colors.surface : theme.colors.text,
              shadowOpacity: theme.scheme === 'dark' ? 0.32 : 0.1,
            },
            animatedStyle,
          ]}
          testID="mobile.chatNavPill"
        >
          {active.pillMode === 'reply-outline' ? (
            <>
              <Pressable
                onPress={() => controller.jumpToReplyStart(active.activeMessageId ?? undefined)}
                hitSlop={TOUCH_HIT_SLOP}
                accessibilityRole="button"
                accessibilityLabel={tMobile(language, 'common.reading.backToStart')}
                testID="mobile.chatNavPill.backToStart"
                style={({ pressed }) => [
                  styles.iconSegment,
                  pressed ? { backgroundColor: theme.colors.quiet } : undefined,
                ]}
              >
                <Reicon name="arrowUp" color={theme.colors.textSecondary} size={14} boxSize={16} />
              </Pressable>
              <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />
              <Pressable
                onPress={() => controller.openSheet('outline')}
                hitSlop={TOUCH_HIT_SLOP}
                accessibilityRole="button"
                accessibilityLabel={
                  currentSection
                    ? tMobile(language, 'common.reading.currentSectionAria', { section: currentSection })
                    : tMobile(language, 'common.reading.sectionsAria')
                }
                testID="mobile.chatNavPill.outlineTrigger"
                style={({ pressed }) => [
                  styles.sectionSegment,
                  pressed ? { backgroundColor: theme.colors.quiet } : undefined,
                ]}
              >
                <Text style={[styles.sectionText, { color: theme.colors.text }]} numberOfLines={1}>
                  {sectionLabel}
                </Text>
                <Reicon name="chevronDown" color={theme.colors.muted} size={12} boxSize={14} />
              </Pressable>
            </>
          ) : active.pillMode === 'reply-top' ? (
            <>
              <Pressable
                onPress={() => controller.jumpToReplyStart(active.activeMessageId ?? undefined)}
                hitSlop={TOUCH_HIT_SLOP}
                accessibilityRole="button"
                accessibilityLabel={tMobile(language, 'common.reading.backToStart')}
                testID="mobile.chatNavPill.backToStart"
                style={({ pressed }) => [
                  styles.textSegment,
                  pressed ? { backgroundColor: theme.colors.quiet } : undefined,
                ]}
              >
                <Reicon name="arrowUp" color={theme.colors.textSecondary} size={14} boxSize={16} />
                <Text style={[styles.sectionText, { color: theme.colors.text }]} numberOfLines={1}>
                  {tMobile(language, 'common.reading.startOfReply')}
                </Text>
              </Pressable>
              {active.canShowTurns && active.activeTurnIndex >= 0 ? (
                <>
                  <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />
                  <Pressable
                    onPress={() => controller.openSheet('turns')}
                    hitSlop={TOUCH_HIT_SLOP}
                    accessibilityRole="button"
                    accessibilityLabel={turnAria}
                    testID="mobile.chatNavPill.turnsTrigger"
                    style={({ pressed }) => [
                      styles.turnSegment,
                      pressed ? { backgroundColor: theme.colors.quiet } : undefined,
                    ]}
                  >
                    <Reicon name="list" color={theme.colors.textSecondary} size={13} boxSize={16} />
                    <Text style={[styles.turnCountText, { color: theme.colors.textSecondary }]} numberOfLines={1}>
                      {turnLabel}
                    </Text>
                  </Pressable>
                </>
              ) : null}
            </>
          ) : (
            <Pressable
              onPress={() => controller.openSheet('turns')}
              hitSlop={TOUCH_HIT_SLOP}
              accessibilityRole="button"
              accessibilityLabel={turnAria}
              testID="mobile.chatNavPill.turnsTrigger"
              style={({ pressed }) => [
                styles.turnSegment,
                pressed ? { backgroundColor: theme.colors.quiet } : undefined,
              ]}
            >
              <Reicon name="list" color={theme.colors.textSecondary} size={13} boxSize={16} />
              <Text style={[styles.turnCountText, { color: theme.colors.text }]} numberOfLines={1}>
                {turnLabel}
              </Text>
            </Pressable>
          )}
        </Animated.View>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  host: {
    position: 'absolute',
    left: 0,
    right: 0,
    zIndex: MOBILE_CHAT_CHROME_Z.navPill,
    alignItems: 'center',
  },
  column: {
    width: '100%',
  },
  pill: {
    height: MOBILE_NAV_PILL_HEIGHT,
    maxWidth: 304,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    overflow: 'hidden',
    ...Platform.select({
      ios: {
        shadowOffset: { width: 0, height: 3 },
        shadowRadius: 8,
      },
      android: {
        elevation: 3,
      },
      default: {},
    }),
  },
  iconSegment: {
    height: '100%',
    paddingLeft: 10,
    paddingRight: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  divider: {
    width: StyleSheet.hairlineWidth,
    height: 16,
  },
  sectionSegment: {
    height: '100%',
    flexShrink: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingLeft: 10,
    paddingRight: 10,
    maxWidth: 260,
  },
  textSegment: {
    height: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingLeft: 10,
    paddingRight: 11,
  },
  turnSegment: {
    height: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 11,
  },
  sectionText: {
    fontSize: 12.5,
    fontWeight: '600',
    flexShrink: 1,
  },
  turnCountText: {
    fontSize: 12.5,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
});
