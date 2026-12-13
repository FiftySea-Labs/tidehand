import React, { useEffect } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, { runOnJS, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { tMobile, type MobileLanguage } from '../../i18n';
import { MOBILE_EASE_OUT, MOBILE_MOTION, useMotionConfig } from '../../theme/motion';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { MOBILE_OVERLAY_COLORS } from '../../theme/tokens';
import { useKeyboardHeight } from '../KeyboardAwareBottomSheet';
import { Reicon, type ReiconName } from '../Reicon';
import { mobileToast, type MobileToastAction, type MobileToastRecord, type MobileToastTone } from './toastStore';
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
  const opacity = useSharedValue(reduceMotion ? 1 : 0);
  const translateY = useSharedValue(reduceMotion ? 0 : 8);

  useEffect(() => {
    if (reduceMotion) {
      opacity.value = 1;
      translateY.value = 0;
      return;
    }
    opacity.value = withTiming(1, { duration: duration(MOBILE_MOTION.enter), easing: MOBILE_EASE_OUT });
    translateY.value = withTiming(0, { duration: duration(MOBILE_MOTION.enter), easing: MOBILE_EASE_OUT });
  }, [duration, opacity, reduceMotion, translateY]);

  const dismissNow = () => {
    mobileToast.dismiss(item.id);
  };

  const panGesture = Gesture.Pan()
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
      } else {
        translateY.value = withTiming(0, { duration: duration(MOBILE_MOTION.fast), easing: MOBILE_EASE_OUT });
        opacity.value = withTiming(1, { duration: duration(MOBILE_MOTION.fast), easing: MOBILE_EASE_OUT });
      }
    });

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
  const isCardLayout = hasActions || item.message.length > 26;

  const handleAction = (action: MobileToastAction) => {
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
  };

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

  return (
    <GestureDetector gesture={panGesture}>
      <Animated.View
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
            {item.secondaryAction ? (
              <Pressable
                onPress={() => handleAction(item.secondaryAction!)}
                hitSlop={4}
                style={[
                  styles.actionBtn,
                  {
                    backgroundColor: item.secondaryAction.accent ? theme.colors.accentWash : theme.colors.quiet,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.actionText,
                    { color: item.secondaryAction.accent ? theme.colors.accent : theme.colors.text },
                  ]}
                  numberOfLines={1}
                >
                  {item.secondaryAction.label}
                </Text>
              </Pressable>
            ) : null}
            {item.action ? (
              <Pressable
                onPress={() => handleAction(item.action!)}
                hitSlop={4}
                style={[
                  styles.actionBtn,
                  {
                    backgroundColor: item.action.accent ? theme.colors.accentWash : theme.colors.quiet,
                  },
                ]}
              >
                {item.action.icon ? (
                  <Reicon
                    name={item.action.icon}
                    color={item.action.accent ? theme.colors.accent : theme.colors.text}
                    size={12}
                    boxSize={14}
                  />
                ) : null}
                <Text
                  style={[styles.actionText, { color: item.action.accent ? theme.colors.accent : theme.colors.text }]}
                  numberOfLines={1}
                >
                  {item.action.label}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {item.dismissible ? (
          <Pressable
            accessibilityLabel={tMobile(language, 'common.action.close')}
            onPress={dismissNow}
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
 * Root-mounted Mobile Toast host matching TideHand's L3 Editorial Floating Surface grammar.
 * Automatically clears safe-area bottom inset, active bottom docks (composer / tab / batch bar),
 * and the software keyboard.
 */
export const MobileToastHost = React.memo(function MobileToastHost({ language }: { language: MobileLanguage }) {
  const { items, bottomClearance } = useMobileToastSnapshot();
  const insets = useSafeAreaInsets();
  const keyboardHeight = useKeyboardHeight(true);

  if (items.length === 0) return null;

  const baseBottom = Math.max(insets.bottom + 16, bottomClearance > 0 ? bottomClearance + 12 : 0);
  const effectiveBottom = keyboardHeight > 0 ? Math.max(baseBottom, keyboardHeight + 14) : baseBottom;

  return (
    <View pointerEvents="box-none" style={[styles.region, { bottom: effectiveBottom }]}>
      {items.map((item) => (
        <ToastItemCard key={item.id} item={item} language={language} />
      ))}
    </View>
  );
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
