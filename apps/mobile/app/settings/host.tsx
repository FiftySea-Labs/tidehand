import { useState } from 'react';
import { useRouter } from 'expo-router';
import { HostSwitcherModal } from '../../src/components/HostSwitcherModal';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import { SettingsSubScreenScaffold } from '../../src/features/settings/components/SettingsPrimitives';
import { HostSectionContent } from '../../src/features/settings/sections/HostSectionContent';
import { useSettingsRemoteDataStore } from '../../src/features/settings/settingsDataStore';
import { tMobile } from '../../src/i18n';
import { useHostSessionStore } from '../../src/stores/remoteStores';

export default function SettingsHostScreen() {
  const router = useRouter();
  const language = useHostSessionStore((s) => s.language);
  const activeHost = useHostSessionStore((s) => s.activeHost);
  const hostPoolEntries = useHostSessionStore((s) => s.hostPoolEntries);
  const { switchHost, renameHost, removeHost } = useRemoteActions();
  const [showHostSwitcher, setShowHostSwitcher] = useState(false);

  return (
    <>
      <SettingsSubScreenScaffold
        title={tMobile(language, 'mobile.settings.hostOverviewAndAccess')}
        testID="settings.host.screen"
      >
        <HostSectionContent
          onOpenHostSwitcher={() => setShowHostSwitcher(true)}
          onOpenUsage={() => router.push('/settings/usage')}
          onOpenCapabilities={() => router.push('/settings/capabilities')}
        />
      </SettingsSubScreenScaffold>

      <HostSwitcherModal
        visible={showHostSwitcher}
        language={language}
        entries={hostPoolEntries}
        activeHostId={activeHost?.hostId ?? null}
        onSwitch={(hostId) => {
          setShowHostSwitcher(false);
          void switchHost(hostId);
        }}
        onRename={renameHost}
        onRemove={async (hostId) => {
          const empty = await removeHost(hostId);
          setShowHostSwitcher(false);
          if (empty) {
            useSettingsRemoteDataStore.getState().resetForHost(null);
            if (router.canDismiss()) {
              router.dismissAll();
            }
            router.replace('/pair');
          }
        }}
        onAddNew={() => {
          setShowHostSwitcher(false);
          router.push('/pair');
        }}
        onClose={() => setShowHostSwitcher(false)}
      />
    </>
  );
}
