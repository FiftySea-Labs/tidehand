import { useEffect, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import { tMobile } from '../../../i18n';
import { useHostSessionStore } from '../../../stores/remoteStores';
import { MOBILE_TELEMETRY_POLICY_URL } from '../../telemetry/mobileTelemetry';
import {
  resetMobileAnonymousId,
  setMobileCrashReportsEnabled,
  setMobileDiagnosticsEnabled,
  useMobileTelemetryState,
} from '../../telemetry/runtime';
import {
  SettingsActionRow,
  SettingsNavRow,
  SettingsSection,
  SettingsSwitchRow,
} from '../components/SettingsPrimitives';

/**
 * Privacy & anonymous diagnostics / crash reporting controls with externalized modal trigger.
 */
export function PrivacySectionContent(props: { onOpenRecentReports: () => void }) {
  const language = useHostSessionStore((s) => s.language);
  const telemetryState = useMobileTelemetryState();
  const [telemetryNotice, setTelemetryNotice] = useState<string | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    };
  }, []);

  return (
    <View style={styles.stack}>
      <SettingsSection
        title={tMobile(language, 'mobile.settings.sectionPrivacySharing')}
        footer={tMobile(language, 'mobile.settings.privacySharingFooter')}
      >
        {telemetryState.configured ? (
          <SettingsSwitchRow
            title={tMobile(language, 'mobile.settings.shareAnonymousDiagnostics')}
            value={telemetryState.diagnosticsEnabled}
            onValueChange={(next) => {
              void setMobileDiagnosticsEnabled(next);
            }}
          />
        ) : null}

        {telemetryState.sentryConfigured ? (
          <SettingsSwitchRow
            title={tMobile(language, 'mobile.settings.sendCrashReports')}
            value={telemetryState.crashReportsEnabled}
            onValueChange={(next) => {
              void setMobileCrashReportsEnabled(next);
            }}
          />
        ) : null}
      </SettingsSection>

      <SettingsSection
        title={tMobile(language, 'mobile.settings.sectionPrivacyTransparency')}
        messages={[telemetryNotice ? { text: telemetryNotice, tone: 'success' } : null]}
      >
        <SettingsNavRow
          icon="fileText"
          title={tMobile(language, 'mobile.settings.viewRecentReports')}
          value={
            telemetryState.recentDispatched.length > 0 ? String(telemetryState.recentDispatched.length) : undefined
          }
          onPress={props.onOpenRecentReports}
        />
        <SettingsActionRow
          icon="refresh"
          title={tMobile(language, 'mobile.settings.resetAnonymousId')}
          onPress={() => {
            void resetMobileAnonymousId().then(() => {
              setTelemetryNotice(tMobile(language, 'mobile.settings.anonymousIdReset'));
              if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
              noticeTimerRef.current = setTimeout(() => setTelemetryNotice(null), 2_500);
            });
          }}
        />
        <SettingsNavRow
          icon="arrowUpRight"
          title={tMobile(language, 'mobile.settings.telemetryPolicy')}
          onPress={() => {
            void WebBrowser.openBrowserAsync(MOBILE_TELEMETRY_POLICY_URL).catch(() => {});
          }}
        />
      </SettingsSection>
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: 20 },
});
