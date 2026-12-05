import { SettingsSubScreenScaffold } from '../../src/features/settings/components/SettingsPrimitives';
import { PrivacySectionContent } from '../../src/features/settings/sections/PrivacySectionContent';
import { tMobile } from '../../src/i18n';
import { useHostSessionStore } from '../../src/stores/remoteStores';

export default function SettingsPrivacyScreen() {
  const language = useHostSessionStore((s) => s.language);

  return (
    <SettingsSubScreenScaffold
      title={tMobile(language, 'mobile.settings.privacyDiagnosticsSharing')}
      testID="settings.privacy.screen"
    >
      <PrivacySectionContent />
    </SettingsSubScreenScaffold>
  );
}
