import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Linking, StyleSheet, View } from 'react-native';
import * as Calendar from 'expo-calendar';
import * as Location from 'expo-location';
import * as MediaLibrary from 'expo-media-library';
import * as Notifications from 'expo-notifications';
import { tMobile } from '../../../i18n';
import { useHostSessionStore } from '../../../stores/remoteStores';
import {
  clearAllSessionLocationGrants,
  setLocationCapabilityEnabled,
  useLocationPreferences,
} from '../../location/locationPreferences';
import { setScreenshotQuickAttachEnabled, useScreenshotQuickAttachEnabled } from '../../media/screenshotQuickAttach';
import { setUploadFullQualityEnabled, useUploadFullQualityEnabled } from '../../media/uploadImagePreferences';
import {
  SettingsActionRow,
  SettingsInfoRow,
  SettingsSection,
  SettingsSwitchRow,
} from '../components/SettingsPrimitives';

type MobilePermState = 'granted' | 'denied' | 'undetermined';

function normalizeExpoPermStatus(status: string | undefined): MobilePermState {
  if (status === 'granted') return 'granted';
  if (status === 'denied') return 'denied';
  return 'undetermined';
}

/**
 * On-device native capabilities, OS permission status summary, and JIT controls
 * (notifications, calendar, location, photos, and screenshot quick-attach).
 */
export function DeviceCapabilitiesSectionContent() {
  const language = useHostSessionStore((s) => s.language);
  const locationPrefs = useLocationPreferences();
  const screenshotQuickAttachEnabled = useScreenshotQuickAttachEnabled();
  const uploadFullQualityEnabled = useUploadFullQualityEnabled();
  const [locationNotice, setLocationNotice] = useState<string | null>(null);
  const [permStates, setPermStates] = useState<{
    notifications: MobilePermState;
    calendar: MobilePermState;
    location: MobilePermState;
    photos: MobilePermState;
  }>({
    notifications: 'undetermined',
    calendar: 'undetermined',
    location: 'undetermined',
    photos: 'undetermined',
  });
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refreshPermissions = useCallback(async () => {
    const [notif, cal, loc, photos] = await Promise.all([
      Notifications.getPermissionsAsync().catch(() => ({ status: 'undetermined' })),
      Calendar.getCalendarPermissionsAsync().catch(() => ({ status: 'undetermined' })),
      Location.getForegroundPermissionsAsync().catch(() => ({ status: 'undetermined' })),
      MediaLibrary.getPermissionsAsync().catch(() => ({ status: 'undetermined' })),
    ]);
    setPermStates({
      notifications: normalizeExpoPermStatus(notif.status),
      calendar: normalizeExpoPermStatus(cal.status),
      location: normalizeExpoPermStatus(loc.status),
      photos: normalizeExpoPermStatus(photos.status),
    });
  }, []);

  useEffect(() => {
    void refreshPermissions();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void refreshPermissions();
    });
    return () => {
      sub.remove();
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    };
  }, [refreshPermissions]);

  const formatPermState = (state: MobilePermState) => {
    if (state === 'granted') return tMobile(language, 'mobile.settings.permStatusGranted');
    if (state === 'denied') return tMobile(language, 'mobile.settings.permStatusDenied');
    return tMobile(language, 'mobile.settings.permStatusNotSet');
  };

  return (
    <View style={styles.stack}>
      <SettingsSection
        title={tMobile(language, 'mobile.settings.systemPermissionsSection')}
        footer={tMobile(language, 'mobile.settings.systemPermissionsFooter')}
      >
        <SettingsInfoRow
          icon="shieldCheck"
          label={tMobile(language, 'mobile.settings.permNotifications')}
          value={formatPermState(permStates.notifications)}
          valueTone={permStates.notifications === 'granted' ? 'success' : 'muted'}
        />
        <SettingsInfoRow
          icon="clock"
          label={tMobile(language, 'mobile.settings.permCalendar')}
          value={formatPermState(permStates.calendar)}
          valueTone={permStates.calendar === 'granted' ? 'success' : 'muted'}
        />
        <SettingsInfoRow
          icon="mapPin"
          label={tMobile(language, 'mobile.settings.permLocation')}
          value={formatPermState(permStates.location)}
          valueTone={permStates.location === 'granted' ? 'success' : 'muted'}
        />
        <SettingsInfoRow
          icon="image"
          label={tMobile(language, 'mobile.settings.permPhotos')}
          value={formatPermState(permStates.photos)}
          valueTone={permStates.photos === 'granted' ? 'success' : 'muted'}
        />
        <SettingsActionRow
          title={tMobile(language, 'mobile.settings.openDeviceSettings')}
          tone="accent"
          onPress={() => {
            void Linking.openSettings().catch(() => {
              // Best-effort jump to OS app settings.
            });
          }}
        />
      </SettingsSection>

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
        <SettingsSwitchRow
          icon="camera"
          title={tMobile(language, 'mobile.settings.sendOriginalPhotos')}
          value={uploadFullQualityEnabled}
          onValueChange={setUploadFullQualityEnabled}
        />
      </SettingsSection>
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: 20 },
});
