import { SettingsSubScreenScaffold } from '../../src/features/settings/components/SettingsPrimitives';
import { AppLockSectionContent } from '../../src/features/settings/sections/AppLockSectionContent';
import { translateMobile } from '../../src/i18n';
import { useHostSessionStore } from '../../src/stores/remoteStores';

export default function SettingsAppLockScreen() {
  const language = useHostSessionStore((s) => s.language);

  return (
    <SettingsSubScreenScaffold title={translateMobile(language, 'appLockTitle')} testID="settings.appLock.screen">
      <AppLockSectionContent />
    </SettingsSubScreenScaffold>
  );
}
