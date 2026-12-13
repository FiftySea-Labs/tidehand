import { requireNativeViewManager } from 'expo-modules-core';
import type React from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import type { NativeProgressiveBlurProps } from '../features/bots/botChatScreenStyles';
import { MOBILE_CHAT_CHROME_Z } from '../features/bots/mobileChatChromeLayers';
import { useMobileTheme } from '../theme/ThemeProvider';

let NativeProgressiveBlurView: React.ComponentType<NativeProgressiveBlurProps> | null = null;
if (Platform.OS === 'ios') {
  try {
    NativeProgressiveBlurView = requireNativeViewManager<NativeProgressiveBlurProps>('TideHandProgressiveBlur');
  } catch {
    NativeProgressiveBlurView = null;
  }
}

export function MobileChatTopScrim({ height }: { height: number }) {
  const { theme } = useMobileTheme();
  return (
    <View pointerEvents="none" style={[styles.topHeaderScrim, { height }]}>
      {NativeProgressiveBlurView ? (
        <NativeProgressiveBlurView
          colorScheme={theme.scheme}
          backgroundColor={theme.colors.background}
          style={StyleSheet.absoluteFill}
        />
      ) : (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: theme.colors.background, opacity: 0.92 }]} />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  topHeaderScrim: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: MOBILE_CHAT_CHROME_Z.topScrim,
  },
});
