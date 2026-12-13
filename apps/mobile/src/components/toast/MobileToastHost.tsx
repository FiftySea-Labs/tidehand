import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AppState,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type TextLayoutEventData,
  type NativeSyntheticEvent,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import Animated, { runOnJS, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { tMobile, type MobileLanguage } from '../../i18n';
import { MOBILE_EASE_IN, MOBILE_EASE_OUT, MOBILE_MOTION, useMotionConfig } from '../../theme/motion';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { MOBILE_OVERLAY_COLORS } from '../../theme/tokens';
import { Reicon, type ReiconName } from '../Reicon';
import {
  mobileToast,
  pauseAllMobileToastTimers,
  resumeAllMobileToastTimers,
  setMobileToastReduceMotion,
  type MobileToastAction,
  type MobileToastRecord,
  type MobileToastSnapshot,
  type MobileToastTone,
} from './toastStore';
import { useMobileToastSnapshot } from './useMobileToast';

const TONE_ICON: Record<MobileToastTone, ReiconName> = {
  neutral: 'check',
  info: 'alertCircle',
  success: 'checkCircle',
  warning: 'alertCircle',
  error: 'closeCircle',
};

function ToastItemCard({ item, language }: { item: MobileToastRecord; language: MobileLanguage }) {
  const { theme } = useMobileTheme();
  const { reduceMotion, duration } = useMotionConfig();
  const [isMultiline, setIsMultiline] = useState(false);

  const enterMs = duration(MOBILE_MOTION.enter);
  const exitMs = duration(MOBILE_MOTION.exit);
  const fastMs = duration(MOBILE_MOTION.fast);

  const opacity = useSharedValue(reduceMotion ? 1 : 0);
  const translateY = useSharedValue(reduceMotion ? 0 : 8);

  useEffect(() => {
    if (item.exiting) {
      if (reduceMotion) {
        opacity.value = 0;
        translateY.value = 0;
        return;
      }
      opacity.value = withTiming(0, { duration: exitMs, easing: MOBILE_EASE_IN });
      translateY.value = withTiming(4, { duration: exitMs, easing: MOBILE_EASE_IN });
      return;
    }
    if (reduceMotion) {
      opacity.value = 1;
      translateY.value = 0;
      return;
    }
    opacity.value = withTiming(1, { duration: enterMs, easing: MOBILE_EASE_OUT });
    translateY.value = withTiming(0, { duration: enterMs, easing: MOBILE_EASE_OUT });
  }, [enterMs, exitMs, item.exiting, opacity, reduceMotion, translateY]);

  const dismissNow = useCallback(() => {
    mobileToast.dismiss(item.id, { immediate: true });
  }, [item.id]);

  // All durations are precomputed primitives on JS thread so the UI-thread worklet
  // never invokes a non-worklet JS closure.
  const panGesture = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetY(8)
        .onUpdate((event) => {
          if (event.translationY > 0) {
            translateY.value = event.translationY * 0.55;
            opacity.value = Math.max(0.25, 1 - event.translationY / 120);
          }
        })
        .onEnd((event) => {
          if (event.translationY > 28 || event.velocityY > 420) {
            runOnJS(dismissNow)();
          }
        })
        .onFinalize((_, success) => {
          if (!success || translateY.value <= 28 * 0.55) {
            translateY.value = withTiming(0, { duration: fastMs, easing: MOBILE_EASE_OUT });
            opacity.value = withTiming(1, { duration: fastMs, easing: MOBILE_EASE_OUT });
          }
        }),
    [dismissNow, fastMs, opacity, translateY],
  );

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
    transform: [{ translateY: translateY.value }],
  }));

  const iconName = item.icon ?? TONE_ICON[item.tone];
  const iconColor =
    item.tone === 'success'
      ? theme.colors.success
      : item.tone === 'warning'
        ? theme.colors.warning
        : item.tone === 'error'
          ? theme.colors.danger
          : item.tone === 'info'
            ? theme.colors.info
            : theme.colors.muted;

  const hasActions = Boolean(item.action || item.secondaryAction);
  const isCardLayout = hasActions || isMultiline;

  const handleTextLayout = useCallback((event: NativeSyntheticEvent<TextLayoutEventData>) => {
    setIsMultiline(event.nativeEvent.lines.length > 1);
  }, []);

  const handleAction = useCallback(
    (action: MobileToastAction) => {
      if (Platform.OS === 'ios') {
        void Haptics.selectionAsync().catch(() => {});
      }
      try {
        action.onPress();
      } finally {
        if (!action.keepOpen) {
          mobileToast.dismiss(item.id);
        }
      }
    },
    [item.id],
  );

  const borderColor = item.tone === 'error' ? theme.colors.dangerBorderSoft : theme.colors.fieldBorder;
  const shadowStyle =
    Platform.OS === 'ios'
      ? {
          shadowColor: MOBILE_OVERLAY_COLORS.shadow,
          shadowOpacity: theme.scheme === 'dark' ? 0.34 : 0.08,
          shadowRadius: 12,
          shadowOffset: { width: 0, height: 4 },
        }
      : { elevation: 4 };

  const renderActionButton = (act: MobileToastAction) => (
    <Pressable
      onPress={() => handleAction(act)}
      hitSlop={4}
      style={[
        styles.actionBtn,
        {
          backgroundColor: act.accent ? theme.colors.accentWash : theme.colors.quiet,
        },
      ]}
    >
      {act.icon ? (
        <Reicon name={act.icon} color={act.accent ? theme.colors.accent : theme.colors.text} size={12} boxSize={14} />
      ) : null}
      <Text
        style={[styles.actionText, { color: act.accent ? theme.colors.accent : theme.colors.text }]}
        numberOfLines={1}
      >
        {act.label}
      </Text>
    </Pressable>
  );

  return (
    <GestureDetector gesture={panGesture}>
      <Animated.View
        pointerEvents={item.exiting ? 'none' : 'auto'}
        accessibilityRole={item.tone === 'error' ? 'alert' : 'summary'}
        accessibilityLiveRegion={item.tone === 'error' ? 'assertive' : 'polite'}
        style={[
          styles.pill,
          isCardLayout ? styles.cardLayout : styles.compactLayout,
          hasActions || item.dismissible ? styles.hasTrailing : null,
          {
            backgroundColor: theme.colors.surfaceL3,
            borderColor,
          },
          shadowStyle,
          animatedStyle,
        ]}
      >
        <View style={styles.leadingWrap}>
          <Reicon name={iconName} color={iconColor} size={14} boxSize={16} />
          <Text
            onTextLayout={handleTextLayout}
            style={[
              styles.messageText,
              {
                color: theme.colors.text,
                flexShrink: 1,
                ...(isCardLayout ? { flex: 1 } : null),
              },
            ]}
            numberOfLines={3}
          >
            {item.message}
          </Text>
        </View>

        {hasActions ? (
          <View style={styles.actionsWrap}>
            <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />
            {item.secondaryAction ? renderActionButton(item.secondaryAction) : null}
            {item.action ? renderActionButton(item.action) : null}
          </View>
        ) : null}

        {item.dismissible ? (
          <Pressable
            accessibilityLabel={tMobile(language, 'common.action.close')}
            onPress={() => mobileToast.dismiss(item.id)}
            hitSlop={6}
            style={styles.closeBtn}
          >
            <Reicon name="x" color={theme.colors.muted} size={13} boxSize={16} />
          </Pressable>
        ) : null}
      </Animated.View>
    </GestureDetector>
  );
}

/**
 * Mounted ONLY while at least one toast is active so keyboard animation hooks
 * and AppState listeners have zero cost or side effects when idle.
 */
function ActiveMobileToastLayer({ snapshot, language }: { snapshot: MobileToastSnapshot; language: MobileLanguage }) {
  const { theme } = useMobileTheme();
  const insets = useSafeAreaInsets();
  const keyboard = useReanimatedKeyboardAnimation();

  useEffect(() => {
    setMobileToastReduceMotion(theme.reduceMotion);
  }, [theme.reduceMotion]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        resumeAllMobileToastTimers();
      } else {
        pauseAllMobileToastTimers();
      }
    });
    return () => sub.remove();
  }, []);

  const safeBase = insets.bottom + 16;
  const fixedFloor = snapshot.bottomClearance > 0 ? snapshot.bottomClearance + 12 : 0;
  const closedComposerFloor = snapshot.composerClosedBottom > 0 ? snapshot.composerClosedBottom + 12 : 0;
  const closedBottom = Math.max(safeBase, fixedFloor, closedComposerFloor);
  const composerHeight = snapshot.composerHeight;

  const regionStyle = useAnimatedStyle(() => {
    const kbHeight = Math.max(0, -keyboard.height.value);
    if (kbHeight > 1) {
      const openComposerFloor = composerHeight > 0 ? kbHeight + composerHeight + 12 : kbHeight + 14;
      return { bottom: Math.max(safeBase, fixedFloor, openComposerFloor) };
    }
    return { bottom: closedBottom };
  }, [closedBottom, composerHeight, fixedFloor, safeBase]);

  return (
    <Animated.View pointerEvents="box-none" style={[styles.region, regionStyle]}>
      {snapshot.items.map((item) => (
        <ToastItemCard key={item.id} item={item} language={language} />
      ))}
    </Animated.View>
  );
}

/**
 * Root-mounted Mobile Toast host matching TideHand's L3 Editorial Floating Surface grammar.
 * Automatically clears safe-area bottom inset, fixed bottom bars, and keyboard-attached composers.
 */
export const MobileToastHost = React.memo(function MobileToastHost({ language }: { language: MobileLanguage }) {
  const snapshot = useMobileToastSnapshot();
  if (snapshot.items.length === 0) return null;
  return <ActiveMobileToastLayer snapshot={snapshot} language={language} />;
});

const styles = StyleSheet.create({
  region: {
    position: 'absolute',
    left: 16,
    right: 16,
    alignItems: 'center',
    gap: 8,
    zIndex: 160,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    minHeight: 36,
    maxWidth: 460,
    borderWidth: StyleSheet.hairlineWidth,
  },
  compactLayout: {
    alignSelf: 'center',
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  cardLayout: {
    width: '100%',
    borderRadius: 16,
    borderCurve: 'continuous',
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  hasTrailing: {
    paddingRight: 10,
  },
  leadingWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexShrink: 1,
  },
  messageText: {
    fontSize: 13,
    fontWeight: '500',
    lineHeight: 18,
  },
  actionsWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  divider: {
    width: StyleSheet.hairlineWidth,
    height: 14,
    marginHorizontal: 2,
  },
  actionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    minHeight: 28,
    paddingHorizontal: 10,
    borderRadius: 999,
  },
  actionText: {
    fontSize: 12,
    fontWeight: '600',
  },
  closeBtn: {
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
});
