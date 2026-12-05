import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { SafeModal } from '../../../components/SafeModal';
import { tMobile, type MobileLanguage } from '../../../i18n';
import { useMobileTheme } from '../../../theme/ThemeProvider';
import { useMobileTelemetryState } from '../../telemetry/runtime';

/**
 * Permanently mountable modal for inspecting scrubbed telemetry payloads dispatched
 * during the current session. Mounted at route root (`settings.tsx` and `/settings/privacy`)
 * to preserve iOS Fabric `<SafeModal>` unmount safety across window resizes.
 */
export function RecentReportsModal(props: { visible: boolean; language: MobileLanguage; onClose: () => void }) {
  const { theme } = useMobileTheme();
  const telemetryState = useMobileTelemetryState();

  return (
    <SafeModal
      visible={props.visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={props.onClose}
    >
      {() => (
        <SafeAreaView style={{ flex: 1, backgroundColor: theme.colors.background }}>
          <View style={[styles.modalHeader, { borderBottomColor: theme.colors.border }]}>
            <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '600' }}>
              {tMobile(props.language, 'mobile.settings.recentReportsTitle')}
            </Text>
            <Pressable onPress={props.onClose} hitSlop={8}>
              <Text style={{ color: theme.colors.accent, fontSize: 14, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.settings.telemetryNoticeGotIt')}
              </Text>
            </Pressable>
          </View>
          <ScrollView contentContainerStyle={{ padding: 18, gap: 12 }}>
            <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, lineHeight: 18 }}>
              {tMobile(props.language, 'mobile.settings.recentReportsSubtitle')}
            </Text>
            {telemetryState.recentDispatched.length === 0 ? (
              <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
                {tMobile(props.language, 'mobile.settings.noRecentReportsYet')}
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
  );
}

const styles = StyleSheet.create({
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
