import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { useAppLock } from '../../../components/AppLockGate';
import {
  ConnectionDot,
  mobileConnectionBadgeColors,
  mobileConnectionStatusLabel,
} from '../../../components/ConnectionDot';
import { Reicon } from '../../../components/Reicon';
import { useVisualConnectionIndicator } from '../../../components/useVisualConnectionIndicator';
import { useMobileUpdates } from '../../../context/MobileUpdateContext';
import { tMobile, translateMobile } from '../../../i18n';
import { useFlowStore, useHostSessionStore } from '../../../stores/remoteStores';
import { formatSchedulesEntrySummary } from '../../schedules/schedulePresentation';
import { useMobileTheme } from '../../../theme/ThemeProvider';
import { MOBILE_ACCENTS } from '../../../theme/tokens';
import { useLocationPreferences } from '../../location/locationPreferences';
import { useScreenshotQuickAttachEnabled } from '../../media/screenshotQuickAttach';
import {
  canInspectCapabilitiesOnHost,
  canViewLibraryOnHost,
  canViewUsageOnHost,
  getAclRoleLabel,
  isOwnerAcl,
} from '../../security/aclPermissions';
import { useMobileTelemetryState } from '../../telemetry/runtime';
import { useSettingsRemoteDataStore } from '../settingsDataStore';
import {
  formatAppearanceSummary,
  formatAppLockSummary,
  formatCapabilitiesRowSummary,
  formatDeviceCapabilitiesSummary,
  formatHostRowSummary,
  formatNotificationsSummary,
  formatPrivacySummary,
  formatUpdatesRowSummary,
  formatUsageRowSummary,
  type MobileSettingsSectionId,
} from '../settingsSummaries';
import { SettingsActionRow, SettingsNavRow, SettingsSection, tapSettingsHaptic } from './SettingsPrimitives';

export interface SettingsHomeListProps {
  /** Active section highlight when rendered as the left rail in iPad split settings. */
  selectedSection?: MobileSettingsSectionId | null;
  /** True when TabletNavigationRail is visible (hides duplicate Library row). */
  hideLibraryEntry?: boolean;
  /** True when TabletNavigationRail is visible (hides duplicate Schedules row). */
  hideSchedulesEntry?: boolean;
  /** Compact heading style for iPad left split pane. */
  compactHeader?: boolean;
  onSelectSection: (section: MobileSettingsSectionId) => void;
  onOpenSchedules?: () => void;
  onOpenLibrary: () => void;
  onOpenHostSwitcher: () => void;
  onOpenLanguagePicker: () => void;
  onConnectMac?: () => void;
  onExitDemo?: () => void;
  onDisconnectReset: () => Promise<void>;
}

/**
 * Top-level hierarchical Settings directory:
 * - Compact connected Mac hero card with inline attention alert strip (when applicable)
 * - 4 semantic groups aligned with Desktop Settings (Current Host, Preferences, Privacy & Security, System)
 * - Live right-aligned state summaries on every row
 * - Protected bottom disconnect action with explicit confirmation Alert
 */
export function SettingsHomeList({
  selectedSection = null,
  hideLibraryEntry = false,
  hideSchedulesEntry = false,
  compactHeader = false,
  onSelectSection,
  onOpenSchedules,
  onOpenLibrary,
  onOpenHostSwitcher,
  onOpenLanguagePicker,
  onConnectMac,
  onExitDemo,
  onDisconnectReset,
}: SettingsHomeListProps) {
  const { theme, mode, presetId } = useMobileTheme();
  const { timeout: lockTimeout } = useAppLock();
  const { snapshot: updateSnapshot } = useMobileUpdates();
  const telemetryState = useMobileTelemetryState();
  const locationPrefs = useLocationPreferences();
  const screenshotQuickAttachEnabled = useScreenshotQuickAttachEnabled();

  const language = useHostSessionStore((s) => s.language);
  const testEntryEnabled = useHostSessionStore((s) => s.testEntryEnabled);
  const relayEnv = useHostSessionStore((s) => s.relayEnv);
  const activeHost = useHostSessionStore((s) => s.activeHost);
  const demoMode = useHostSessionStore((s) => s.demoMode);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const hostPoolEntries = useHostSessionStore((s) => s.hostPoolEntries);
  const pushStatus = useHostSessionStore((s) => s.pushStatus);
  const connectionState = useHostSessionStore((s) => s.connectionState);
  const schedules = useFlowStore((s) => s.schedules);

  const hostOverview = useSettingsRemoteDataStore((s) => s.hostOverview);
  const weixinChannels = useSettingsRemoteDataStore((s) => s.weixinChannels);
  const pushLevel = useSettingsRemoteDataStore((s) => s.pushLevel);
  const quietHours = useSettingsRemoteDataStore((s) => s.quietHours);

  const isOnline = connectionState.kind === 'online';
  const ownerAccess = isOwnerAcl(effectiveAcl);
  const allowViewLibrary = canViewLibraryOnHost(hostCapabilities);
  const allowViewUsage = canViewUsageOnHost(hostCapabilities);
  const allowInspectCaps = canInspectCapabilitiesOnHost(effectiveAcl, hostCapabilities);

  const indicator = useVisualConnectionIndicator(connectionState);
  const badgePalette = mobileConnectionBadgeColors(theme, indicator.status);
  const roleLabel = getAclRoleLabel(effectiveAcl, language);

  const attentionCount = ownerAccess && isOnline ? (hostOverview?.attention.length ?? 0) : 0;
  const topAttentionSeverity = hostOverview?.attention[0]?.severity;

  const hostSummary = formatHostRowSummary({
    language,
    roleLabel,
    weixinChannels: ownerAccess ? weixinChannels : [],
    overview: ownerAccess && isOnline ? hostOverview : null,
  });
  const usageSummary = formatUsageRowSummary(ownerAccess && isOnline ? hostOverview : null);
  const capsSummary = formatCapabilitiesRowSummary(language, ownerAccess && isOnline ? hostOverview : null);
  const schedulesSummary = formatSchedulesEntrySummary(Array.isArray(schedules) ? schedules : [], language);
  const appearanceSummary = formatAppearanceSummary(language, mode, presetId);
  const accentSwatchColor = MOBILE_ACCENTS[theme.accentId][theme.scheme].action;
  const notificationsSummary = formatNotificationsSummary({
    language,
    pushRegistered: Boolean(pushStatus?.registered),
    ownerAccess,
    isOnline,
    pushLevel,
    quietHoursEnabled: Boolean(quietHours?.enabled),
  });
  const appLockSummary = formatAppLockSummary(language, lockTimeout);
  const deviceCapsSummary = formatDeviceCapabilitiesSummary(
    language,
    locationPrefs.enabled,
    screenshotQuickAttachEnabled,
  );
  const privacySummary = formatPrivacySummary({
    language,
    diagnosticsConfigured: telemetryState.configured,
    diagnosticsEnabled: telemetryState.diagnosticsEnabled,
    sentryConfigured: telemetryState.sentryConfigured,
    crashReportsEnabled: telemetryState.crashReportsEnabled,
  });
  const updatesSummary = formatUpdatesRowSummary({
    language,
    appVersion: updateSnapshot.appVersion,
    hasPendingUpdate: Boolean(updateSnapshot.pendingUpdate),
  });
  const diagnosticsSummary =
    testEntryEnabled && relayEnv === 'staging'
      ? translateMobile(language, 'testEntryEnvStaging')
      : mobileConnectionStatusLabel(language, indicator.status);
  const languageSummary = tMobile(language, 'mobile.settings.currentLanguageName');

  function confirmExitDemo() {
    Alert.alert(
      tMobile(language, 'mobile.demo.exitConfirmTitle'),
      tMobile(language, 'mobile.demo.exitConfirmMessage'),
      [
        { text: tMobile(language, 'common.action.cancel'), style: 'cancel' },
        {
          text: tMobile(language, 'mobile.demo.exitAction'),
          onPress: () => {
            onExitDemo?.();
          },
        },
      ],
    );
  }

  function confirmDisconnect() {
    Alert.alert(
      tMobile(language, 'mobile.settings.disconnectConfirmTitle'),
      tMobile(language, 'mobile.settings.disconnectConfirmBody', { count: Math.max(1, hostPoolEntries.length) }),
      [
        { text: tMobile(language, 'common.action.cancel'), style: 'cancel' },
        {
          text: tMobile(language, 'mobile.settings.disconnectConfirmAction'),
          style: 'destructive',
          onPress: () => {
            void onDisconnectReset();
          },
        },
      ],
    );
  }

  return (
    <View style={styles.listStack}>
      <Text
        style={[
          compactHeader ? styles.compactHeading : styles.largeHeading,
          { color: theme.colors.text, fontFamily: theme.typography.fontBold },
        ]}
      >
        {translateMobile(language, 'tabSettings')}
      </Text>

      {/* Connected Mac hero card (or calm Demo Mode card when exploring without a paired Mac) */}
      {demoMode && !activeHost ? (
        <View
          style={[
            styles.heroCard,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
              borderRadius: theme.radius.lg,
              padding: 16,
              gap: 12,
            },
          ]}
          testID="settings.demoHeroCard"
        >
          <View style={styles.heroMetaRow}>
            <View style={[styles.demoStatusDot, { backgroundColor: theme.colors.info }]} />
            <Text style={[styles.statusPillText, { color: theme.colors.info }]}>
              {tMobile(language, 'mobile.demo.settingsCardBadge')}
            </Text>
          </View>
          <View style={{ gap: 4 }}>
            <Text style={[styles.heroName, { color: theme.colors.text }]}>
              {tMobile(language, 'mobile.demo.settingsCardTitle')}
            </Text>
            <Text style={[styles.heroSubMeta, { color: theme.colors.muted, lineHeight: 18 }]}>
              {tMobile(language, 'mobile.demo.settingsCardDesc')}
            </Text>
          </View>
          <View style={styles.demoActionsRow}>
            <Pressable
              testID="settings.demoConnectMacBtn"
              onPress={() => {
                tapSettingsHaptic();
                onConnectMac?.();
              }}
              style={({ pressed }) => [
                styles.demoPrimaryBtn,
                {
                  backgroundColor: theme.colors.ctaNeutral,
                  borderRadius: theme.radius.pill,
                  opacity: pressed ? 0.84 : 1,
                },
              ]}
            >
              <Text style={[styles.demoBtnText, { color: theme.colors.onCtaNeutral }]}>
                {tMobile(language, 'mobile.demo.connectMacAction')}
              </Text>
            </Pressable>
            <Pressable
              testID="settings.demoExitBtn"
              onPress={() => {
                tapSettingsHaptic();
                confirmExitDemo();
              }}
              style={({ pressed }) => [
                styles.demoSecondaryBtn,
                {
                  backgroundColor: theme.colors.quiet,
                  borderColor: theme.colors.border,
                  borderRadius: theme.radius.pill,
                  opacity: pressed ? 0.78 : 1,
                },
              ]}
            >
              <Text style={[styles.demoBtnText, { color: theme.colors.text }]}>
                {tMobile(language, 'mobile.demo.exitAction')}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <View
          style={[
            styles.heroCard,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
              borderRadius: theme.radius.lg,
            },
          ]}
          testID="settings.hostHeroCard"
        >
          <View style={styles.heroTopRow}>
            <Pressable
              onPress={() => {
                tapSettingsHaptic();
                onSelectSection('host');
              }}
              style={styles.heroIdentity}
            >
              <Text style={[styles.heroName, { color: theme.colors.text }]} numberOfLines={1}>
                {activeHost?.hostName ?? tMobile(language, 'mobile.settings.notConnected')}
              </Text>
              <View style={styles.heroMetaRow}>
                <View
                  style={[styles.statusPill, { backgroundColor: badgePalette.bg, borderRadius: theme.radius.pill }]}
                >
                  <ConnectionDot status={indicator.status} size={6} />
                  <Text style={[styles.statusPillText, { color: badgePalette.fg }]}>
                    {mobileConnectionStatusLabel(language, indicator.status)}
                  </Text>
                </View>
                {activeHost ? (
                  <Text style={[styles.heroSubMeta, { color: theme.colors.muted }]} numberOfLines={1}>
                    {`${tMobile(language, 'mobile.settings.hostCountSummary', { count: hostPoolEntries.length })} · ${roleLabel}`}
                  </Text>
                ) : null}
              </View>
            </Pressable>

            <Pressable
              testID="settings.switchHostBtn"
              onPress={() => {
                tapSettingsHaptic();
                onOpenHostSwitcher();
              }}
              style={({ pressed }) => [
                styles.switchBtn,
                {
                  backgroundColor: pressed ? theme.colors.selected : theme.colors.quiet,
                  borderRadius: theme.radius.pill,
                },
              ]}
            >
              <Text style={[styles.switchBtnText, { color: theme.colors.text }]}>
                {tMobile(language, 'mobile.settings.switchHostAction')}
              </Text>
              <Reicon name="chevronDown" color={theme.colors.muted} size={12} boxSize={14} />
            </Pressable>
          </View>

          {attentionCount > 0 ? (
            <Pressable
              testID="settings.heroAttentionStrip"
              onPress={() => {
                tapSettingsHaptic();
                onSelectSection('host');
              }}
              style={({ pressed }) => [
                styles.attentionStrip,
                {
                  borderTopColor: theme.colors.border,
                  backgroundColor: pressed ? theme.colors.quiet : 'transparent',
                },
              ]}
            >
              <Reicon
                name="alertCircle"
                color={topAttentionSeverity === 'error' ? theme.colors.danger : theme.colors.warning}
                size={15}
                boxSize={18}
              />
              <Text style={[styles.attentionText, { color: theme.colors.text }]} numberOfLines={1}>
                {tMobile(
                  language,
                  attentionCount === 1
                    ? 'mobile.settings.hostOverviewAttentionCountOne'
                    : 'mobile.settings.hostOverviewAttentionCount',
                  { count: attentionCount },
                )}
              </Text>
              <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={16} />
            </Pressable>
          ) : null}
        </View>
      )}

      {/* Group 1: Current Host (or Demo Workspace read-only preview) */}
      {activeHost || demoMode ? (
        <SettingsSection
          title={
            demoMode && !activeHost
              ? tMobile(language, 'mobile.demo.settingsGroupWorkspace')
              : tMobile(language, 'mobile.settings.groupHost')
          }
          testID="settings.group.host"
        >
          {activeHost ? (
            <SettingsNavRow
              icon="wifi"
              title={tMobile(language, 'mobile.settings.hostOverviewAndAccess')}
              value={hostSummary.text}
              valueTone={hostSummary.tone}
              selected={selectedSection === 'host'}
              onPress={() => onSelectSection('host')}
              testID="settings.nav.host"
            />
          ) : null}
          {allowViewUsage ? (
            <SettingsNavRow
              icon="clock"
              title={tMobile(language, 'mobile.settings.usageQuotas')}
              value={usageSummary}
              selected={selectedSection === 'usage'}
              onPress={() => onSelectSection('usage')}
              testID="settings.usageOverview"
            />
          ) : null}
          {allowInspectCaps ? (
            <SettingsNavRow
              icon="sparkles"
              title={tMobile(language, 'mobile.settings.aiCapabilities')}
              value={capsSummary}
              selected={selectedSection === 'capabilities'}
              onPress={() => onSelectSection('capabilities')}
              testID="settings.capabilitiesOverview"
            />
          ) : null}
          {!hideSchedulesEntry && onOpenSchedules ? (
            <SettingsNavRow
              icon="clock"
              title={tMobile(language, 'mobile.flows.schedulesTitle')}
              value={schedulesSummary}
              onPress={onOpenSchedules}
              testID="settings.schedulesEntry"
            />
          ) : null}
          {!hideLibraryEntry && allowViewLibrary ? (
            <SettingsNavRow
              icon="library"
              title={tMobile(language, 'mobile.library.title')}
              onPress={onOpenLibrary}
              testID="settings.libraryEntry"
            />
          ) : null}
        </SettingsSection>
      ) : null}

      {/* Group 2: Preferences */}
      <SettingsSection
        title={tMobile(language, 'mobile.settings.groupPreferences')}
        testID="settings.group.preferences"
      >
        <SettingsNavRow
          icon="sliders"
          title={translateMobile(language, 'settingsAppearance')}
          value={appearanceSummary}
          dotColor={accentSwatchColor}
          selected={selectedSection === 'appearance'}
          onPress={() => onSelectSection('appearance')}
          testID="settings.nav.appearance"
        />
        <SettingsNavRow
          icon="inbox"
          title={tMobile(language, 'mobile.settings.notificationsAndPush')}
          value={notificationsSummary}
          selected={selectedSection === 'notifications'}
          onPress={() => onSelectSection('notifications')}
          testID="settings.nav.notifications"
        />
        <SettingsNavRow
          icon="fileText"
          title={translateMobile(language, 'settingsLanguage')}
          value={languageSummary}
          chevron="down"
          onPress={onOpenLanguagePicker}
          testID="settings.nav.language"
        />
      </SettingsSection>

      {/* Group 3: Privacy & Security */}
      <SettingsSection
        title={tMobile(language, 'mobile.settings.groupPrivacySecurity')}
        testID="settings.group.privacySecurity"
      >
        <SettingsNavRow
          icon="lock"
          title={translateMobile(language, 'appLockTitle')}
          value={appLockSummary}
          selected={selectedSection === 'app-lock'}
          onPress={() => onSelectSection('app-lock')}
          testID="settings.nav.appLock"
        />
        <SettingsNavRow
          icon="mapPin"
          title={tMobile(language, 'mobile.settings.deviceCapabilities')}
          value={deviceCapsSummary}
          selected={selectedSection === 'device-capabilities'}
          onPress={() => onSelectSection('device-capabilities')}
          testID="settings.nav.deviceCapabilities"
        />
        {telemetryState.anyConfigured ? (
          <SettingsNavRow
            icon="shieldCheck"
            title={tMobile(language, 'mobile.settings.privacyDiagnosticsSharing')}
            value={privacySummary}
            selected={selectedSection === 'privacy'}
            onPress={() => onSelectSection('privacy')}
            testID="settings.nav.privacy"
          />
        ) : null}
      </SettingsSection>

      {/* Group 4: System */}
      <SettingsSection title={tMobile(language, 'mobile.settings.groupSystem')} testID="settings.group.system">
        <SettingsNavRow
          icon="refresh"
          title={tMobile(language, 'mobile.settings.updatesAndAbout')}
          value={updatesSummary.text}
          valueTone={updatesSummary.hasUpdate ? 'accent' : 'muted'}
          dotColor={updatesSummary.hasUpdate ? theme.colors.accent : undefined}
          selected={selectedSection === 'updates'}
          onPress={() => onSelectSection('updates')}
          testID="settings.nav.updates"
        />
        <SettingsNavRow
          icon="shieldAlert"
          title={tMobile(language, 'mobile.settings.diagnosticsAndAdvanced')}
          value={diagnosticsSummary}
          valueTone={testEntryEnabled && relayEnv === 'staging' ? 'warning' : 'muted'}
          selected={selectedSection === 'diagnostics'}
          onPress={() => onSelectSection('diagnostics')}
          testID="settings.nav.diagnostics"
        />
      </SettingsSection>

      {/* Danger Zone (hidden in Demo Mode when no real Mac is paired) */}
      {activeHost ? (
        <SettingsSection testID="settings.group.danger">
          <SettingsActionRow
            title={tMobile(language, 'mobile.settings.disconnectPairAgain')}
            tone="danger"
            centered
            onPress={confirmDisconnect}
            testID="settings.disconnectReset"
          />
        </SettingsSection>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  listStack: {
    gap: 20,
  },
  largeHeading: {
    fontSize: 32,
    fontWeight: '700',
    letterSpacing: -0.7,
    paddingVertical: 4,
  },
  compactHeading: {
    fontSize: 22,
    fontWeight: '700',
    letterSpacing: -0.4,
    paddingHorizontal: 4,
    paddingTop: 4,
  },
  heroCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderCurve: 'continuous',
    overflow: 'hidden',
  },
  heroTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 12,
  },
  heroIdentity: {
    flex: 1,
    minWidth: 0,
    gap: 6,
  },
  heroName: {
    fontSize: 16.5,
    fontWeight: '600',
  },
  heroMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
  },
  statusPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    paddingVertical: 3,
  },
  statusPillText: {
    fontSize: 11.5,
    fontWeight: '600',
  },
  heroSubMeta: {
    fontSize: 12,
    flexShrink: 1,
  },
  switchBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 11,
    paddingVertical: 7,
    flexShrink: 0,
  },
  switchBtnText: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  attentionStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 11,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  attentionText: {
    flex: 1,
    minWidth: 0,
    fontSize: 13,
    fontWeight: '500',
  },
  demoStatusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  demoActionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 2,
  },
  demoPrimaryBtn: {
    flex: 1,
    minHeight: 38,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 14,
  },
  demoSecondaryBtn: {
    minHeight: 38,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  demoBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
});
