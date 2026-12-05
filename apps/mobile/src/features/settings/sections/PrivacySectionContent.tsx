import { useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import { SafeAreaView } from 'react-native-safe-area-context';
import { SafeModal } from '../../../components/SafeModal';
import { tMobile } from '../../../i18n';
import { useHostSessionStore } from '../../../stores/remoteStores';
import { useMobileTheme } from '../../../theme/ThemeProvider';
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
 * Privacy & anonymous diagnostics / crash reporting controls with full payload inspection.
 */
export function PrivacySectionContent() {
  const { theme } = useMobileTheme();
  const language = useHostSessionStore((s) => s.language);
  const telemetryState = useMobileTelemetryState();
  const [telemetryNotice, setTelemetryNotice] = useState<string | null>(null);
  const [showRecentReportsModal, setShowRecentReportsModal] = useState(false);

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
          onPress={() => setShowRecentReportsModal(true)}
        />
        <SettingsActionRow
          icon="refresh"
          title={tMobile(language, 'mobile.settings.resetAnonymousId')}
          onPress={() => {
            void resetMobileAnonymousId().then(() => {
              setTelemetryNotice(tMobile(language, 'mobile.settings.anonymousIdReset'));
              setTimeout(() => setTelemetryNotice(null), 2_500);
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

      <SafeModal
        visible={showRecentReportsModal}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setShowRecentReportsModal(false)}
      >
        {() => (
          <SafeAreaView style={{ flex: 1, backgroundColor: theme.colors.background }}>
            <View style={[styles.modalHeader, { borderBottomColor: theme.colors.border }]}>
              <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '600' }}>
                {tMobile(language, 'mobile.settings.recentReportsTitle')}
              </Text>
              <Pressable onPress={() => setShowRecentReportsModal(false)} hitSlop={8}>
                <Text style={{ color: theme.colors.accent, fontSize: 14, fontWeight: '600' }}>
                  {tMobile(language, 'mobile.settings.telemetryNoticeGotIt')}
                </Text>
              </Pressable>
            </View>
            <ScrollView contentContainerStyle={{ padding: 18, gap: 12 }}>
              <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, lineHeight: 18 }}>
                {tMobile(language, 'mobile.settings.recentReportsSubtitle')}
              </Text>
              {telemetryState.recentDispatched.length === 0 ? (
                <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
                  {tMobile(language, 'mobile.settings.noRecentReportsYet')}
                </Text>
              ) : (
                <View style={[styles.jsonBox, { backgroundColor: theme.colors.quiet }]}>
                  <Text
                    selectable
                    style={{
                      color: theme.colors.text,
                      fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
                      fontSize: 11.5,
                      lineHeight: 16,
                    }}
                  >
                    {JSON.stringify(telemetryState.recentDispatched, null, 2)}
                  </Text>
                </View>
              )}
            </ScrollView>
          </SafeAreaView>
        )}
      </SafeModal>
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: 20 },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  jsonBox: {
    borderRadius: 12,
    padding: 12,
  },
});
