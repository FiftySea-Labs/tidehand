import { SettingsSubScreenScaffold } from '../../src/features/settings/components/SettingsPrimitives';
import { NotificationsSectionContent } from '../../src/features/settings/sections/NotificationsSectionContent';
import { tMobile } from '../../src/i18n';
import { useHostSessionStore } from '../../src/stores/remoteStores';

export default function SettingsNotificationsScreen() {
  const language = useHostSessionStore((s) => s.language);

  return (
    <SettingsSubScreenScaffold
      title={tMobile(language, 'mobile.settings.notificationsAndPush')}
      testID="settings.notifications.screen"
    >
      <NotificationsSectionContent />
    </SettingsSubScreenScaffold>
  );
}
