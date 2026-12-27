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
  const shouldPulse = props.state === 'running' && !theme.reduceMotion;

  const haloOpacity = useSharedValue(0.9);
  const haloScale = useSharedValue(1);
  const coreOpacity = useSharedValue(1);

  useEffect(() => {
    if (!shouldPulse) {
      cancelAnimation(haloOpacity);
      cancelAnimation(haloScale);
      cancelAnimation(coreOpacity);
      haloOpacity.value = 0.9;
      haloScale.value = 1;
      coreOpacity.value = 1;
      return;
    }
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
  }, [shouldPulse, haloOpacity, haloScale, coreOpacity]);

  const haloAnimStyle = useAnimatedStyle(() => ({
    opacity: haloOpacity.value,
    transform: [{ scale: haloScale.value }],
  }));

  const coreAnimStyle = useAnimatedStyle(() => ({
    opacity: coreOpacity.value,
  }));

  if (props.state === 'idle') return null;

  if (props.state === 'error') {
    return (
      <View testID={props.testID ?? 'sessionState.error'} style={styles.iconSlot}>
        <Reicon name="alertCircle" color={theme.colors.danger} size={14} boxSize={14} />
      </View>
    );
  }

  if (props.state === 'draft') {
    return (
      <View testID={props.testID ?? 'sessionState.draft'} style={styles.iconSlot}>
        <Reicon name="edit" color={theme.colors.muted} size={13} boxSize={14} />
      </View>
    );
  }

  if (props.state === 'running') {
    return (
      <View testID={props.testID ?? 'sessionState.running'} style={styles.runningWrap}>
        {shouldPulse ? (
          <>
            <Animated.View style={[styles.runningHalo, { backgroundColor: theme.colors.accentWash }, haloAnimStyle]} />
            <Animated.View style={[styles.dot, { backgroundColor: theme.colors.accent }, coreAnimStyle]} />
          </>
        ) : (
          <>
            <View style={[styles.runningHalo, { backgroundColor: theme.colors.accentWash }]} />
            <View style={[styles.dot, { backgroundColor: theme.colors.accent }]} />
          </>
        )}
      </View>
    );
  }

  const dotColor = props.state === 'awaiting' ? theme.colors.warning : theme.colors.success;
  return (
    <View testID={props.testID ?? `sessionState.${props.state}`} style={[styles.dot, { backgroundColor: dotColor }]} />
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
