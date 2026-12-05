import { useState } from 'react';
import { Text, View } from 'react-native';
import { RecentReportsModal } from '../../src/features/settings/components/RecentReportsModal';
import { SettingsSection, SettingsSubScreenScaffold } from '../../src/features/settings/components/SettingsPrimitives';
import { PrivacySectionContent } from '../../src/features/settings/sections/PrivacySectionContent';
import { useMobileTelemetryState } from '../../src/features/telemetry/runtime';
import { tMobile } from '../../src/i18n';
import { useHostSessionStore } from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

export default function SettingsPrivacyScreen() {
  const { theme } = useMobileTheme();
  const language = useHostSessionStore((s) => s.language);
  const telemetryState = useMobileTelemetryState();
  const [showRecentReports, setShowRecentReports] = useState(false);

  return (
    <>
      <SettingsSubScreenScaffold
        title={tMobile(language, 'mobile.settings.privacyDiagnosticsSharing')}
        testID="settings.privacy.screen"
      >
        {telemetryState.anyConfigured ? (
          <PrivacySectionContent onOpenRecentReports={() => setShowRecentReports(true)} />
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

      <RecentReportsModal visible={showRecentReports} language={language} onClose={() => setShowRecentReports(false)} />
    </>
  );
}
