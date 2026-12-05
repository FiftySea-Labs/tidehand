import { useState } from 'react';
import { Pressable, Text } from 'react-native';
import { CapabilitiesOverviewContent } from '../../src/components/CapabilitiesOverviewModal';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import { canManageCapabilitiesOnHost } from '../../src/features/security/aclPermissions';
import {
  SettingsSubScreenScaffold,
  tapSettingsHaptic,
} from '../../src/features/settings/components/SettingsPrimitives';
import { tMobile } from '../../src/i18n';
import { useHostSessionStore } from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

export default function SettingsCapabilitiesScreen() {
  const { theme } = useMobileTheme();
  const language = useHostSessionStore((s) => s.language);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const { listMcpServers, listMcpOptOuts, setMcpServerEnabled, listSkills, setSkillEnabled } = useRemoteActions();
  const [refreshSignal, setRefreshSignal] = useState(0);

  const allowManageCaps = canManageCapabilitiesOnHost(effectiveAcl, hostCapabilities);

  return (
    <SettingsSubScreenScaffold
      title={tMobile(language, 'mobile.settings.aiCapabilities')}
      testID="settings.capabilities.screen"
      headerRight={
        <Pressable
          onPress={() => {
            tapSettingsHaptic();
            setRefreshSignal((v) => v + 1);
          }}
          hitSlop={8}
          style={{ paddingHorizontal: 8, paddingVertical: 4 }}
        >
          <Text style={{ color: theme.colors.accent, fontSize: 14, fontWeight: '600' }}>
            {tMobile(language, 'common.action.refresh')}
          </Text>
        </Pressable>
      }
    >
      <CapabilitiesOverviewContent
        active
        language={language}
        canManage={allowManageCaps}
        refreshSignal={refreshSignal}
        onListMcpServers={listMcpServers}
        onListMcpOptOuts={listMcpOptOuts}
        onSetMcpEnabled={setMcpServerEnabled}
        onListSkills={listSkills}
        onSetSkillEnabled={setSkillEnabled}
      />
    </SettingsSubScreenScaffold>
  );
}
