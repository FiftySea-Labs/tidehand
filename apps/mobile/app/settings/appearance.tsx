import { SettingsSubScreenScaffold } from '../../src/features/settings/components/SettingsPrimitives';
import { AppearanceSectionContent } from '../../src/features/settings/sections/AppearanceSectionContent';
import { translateMobile } from '../../src/i18n';
import { useHostSessionStore } from '../../src/stores/remoteStores';

export default function SettingsAppearanceScreen() {
  const language = useHostSessionStore((s) => s.language);

  return (
    <SettingsSubScreenScaffold
      title={translateMobile(language, 'settingsAppearance')}
      testID="settings.appearance.screen"
    >
      <AppearanceSectionContent />
    </SettingsSubScreenScaffold>
  );
}
