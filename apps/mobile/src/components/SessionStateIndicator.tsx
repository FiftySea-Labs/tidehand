import React, { useEffect } from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import type { ConversationRuntimeState } from '@tidehand/composer-kit';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';
import { resolveSessionStateIndicatorSpec } from './sessionStateIndicatorSpec';

/**
 * Isolated Reanimated pulse subcomponent so `idle`, `error`, `awaiting`, `unread_done`,
 * `draft`, and Reduce-Motion rows never allocate shared values or worklet subscriptions.
 */
const RunningPulseIndicator = React.memo(function RunningPulseIndicator(props: {
  accentColor: string;
  haloColor: string;
  testID: string;
}) {
  const haloOpacity = useSharedValue(0.9);
  const haloScale = useSharedValue(1);
  const coreOpacity = useSharedValue(1);

  useEffect(() => {
    haloOpacity.value = withRepeat(
      withSequence(
        withTiming(0.32, { duration: 750, easing: Easing.inOut(Easing.ease) }),
        withTiming(0.95, { duration: 750, easing: Easing.inOut(Easing.ease) }),
      ),
      -1,
      false,
    );
    haloScale.value = withRepeat(
      withSequence(
        withTiming(1.18, { duration: 750, easing: Easing.inOut(Easing.ease) }),
        withTiming(0.96, { duration: 750, easing: Easing.inOut(Easing.ease) }),
      ),
      -1,
      false,
    );
    coreOpacity.value = withRepeat(
      withSequence(
        withTiming(0.58, { duration: 750, easing: Easing.inOut(Easing.ease) }),
        withTiming(1, { duration: 750, easing: Easing.inOut(Easing.ease) }),
      ),
      -1,
      false,
    );
    return () => {
      cancelAnimation(haloOpacity);
      cancelAnimation(haloScale);
      cancelAnimation(coreOpacity);
    };
  }, [haloOpacity, haloScale, coreOpacity]);

  const haloAnimStyle = useAnimatedStyle(() => ({
    opacity: haloOpacity.value,
    transform: [{ scale: haloScale.value }],
  }));

  const coreAnimStyle = useAnimatedStyle(() => ({
    opacity: coreOpacity.value,
  }));

  return (
    <View
      testID={props.testID}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={styles.runningWrap}
    >
      <Animated.View style={[styles.runningHalo, { backgroundColor: props.haloColor }, haloAnimStyle]} />
      <Animated.View style={[styles.dot, { backgroundColor: props.accentColor }, coreAnimStyle]} />
    </View>
  );
});

/**
 * Unified 6-state conversation list indicator for Mobile BOT, Group Chat, and Project sheets:
 * - `error`       -> semantic danger `alertCircle` icon (shape + color distinct from dots)
 * - `running`     -> accent dot inside a soft `accentWash` halo ring with calm breathing pulse
 *                    (static dot-in-halo under Reduce Motion)
 * - `awaiting`    -> warning dot
 * - `unread_done` -> success dot
 * - `draft`       -> muted edit icon
 * - `idle`        -> null
 */
export const SessionStateIndicator = React.memo(function SessionStateIndicator(props: {
  state: ConversationRuntimeState;
  testID?: string;
}) {
  const { theme } = useMobileTheme();
  const spec = resolveSessionStateIndicatorSpec(props.state, theme.reduceMotion);

  if (spec.kind === 'none') return null;

  if (spec.kind === 'icon') {
    const color = spec.tone === 'danger' ? theme.colors.danger : theme.colors.muted;
    return (
      <View
        testID={props.testID ?? `sessionState.${props.state}`}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={styles.iconSlot}
      >
        <Reicon name={spec.icon} color={color} size={spec.size} boxSize={14} />
      </View>
    );
  }

  if (spec.kind === 'running') {
    const resolvedTestId = props.testID ?? 'sessionState.running';
    if (spec.pulse) {
      return (
        <RunningPulseIndicator
          testID={resolvedTestId}
          accentColor={theme.colors.accent}
          haloColor={theme.colors.accentWash}
        />
      );
    }
    return (
      <View
        testID={resolvedTestId}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={styles.runningWrap}
      >
        <View style={[styles.runningHalo, { backgroundColor: theme.colors.accentWash }]} />
        <View style={[styles.dot, { backgroundColor: theme.colors.accent }]} />
      </View>
    );
  }

  const dotColor = spec.tone === 'warning' ? theme.colors.warning : theme.colors.success;
  return (
    <View
      testID={props.testID ?? `sessionState.${props.state}`}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.dot, { backgroundColor: dotColor }]}
    />
  );
});

const styles = StyleSheet.create({
  iconSlot: {
    width: 14,
    height: 14,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  runningWrap: {
    width: 13,
    height: 13,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  runningHalo: {
    position: 'absolute',
    width: 13,
    height: 13,
    borderRadius: 6.5,
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
    flexShrink: 0,
  },
});
