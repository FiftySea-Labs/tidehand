import { useEffect, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { tMobile } from '../../../i18n';
import { useHostSessionStore } from '../../../stores/remoteStores';
import {
  clearAllSessionLocationGrants,
  setLocationCapabilityEnabled,
  useLocationPreferences,
} from '../../location/locationPreferences';
import { setScreenshotQuickAttachEnabled, useScreenshotQuickAttachEnabled } from '../../media/screenshotQuickAttach';
import { SettingsActionRow, SettingsSection, SettingsSwitchRow } from '../components/SettingsPrimitives';

/**
 * On-device native capabilities & JIT permission controls (location & screenshot quick-attach).
 */
export function DeviceCapabilitiesSectionContent() {
  const language = useHostSessionStore((s) => s.language);
  const locationPrefs = useLocationPreferences();
  const screenshotQuickAttachEnabled = useScreenshotQuickAttachEnabled();
  const [locationNotice, setLocationNotice] = useState<string | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    };
  }, []);

  return (
    <View style={styles.stack}>
      <SettingsSection
        footer={tMobile(language, 'mobile.settings.locationCapabilityHint')}
        messages={[locationNotice ? { text: locationNotice, tone: 'success' } : null]}
      >
        <SettingsSwitchRow
          icon="mapPin"
          title={tMobile(language, 'mobile.settings.locationCapability')}
          value={locationPrefs.enabled}
          onValueChange={setLocationCapabilityEnabled}
        />
        {locationPrefs.sessionCityGrantCount > 0 ? (
          <SettingsActionRow
            title={tMobile(language, 'mobile.settings.locationClearSessionGrants', {
              count: locationPrefs.sessionCityGrantCount,
            })}
            tone="accent"
            onPress={() => {
              clearAllSessionLocationGrants();
              setLocationNotice(tMobile(language, 'mobile.settings.locationSessionGrantsCleared'));
              if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
              noticeTimerRef.current = setTimeout(() => setLocationNotice(null), 2_500);
            }}
          />
        ) : null}
      </SettingsSection>

      <SettingsSection footer={tMobile(language, 'mobile.settings.screenshotQuickAttachHint')}>
        <SettingsSwitchRow
          icon="image"
          title={tMobile(language, 'mobile.settings.screenshotQuickAttach')}
          value={screenshotQuickAttachEnabled}
          onValueChange={setScreenshotQuickAttachEnabled}
        />
      </SettingsSection>
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: 20 },
});
