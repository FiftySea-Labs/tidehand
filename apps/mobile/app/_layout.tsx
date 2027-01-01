import '../src/transport/polyfills';
import type React from 'react';
import { memo, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { View } from 'react-native';
import { useFonts } from 'expo-font';
import { Stack, usePathname } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import {
  initialWindowMetrics,
  SafeAreaInsetsContext,
  SafeAreaProvider,
  useSafeAreaInsets,
} from 'react-native-safe-area-context';
import { enableFreeze } from 'react-native-screens';
import { AdaptiveTabletShell } from '../src/components/AdaptiveTabletShell';
import { AppLockProvider } from '../src/components/AppLockGate';
import { DemoModeBanner } from '../src/components/DemoModeBanner';
import { ForcedUpdateGate } from '../src/components/ForcedUpdateGate';
import { KeyCommandHost } from '../src/components/KeyCommandHost';
import { LiveActivitySyncBridge } from '../src/components/LiveActivitySyncBridge';
import { QuickCaptureWidgetSyncBridge } from '../src/features/projects/quick-capture/QuickCaptureWidgetSyncBridge';
import { MobileErrorBoundary } from '../src/components/MobileErrorBoundary';
import { MobileSpeechTtsBar } from '../src/components/MobileSpeechTtsBar';
import { MobileTelemetryNoticePill } from '../src/components/MobileTelemetryNoticePill';
import { MobileToastHost } from '../src/components/toast';
import { RootViewportProvider, useReliableWindowDimensions } from '../src/components/ResponsiveLayout';
import { MermaidRendererHost } from '../src/components/rich-content/MermaidRendererHost';
import { NativeShareIntentBridge } from '../src/components/NativeShareIntentBridge';
import { MobileUpdateProvider } from '../src/context/MobileUpdateContext';
import { RemoteAppProvider } from '../src/context/RemoteAppContext';
import { notifyForegroundInteraction } from '../src/context/remote-app/appForegroundState';
import { ensureLocalReminderNotificationSetup } from '../src/features/actions/mobileActionExecutor';
import { hydrateLocationPreferences } from '../src/features/location/locationPreferences';
import { pruneStalePastedTempFiles } from '../src/features/media/composerPasteHelpers';
import { hydrateScreenshotQuickAttachPreference } from '../src/features/media/screenshotQuickAttach';
import { hydrateUploadFullQualityPreference } from '../src/features/media/uploadImagePreferences';
import { hydrateLiveActivityPreference } from '../src/features/notifications/liveActivityController';
import {
  bindShareTargetsPrefsStorage,
  hydrateShareTargetPreferences,
} from '../src/features/share/sharePinnedTargetsStore';
import { getSharedMobilePrefsStorage } from '../src/transport/persistentStorage';
import {
  hydrateMobileTelemetry,
  recordMobileFeatureUsed,
  recordMobileOnboardingStep,
  recordMobilePairingOutcome,
  recordMobileRemoteConnect,
  recordMobileStartup,
  syncMobileTelemetryAppearance,
} from '../src/features/telemetry/runtime';
import { registerConnectTelemetryReporter } from '../src/transport/connectHost';
import { registerPairingTelemetryReporter } from '../src/transport/pairingClient';
import { useHostSessionStore, useMobileLanguage } from '../src/stores/remoteStores';
import { resolveWindowSizeClass } from '../src/theme/adaptiveLayout';
import { MobileThemeProvider, useMobileTheme } from '../src/theme/ThemeProvider';

// Keep native react-freeze disabled on Fabric + React 19: suspending blurred screens
// unmounts lower RNSScreenViews inside RNSScreenStackView, shifting sibling indices via
// Remove+Insert and causing react-native-screens to replace visible screens with static
// snapshots on iPad resize/rotation. Scoped Zustand selectors and memoized lists keep
// background screens idle without native screen freezing.
enableFreeze(false);

const APP_BOOT_STARTED_AT = Date.now();
let startupHealthRecorded = false;

const APP_FONTS = {
  'Geist-Regular': require('../assets/fonts/Geist-Regular.ttf'),
  'Geist-Medium': require('../assets/fonts/Geist-Medium.ttf'),
  'Geist-SemiBold': require('../assets/fonts/Geist-SemiBold.ttf'),
  'Geist-Bold': require('../assets/fonts/Geist-Bold.ttf'),
};

/**
 * Leaf pathname observer mounted ONLY while `demoMode === true`, so non-demo users
 * hold zero `usePathname()` subscriptions at the root layout.
 */
const DemoPathnameObserver = memo(function DemoPathnameObserver(props: {
  onPairRouteChange: (onPairRoute: boolean) => void;
}) {
  const { onPairRouteChange } = props;
  const pathname = usePathname();
  const isPairRoute = pathname.startsWith('/pair');
  useLayoutEffect(() => {
    onPairRouteChange(isPairRoute);
  }, [isPairRoute, onPairRouteChange]);
  return null;
});

/**
 * Isolates `demoMode` safe-area top-inset suppression so route transitions never
 * re-render `RootNavigator` or the `<Stack>` shell, and keeps `<Stack>` mounted
 * across `demoMode` toggles.
 */
function DemoSafeAreaInsetsProvider(props: { children: React.ReactNode }) {
  const demoMode = useHostSessionStore((s) => s.demoMode);
  const [onPairRoute, setOnPairRoute] = useState(false);
  const safeInsets = useSafeAreaInsets();
  const demoBannerVisible = demoMode && !onPairRoute;
  const childSafeInsets = useMemo(
    () => (demoBannerVisible ? { ...safeInsets, top: 0 } : safeInsets),
    [demoBannerVisible, safeInsets],
  );
  return (
    <>
      {demoMode ? <DemoPathnameObserver onPairRouteChange={setOnPairRoute} /> : null}
      <SafeAreaInsetsContext.Provider value={childSafeInsets}>{props.children}</SafeAreaInsetsContext.Provider>
    </>
  );
}

function RootNavigator() {
  const { theme, mode, presetId } = useMobileTheme();
  const language = useMobileLanguage();
  useEffect(() => {
    syncMobileTelemetryAppearance({ mode, preset: presetId });
  }, [mode, presetId]);
  const { width } = useReliableWindowDimensions();
  const isWide = resolveWindowSizeClass(width) !== 'compact';
  const stackScreenOptions = useMemo(
    () => ({
      headerShown: false,
      freezeOnBlur: false,
      animation: (isWide ? 'fade' : 'default') as 'fade' | 'default',
      contentStyle: { backgroundColor: theme.colors.background },
    }),
    [isWide, theme.colors.background],
  );
  return (
    <MobileErrorBoundary language={language}>
      <View
        style={{ flex: 1 }}
        onTouchStart={() => {
          notifyForegroundInteraction();
        }}
      >
        <ForcedUpdateGate language={language}>
          <AppLockProvider language={language}>
            <KeyCommandHost language={language}>
              <NativeShareIntentBridge />
              <QuickCaptureWidgetSyncBridge />
              <StatusBar style={theme.scheme === 'dark' ? 'light' : 'dark'} />
              <View style={{ flex: 1, backgroundColor: theme.colors.background }}>
                <DemoModeBanner />
                <DemoSafeAreaInsetsProvider>
                  <AdaptiveTabletShell>
                    <Stack screenOptions={stackScreenOptions} />
                    <MobileTelemetryNoticePill language={language} />
                    <MobileSpeechTtsBar language={language} />
                  </AdaptiveTabletShell>
                </DemoSafeAreaInsetsProvider>
              </View>
            </KeyCommandHost>
          </AppLockProvider>
        </ForcedUpdateGate>
        {/* Mounted outside ForcedUpdateGate so update verification/permission toasts stay visible on the forced-update screen. */}
        <MobileToastHost language={language} />
        <MermaidRendererHost />
        <LiveActivitySyncBridge />
      </View>
    </MobileErrorBoundary>
  );
}

export default function RootLayout() {
  // Load bundled Geist font weights asynchronously without blocking cold launch;
  // KaTeX fonts load lazily on first math render via `ensureKatexFontsLoaded()`.
  useFonts(APP_FONTS);
  useEffect(() => {
    registerConnectTelemetryReporter((outcome) => {
      recordMobileRemoteConnect(outcome);
      if (outcome.outcome === 'connected') {
        recordMobileFeatureUsed('remoteMobile');
      }
    });
    registerPairingTelemetryReporter((outcome) => {
      recordMobilePairingOutcome(outcome);
      if (outcome.outcome === 'succeeded') {
        recordMobileOnboardingStep('mobile_paired');
        recordMobileFeatureUsed('remoteMobile');
      }
    });
    void hydrateMobileTelemetry().then(() => {
      if (!startupHealthRecorded) {
        startupHealthRecorded = true;
        recordMobileStartup(Date.now() - APP_BOOT_STARTED_AT);
      }
    });
    void hydrateLocationPreferences();
    void hydrateScreenshotQuickAttachPreference();
    void hydrateUploadFullQualityPreference();
    void hydrateLiveActivityPreference();
    bindShareTargetsPrefsStorage(() => getSharedMobilePrefsStorage());
    void hydrateShareTargetPreferences();
    void ensureLocalReminderNotificationSetup();
    void pruneStalePastedTempFiles();
  }, []);
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <KeyboardProvider>
        <SafeAreaProvider initialMetrics={initialWindowMetrics}>
          <MobileThemeProvider>
            <MobileUpdateProvider>
              <RemoteAppProvider>
                <RootViewportProvider>
                  <RootNavigator />
                </RootViewportProvider>
              </RemoteAppProvider>
            </MobileUpdateProvider>
          </MobileThemeProvider>
        </SafeAreaProvider>
      </KeyboardProvider>
    </GestureHandlerRootView>
  );
}
