import React from 'react';
import { Platform, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { requireNativeViewManager } from 'expo-modules-core';
import { useMobileTheme } from '../theme/ThemeProvider';

interface NativeGlassProps {
  glassStyle?: 'regular' | 'clear';
  interactive?: boolean;
  tintColor?: string;
  cornerRadius?: number;
  colorScheme?: 'light' | 'dark';
  elevated?: boolean;
  style?: StyleProp<ViewStyle>;
}

let NativeGlassView: React.ComponentType<NativeGlassProps> | null = null;
if (Platform.OS === 'ios') {
  try {
    NativeGlassView = requireNativeViewManager<NativeGlassProps>('TideHandGlass');
  } catch {
    NativeGlassView = null;
  }
}

export interface LiquidGlassSurfaceProps {
  children?: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  contentStyle?: StyleProp<ViewStyle>;
  cornerRadius?: number;
  glassStyle?: 'regular' | 'clear';
  interactive?: boolean;
  tintColor?: string;
  elevated?: boolean;
}

/**
 * Scheme B native iOS 26+ Liquid Glass container (`UIGlassEffect`).
 * Gracefully degrades to a calm translucent surface on Android, Web, and unit tests.
 *
 * Performance: avoids JS-side `shadowRadius` on transparent wrappers (which forces
 * per-frame CoreAnimation alpha-channel offscreen shadow rasterization during scrolling).
 * On iOS, native `TideHandGlassView` renders hardware-accelerated `shadowPath` shadows
 * when `elevated` is true; on Android/Web, crisp hairline rims + light elevation keep 60fps.
 */
export const LiquidGlassSurface = React.memo(function LiquidGlassSurface({
  children,
  style,
  contentStyle,
  cornerRadius = 24,
  glassStyle = 'regular',
  interactive = true,
  tintColor,
  elevated = true,
}: LiquidGlassSurfaceProps) {
  const { theme } = useMobileTheme();
  const isDark = theme.scheme === 'dark';

  const fallbackBg = isDark ? 'rgba(28, 27, 26, 0.88)' : 'rgba(255, 255, 255, 0.88)';
  const subtleRim = isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(255, 255, 255, 0.72)';
  const outerHairline = isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(24, 24, 24, 0.07)';

  return (
    <View
      style={[
        styles.wrapper,
        {
          borderRadius: cornerRadius,
          borderCurve: 'continuous',
        },
        !NativeGlassView && elevated && styles.androidElevation,
        style,
      ]}
    >
      {NativeGlassView ? (
        <NativeGlassView
          glassStyle={glassStyle}
          interactive={interactive}
          tintColor={tintColor}
          cornerRadius={cornerRadius}
          colorScheme={theme.scheme}
          elevated={elevated}
          style={[StyleSheet.absoluteFill, { borderRadius: cornerRadius }]}
        />
      ) : (
        <View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            {
              backgroundColor: tintColor ?? fallbackBg,
              borderRadius: cornerRadius,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: outerHairline,
            },
          ]}
        />
      )}

      {/* Subtle specular rim preserves crispness against both light stone and dark charcoal backdrops. */}
      <View
        pointerEvents="none"
        style={[
          StyleSheet.absoluteFill,
          {
            borderRadius: cornerRadius,
            borderCurve: 'continuous',
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: NativeGlassView ? subtleRim : outerHairline,
          },
        ]}
      />

      <View style={[styles.content, { borderRadius: cornerRadius }, contentStyle]}>{children}</View>
    </View>
  );
});

const styles = StyleSheet.create({
  wrapper: {
    position: 'relative',
  },
  content: {
    overflow: 'hidden',
  },
  androidElevation: {
    elevation: 4,
  },
});
