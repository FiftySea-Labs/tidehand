import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { UsageOverviewContent } from '../../src/components/UsageOverviewModal';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import { DEMO_HOST_ID } from '../../src/features/demo/demoFixtures';
import { canViewUsageOnHost } from '../../src/features/security/aclPermissions';
import {
  SettingsSection,
  SettingsSubScreenScaffold,
  tapSettingsHaptic,
} from '../../src/features/settings/components/SettingsPrimitives';
import { tMobile } from '../../src/i18n';
import { useHostSessionStore } from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

export default function SettingsUsageScreen() {
  const { theme } = useMobileTheme();
  const language = useHostSessionStore((s) => s.language);
  const activeHost = useHostSessionStore((s) => s.activeHost);
  const demoMode = useHostSessionStore((s) => s.demoMode);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const connectionState = useHostSessionStore((s) => s.connectionState);
  const { getUsageSummary, getUsageBreakdown, getUsageQuotas } = useRemoteActions();
  const [refreshSignal, setRefreshSignal] = useState(0);

  const allowViewUsage = (Boolean(activeHost) || demoMode) && canViewUsageOnHost(hostCapabilities);
  const isOnline = connectionState.kind === 'online';
  const hostKey = activeHost?.hostId ?? (demoMode ? DEMO_HOST_ID : 'none');

  return (
    <SettingsSubScreenScaffold
      title={tMobile(language, 'mobile.settings.usageQuotas')}
      testID="settings.usage.screen"
      headerRight={
        allowViewUsage ? (
          <Pressable
            onPress={() => {
              tapSettingsHaptic();
              setRefreshSignal((v) => v + 1);
            }}
            hitSlop={8}
            style={{ paddingHorizontal: 8, paddingVertical: 4 }}
          >
            <Text style={{ color: theme.colors.accent, fontSize: 14, fontWeight: '600' }}>
              {tMobile(language, 'common.action.refresh')}
            </Text>
          </Pressable>
        ) : undefined
      }
    >
      {allowViewUsage ? (
        <UsageOverviewContent
          key={hostKey}
          active
          language={language}
          hostKey={hostKey}
          isOnline={isOnline}
          refreshSignal={refreshSignal}
          onLoadSummary={getUsageSummary}
          onLoadBreakdown={getUsageBreakdown}
          onLoadQuotas={getUsageQuotas}
        />
      ) : (
        <SettingsSection>
          <View style={{ paddingHorizontal: 16, paddingVertical: 14 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 13.5, lineHeight: 20 }}>
              {tMobile(language, 'mobile.settings.sectionUnavailable')}
            </Text>
          </View>
        </SettingsSection>
      )}
    </SettingsSubScreenScaffold>
  );
}
