import { useCallback, useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { type Href, useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTabletShell } from '../../src/components/AdaptiveTabletShell';
import { CapabilitiesOverviewContent } from '../../src/components/CapabilitiesOverviewModal';
import { FLOATING_TAB_BAR_CLEARANCE } from '../../src/components/FloatingGlassTabBar';
import { HostSwitcherModal } from '../../src/components/HostSwitcherModal';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import { UsageOverviewContent } from '../../src/components/UsageOverviewModal';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import { DEMO_HOST_ID } from '../../src/features/demo/demoFixtures';
import {
  canInspectCapabilitiesOnHost,
  canManageCapabilitiesOnHost,
  canViewUsageOnHost,
} from '../../src/features/security/aclPermissions';
import { LanguagePickerModal } from '../../src/features/settings/components/LanguagePickerModal';
import { RecentReportsModal } from '../../src/features/settings/components/RecentReportsModal';
import { SettingsHomeList } from '../../src/features/settings/components/SettingsHomeList';
import { tapSettingsHaptic } from '../../src/features/settings/components/SettingsPrimitives';
import { AppearanceSectionContent } from '../../src/features/settings/sections/AppearanceSectionContent';
import { AppLockSectionContent } from '../../src/features/settings/sections/AppLockSectionContent';
import { DeviceCapabilitiesSectionContent } from '../../src/features/settings/sections/DeviceCapabilitiesSectionContent';
import { DiagnosticsSectionContent } from '../../src/features/settings/sections/DiagnosticsSectionContent';
import { HostSectionContent } from '../../src/features/settings/sections/HostSectionContent';
import { NotificationsSectionContent } from '../../src/features/settings/sections/NotificationsSectionContent';
import { PrivacySectionContent } from '../../src/features/settings/sections/PrivacySectionContent';
import { UpdatesSectionContent } from '../../src/features/settings/sections/UpdatesSectionContent';
import {
  useSettingsRemoteDataStore,
  useSyncHostSettingsRemoteData,
} from '../../src/features/settings/settingsDataStore';
import {
  type MobileSettingsSectionId,
  resolveDefaultSettingsSection,
  resolveSettingsSplitMasterWidth,
} from '../../src/features/settings/settingsSummaries';
import { useMobileTelemetryState } from '../../src/features/telemetry/runtime';
import { type MobileLanguage, tMobile, translateMobile } from '../../src/i18n';
import { useHostSessionStore } from '../../src/stores/remoteStores';
import { useMobileTheme } from '../../src/theme/ThemeProvider';

const VALID_SECTIONS = new Set<MobileSettingsSectionId>([
  'host',
  'usage',
  'capabilities',
  'appearance',
  'notifications',
  'app-lock',
  'device-capabilities',
  'privacy',
  'updates',
  'diagnostics',
]);

function sectionTitle(section: MobileSettingsSectionId, language: MobileLanguage): string {
  switch (section) {
    case 'host':
      return tMobile(language, 'mobile.settings.hostOverviewAndAccess');
    case 'usage':
      return tMobile(language, 'mobile.settings.usageQuotas');
    case 'capabilities':
      return tMobile(language, 'mobile.settings.aiCapabilities');
    case 'appearance':
      return translateMobile(language, 'settingsAppearance');
    case 'notifications':
      return tMobile(language, 'mobile.settings.notificationsAndPush');
    case 'app-lock':
      return translateMobile(language, 'appLockTitle');
    case 'device-capabilities':
      return tMobile(language, 'mobile.settings.deviceCapabilities');
    case 'privacy':
      return tMobile(language, 'mobile.settings.privacyDiagnosticsSharing');
    case 'updates':
      return tMobile(language, 'mobile.settings.updatesAndAbout');
    case 'diagnostics':
      return tMobile(language, 'mobile.settings.diagnosticsAndAdvanced');
  }
}

export default function SettingsTab() {
  const router = useRouter();
  const params = useLocalSearchParams<{ section?: string; tab?: string }>();
  const adaptive = useAdaptiveLayout();
  const shell = useTabletShell();
  const { theme } = useMobileTheme();
  const telemetryState = useMobileTelemetryState();

  const language = useHostSessionStore((s) => s.language);
  const activeHost = useHostSessionStore((s) => s.activeHost);
  const demoMode = useHostSessionStore((s) => s.demoMode);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const hostPoolEntries = useHostSessionStore((s) => s.hostPoolEntries);
  const connectionState = useHostSessionStore((s) => s.connectionState);
  const {
    setLanguage,
    switchHost,
    renameHost,
    removeHost,
    getUsageSummary,
    getUsageBreakdown,
    getUsageQuotas,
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
    exitDemoMode,
    disconnectAndReset,
  } = useRemoteActions();

  useSyncHostSettingsRemoteData();

  const isOnline = connectionState.kind === 'online';
  const activeHostKey = activeHost?.hostId ?? (demoMode ? DEMO_HOST_ID : 'none');
  const isSplitExpanded = shell.geometry.sizeClass === 'expanded';
  const splitMasterWidth = resolveSettingsSplitMasterWidth(adaptive.width);
  const [selectedSection, setSelectedSection] = useState<MobileSettingsSectionId>(() =>
    resolveDefaultSettingsSection(Boolean(activeHost)),
  );
  const [showHostSwitcher, setShowHostSwitcher] = useState(false);
  const [showLanguagePicker, setShowLanguagePicker] = useState(false);
  const [showRecentReports, setShowRecentReports] = useState(false);
  const [usageRefreshSignal, setUsageRefreshSignal] = useState(0);
  const [capsRefreshSignal, setCapsRefreshSignal] = useState(0);

  const allowViewUsage = canViewUsageOnHost(hostCapabilities);
  const allowInspectCaps = canInspectCapabilitiesOnHost(effectiveAcl, hostCapabilities);
  const allowManageCaps = !demoMode && canManageCapabilitiesOnHost(effectiveAcl, hostCapabilities);

  // Respect optional deep-link `?section=` parameter when navigating in expanded split mode.
  useEffect(() => {
    const requested = params.section as MobileSettingsSectionId | undefined;
    if (requested && VALID_SECTIONS.has(requested)) {
      setSelectedSection(requested);
    }
  }, [params.section]);

  // Keep split detail selection valid if activeHost, permissions, or telemetry config change.
  useEffect(() => {
    if (!activeHost && selectedSection === 'host') {
      setSelectedSection('appearance');
      return;
    }
    if (!activeHost && !demoMode && (selectedSection === 'usage' || selectedSection === 'capabilities')) {
      setSelectedSection('appearance');
      return;
    }
    if (selectedSection === 'usage' && !allowViewUsage) {
      setSelectedSection(resolveDefaultSettingsSection(Boolean(activeHost)));
      return;
    }
    if (selectedSection === 'capabilities' && !allowInspectCaps) {
      setSelectedSection(resolveDefaultSettingsSection(Boolean(activeHost)));
      return;
    }
    if (selectedSection === 'privacy' && !telemetryState.anyConfigured) {
      setSelectedSection(resolveDefaultSettingsSection(Boolean(activeHost)));
    }
  }, [activeHost, allowInspectCaps, allowViewUsage, demoMode, selectedSection, telemetryState.anyConfigured]);

  const handleSelectSection = useCallback(
    (section: MobileSettingsSectionId) => {
      if (isSplitExpanded) {
        setSelectedSection(section);
        return;
      }
      router.push(`/settings/${section}` as Href);
    },
    [isSplitExpanded, router],
  );

  const handleConnectMacFromDemo = useCallback(() => {
    router.push('/pair?from=demo');
  }, [router]);

  const handleExitDemo = useCallback(() => {
    useSettingsRemoteDataStore.getState().resetForHost(null);
    exitDemoMode();
    router.replace('/pair');
  }, [exitDemoMode, router]);

  const handleDisconnectReset = useCallback(async () => {
    useSettingsRemoteDataStore.getState().resetForHost(null);
    await disconnectAndReset();
    router.replace('/pair');
  }, [disconnectAndReset, router]);

  function renderSplitDetailContent(section: MobileSettingsSectionId) {
    switch (section) {
      case 'host':
        return (
          <HostSectionContent
            onOpenHostSwitcher={() => setShowHostSwitcher(true)}
            onOpenUsage={allowViewUsage ? () => setSelectedSection('usage') : undefined}
            onOpenCapabilities={allowInspectCaps ? () => setSelectedSection('capabilities') : undefined}
          />
        );
      case 'usage':
        return (
          <UsageOverviewContent
            key={activeHostKey}
            active
            language={language}
            hostKey={activeHostKey}
            isOnline={isOnline}
            refreshSignal={usageRefreshSignal}
            onLoadSummary={getUsageSummary}
            onLoadBreakdown={getUsageBreakdown}
            onLoadQuotas={getUsageQuotas}
          />
        );
      case 'capabilities':
        return (
          <CapabilitiesOverviewContent
            key={activeHostKey}
            active
            initialTab={params.tab === 'skills' ? 'skills' : params.tab === 'mcp' ? 'mcp' : undefined}
            language={language}
            canManage={allowManageCaps}
            hostKey={activeHostKey}
            isOnline={isOnline}
            refreshSignal={capsRefreshSignal}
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
            onOpenInbox={() => router.push('/inbox' as Href)}
          />
        );
      case 'appearance':
        return <AppearanceSectionContent />;
      case 'notifications':
        return <NotificationsSectionContent />;
      case 'app-lock':
        return <AppLockSectionContent />;
      case 'device-capabilities':
        return <DeviceCapabilitiesSectionContent />;
      case 'privacy':
        return <PrivacySectionContent onOpenRecentReports={() => setShowRecentReports(true)} />;
      case 'updates':
        return <UpdatesSectionContent />;
      case 'diagnostics':
        return <DiagnosticsSectionContent />;
    }
  }

  const showDetailRefresh = selectedSection === 'usage' || selectedSection === 'capabilities';

  return (
    <SafeAreaView
      style={[styles.screen, { backgroundColor: theme.colors.background }]}
      edges={['top']}
      testID="settings.screen"
    >
      {isSplitExpanded ? (
        <View style={styles.splitRow} testID="settings.splitView">
          <View
            style={[
              styles.splitMaster,
              {
                width: splitMasterWidth,
                backgroundColor: theme.colors.background,
                borderRightColor: theme.colors.border,
              },
            ]}
          >
            <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={styles.splitMasterContent}>
              <SettingsHomeList
                selectedSection={selectedSection}
                hideLibraryEntry
                hideSchedulesEntry
                compactHeader
                onSelectSection={handleSelectSection}
                onOpenSchedules={() => router.push('/schedules' as Href)}
                onOpenLibrary={() => router.push('/library')}
                onOpenHostSwitcher={() => setShowHostSwitcher(true)}
                onOpenLanguagePicker={() => setShowLanguagePicker(true)}
                onConnectMac={handleConnectMacFromDemo}
                onExitDemo={handleExitDemo}
                onDisconnectReset={handleDisconnectReset}
              />
            </ScrollView>
          </View>

          <View style={styles.splitDetail}>
            <View style={[styles.splitDetailHeader, { borderBottomColor: theme.colors.border }]}>
              <Text
                numberOfLines={1}
                style={[styles.splitDetailTitle, { color: theme.colors.text }]}
                testID="settings.splitDetailTitle"
              >
                {sectionTitle(selectedSection, language)}
              </Text>
              {showDetailRefresh ? (
                <Pressable
                  onPress={() => {
                    tapSettingsHaptic();
                    if (selectedSection === 'usage') {
                      setUsageRefreshSignal((v) => v + 1);
                    } else if (selectedSection === 'capabilities') {
                      setCapsRefreshSignal((v) => v + 1);
                    }
                  }}
                  hitSlop={8}
                  style={{ paddingHorizontal: 8, paddingVertical: 4 }}
                >
                  <Text style={{ color: theme.colors.accent, fontSize: 13.5, fontWeight: '600' }}>
                    {tMobile(language, 'common.action.refresh')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
            <ScrollView
              contentInsetAdjustmentBehavior="automatic"
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={styles.splitDetailContent}
            >
              {renderSplitDetailContent(selectedSection)}
            </ScrollView>
          </View>
        </View>
      ) : (
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={{
            paddingHorizontal: adaptive.horizontalPadding,
            paddingTop: 12,
            paddingBottom: shell.geometry.showRail ? 32 : FLOATING_TAB_BAR_CLEARANCE + 20,
            width: '100%',
            maxWidth: adaptive.isWide ? Math.min(adaptive.maxContentWidth, 680) : undefined,
            alignSelf: 'center',
          }}
        >
          <SettingsHomeList
            hideLibraryEntry={shell.geometry.showRail}
            hideSchedulesEntry={shell.geometry.showRail}
            onSelectSection={handleSelectSection}
            onOpenSchedules={() => router.push('/schedules' as Href)}
            onOpenLibrary={() => router.push('/library')}
            onOpenHostSwitcher={() => setShowHostSwitcher(true)}
            onOpenLanguagePicker={() => setShowLanguagePicker(true)}
            onConnectMac={handleConnectMacFromDemo}
            onExitDemo={handleExitDemo}
            onDisconnectReset={handleDisconnectReset}
          />
        </ScrollView>
      )}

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
            router.replace('/pair');
          }
        }}
        onAddNew={() => {
          setShowHostSwitcher(false);
          router.push('/pair');
        }}
        onClose={() => setShowHostSwitcher(false)}
      />

      <LanguagePickerModal
        visible={showLanguagePicker}
        language={language}
        onSelect={setLanguage}
        onClose={() => setShowLanguagePicker(false)}
      />

      <RecentReportsModal visible={showRecentReports} language={language} onClose={() => setShowRecentReports(false)} />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  splitRow: {
    flex: 1,
    flexDirection: 'row',
  },
  splitMaster: {
    width: 328,
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  splitMasterContent: {
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 32,
  },
  splitDetail: {
    flex: 1,
    minWidth: 0,
  },
  splitDetailHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 54,
    paddingHorizontal: 24,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  splitDetailTitle: {
    fontSize: 18,
    fontWeight: '600',
    letterSpacing: -0.2,
    flex: 1,
    minWidth: 0,
  },
  splitDetailContent: {
    paddingHorizontal: 24,
    paddingTop: 20,
    paddingBottom: 40,
    width: '100%',
    maxWidth: 720,
    alignSelf: 'center',
  },
});
