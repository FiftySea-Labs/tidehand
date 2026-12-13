import { AVATAR_AMBIENT_BREATH_MS, avatarAmbientDelayMs } from '@tidehand/avatar-kit';
import { type ReactNode, useEffect } from 'react';
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withRepeat,
  withTiming,
} from 'react-native-reanimated';
import { useAvatarVisible } from './AvatarVisibility';

/**
 * Zero-repaint UI-thread ambient breathing wrapper for idle pinned BOT/Flow tiles.
 * Automatically pauses and resets when off-screen, blurred, backgrounded, or under Reduce Motion.
 */
export function AmbientBreathView(props: { active: boolean; seed: string; children: ReactNode }) {
  const visible = useAvatarVisible(props.active);
  const progress = useSharedValue(0);

  useEffect(() => {
    if (!visible) {
      cancelAnimation(progress);
      progress.value = 0;
      return;
    }
    const halfCycle = AVATAR_AMBIENT_BREATH_MS / 2;
    const delayMs = avatarAmbientDelayMs(props.seed) % halfCycle;
    progress.value = withDelay(
      delayMs,
      withRepeat(withTiming(1, { duration: halfCycle, easing: Easing.inOut(Easing.sin) }), -1, true),
    );
    return () => {
      cancelAnimation(progress);
    };
  }, [visible, props.seed, progress]);

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: -1.2 * progress.value }, { scale: 1 + 0.016 * progress.value }],
  }));

  return <Animated.View style={animatedStyle}>{props.children}</Animated.View>;
}
