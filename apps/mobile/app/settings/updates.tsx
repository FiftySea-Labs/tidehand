import { SettingsSubScreenScaffold } from '../../src/features/settings/components/SettingsPrimitives';
import { UpdatesSectionContent } from '../../src/features/settings/sections/UpdatesSectionContent';
import { tMobile } from '../../src/i18n';
import { useHostSessionStore } from '../../src/stores/remoteStores';

export default function SettingsUpdatesScreen() {
  const language = useHostSessionStore((s) => s.language);

  return (
    <SettingsSubScreenScaffold
      title={tMobile(language, 'mobile.settings.updatesAndAbout')}
      testID="settings.updates.screen"
    >
      <UpdatesSectionContent />
    </SettingsSubScreenScaffold>
  );
}
