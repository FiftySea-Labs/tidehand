import React, { useEffect } from 'react';
import { View } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import type { ConnectionIndicatorStatus } from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../i18n';
import type { MobileTheme } from '../theme/tokens';
import { useMobileTheme } from '../theme/ThemeProvider';

export function mobileConnectionStatusLabel(language: MobileLanguage, status: ConnectionIndicatorStatus): string {
  switch (status) {
    case 'lan':
      return tMobile(language, 'mobile.base.connectionLanConnected');
    case 'relay':
      return tMobile(language, 'mobile.base.connectionRelayConnected');
    case 'connecting':
      return tMobile(language, 'mobile.base.connectionConnecting');
    default:
      return tMobile(language, 'mobile.base.connectionDisconnected');
  }
}

export function mobileConnectionDotColor(theme: MobileTheme, status: ConnectionIndicatorStatus): string {
  switch (status) {
    case 'lan':
      return theme.colors.success;
    case 'relay':
      return theme.colors.info;
    case 'connecting':
      return theme.colors.warning;
    default:
      return theme.colors.muted;
  }
}

export function mobileConnectionBadgeColors(
  theme: MobileTheme,
  status: ConnectionIndicatorStatus,
): { bg: string; fg: string } {
  switch (status) {
    case 'lan':
      return { bg: theme.colors.successBg, fg: theme.colors.successFg };
    case 'relay':
      return { bg: theme.colors.infoBg, fg: theme.colors.infoFg };
    case 'connecting':
      return { bg: theme.colors.warningBg, fg: theme.colors.warningFg };
    default:
      return { bg: theme.colors.quiet, fg: theme.colors.muted };
  }
}

/**
 * Unified 4-state remote connection status indicator:
 * - gray (static)   -> disconnected
 * - yellow (pulse)  -> connecting / reconnecting (static under Reduce Motion)
 * - green (static)  -> LAN connected
 * - blue (static)   -> Relay connected
 */
export const ConnectionDot = React.memo(function ConnectionDot(props: {
  status: ConnectionIndicatorStatus;
  size?: number;
}) {
  const { theme } = useMobileTheme();
  const size = props.size ?? 8;
  const color = mobileConnectionDotColor(theme, props.status);
  const shouldPulse = props.status === 'connecting' && !theme.reduceMotion;

  const opacity = useSharedValue(1);
  const scale = useSharedValue(1);

  useEffect(() => {
    if (!shouldPulse) {
      cancelAnimation(opacity);
      cancelAnimation(scale);
      opacity.value = 1;
      scale.value = 1;
      return;
    }
    opacity.value = withRepeat(
      withSequence(
        withTiming(0.4, { duration: 600, easing: Easing.inOut(Easing.ease) }),
        withTiming(1, { duration: 600, easing: Easing.inOut(Easing.ease) }),
      ),
      -1,
      false,
    );
    scale.value = withRepeat(
      withSequence(
        withTiming(0.84, { duration: 600, easing: Easing.inOut(Easing.ease) }),
        withTiming(1, { duration: 600, easing: Easing.inOut(Easing.ease) }),
      ),
      -1,
      false,
    );
    return () => {
      cancelAnimation(opacity);
      cancelAnimation(scale);
    };
  }, [shouldPulse, opacity, scale]);

  const animStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
    transform: [{ scale: scale.value }],
  }));

  if (!shouldPulse) {
    return (
      <View
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: color,
          flexShrink: 0,
        }}
      />
    );
  }

  return (
    <Animated.View
      style={[
        {
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: color,
          flexShrink: 0,
        },
        animStyle,
      ]}
    />
  );
});
