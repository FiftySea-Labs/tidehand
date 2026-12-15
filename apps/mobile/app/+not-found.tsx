import { useEffect } from 'react';
import { View } from 'react-native';
import { Redirect, usePathname, useRouter } from 'expo-router';
import { useShallow } from 'zustand/react/shallow';
import { resolveTabReturnAction } from '../src/features/navigation/tabletShell';
import { useHostSessionStore } from '../src/stores/remoteStores';
import { useMobileTheme } from '../src/theme/ThemeProvider';

/**
 * Catch-all fallback preventing Expo Router's default Unmatched Route screen
 * from surfacing on unrecognized deep links or stale navigation states.
 * Unwinds cleanly back to `(tabs)` on warm start to avoid stacking duplicate tabs.
 */
export default function NotFoundRedirect() {
  const router = useRouter();
  const pathname = usePathname();
  const { theme } = useMobileTheme();
  const { bootReady, activeHost, demoMode } = useHostSessionStore(
    useShallow((s) => ({ bootReady: s.bootReady, activeHost: s.activeHost, demoMode: s.demoMode })),
  );
  const canDismiss = router.canDismiss();

  useEffect(() => {
    if (!canDismiss) return;
    if (activeHost || demoMode) {
      const navAction = resolveTabReturnAction(pathname, canDismiss);
      if (navAction === 'dismissTo') {
        router.dismissTo('/(tabs)/bots' as never);
      } else if (navAction === 'replace') {
        router.replace('/(tabs)/bots' as never);
      } else {
        router.navigate('/(tabs)/bots' as never);
      }
      return;
    }
    if (bootReady) {
      router.replace('/pair' as never);
    }
  }, [activeHost, bootReady, canDismiss, demoMode, pathname, router]);

  if (!canDismiss) {
    return <Redirect href="/" />;
  }
  return <View style={{ flex: 1, backgroundColor: theme.colors.background }} />;
}
