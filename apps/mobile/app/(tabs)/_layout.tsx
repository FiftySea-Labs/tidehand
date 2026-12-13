import { useCallback, useEffect, useMemo } from 'react';
import type { BottomTabBarProps } from '@react-navigation/bottom-tabs';
import { Tabs, useGlobalSearchParams } from 'expo-router';
import { resolveInboxNavBadge } from '@tidehand/remote-protocol';
import { FloatingGlassTabBar } from '../../src/components/FloatingGlassTabBar';
import { tMobile, translateMobile } from '../../src/i18n';
import { useInboxUnreadCount, useMobileLanguage, usePendingAttentionCount } from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

export default function TabsLayout() {
  const { theme, setMode } = useMobileTheme();
  const language = useMobileLanguage();
  const pendingAttentionCount = usePendingAttentionCount();
  const inboxUnreadCount = useInboxUnreadCount();
  const inboxBadge = resolveInboxNavBadge({ actionable: pendingAttentionCount, unread: inboxUnreadCount });
  const inboxAccessibilityLabel = inboxBadge.count
    ? tMobile(language, 'inbox.badge.aria', { count: inboxBadge.count })
    : inboxBadge.dot
      ? tMobile(language, 'inbox.badge.unreadAria', { count: inboxBadge.unread })
      : translateMobile(language, 'tabInbox');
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
      <Tabs.Screen name="bots" options={{ title: translateMobile(language, 'tabBots') }} />
      <Tabs.Screen name="flows" options={{ title: translateMobile(language, 'tabFlows') }} />
      <Tabs.Screen
        name="inbox"
        options={{
          title: translateMobile(language, 'tabInbox'),
          tabBarAccessibilityLabel: inboxAccessibilityLabel,
          tabBarBadge: inboxBadge.count ?? (inboxBadge.dot ? '' : undefined),
        }}
      />
      <Tabs.Screen name="settings" options={{ title: translateMobile(language, 'tabSettings') }} />
    </Tabs>
  );
}
