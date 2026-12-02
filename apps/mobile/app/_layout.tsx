import '../src/transport/polyfills';
import { useEffect, useMemo } from 'react';
import { useFonts } from 'expo-font';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { enableFreeze } from 'react-native-screens';
import { AppLockProvider } from '../src/components/AppLockGate';
import { ForcedUpdateGate } from '../src/components/ForcedUpdateGate';
import { KeyCommandHost } from '../src/components/KeyCommandHost';
import { NativeShareIntentBridge } from '../src/components/NativeShareIntentBridge';
import { MobileUpdateProvider } from '../src/context/MobileUpdateContext';
import { RemoteAppProvider } from '../src/context/RemoteAppContext';
import { ensureLocalReminderNotificationSetup } from '../src/features/actions/mobileActionExecutor';
import { hydrateLocationPreferences } from '../src/features/location/locationPreferences';
import { hydrateScreenshotQuickAttachPreference } from '../src/features/media/screenshotQuickAttach';
import { useMobileLanguage } from '../src/stores/remoteStores';
import { MobileThemeProvider, useMobileTheme } from '../src/theme/ThemeProvider';

// Freeze blurred screens at the native screens layer so background tabs/stack screens
// never waste JS/UI frames re-rendering while another screen is scrolling.
enableFreeze(true);

const GEIST_FONTS = {
  'Geist-Regular': require('../assets/fonts/Geist-Regular.ttf'),
  'Geist-Medium': require('../assets/fonts/Geist-Medium.ttf'),
  'Geist-SemiBold': require('../assets/fonts/Geist-SemiBold.ttf'),
  'Geist-Bold': require('../assets/fonts/Geist-Bold.ttf'),
};

function RootNavigator() {
  const { theme } = useMobileTheme();
  const language = useMobileLanguage();
  const stackScreenOptions = useMemo(
    () => ({
      headerShown: false,
      freezeOnBlur: true,
      contentStyle: { backgroundColor: theme.colors.background },
    }),
    [theme.colors.background],
  );
  return (
    <KeyCommandHost language={language}>
      <ForcedUpdateGate language={language}>
        <AppLockProvider language={language}>
          <NativeShareIntentBridge />
          <StatusBar style={theme.scheme === 'dark' ? 'light' : 'dark'} />
          <Stack screenOptions={stackScreenOptions} />
        </AppLockProvider>
      </ForcedUpdateGate>
    </KeyCommandHost>
  );
}

export default function RootLayout() {
  // Load bundled Geist font weights asynchronously without blocking cold launch.
  useFonts(GEIST_FONTS);
  useEffect(() => {
    void hydrateLocationPreferences();
    void hydrateScreenshotQuickAttachPreference();
    void ensureLocalReminderNotificationSetup();
  }, []);
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <KeyboardProvider>
        <SafeAreaProvider>
          <MobileThemeProvider>
            <MobileUpdateProvider>
              <RemoteAppProvider>
                <RootNavigator />
              </RemoteAppProvider>
            </MobileUpdateProvider>
          </MobileThemeProvider>
        </SafeAreaProvider>
      </KeyboardProvider>
    </GestureHandlerRootView>
  );
}
