import { SettingsSubScreenScaffold } from '../../src/features/settings/components/SettingsPrimitives';
import { DeviceCapabilitiesSectionContent } from '../../src/features/settings/sections/DeviceCapabilitiesSectionContent';
import { tMobile } from '../../src/i18n';
import { useHostSessionStore } from '../../src/stores/remoteStores';

export default function SettingsDeviceCapabilitiesScreen() {
  const language = useHostSessionStore((s) => s.language);

  return (
    <SettingsSubScreenScaffold
      title={tMobile(language, 'mobile.settings.deviceCapabilities')}
      testID="settings.deviceCapabilities.screen"
    >
      <DeviceCapabilitiesSectionContent />
    </SettingsSubScreenScaffold>
  );
}
