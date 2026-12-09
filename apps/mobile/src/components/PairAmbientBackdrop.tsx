import React, { useEffect, useState } from 'react';
import { AppState, StyleSheet, useWindowDimensions, View } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import Svg, { Circle, Defs, RadialGradient, Stop } from 'react-native-svg';
import { useMobileTheme } from '../theme/ThemeProvider';

export interface PairAmbientBackdropProps {
  /** Tightens the concentric tide pulse cadence while an active pairing handshake is in flight. */
  active?: boolean;
  /** Vertical focal point ratio (0..1) aligned behind the hero centerpiece. */
  focalRatio?: number;
}

/**
 * Calm, architectural ambient tide backdrop for the unpaired onboarding screen:
 * - Soft radial luminance wash centered behind the hero mark;
 * - Three concentric hairline tide rings breathing in staggered harmonic phase;
 * - Ultra-slow orbital arc accent with subtle nodes.
 *
 * Runs strictly on the Reanimated UI thread and automatically freezes whenever
 * `theme.reduceMotion` is enabled or the app moves to the background.
 */
export const PairAmbientBackdrop = React.memo(function PairAmbientBackdrop({
  active = false,
  focalRatio = 0.22,
}: PairAmbientBackdropProps) {
  const { theme } = useMobileTheme();
  const { width, height } = useWindowDimensions();
  const [appActive, setAppActive] = useState(() => AppState.currentState === 'active');

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      setAppActive(next === 'active');
    });
    return () => sub.remove();
  }, []);

  const shouldAnimate = !theme.reduceMotion && appActive;

  const haloPulse = useSharedValue(0);
  const ring1 = useSharedValue(0);
  const ring2 = useSharedValue(0);
  const ring3 = useSharedValue(0);
  const orbitDeg = useSharedValue(0);

  useEffect(() => {
    if (!shouldAnimate) {
      cancelAnimation(haloPulse);
      cancelAnimation(ring1);
      cancelAnimation(ring2);
      cancelAnimation(ring3);
      cancelAnimation(orbitDeg);
      haloPulse.value = 0.5;
      ring1.value = 0.35;
      ring2.value = 0.55;
      ring3.value = 0.25;
      return;
    }

    const cycleBase = active ? 2_600 : 5_600;
    const easeInOut = Easing.inOut(Easing.sin);

    haloPulse.value = withRepeat(
      withSequence(
        withTiming(1, { duration: Math.round(cycleBase * 0.72), easing: easeInOut }),
        withTiming(0, { duration: Math.round(cycleBase * 0.72), easing: easeInOut }),
      ),
      -1,
      false,
    );

    ring1.value = withRepeat(
      withSequence(
        withTiming(1, { duration: cycleBase, easing: easeInOut }),
        withTiming(0, { duration: cycleBase, easing: easeInOut }),
      ),
      -1,
      false,
    );

    ring2.value = withDelay(
      Math.round(cycleBase * 0.33),
      withRepeat(
        withSequence(
          withTiming(1, { duration: Math.round(cycleBase * 1.18), easing: easeInOut }),
          withTiming(0, { duration: Math.round(cycleBase * 1.18), easing: easeInOut }),
        ),
        -1,
        false,
      ),
    );

    ring3.value = withDelay(
      Math.round(cycleBase * 0.66),
      withRepeat(
        withSequence(
          withTiming(1, { duration: Math.round(cycleBase * 1.36), easing: easeInOut }),
          withTiming(0, { duration: Math.round(cycleBase * 1.36), easing: easeInOut }),
        ),
        -1,
        false,
      ),
    );

    orbitDeg.value = withRepeat(
      withTiming(360, { duration: active ? 16_000 : 38_000, easing: Easing.linear }),
      -1,
      false,
    );

    return () => {
      cancelAnimation(haloPulse);
      cancelAnimation(ring1);
      cancelAnimation(ring2);
      cancelAnimation(ring3);
      cancelAnimation(orbitDeg);
    };
  }, [active, haloPulse, orbitDeg, ring1, ring2, ring3, shouldAnimate]);

  const baseDiameter = Math.min(Math.max(width * 0.88, 300), 460);
  const centerX = width / 2;
  const centerY = Math.max(118, Math.round(height * focalRatio));

  const haloStyle = useAnimatedStyle(() => ({
    opacity: 0.78 + haloPulse.value * 0.22,
    transform: [{ scale: 0.96 + haloPulse.value * 0.09 }],
  }));

  const ring1Style = useAnimatedStyle(() => ({
    opacity: (theme.scheme === 'dark' ? 0.16 : 0.14) * (0.65 + ring1.value * 0.55),
    transform: [{ scale: 0.94 + ring1.value * 0.08 }],
  }));

  const ring2Style = useAnimatedStyle(() => ({
    opacity: (theme.scheme === 'dark' ? 0.11 : 0.095) * (0.6 + ring2.value * 0.55),
    transform: [{ scale: 0.95 + ring2.value * 0.07 }],
  }));

  const ring3Style = useAnimatedStyle(() => ({
    opacity: (theme.scheme === 'dark' ? 0.075 : 0.065) * (0.55 + ring3.value * 0.55),
    transform: [{ scale: 0.96 + ring3.value * 0.06 }],
  }));

  const orbitStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${orbitDeg.value}deg` }],
  }));

  const haloSize = Math.round(baseDiameter * 1.12);
  const ring1Size = Math.round(baseDiameter * 0.56);
  const ring2Size = Math.round(baseDiameter * 0.84);
  const ring3Size = Math.round(baseDiameter * 1.14);
  const orbitSize = ring2Size;

  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill} accessibilityElementsHidden>
      {/* Whisper-soft radial ambient glow anchored behind the hero sculpture */}
      <Animated.View
        style={[
          styles.centeredLayer,
          haloStyle,
          {
            width: haloSize,
            height: haloSize,
            left: centerX - haloSize / 2,
            top: centerY - haloSize / 2,
          },
        ]}
      >
        <Svg width={haloSize} height={haloSize} viewBox="0 0 200 200">
          <Defs>
            <RadialGradient id="tideHalo" cx="50%" cy="48%" r="50%">
              <Stop offset="0%" stopColor={theme.colors.accent} stopOpacity={theme.scheme === 'dark' ? 0.2 : 0.14} />
              <Stop
                offset="52%"
                stopColor={theme.colors.accent}
                stopOpacity={theme.scheme === 'dark' ? 0.065 : 0.045}
              />
              <Stop offset="100%" stopColor={theme.colors.accent} stopOpacity={0} />
            </RadialGradient>
          </Defs>
          <Circle cx={100} cy={100} r={100} fill="url(#tideHalo)" />
        </Svg>
      </Animated.View>

      {/* Concentric hairline tide rings */}
      <Animated.View
        style={[
          styles.ring,
          ring1Style,
          {
            width: ring1Size,
            height: ring1Size,
            borderRadius: ring1Size / 2,
            borderColor: theme.colors.accent,
            left: centerX - ring1Size / 2,
            top: centerY - ring1Size / 2,
          },
        ]}
      />
      <Animated.View
        style={[
          styles.ring,
          ring2Style,
          {
            width: ring2Size,
            height: ring2Size,
            borderRadius: ring2Size / 2,
            borderColor: theme.colors.muted,
            left: centerX - ring2Size / 2,
            top: centerY - ring2Size / 2,
          },
        ]}
      />
      <Animated.View
        style={[
          styles.ring,
          ring3Style,
          {
            width: ring3Size,
            height: ring3Size,
            borderRadius: ring3Size / 2,
            borderColor: theme.colors.muted,
            left: centerX - ring3Size / 2,
            top: centerY - ring3Size / 2,
          },
        ]}
      />

      {/* Slow architectural orbital nodes */}
      <Animated.View
        style={[
          styles.centeredLayer,
          orbitStyle,
          {
            width: orbitSize,
            height: orbitSize,
            left: centerX - orbitSize / 2,
            top: centerY - orbitSize / 2,
          },
        ]}
      >
        <View
          style={[
            styles.orbitDot,
            {
              backgroundColor: theme.colors.accent,
              opacity: theme.scheme === 'dark' ? 0.42 : 0.34,
              top: -2.5,
              left: orbitSize / 2 - 2.5,
            },
          ]}
        />
        <View
          style={[
            styles.orbitDotSmall,
            {
              backgroundColor: theme.colors.muted,
              opacity: theme.scheme === 'dark' ? 0.32 : 0.24,
              bottom: -2,
              left: orbitSize / 2 - 2,
            },
          ]}
        />
      </Animated.View>
    </View>
  );
});

const styles = StyleSheet.create({
  centeredLayer: {
    position: 'absolute',
    alignItems: 'center',
    justifyContent: 'center',
  },
  ring: {
    position: 'absolute',
    borderWidth: 1,
  },
  orbitDot: {
    position: 'absolute',
    width: 5,
    height: 5,
    borderRadius: 2.5,
  },
  orbitDotSmall: {
    position: 'absolute',
    width: 4,
    height: 4,
    borderRadius: 2,
  },
});
