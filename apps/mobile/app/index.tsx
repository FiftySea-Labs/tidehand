import { View } from 'react-native';
import { Redirect } from 'expo-router';
import { useShallow } from 'zustand/react/shallow';
import { useHostSessionStore } from '../src/stores/remoteStores';
import { useMobileTheme } from '../src/theme/ThemeProvider';
import { peekPendingPairPayload } from '../src/transport/pairIntentStore';

/**
 * Entry gate: waits for SecureStore boot hydration before routing so already-paired
 * phones land straight in the 5-tab workspace (Sessions first) instead of flashing `/pair`.
 */
export default function EntryIndex() {
  const { bootReady, activeHost, demoMode } = useHostSessionStore(
    useShallow((s) => ({ bootReady: s.bootReady, activeHost: s.activeHost, demoMode: s.demoMode })),
  );
  const { theme } = useMobileTheme();
  const hasPendingPair = Boolean(peekPendingPairPayload());
  if (hasPendingPair) {
    return <Redirect href="/pair" />;
  }
  if (!bootReady) {
    return <View style={{ flex: 1, backgroundColor: theme.colors.background }} />;
  }
  if (!activeHost && !demoMode) {
    return <Redirect href="/pair" />;
  }
  return <Redirect href="/(tabs)/sessions" />;
}
