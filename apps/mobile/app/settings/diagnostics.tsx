import { SettingsSubScreenScaffold } from '../../src/features/settings/components/SettingsPrimitives';
import { DiagnosticsSectionContent } from '../../src/features/settings/sections/DiagnosticsSectionContent';
import { tMobile } from '../../src/i18n';
import { useHostSessionStore } from '../../src/stores/remoteStores';

export default function SettingsDiagnosticsScreen() {
  const language = useHostSessionStore((s) => s.language);

  return (
    <SettingsSubScreenScaffold
      title={tMobile(language, 'mobile.settings.diagnosticsAndAdvanced')}
      testID="settings.diagnostics.screen"
    >
      <DiagnosticsSectionContent />
    </SettingsSubScreenScaffold>
  );
}
