import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Platform, Pressable, StyleSheet, View } from 'react-native';
import { KeyboardStickyView } from 'react-native-keyboard-controller';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { MOBILE_CHAT_CHROME_Z } from '../features/bots/mobileChatChromeLayers';
import type { MobileScrollToBottomController } from '../features/chat/useMobileScrollToBottom';
import { useMobileSpeechTtsStore } from '../features/media/mobileSpeechTts';
import { tMobile, type MobileLanguage } from '../i18n';
import { MOBILE_EASE_IN, MOBILE_EASE_OUT, MOBILE_MOTION, useMotionConfig } from '../theme/motion';
import { useMobileTheme } from '../theme/ThemeProvider';
import { LiquidGlassSurface } from './LiquidGlassSurface';
import { Reicon } from './Reicon';
import { useAdaptiveLayout } from './ResponsiveLayout';

const BUTTON_SIZE = 40;
const TOUCH_PADDING = 6;
const TOUCH_TARGET_SIZE = BUTTON_SIZE + TOUCH_PADDING * 2;
const COMPOSER_GAP = 12;
const TTS_BAR_LIFT = 58;

export interface MobileScrollToBottomButtonProps {
  readonly controller: MobileScrollToBottomController;
  readonly language: MobileLanguage;
  /** Bottom floor of the closed composer dock (`Math.max(insets.bottom - 2, 12) + composerDockHeight`). */
  readonly composerClosedBottom: number;
  /** Matches the composer dock's `KeyboardStickyView` opened offset so both move in lockstep. */
  readonly keyboardOpenedOffset: number;
  /** Disables keyboard tracking while a modal overlays the chat screen. */
  readonly keyboardTrackingEnabled: boolean;
  readonly testID?: string;
  readonly dotTestID?: string;
}

/**
 * Floating right-aligned Liquid Glass circular button that returns the reader to the
 * latest message and restores bottom auto-follow.
 *
 * Subscribes to `MobileScrollToBottomController` via `useSyncExternalStore` so high-frequency
 * scrolling never triggers re-renders of the parent chat screen or `LegendList`.
 * Mounted inside its own sibling `KeyboardStickyView` with a genuine 52×52 touch wrapper
 * (never relying on out-of-bounds `hitSlop` or negative `top` outside the composer box) so
 * Android touch hit-testing stays 100% reliable and keyboard avoidance stays frame-locked.
 */
export const MobileScrollToBottomButton = React.memo(function MobileScrollToBottomButton(
  props: MobileScrollToBottomButtonProps,
) {
  const {
    controller,
    language,
    composerClosedBottom,
    keyboardOpenedOffset,
    keyboardTrackingEnabled,
    testID = 'mobile.chatScrollToBottom',
    dotTestID = 'mobile.chatScrollToBottom.dot',
  } = props;

  const { theme } = useMobileTheme();
  const adaptive = useAdaptiveLayout();
  const { reduceMotion } = useMotionConfig();
  const ttsActive = useMobileSpeechTtsStore((s) => s.status !== 'idle');

  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const { visible, hasNewActivity } = snapshot;

  // Keep mounted through the exit transition so the fade-out plays cleanly, then unmount
  // to avoid leaving an idle zero-opacity UIGlassEffect layer over the transcript.
  const [mounted, setMounted] = useState(visible);
  const mountedRef = useRef(mounted);
  mountedRef.current = mounted;
  const unmountTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retainedActivityRef = useRef(hasNewActivity);
  if (visible) {
    retainedActivityRef.current = hasNewActivity;
  }

  const progress = useSharedValue(visible ? 1 : 0);

  useEffect(() => {
    if (unmountTimerRef.current !== null) {
      clearTimeout(unmountTimerRef.current);
      unmountTimerRef.current = null;
    }

    if (visible) {
      mountedRef.current = true;
      setMounted(true);
      if (reduceMotion) {
        progress.value = 1;
        return;
      }
      progress.value = withTiming(1, {
        duration: MOBILE_MOTION.fast,
        easing: MOBILE_EASE_OUT,
      });
      return;
    }

    // Skip exit transition and timer on initial mount while already hidden.
    if (!mountedRef.current) {
      progress.value = 0;
      return;
    }

    if (reduceMotion) {
      progress.value = 0;
      mountedRef.current = false;
      setMounted(false);
      return;
    }

    progress.value = withTiming(0, {
      duration: MOBILE_MOTION.exit,
      easing: MOBILE_EASE_IN,
    });
    unmountTimerRef.current = setTimeout(() => {
      unmountTimerRef.current = null;
      mountedRef.current = false;
      setMounted(false);
    }, MOBILE_MOTION.exit + 20);
  }, [progress, reduceMotion, visible]);

  useEffect(() => {
    return () => {
      if (unmountTimerRef.current !== null) {
        clearTimeout(unmountTimerRef.current);
        unmountTimerRef.current = null;
      }
    };
  }, []);

  const animatedStyle = useAnimatedStyle(() => {
    if (reduceMotion) {
      return { opacity: progress.value };
    }
    const scale = 0.92 + progress.value * 0.08;
    const translateY = (1 - progress.value) * 8;
    return {
      opacity: progress.value,
      transform: [{ translateY }, { scale }],
    };
  }, [reduceMotion]);

  const activeHasNewActivity = visible ? hasNewActivity : retainedActivityRef.current;
  const accessibilityLabel = tMobile(
    language,
    activeHasNewActivity ? 'mobile.base.scrollToBottomNewActivity' : 'mobile.base.scrollToBottom',
  );
  // Subtract TOUCH_PADDING so the inner 40×40 circle sits exactly COMPOSER_GAP above the composer dock.
  const bottomOffset = composerClosedBottom + COMPOSER_GAP - TOUCH_PADDING + (ttsActive ? TTS_BAR_LIFT : 0);

  return (
    <KeyboardStickyView
      enabled={keyboardTrackingEnabled}
      offset={{ closed: 0, opened: keyboardOpenedOffset }}
      pointerEvents={mounted ? 'box-none' : 'none'}
      style={[
        styles.host,
        {
          bottom: bottomOffset,
          paddingHorizontal: adaptive.isWide ? adaptive.horizontalPadding : 16,
        },
      ]}
    >
      {mounted ? (
        <View
          pointerEvents="box-none"
          style={[styles.column, adaptive.isWide ? { maxWidth: adaptive.readingMaxWidth } : undefined]}
        >
          <Animated.View
            pointerEvents={visible ? 'auto' : 'none'}
            accessibilityElementsHidden={!visible}
            importantForAccessibility={visible ? 'auto' : 'no-hide-descendants'}
            style={[styles.buttonWrap, animatedStyle]}
          >
            <Pressable
              onPress={controller.jumpToBottom}
              accessibilityRole="button"
              accessibilityLabel={accessibilityLabel}
              testID={testID}
              style={({ pressed }) => [styles.pressable, pressed ? styles.pressed : undefined]}
            >
              <View style={styles.circleAnchor}>
                <LiquidGlassSurface
                  cornerRadius={BUTTON_SIZE / 2}
                  glassStyle="regular"
                  tintColor={theme.glass.tintStrong}
                  interactive
                  elevated
                  contentStyle={styles.circleContent}
                >
                  <Reicon name="arrowDown" color={theme.colors.text} size={18} boxSize={20} />
                </LiquidGlassSurface>

                {activeHasNewActivity ? (
                  <View
                    pointerEvents="none"
                    testID={dotTestID}
                    style={[
                      styles.activityDot,
                      {
                        backgroundColor: theme.colors.accent,
                        borderColor: theme.colors.background,
                      },
                    ]}
                  />
                ) : null}
              </View>
            </Pressable>
          </Animated.View>
        </View>
      ) : null}
    </KeyboardStickyView>
  );
});

const styles = StyleSheet.create({
  host: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
    zIndex: MOBILE_CHAT_CHROME_Z.scrollToBottom,
  },
  column: {
    width: '100%',
    alignItems: 'flex-end',
  },
  buttonWrap: {
    width: TOUCH_TARGET_SIZE,
    height: TOUCH_TARGET_SIZE,
    marginRight: -TOUCH_PADDING,
  },
  pressable: {
    width: TOUCH_TARGET_SIZE,
    height: TOUCH_TARGET_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressed: {
    opacity: 0.78,
  },
  circleAnchor: {
    width: BUTTON_SIZE,
    height: BUTTON_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  circleContent: {
    width: BUTTON_SIZE,
    height: BUTTON_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  activityDot: {
    position: 'absolute',
    top: 1,
    right: 1,
    width: 9,
    height: 9,
    borderRadius: 999,
    borderWidth: 1.5,
    zIndex: 2,
    ...Platform.select({
      android: { elevation: 5, shadowColor: 'transparent' },
      default: {},
    }),
  },
});
