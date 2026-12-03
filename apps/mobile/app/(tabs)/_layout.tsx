import { useCallback, useEffect, useMemo } from 'react';
import type { BottomTabBarProps } from '@react-navigation/bottom-tabs';
import { Tabs, useGlobalSearchParams, useRouter } from 'expo-router';
import { FloatingGlassTabBar } from '../../src/components/FloatingGlassTabBar';
import { hasActiveModalKeyScope } from '../../src/features/keyboard/keyCommands';
import { useKeyCommand } from '../../src/features/keyboard/useKeyCommand';
import { translateMobile } from '../../src/i18n';
import { useMobileLanguage, usePendingAttentionCount } from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

export default function TabsLayout() {
  const router = useRouter();
  const { theme, setMode } = useMobileTheme();
  const language = useMobileLanguage();
  const pendingAttentionCount = usePendingAttentionCount();
  const { mode: devMode } = useGlobalSearchParams<{ mode?: string }>();

  useEffect(() => {
    if (!__DEV__ || !devMode) return;
    if (devMode === 'dark' || devMode === 'light' || devMode === 'auto') {
      setMode(devMode);
    }
  }, [devMode, setMode]);

  const renderTabBar = useCallback((props: BottomTabBarProps) => <FloatingGlassTabBar {...props} />, []);

  useKeyCommand('tabBots', () => {
    if (hasActiveModalKeyScope()) return false;
    router.navigate('/(tabs)/bots');
    return true;
  });
  useKeyCommand('tabFlows', () => {
    if (hasActiveModalKeyScope()) return false;
    router.navigate('/(tabs)/flows');
    return true;
  });
  useKeyCommand('tabInbox', () => {
    if (hasActiveModalKeyScope()) return false;
    router.navigate('/(tabs)/inbox');
    return true;
  });
  useKeyCommand('tabSettings', () => {
    if (hasActiveModalKeyScope()) return false;
    router.navigate('/(tabs)/settings');
    return true;
  });

  const screenOptions = useMemo(
    () => ({
      headerShown: false,
      freezeOnBlur: true,
      lazy: true,
      sceneStyle: {
        backgroundColor: theme.colors.background,
      },
    }),
    [theme.colors.background],
  );

  return (
    <Tabs tabBar={renderTabBar} screenOptions={screenOptions}>
      <Tabs.Screen name="bots" options={{ title: translateMobile(language, 'tabBots') }} />
      <Tabs.Screen name="flows" options={{ title: translateMobile(language, 'tabFlows') }} />
      <Tabs.Screen
        name="inbox"
        options={{
          title: translateMobile(language, 'tabInbox'),
          tabBarBadge: pendingAttentionCount > 0 ? pendingAttentionCount : undefined,
        }}
      />
      <Tabs.Screen name="settings" options={{ title: translateMobile(language, 'tabSettings') }} />
    </Tabs>
  );
}
