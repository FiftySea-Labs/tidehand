import { useState } from 'react';
import { Pressable, Text } from 'react-native';
import { UsageOverviewContent } from '../../src/components/UsageOverviewModal';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import {
  SettingsSubScreenScaffold,
  tapSettingsHaptic,
} from '../../src/features/settings/components/SettingsPrimitives';
import { tMobile } from '../../src/i18n';
import { useHostSessionStore } from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

export default function SettingsUsageScreen() {
  const { theme } = useMobileTheme();
  const language = useHostSessionStore((s) => s.language);
  const { getUsageSummary, getUsageBreakdown, getUsageQuotas } = useRemoteActions();
  const [refreshSignal, setRefreshSignal] = useState(0);

  return (
    <SettingsSubScreenScaffold
      title={tMobile(language, 'mobile.settings.usageQuotas')}
      testID="settings.usage.screen"
      headerRight={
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
      }
    >
      <UsageOverviewContent
        active
        language={language}
        refreshSignal={refreshSignal}
        onLoadSummary={getUsageSummary}
        onLoadBreakdown={getUsageBreakdown}
        onLoadQuotas={getUsageQuotas}
      />
    </SettingsSubScreenScaffold>
  );
}
