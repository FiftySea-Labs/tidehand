import { useCallback, useEffect, useMemo } from 'react';
import type { BottomTabBarProps } from '@react-navigation/bottom-tabs';
import { Tabs, useGlobalSearchParams } from 'expo-router';
import { FloatingGlassTabBar } from '../../src/components/FloatingGlassTabBar';
import { tMobile, translateMobile } from '../../src/i18n';
import { useMobileLanguage } from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

export default function TabsLayout() {
  const { theme, setMode } = useMobileTheme();
  const language = useMobileLanguage();
  const { mode: devMode } = useGlobalSearchParams<{ mode?: string }>();

  useEffect(() => {
    if (!__DEV__ || !devMode) return;
    if (devMode === 'dark' || devMode === 'light' || devMode === 'auto') {
      setMode(devMode);
    }
  }, [devMode, setMode]);

  const renderTabBar = useCallback((props: BottomTabBarProps) => <FloatingGlassTabBar {...props} />, []);

  const screenOptions = useMemo(
    () => ({
      headerShown: false,
      freezeOnBlur: false,
      lazy: true,
      sceneStyle: {
        backgroundColor: theme.colors.background,
      },
    }),
    [theme.colors.background],
  );

  return (
    <Tabs tabBar={renderTabBar} screenOptions={screenOptions}>
      <Tabs.Screen name="sessions" options={{ title: tMobile(language, 'mobile.base.tabSessions') }} />
      <Tabs.Screen name="bots" options={{ title: translateMobile(language, 'tabBots') }} />
      <Tabs.Screen name="flows" options={{ title: translateMobile(language, 'tabFlows') }} />
      <Tabs.Screen name="projects" options={{ title: tMobile(language, 'mobile.projects.title') }} />
      <Tabs.Screen name="settings" options={{ title: translateMobile(language, 'tabSettings') }} />
    </Tabs>
  );
}
