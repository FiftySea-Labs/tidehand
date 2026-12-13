import React, { useEffect } from 'react';
import { Pressable, StyleSheet, type GestureResponderEvent } from 'react-native';
import Animated, { interpolateColor, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import {
  COMPACT_SWITCH_METRICS,
  resolveCompactSwitchColors,
  type CompactSwitchSize,
} from '../features/schedules/compactSwitchSpec';
import { MOBILE_EASE_OUT, MOBILE_MOTION } from '../theme/motion';
import { useMobileTheme } from '../theme/ThemeProvider';

export { COMPACT_SWITCH_METRICS, resolveCompactSwitchColors, type CompactSwitchSize };

export interface CompactSwitchProps {
  value: boolean;
  onValueChange: (next: boolean) => void;
  disabled?: boolean;
  size?: CompactSwitchSize;
  accessibilityLabel?: string;
  testID?: string;
}

/**
 * Theme-aware compact toggle switch for dense mobile rows (such as Scheduled Tasks
 * and Webhooks) where native iOS/Android `<Switch>` controls are visually oversized.
 * Uses pure JS + Reanimated with zero extra native dependencies.
 */
export const CompactSwitch = React.memo(function CompactSwitch({
  value,
  onValueChange,
  disabled = false,
  size = 'sm',
  accessibilityLabel,
  testID,
}: CompactSwitchProps) {
  const { theme } = useMobileTheme();
  const metrics = COMPACT_SWITCH_METRICS[size];
  const palette = resolveCompactSwitchColors(theme.colors);
  const progress = useSharedValue(value ? 1 : 0);

  useEffect(() => {
    const target = value ? 1 : 0;
    if (theme.reduceMotion) {
      progress.value = target;
      return;
    }
    progress.value = withTiming(target, {
      duration: MOBILE_MOTION.fast,
      easing: MOBILE_EASE_OUT,
    });
  }, [progress, theme.reduceMotion, value]);

  const trackAnimatedStyle = useAnimatedStyle(() => ({
    backgroundColor: interpolateColor(progress.value, [0, 1], [palette.trackOff, palette.trackOn]),
  }));

  const thumbAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: progress.value * metrics.travel }],
    backgroundColor: interpolateColor(progress.value, [0, 1], [palette.thumbOff, palette.thumbOn]),
  }));

  // Keep Pressable interactive even when `disabled` so event propagation is still stopped
  // when nested inside a pressable row (e.g. `ScheduleRowCard`), avoiding accidental row navigation.
  function handlePress(event: GestureResponderEvent) {
    event.stopPropagation();
    if (disabled) return;
    onValueChange(!value);
  }

  return (
    <Pressable
      testID={testID}
      accessibilityRole="switch"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ checked: value, disabled }}
      hitSlop={metrics.hitSlop}
      onPress={handlePress}
      style={({ pressed }) => [styles.pressTarget, { opacity: disabled ? 0.45 : pressed ? 0.84 : 1 }]}
    >
      <Animated.View
        pointerEvents="none"
        style={[
          styles.track,
          {
            width: metrics.trackWidth,
            height: metrics.trackHeight,
            borderRadius: metrics.trackHeight / 2,
            borderColor: value ? 'transparent' : palette.trackOffBorder,
            borderWidth: StyleSheet.hairlineWidth,
          },
          trackAnimatedStyle,
        ]}
      >
        <Animated.View
          pointerEvents="none"
          style={[
            styles.thumb,
            {
              width: metrics.thumbSize,
              height: metrics.thumbSize,
              borderRadius: metrics.thumbSize / 2,
              left: metrics.inset - StyleSheet.hairlineWidth,
            },
            thumbAnimatedStyle,
          ]}
        />
      </Animated.View>
    </Pressable>
  );
});

const styles = StyleSheet.create({
  pressTarget: {
    flexShrink: 0,
  },
  track: {
    justifyContent: 'center',
  },
  thumb: {
    position: 'absolute',
  },
});
