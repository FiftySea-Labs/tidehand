import React from 'react';
import { Pressable, type PressableProps, type StyleProp, type ViewStyle } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withSpring, withTiming } from 'react-native-reanimated';
import { MOBILE_MOTION, MOBILE_SPRING_SNAPPY } from '../theme/motion';
import { useMobileTheme } from '../theme/ThemeProvider';

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

/**
 * Subtle tactile pressable button (`scale: 0.97`) aligned with TideHand's restrained motion grammar.
 * Falls back to instant opacity feedback under `theme.reduceMotion`.
 */
export const TactilePressable = React.memo(function TactilePressable(
  props: Omit<PressableProps, 'style'> & {
    style?: StyleProp<ViewStyle>;
    scaleTo?: number;
  },
) {
  const { theme } = useMobileTheme();
  const { style, scaleTo = 0.97, onPressIn, onPressOut, disabled, ...rest } = props;
  const scale = useSharedValue(1);
  const opacity = useSharedValue(1);

  const animStyle = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
    opacity: opacity.value,
  }));

  return (
    <AnimatedPressable
      {...rest}
      disabled={disabled}
      onPressIn={(e) => {
        if (!disabled) {
          if (theme.reduceMotion) {
            opacity.value = 0.78;
          } else {
            scale.value = withSpring(scaleTo, MOBILE_SPRING_SNAPPY);
            opacity.value = withTiming(0.84, { duration: MOBILE_MOTION.instant });
          }
        }
        onPressIn?.(e);
      }}
      onPressOut={(e) => {
        if (theme.reduceMotion) {
          opacity.value = 1;
        } else {
          scale.value = withSpring(1, MOBILE_SPRING_SNAPPY);
          opacity.value = withTiming(1, { duration: MOBILE_MOTION.fast });
        }
        onPressOut?.(e);
      }}
      style={[style, animStyle]}
    />
  );
});
