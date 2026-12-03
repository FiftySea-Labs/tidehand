import React, { useEffect } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import { useMobileTheme } from '../theme/ThemeProvider';

function WaveDot(props: { delay: number; size: number; color: string; reduceMotion: boolean }) {
  const opacity = useSharedValue(props.reduceMotion ? 0.65 : 0.3);
  const translateY = useSharedValue(0);

  useEffect(() => {
    if (props.reduceMotion) {
      cancelAnimation(opacity);
      cancelAnimation(translateY);
      opacity.value = 0.65;
      translateY.value = 0;
      return;
    }
    opacity.value = withDelay(
      props.delay,
      withRepeat(withSequence(withTiming(1, { duration: 420 }), withTiming(0.28, { duration: 420 })), -1, false),
    );
    translateY.value = withDelay(
      props.delay,
      withRepeat(withSequence(withTiming(-2, { duration: 420 }), withTiming(0, { duration: 420 })), -1, false),
    );
    return () => {
      cancelAnimation(opacity);
      cancelAnimation(translateY);
    };
  }, [opacity, props.delay, props.reduceMotion, translateY]);

  const animStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
    transform: [{ translateY: translateY.value }],
  }));

  return (
    <Animated.View
      style={[
        {
          width: props.size,
          height: props.size,
          borderRadius: props.size / 2,
          backgroundColor: props.color,
        },
        animStyle,
      ]}
    />
  );
}

/**
 * Calm three-dot streaming wave indicator mirroring Desktop `StreamingIndicator`.
 * Collapses to static high-contrast dots under `theme.reduceMotion`.
 */
export const StreamingIndicator = React.memo(function StreamingIndicator(props: { label?: string; compact?: boolean }) {
  const { theme } = useMobileTheme();
  const dotSize = props.compact ? 4 : 5;

  return (
    <View style={styles.row} accessibilityRole="progressbar">
      <View style={styles.dots}>
        <WaveDot delay={0} size={dotSize} color={theme.colors.accent} reduceMotion={theme.reduceMotion} />
        <WaveDot delay={140} size={dotSize} color={theme.colors.accent} reduceMotion={theme.reduceMotion} />
        <WaveDot delay={280} size={dotSize} color={theme.colors.accent} reduceMotion={theme.reduceMotion} />
      </View>
      {props.label ? (
        <Text
          style={{
            color: theme.colors.textSecondary,
            fontSize: props.compact ? 12.5 : 13,
            fontWeight: '600',
            flexShrink: 1,
          }}
          numberOfLines={1}
        >
          {props.label}
        </Text>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    minWidth: 0,
  },
  dots: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingVertical: 2,
  },
});
