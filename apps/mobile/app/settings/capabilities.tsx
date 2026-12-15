import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { CapabilitiesOverviewContent } from '../../src/components/CapabilitiesOverviewModal';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import { DEMO_HOST_ID } from '../../src/features/demo/demoFixtures';
import { canInspectCapabilitiesOnHost, canManageCapabilitiesOnHost } from '../../src/features/security/aclPermissions';
import {
  SettingsSection,
  SettingsSubScreenScaffold,
  tapSettingsHaptic,
} from '../../src/features/settings/components/SettingsPrimitives';
import { tMobile } from '../../src/i18n';
import { useHostSessionStore } from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

export default function SettingsCapabilitiesScreen() {
  const { theme } = useMobileTheme();
  const router = useRouter();
  const { tab: tabParam } = useLocalSearchParams<{ tab?: string }>();
  const initialTab = tabParam === 'skills' ? 'skills' : tabParam === 'mcp' ? 'mcp' : undefined;
  const language = useHostSessionStore((s) => s.language);
  const activeHost = useHostSessionStore((s) => s.activeHost);
  const demoMode = useHostSessionStore((s) => s.demoMode);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const connectionState = useHostSessionStore((s) => s.connectionState);
  const {
    listMcpServers,
    listMcpOptOuts,
    setMcpServerEnabled,
    listSkills,
    listSystemSkills,
    inspectSkill,
    setSkillEnabled,
    getSkillLearningSettings,
    getPendingSkillSuggestionsCount,
    saveSkillLearningSettings,
  } = useRemoteActions();
  const [refreshSignal, setRefreshSignal] = useState(0);

  const allowInspectCaps =
    (Boolean(activeHost) || demoMode) && canInspectCapabilitiesOnHost(effectiveAcl, hostCapabilities);
  const allowManageCaps = !demoMode && canManageCapabilitiesOnHost(effectiveAcl, hostCapabilities);
  const isOnline = connectionState.kind === 'online';
  const hostKey = activeHost?.hostId ?? (demoMode ? DEMO_HOST_ID : 'none');

  return (
    <SettingsSubScreenScaffold
      title={tMobile(language, 'mobile.settings.aiCapabilities')}
      testID="settings.capabilities.screen"
      headerRight={
        allowInspectCaps ? (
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
        ) : undefined
      }
    >
      {allowInspectCaps ? (
        <CapabilitiesOverviewContent
          key={hostKey}
          active
          initialTab={initialTab}
          language={language}
          canManage={allowManageCaps}
          hostKey={hostKey}
          isOnline={isOnline}
          refreshSignal={refreshSignal}
          onListMcpServers={listMcpServers}
          onListMcpOptOuts={listMcpOptOuts}
          onSetMcpEnabled={setMcpServerEnabled}
          onListSkills={listSkills}
          onListSystemSkills={listSystemSkills}
          onInspectSkill={inspectSkill}
          onSetSkillEnabled={setSkillEnabled}
          onGetSkillLearningSettings={getSkillLearningSettings}
          onGetPendingSkillSuggestionsCount={getPendingSkillSuggestionsCount}
          onSaveSkillLearningSettings={saveSkillLearningSettings}
          onOpenInbox={() => router.navigate('/(tabs)/inbox' as never)}
        />
      ) : (
        <SettingsSection>
          <View style={{ paddingHorizontal: 16, paddingVertical: 14 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 13.5, lineHeight: 20 }}>
              {tMobile(language, 'mobile.settings.sectionUnavailable')}
            </Text>
          </View>
        </SettingsSection>
      )}
    </SettingsSubScreenScaffold>
  );
}
