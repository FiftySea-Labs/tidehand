import React, { useState } from 'react';
import { Alert, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import Constants from 'expo-constants';
import * as FileSystem from 'expo-file-system';
import * as Haptics from 'expo-haptics';
import { Image as ExpoImage } from 'expo-image';
import * as Sharing from 'expo-sharing';
import * as WebBrowser from 'expo-web-browser';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  OFFICIAL_RELAY_URLS,
  resolveClientConnectionIndicator,
  SETTINGS_OVERVIEW_CAPABILITY,
  type QuietHoursConfig,
  type RelayEnvironment,
  type RemoteSettingsOverviewSnapshot,
} from '@tidehand/remote-protocol';
import { useTabletShell } from '../../src/components/AdaptiveTabletShell';
import { useAppLock } from '../../src/components/AppLockGate';
import { CapabilitiesOverviewModal } from '../../src/components/CapabilitiesOverviewModal';
import {
  ConnectionDot,
  mobileConnectionBadgeColors,
  mobileConnectionStatusLabel,
} from '../../src/components/ConnectionDot';
import { FLOATING_TAB_BAR_CLEARANCE } from '../../src/components/FloatingGlassTabBar';
import { HostOverviewCard } from '../../src/components/HostOverviewCard';
import { HostSwitcherModal } from '../../src/components/HostSwitcherModal';
import { Reicon } from '../../src/components/Reicon';
import { SafeModal } from '../../src/components/SafeModal';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import { UsageOverviewModal } from '../../src/components/UsageOverviewModal';
import { useMobileUpdates } from '../../src/context/MobileUpdateContext';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import { useHostSessionStore } from '../../src/stores/remoteStores';
import { useMobileAppIcon } from '../../src/features/appearance/appIcon';
import { MOBILE_APP_ICON_PREVIEWS } from '../../src/features/appearance/appIconPreviews';
import { formatMobileClientBuild, formatRemoteHostBuild } from '../../src/features/diagnostics/buildInfo';
import { buildRedactedMobileDiagnostics } from '../../src/features/diagnostics/connectionDiagnostics';
import { resolveMobileWeixinStatus, type MobileChannelSummary } from '../../src/features/bots/controlAndInsightsStore';
import { formatHostHealthSummary } from '../../src/features/hosts/hostHealth';
import {
  clearAllSessionLocationGrants,
  setLocationCapabilityEnabled,
  useLocationPreferences,
} from '../../src/features/location/locationPreferences';
import {
  setScreenshotQuickAttachEnabled,
  useScreenshotQuickAttachEnabled,
} from '../../src/features/media/screenshotQuickAttach';
import { MOBILE_TELEMETRY_POLICY_URL } from '../../src/features/telemetry/mobileTelemetry';
import {
  resetMobileAnonymousId,
  setMobileCrashReportsEnabled,
  setMobileDiagnosticsEnabled,
  useMobileTelemetryState,
} from '../../src/features/telemetry/runtime';
import {
  canInspectCapabilitiesOnHost,
  canManageCapabilitiesOnHost,
  canViewLibraryOnHost,
  canViewUsageOnHost,
  getAclRoleLabel,
  isOwnerAcl,
} from '../../src/features/security/aclPermissions';
import type { AppLockTimeoutPreset } from '../../src/features/security/appLock';
import { tMobile, translateMobile } from '../../src/i18n';
import { useMobileTheme } from '../../src/theme/ThemeProvider';
import {
  MOBILE_ACCENTS,
  MOBILE_PRESETS,
  type MobileAppearanceMode,
  type MobileConcreteAccentId,
  type MobileDensityPreset,
  type MobileFontSizePreset,
  type MobileThemePresetId,
} from '../../src/theme/tokens';

const MODES: readonly MobileAppearanceMode[] = ['auto', 'light', 'dark'];
const PRESETS: readonly MobileThemePresetId[] = ['stone', 'paper', 'slate', 'sage', 'high-contrast'];
const ACCENTS: readonly MobileConcreteAccentId[] = ['coral', 'cobalt', 'forest', 'amber', 'violet', 'graphite'];
const FONT_SIZES: readonly MobileFontSizePreset[] = ['small', 'default', 'large', 'xlarge'];
const DENSITIES: readonly MobileDensityPreset[] = ['compact', 'standard', 'spacious'];

const DENSITY_LABEL_KEYS: Record<
  MobileDensityPreset,
  'domain.appearance.density.compact' | 'domain.appearance.density.standard' | 'domain.appearance.density.spacious'
> = {
  compact: 'domain.appearance.density.compact',
  standard: 'domain.appearance.density.standard',
  spacious: 'domain.appearance.density.spacious',
};

const PRESET_LABEL_KEYS: Record<
  MobileThemePresetId,
  | 'domain.appearance.preset.stone'
  | 'domain.appearance.preset.paper'
  | 'domain.appearance.preset.slate'
  | 'domain.appearance.preset.sage'
  | 'domain.appearance.preset.highContrast'
> = {
  stone: 'domain.appearance.preset.stone',
  paper: 'domain.appearance.preset.paper',
  slate: 'domain.appearance.preset.slate',
  sage: 'domain.appearance.preset.sage',
  'high-contrast': 'domain.appearance.preset.highContrast',
};

const FONT_LABEL_KEYS: Record<
  MobileFontSizePreset,
  | 'domain.appearance.font.small'
  | 'domain.appearance.font.default'
  | 'domain.appearance.font.large'
  | 'domain.appearance.font.xlarge'
> = {
  small: 'domain.appearance.font.small',
  default: 'domain.appearance.font.default',
  large: 'domain.appearance.font.large',
  xlarge: 'domain.appearance.font.xlarge',
};

function tapHaptic() {
  if (Platform.OS === 'ios') {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
  }
}

export default function SettingsTab() {
  const router = useRouter();
  const adaptive = useAdaptiveLayout();
  const shell = useTabletShell();
  const {
    theme,
    mode,
    presetId,
    fontSize,
    density,
    highContrastBoost,
    reduceMotion,
    setMode,
    setPresetId,
    setAccent,
    setFontSize,
    setDensity,
    setHighContrastBoost,
    setReduceMotion,
  } = useMobileTheme();
  const { timeout: lockTimeout, setTimeoutPreset: setLockTimeout } = useAppLock();
  const { state: appIconState, selectIcon: selectMobileAppIcon } = useMobileAppIcon();
  const {
    snapshot: updateSnapshot,
    checkNow: checkMobileUpdates,
    applyUpdate: applyMobileUpdate,
    setPreferences: setMobileUpdatePrefs,
  } = useMobileUpdates();
  const language = useHostSessionStore((s) => s.language);
  const testEntryEnabled = useHostSessionStore((s) => s.testEntryEnabled);
  const relayEnv = useHostSessionStore((s) => s.relayEnv);
  const activeHost = useHostSessionStore((s) => s.activeHost);
  const hostSummary = useHostSessionStore((s) => s.hostSummary);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const securityEvents = useHostSessionStore((s) => s.securityEvents);
  const hostPoolEntries = useHostSessionStore((s) => s.hostPoolEntries);
  const pushStatus = useHostSessionStore((s) => s.pushStatus);
  const gmsAvailable = useHostSessionStore((s) => s.gmsAvailable);
  const nonGmsKeepaliveMode = useHostSessionStore((s) => s.nonGmsKeepaliveMode);
  const connectionState = useHostSessionStore((s) => s.connectionState);
  const {
    setLanguage,
    setRelayEnv,
    probeRelayEnv,
    setNonGmsKeepaliveMode,
    switchHost,
    renameHost,
    removeHost,
    getUsageSummary,
    getUsageBreakdown,
    getUsageQuotas,
    listMcpServers,
    listChannels,
    listMcpOptOuts,
    setMcpServerEnabled,
    listSkills,
    setSkillEnabled,
    getPushPreferences,
    setPushNotificationLevel,
    getQuietHours,
    setQuietHours,
    getSettingsOverview,
    sendTestPush,
    disconnectAndReset,
  } = useRemoteActions();
  const [showAuditPreview, setShowAuditPreview] = useState(false);
  const [diagNotice, setDiagNotice] = useState<string | null>(null);
  const [telemetryNotice, setTelemetryNotice] = useState<string | null>(null);
  const [showRecentReportsModal, setShowRecentReportsModal] = useState(false);
  const telemetryState = useMobileTelemetryState();
  const [showHostSwitcher, setShowHostSwitcher] = useState(false);
  const [showUsageModal, setShowUsageModal] = useState(false);
  const [showCapabilitiesModal, setShowCapabilitiesModal] = useState(false);
  const [weixinChannels, setWeixinChannels] = useState<MobileChannelSummary[]>([]);
  const [probingEnv, setProbingEnv] = useState(false);
  const [envProbeText, setEnvProbeText] = useState<{ ok: boolean; text: string } | null>(null);
  const [pushLevel, setPushLevel] = useState<'needs_me' | 'all' | 'off'>('needs_me');
  const [quietHours, setQuietHoursState] = useState<QuietHoursConfig | null>(null);
  const [hostOverview, setHostOverview] = useState<RemoteSettingsOverviewSnapshot | null>(null);
  const [hostOverviewLoading, setHostOverviewLoading] = useState(false);
  const hostOverviewReqSeqRef = React.useRef(0);
  const [pushTestBusy, setPushTestBusy] = useState(false);
  const [pushTestFeedback, setPushTestFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const locationPrefs = useLocationPreferences();
  const screenshotQuickAttachEnabled = useScreenshotQuickAttachEnabled();

  const isOnline = connectionState.kind === 'online';
  const ownerAccess = isOwnerAcl(effectiveAcl);

  React.useEffect(() => {
    const reqSeq = ++hostOverviewReqSeqRef.current;
    setHostOverview(null);
    if (!isOnline || !ownerAccess || !hostCapabilities.has('capabilities-manage-v1')) {
      setWeixinChannels([]);
    }
    if (!isOnline || !ownerAccess) {
      setHostOverviewLoading(false);
      return;
    }
    let active = true;
    // Clear prior host's WeChat channel rows immediately on host switch to avoid stale cross-host display.
    setWeixinChannels([]);
    void getPushPreferences().then((prefs) => {
      if (active && prefs) setPushLevel(prefs.pushNotificationLevel);
    });
    if (hostCapabilities.has('proactive-v1')) {
      void getQuietHours().then((qh) => {
        if (active && qh) setQuietHoursState(qh);
      });
    }
    if (hostCapabilities.has('capabilities-manage-v1')) {
      void listChannels()
        .then((rows) => {
          if (active) setWeixinChannels(rows.filter((ch) => ch.platform === 'weixin'));
        })
        .catch(() => {
          if (active) setWeixinChannels([]);
        });
    }
    if (hostCapabilities.has(SETTINGS_OVERVIEW_CAPABILITY)) {
      setHostOverviewLoading(true);
      void getSettingsOverview(true)
        .then((snap) => {
          if (active && hostOverviewReqSeqRef.current === reqSeq) setHostOverview(snap);
        })
        .finally(() => {
          if (active && hostOverviewReqSeqRef.current === reqSeq) setHostOverviewLoading(false);
        });
    } else {
      setHostOverviewLoading(false);
    }
    return () => {
      active = false;
    };
  }, [
    isOnline,
    ownerAccess,
    activeHost?.hostId,
    hostCapabilities,
    getPushPreferences,
    getQuietHours,
    getSettingsOverview,
    listChannels,
  ]);

  async function handleToggleQuietHours(nextEnabled: boolean) {
    tapHaptic();
    const prev = quietHours;
    const optimistic: QuietHoursConfig = {
      enabled: nextEnabled,
      start: quietHours?.start ?? '22:30',
      end: quietHours?.end ?? '08:00',
      timeZone: quietHours?.timeZone,
      allowUrgent: quietHours?.allowUrgent ?? true,
    };
    setQuietHoursState(optimistic);
    try {
      const saved = await setQuietHours({ enabled: nextEnabled });
      if (saved) setQuietHoursState(saved);
    } catch {
      setQuietHoursState(prev);
    }
  }

  async function handleSelectPushLevel(next: 'needs_me' | 'all' | 'off') {
    tapHaptic();
    const prev = pushLevel;
    setPushLevel(next);
    setPushTestFeedback(null);
    try {
      await setPushNotificationLevel(next);
    } catch {
      setPushLevel(prev);
    }
  }

  async function handleSendTestPush() {
    tapHaptic();
    setPushTestBusy(true);
    setPushTestFeedback(null);
    try {
      const res = await sendTestPush();
      if (res.forwarded > 0) {
        setPushTestFeedback({
          ok: true,
          text: tMobile(language, 'mobile.settings.testPushForwardedWatchFor'),
        });
      } else {
        const reason = res.results[0]?.error || res.results[0]?.outcome || 'unforwarded';
        setPushTestFeedback({
          ok: false,
          text: tMobile(language, 'mobile.settings.gatewayDidNotForwardPush', { reason }),
        });
      }
    } catch (err) {
      setPushTestFeedback({
        ok: false,
        text: err instanceof Error ? err.message : tMobile(language, 'mobile.settings.testPushFailed'),
      });
    } finally {
      setPushTestBusy(false);
    }
  }
  const hostHealthLine = formatHostHealthSummary(hostSummary, language);
  const clientBuildLabel = formatMobileClientBuild({
    appVersion: updateSnapshot.appVersion,
    buildNumber: updateSnapshot.buildNumber,
    gitCommit: updateSnapshot.gitCommit,
  });
  const otaTagLabel =
    updateSnapshot.currentUpdateId && !updateSnapshot.isEmbeddedLaunch
      ? `${translateMobile(language, 'updateOtaPatch')} ${updateSnapshot.currentUpdateId.slice(0, 8)}`
      : translateMobile(language, 'updateOtaEmbedded');
  const remoteHostBuildLabel = formatRemoteHostBuild(hostSummary);
  const diagnosticActiveHost = activeHost
    ? {
        ...activeHost,
        hostVersion: hostSummary?.hostVersion,
        hostCommit: hostSummary?.hostCommit,
      }
    : null;
  const lockPresets: readonly AppLockTimeoutPreset[] = ['off', 'immediate', '1m', '5m'];
  const allowViewLibrary = canViewLibraryOnHost(hostCapabilities);
  const allowViewUsage = canViewUsageOnHost(hostCapabilities);
  const allowInspectCaps = canInspectCapabilitiesOnHost(effectiveAcl, hostCapabilities);
  const allowManageCaps = canManageCapabilitiesOnHost(effectiveAcl, hostCapabilities);

  return (
    <SafeAreaView
      style={[styles.screen, { backgroundColor: theme.colors.background }]}
      edges={['top']}
      testID="settings.screen"
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{
          paddingHorizontal: adaptive.horizontalPadding,
          paddingTop: 12,
          paddingBottom: shell.geometry.showRail ? 32 : FLOATING_TAB_BAR_CLEARANCE + 20,
          gap: theme.space.lg + 2,
          width: '100%',
          maxWidth: adaptive.isWide ? adaptive.maxContentWidth : undefined,
          alignSelf: 'center',
        }}
      >
        <Text
          style={{ color: theme.colors.text, fontSize: 32, fontWeight: '700', letterSpacing: -0.7, paddingVertical: 4 }}
        >
          {translateMobile(language, 'tabSettings')}
        </Text>

        {/* Connected Mac switcher card (M08) */}
        <Pressable
          onPress={() => {
            tapHaptic();
            setShowHostSwitcher(true);
          }}
          style={[
            styles.groupCard,
            { backgroundColor: theme.colors.surface, borderColor: theme.colors.border, padding: 18, gap: 10 },
          ]}
        >
          <View style={styles.rowBetween}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {translateMobile(language, 'hostSwitchTitle')} ({hostPoolEntries.length})
            </Text>
            <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={16} />
          </View>
          <View style={styles.rowBetween}>
            <Text style={{ color: theme.colors.text, fontSize: 16.5, fontWeight: '600', flex: 1 }} numberOfLines={1}>
              {activeHost?.hostName ?? tMobile(language, 'mobile.settings.notConnected')}
            </Text>
            {(() => {
              const indicator = resolveClientConnectionIndicator(connectionState);
              const badgePalette = mobileConnectionBadgeColors(theme, indicator.status);
              return (
                <View
                  style={[
                    styles.badge,
                    {
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 6,
                      backgroundColor: badgePalette.bg,
                      borderRadius: theme.radius.pill,
                    },
                  ]}
                >
                  <ConnectionDot status={indicator.status} size={7} />
                  <Text
                    style={{
                      color: badgePalette.fg,
                      fontSize: 12,
                      fontWeight: '600',
                    }}
                  >
                    {mobileConnectionStatusLabel(language, indicator.status)}
                  </Text>
                </View>
              );
            })()}
          </View>
          {activeHost
            ? (() => {
                const activeEntry = hostPoolEntries.find((e) => e.profile.hostId === activeHost.hostId);
                const activeLanAddr = activeEntry?.profile.dynamicLanHint ?? activeHost.lanHint;
                const activeDirectAddr = activeEntry?.profile.activeEndpoint;
                let relayHostLabel = activeHost.relayUrl;
                try {
                  relayHostLabel = new URL(activeHost.relayUrl).host || activeHost.relayUrl;
                } catch {
                  // Keep raw URL when not parseable.
                }
                const routeEndpoint = isOnline
                  ? connectionState.route === 'lan'
                    ? (activeDirectAddr ?? activeLanAddr ?? translateMobile(language, 'settingsRouteLan'))
                    : connectionState.route === 'overlay'
                      ? (activeDirectAddr ??
                        activeEntry?.profile.overlayHints?.[0] ??
                        activeHost.overlayHints?.[0] ??
                        translateMobile(language, 'settingsRouteOverlay'))
                      : relayHostLabel
                  : translateMobile(language, 'statusHostOffline');
                return (
                  <View style={{ gap: 6 }}>
                    <View style={styles.cipherRow}>
                      <Reicon name="lock" color={theme.colors.muted} size={13} boxSize={16} />
                      <Text style={{ color: theme.colors.muted, fontSize: 12, flex: 1 }} numberOfLines={1}>
                        Ed25519 + X25519 + AES-256-GCM · {routeEndpoint}
                      </Text>
                    </View>
                    {hostHealthLine ? (
                      <Text
                        style={{ color: theme.colors.textSecondary, fontSize: 12 }}
                        numberOfLines={1}
                        testID="settings.hostHealth"
                      >
                        {hostHealthLine}
                      </Text>
                    ) : null}
                    {isOnline && connectionState.route === 'relay' ? (
                      <Text style={{ color: theme.colors.muted, fontSize: 11.5, lineHeight: 16 }}>
                        {translateMobile(language, 'settingsLocalNetworkHint')}
                      </Text>
                    ) : null}
                  </View>
                );
              })()
            : null}
        </Pressable>

        {/* Owner-only compact Mac host health & workspace overview (Phase 3) */}
        {activeHost && isOnline && ownerAccess && hostOverview ? (
          <HostOverviewCard
            language={language}
            snapshot={hostOverview}
            refreshing={hostOverviewLoading}
            onRefresh={() => {
              tapHaptic();
              const reqSeq = ++hostOverviewReqSeqRef.current;
              setHostOverviewLoading(true);
              void getSettingsOverview(true)
                .then((snap) => {
                  if (hostOverviewReqSeqRef.current === reqSeq && snap) setHostOverview(snap);
                })
                .finally(() => {
                  if (hostOverviewReqSeqRef.current === reqSeq) setHostOverviewLoading(false);
                });
            }}
            onOpenUsage={
              allowViewUsage
                ? () => {
                    tapHaptic();
                    setShowUsageModal(true);
                  }
                : undefined
            }
            onOpenCapabilities={
              allowInspectCaps
                ? () => {
                    tapHaptic();
                    setShowCapabilitiesModal(true);
                  }
                : undefined
            }
          />
        ) : null}

        {/* Host Insights, AI Capabilities & Shared Access Role (Phase 2) */}
        {activeHost ? (
          <View
            style={[
              styles.groupCard,
              { backgroundColor: theme.colors.surface, borderColor: theme.colors.border, overflow: 'hidden' },
            ]}
          >
            {allowViewLibrary ? (
              <Pressable
                onPress={() => {
                  tapHaptic();
                  router.push('/library');
                }}
                style={[
                  styles.settingRow,
                  { borderBottomColor: theme.colors.border, borderBottomWidth: StyleSheet.hairlineWidth },
                ]}
                testID="settings.libraryEntry"
              >
                <View style={styles.settingRowLeft}>
                  <Reicon name="library" color={theme.colors.textSecondary} size={17} />
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                      {tMobile(language, 'mobile.library.title')}
                    </Text>
                    <Text style={{ color: theme.colors.muted, fontSize: 12, marginTop: 2 }}>
                      {tMobile(language, 'mobile.library.settingsSubtitle')}
                    </Text>
                  </View>
                </View>
                <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
              </Pressable>
            ) : null}

            {allowViewUsage ? (
              <Pressable
                onPress={() => {
                  tapHaptic();
                  setShowUsageModal(true);
                }}
                style={[
                  styles.settingRow,
                  { borderBottomColor: theme.colors.border, borderBottomWidth: StyleSheet.hairlineWidth },
                ]}
                testID="settings.usageOverview"
              >
                <View style={styles.settingRowLeft}>
                  <Reicon name="clock" color={theme.colors.textSecondary} size={17} />
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                      {tMobile(language, 'mobile.settings.usageQuotas')}
                    </Text>
                    <Text style={{ color: theme.colors.muted, fontSize: 12, marginTop: 2 }}>
                      {effectiveAcl && !effectiveAcl.isOwner
                        ? tMobile(language, 'mobile.settings.viewPersonalTokenUsageAnd')
                        : tMobile(language, 'mobile.settings.hostTokenBreakdownEstimatedCost')}
                    </Text>
                  </View>
                </View>
                <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
              </Pressable>
            ) : null}

            {allowInspectCaps ? (
              <Pressable
                onPress={() => {
                  tapHaptic();
                  setShowCapabilitiesModal(true);
                }}
                style={[
                  styles.settingRow,
                  { borderBottomColor: theme.colors.border, borderBottomWidth: StyleSheet.hairlineWidth },
                ]}
                testID="settings.capabilitiesOverview"
              >
                <View style={styles.settingRowLeft}>
                  <Reicon name="sliders" color={theme.colors.textSecondary} size={17} />
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                      {tMobile(language, 'mobile.settings.aiCapabilities')}
                    </Text>
                    <Text style={{ color: theme.colors.muted, fontSize: 12, marginTop: 2 }}>
                      {tMobile(language, 'mobile.settings.inspectAndToggleExistingMcp')}
                    </Text>
                  </View>
                </View>
                <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
              </Pressable>
            ) : null}

            {ownerAccess && weixinChannels.length > 0
              ? weixinChannels.map((wx) => {
                  const statusInfo = resolveMobileWeixinStatus(wx);
                  const badgeColor =
                    statusInfo.tone === 'success'
                      ? theme.colors.success
                      : statusInfo.tone === 'danger'
                        ? theme.colors.danger
                        : statusInfo.tone === 'warning'
                          ? theme.colors.warning
                          : theme.colors.muted;
                  const showAlertIcon = statusInfo.tone === 'danger' || statusInfo.tone === 'warning';
                  return (
                    <View
                      key={wx.id}
                      style={[
                        styles.settingRow,
                        {
                          borderBottomColor: theme.colors.border,
                          borderBottomWidth: StyleSheet.hairlineWidth,
                          alignItems: 'flex-start',
                        },
                      ]}
                      testID={`settings.weixinChannel.${wx.id}`}
                    >
                      <View style={[styles.settingRowLeft, { alignItems: 'flex-start' }]}>
                        <Reicon
                          name={showAlertIcon ? 'alertCircle' : 'send'}
                          color={showAlertIcon ? badgeColor : theme.colors.textSecondary}
                          size={17}
                        />
                        <View style={{ flex: 1, gap: 4 }}>
                          <View style={styles.rowBetween}>
                            <Text
                              style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500', flex: 1 }}
                              numberOfLines={1}
                            >
                              {wx.name || tMobile(language, 'mobile.settings.weixinChannelTitle')}
                            </Text>
                            <View
                              style={[
                                styles.badge,
                                {
                                  backgroundColor: theme.colors.quiet,
                                  borderRadius: theme.radius.pill,
                                  flexDirection: 'row',
                                  alignItems: 'center',
                                  gap: 5,
                                },
                              ]}
                            >
                              <View
                                style={{
                                  width: 6,
                                  height: 6,
                                  borderRadius: 3,
                                  backgroundColor: badgeColor,
                                }}
                              />
                              <Text style={{ color: theme.colors.textSecondary, fontSize: 11.5, fontWeight: '600' }}>
                                {tMobile(language, statusInfo.labelKey)}
                              </Text>
                            </View>
                          </View>
                          <Text
                            style={{
                              color: statusInfo.tone === 'danger' ? theme.colors.danger : theme.colors.muted,
                              fontSize: 12,
                              lineHeight: 16,
                            }}
                          >
                            {tMobile(language, statusInfo.hintKey)}
                          </Text>
                        </View>
                      </View>
                    </View>
                  );
                })
              : null}

            <View style={{ paddingHorizontal: 18, paddingVertical: 14, gap: 8 }}>
              <View style={styles.rowBetween}>
                <Text style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '600' }}>
                  {tMobile(language, 'mobile.settings.accessRolePermissions')}
                </Text>
                <View style={[styles.badge, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}>
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '600' }}>
                    {getAclRoleLabel(effectiveAcl, language)}
                  </Text>
                </View>
              </View>
              <View style={styles.pills}>
                {[
                  effectiveAcl?.isOwner
                    ? tMobile(language, 'mobile.settings.fullManagement')
                    : effectiveAcl?.capabilities?.canCreateDedicatedBot
                      ? tMobile(language, 'mobile.settings.dedicatedBotSlots', {
                          p0: effectiveAcl.capabilities.remainingDedicatedBotSlots ?? 0,
                        })
                      : tMobile(language, 'mobile.settings.grantedBotsOnly'),
                  effectiveAcl?.capabilities?.canApproveTools === 'full'
                    ? tMobile(language, 'mobile.settings.toolApprovals')
                    : effectiveAcl?.capabilities?.canApproveTools === 'low_risk_only'
                      ? tMobile(language, 'mobile.settings.lowRiskApprovals')
                      : tMobile(language, 'mobile.settings.approvalsDelegatedToOwner'),
                  effectiveAcl?.capabilities?.workspaceBrowseAndDiff
                    ? tMobile(language, 'mobile.settings.workspaceBrowse')
                    : null,
                  effectiveAcl?.capabilities?.memoryAccess === 'full'
                    ? tMobile(language, 'mobile.settings.fullMemory')
                    : effectiveAcl?.capabilities?.memoryAccess === 'dedicated_only'
                      ? tMobile(language, 'mobile.settings.dedicatedMemory')
                      : null,
                ]
                  .filter((x): x is string => Boolean(x))
                  .map((pill) => (
                    <View
                      key={pill}
                      style={[
                        styles.sizePill,
                        { backgroundColor: theme.colors.quiet, borderColor: 'transparent', paddingVertical: 5 },
                      ]}
                    >
                      <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>{pill}</Text>
                    </View>
                  ))}
              </View>
              <Text style={{ color: theme.colors.muted, fontSize: 11.5, lineHeight: 16 }}>
                {tMobile(language, 'mobile.settings.managingMembersAclPermissionsPaired')}
              </Text>
            </View>
          </View>
        ) : null}

        {/* Visual Appearance section */}
        <View
          style={[
            styles.groupCard,
            { backgroundColor: theme.colors.surface, borderColor: theme.colors.border, padding: 18, gap: 16 },
          ]}
        >
          <Text style={{ color: theme.colors.text, fontSize: 15.5, fontWeight: '600' }}>
            {translateMobile(language, 'settingsAppearance')}
          </Text>

          {/* Auto / Light / Dark segmented bar */}
          <View style={[styles.modeBar, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}>
            {MODES.map((m) => {
              const active = mode === m;
              return (
                <Pressable
                  key={m}
                  onPress={() => {
                    tapHaptic();
                    setMode(m);
                  }}
                  style={[
                    styles.modeSeg,
                    {
                      backgroundColor: active ? theme.colors.surface : 'transparent',
                      borderRadius: theme.radius.pill,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.text : theme.colors.muted,
                      fontSize: 13,
                      fontWeight: active ? '600' : '500',
                    }}
                  >
                    {m === 'auto'
                      ? translateMobile(language, 'settingsModeAuto')
                      : m === 'light'
                        ? translateMobile(language, 'settingsModeLight')
                        : translateMobile(language, 'settingsModeDark')}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {/* Dual-tone preset swatches */}
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {translateMobile(language, 'settingsPreset')}
            </Text>
            <View style={styles.swatchRow}>
              {PRESETS.map((p) => {
                const selected = presetId === p;
                const variant = MOBILE_PRESETS[p].variants[theme.scheme];
                const defaultAcc = MOBILE_ACCENTS[MOBILE_PRESETS[p].defaultAccent][theme.scheme].action;
                return (
                  <Pressable
                    key={p}
                    onPress={() => {
                      tapHaptic();
                      setPresetId(p);
                    }}
                    style={[
                      styles.presetChip,
                      {
                        backgroundColor: selected ? theme.colors.selected : theme.colors.quiet,
                        borderColor: selected ? theme.colors.accent : 'transparent',
                      },
                    ]}
                  >
                    <View
                      style={[styles.dualSwatch, { backgroundColor: variant.background, borderColor: variant.border }]}
                    >
                      <View style={[styles.swatchDot, { backgroundColor: defaultAcc }]} />
                    </View>
                    <Text
                      style={{
                        color: selected ? theme.colors.text : theme.colors.textSecondary,
                        fontSize: 12,
                        fontWeight: selected ? '600' : '500',
                      }}
                    >
                      {tMobile(language, PRESET_LABEL_KEYS[p])}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {/* 6 curated accent dots */}
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {translateMobile(language, 'settingsAccent')}
            </Text>
            <View style={styles.accentRow}>
              {ACCENTS.map((a) => {
                const color = MOBILE_ACCENTS[a][theme.scheme].action;
                const selected = theme.accentId === a;
                return (
                  <Pressable
                    key={a}
                    accessibilityLabel={a}
                    onPress={() => {
                      tapHaptic();
                      setAccent(a);
                    }}
                    style={[
                      styles.accentRing,
                      {
                        borderColor: selected ? color : 'transparent',
                      },
                    ]}
                  >
                    <View style={[styles.accentCircle, { backgroundColor: color }]} />
                  </Pressable>
                );
              })}
            </View>
          </View>

          {/* Selectable App Icon picker (shown on native iOS/Android builds with alternate icons) */}
          {appIconState.supported ? (
            <View style={{ gap: 8 }} testID="settings.appIcon">
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {tMobile(language, 'mobile.settings.appIcon')}
              </Text>
              <View style={styles.appIconGrid} accessibilityRole="radiogroup">
                {appIconState.icons.map((item) => {
                  const selected = appIconState.current === item.id;
                  const label = tMobile(language, item.labelKey);
                  return (
                    <Pressable
                      key={item.id}
                      testID={`settings.appIcon.${item.id}`}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: selected }}
                      accessibilityLabel={label}
                      onPress={() => {
                        tapHaptic();
                        void selectMobileAppIcon(item.id);
                      }}
                      style={styles.appIconTile}
                    >
                      <View
                        style={[
                          styles.appIconRing,
                          {
                            borderColor: selected ? theme.colors.accent : 'transparent',
                            backgroundColor: selected ? theme.colors.selected : 'transparent',
                          },
                        ]}
                      >
                        <ExpoImage
                          source={MOBILE_APP_ICON_PREVIEWS[item.id]}
                          contentFit="cover"
                          cachePolicy="memory-disk"
                          style={[styles.appIconArtwork, { borderColor: theme.colors.border }]}
                        />
                      </View>
                      <Text
                        style={{
                          color: selected ? theme.colors.text : theme.colors.muted,
                          fontSize: 11,
                          fontWeight: selected ? '600' : '500',
                        }}
                        numberOfLines={1}
                      >
                        {label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              {appIconState.pendingRestartHint ? (
                <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                  {tMobile(language, 'mobile.settings.appliesWhenYouReturnTo')}
                </Text>
              ) : null}
              {appIconState.error ? (
                <Text style={{ color: theme.colors.dangerFg, fontSize: 11.5 }}>{appIconState.error}</Text>
              ) : null}
            </View>
          ) : null}

          {/* 4 bounded text size presets */}
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {translateMobile(language, 'settingsFontSize')}
            </Text>
            <View style={styles.pills}>
              {FONT_SIZES.map((sz) => {
                const active = fontSize === sz;
                return (
                  <Pressable
                    key={sz}
                    onPress={() => {
                      tapHaptic();
                      setFontSize(sz);
                    }}
                    style={[
                      styles.sizePill,
                      {
                        backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                        borderColor: active ? theme.colors.accent : 'transparent',
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.accent : theme.colors.textSecondary,
                        fontSize: 12.5,
                        fontWeight: active ? '600' : '500',
                      }}
                    >
                      {tMobile(language, FONT_LABEL_KEYS[sz])}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {/* 3 density presets aligned to 4px grid (AGENTS.md §3 & §6) */}
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {tMobile(language, 'mobile.settings.layoutDensity')}
            </Text>
            <View style={styles.pills}>
              {DENSITIES.map((d) => {
                const active = density === d;
                return (
                  <Pressable
                    key={d}
                    testID={`settings.density.${d}`}
                    onPress={() => {
                      tapHaptic();
                      setDensity(d);
                    }}
                    style={[
                      styles.sizePill,
                      {
                        backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                        borderColor: active ? theme.colors.accent : 'transparent',
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.accent : theme.colors.textSecondary,
                        fontSize: 12.5,
                        fontWeight: active ? '600' : '500',
                      }}
                    >
                      {tMobile(language, DENSITY_LABEL_KEYS[d])}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {/* High contrast boost & reduce motion accessibility controls (AGENTS.md §6) */}
          <View style={styles.pills}>
            <Pressable
              testID="settings.highContrastToggle"
              onPress={() => {
                tapHaptic();
                setHighContrastBoost(!highContrastBoost);
              }}
              style={[
                styles.sizePill,
                {
                  backgroundColor: highContrastBoost ? theme.colors.selected : theme.colors.quiet,
                  borderColor: highContrastBoost ? theme.colors.accent : 'transparent',
                },
              ]}
            >
              <Text
                style={{
                  color: highContrastBoost ? theme.colors.accent : theme.colors.textSecondary,
                  fontSize: 12.5,
                  fontWeight: highContrastBoost ? '600' : '500',
                }}
              >
                {tMobile(language, 'mobile.settings.highContrastState', {
                  state: tMobile(language, highContrastBoost ? 'common.state.on' : 'common.state.off'),
                })}
              </Text>
            </Pressable>
            <Pressable
              testID="settings.reduceMotionToggle"
              onPress={() => {
                tapHaptic();
                setReduceMotion(!reduceMotion);
              }}
              style={[
                styles.sizePill,
                {
                  backgroundColor: reduceMotion ? theme.colors.selected : theme.colors.quiet,
                  borderColor: reduceMotion ? theme.colors.accent : 'transparent',
                },
              ]}
            >
              <Text
                style={{
                  color: reduceMotion ? theme.colors.accent : theme.colors.textSecondary,
                  fontSize: 12.5,
                  fontWeight: reduceMotion ? '600' : '500',
                }}
              >
                {tMobile(language, 'mobile.settings.reduceMotionState', {
                  state: tMobile(language, reduceMotion ? 'common.state.on' : 'common.state.off'),
                })}
              </Text>
            </Pressable>
          </View>
        </View>

        {/* Privacy, biometric lock & encrypted push section (M14 + M16) */}
        <View
          style={[
            styles.groupCard,
            { backgroundColor: theme.colors.surface, borderColor: theme.colors.border, overflow: 'hidden' },
          ]}
        >
          <View
            style={{
              padding: 18,
              gap: 10,
              borderBottomColor: theme.colors.border,
              borderBottomWidth: StyleSheet.hairlineWidth,
            }}
          >
            <View style={styles.settingRowLeft}>
              <Reicon name="lock" color={theme.colors.textSecondary} size={17} />
              <View style={{ flex: 1 }}>
                <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                  {translateMobile(language, 'appLockTitle')}
                </Text>
                <Text style={{ color: theme.colors.muted, fontSize: 12, marginTop: 2 }}>
                  {translateMobile(language, 'appLockSubtitle')}
                </Text>
              </View>
            </View>
            <View style={styles.pills}>
              {lockPresets.map((preset) => {
                const active = lockTimeout === preset;
                const labelKey =
                  preset === 'off'
                    ? 'appLockOff'
                    : preset === 'immediate'
                      ? 'appLockImmediate'
                      : preset === '1m'
                        ? 'appLock1m'
                        : 'appLock5m';
                return (
                  <Pressable
                    key={preset}
                    onPress={() => {
                      tapHaptic();
                      setLockTimeout(preset);
                    }}
                    style={[
                      styles.sizePill,
                      {
                        backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                        borderColor: active ? theme.colors.accent : 'transparent',
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.accent : theme.colors.textSecondary,
                        fontSize: 12.5,
                        fontWeight: active ? '600' : '500',
                      }}
                    >
                      {translateMobile(language, labelKey)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View
            style={{
              padding: 18,
              gap: 10,
              borderBottomColor: theme.colors.border,
              borderBottomWidth: StyleSheet.hairlineWidth,
            }}
          >
            <View style={styles.settingRowLeft}>
              <Reicon name="mapPin" color={theme.colors.textSecondary} size={17} />
              <View style={{ flex: 1 }}>
                <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                  {tMobile(language, 'mobile.settings.locationCapability')}
                </Text>
                <Text style={{ color: theme.colors.muted, fontSize: 12, marginTop: 2 }}>
                  {tMobile(language, 'mobile.settings.locationCapabilityHint')}
                </Text>
              </View>
            </View>
            <View style={styles.pills}>
              {([true, false] as const).map((enabledOption) => {
                const active = locationPrefs.enabled === enabledOption;
                return (
                  <Pressable
                    key={enabledOption ? 'on' : 'off'}
                    onPress={() => {
                      tapHaptic();
                      setLocationCapabilityEnabled(enabledOption);
                    }}
                    style={[
                      styles.sizePill,
                      {
                        backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                        borderColor: active ? theme.colors.accent : 'transparent',
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.accent : theme.colors.textSecondary,
                        fontSize: 12.5,
                        fontWeight: active ? '600' : '500',
                      }}
                    >
                      {tMobile(language, enabledOption ? 'mobile.settings.on' : 'mobile.settings.off')}
                    </Text>
                  </Pressable>
                );
              })}
              {locationPrefs.sessionCityGrantCount > 0 ? (
                <Pressable
                  onPress={() => {
                    tapHaptic();
                    clearAllSessionLocationGrants();
                    Alert.alert(tMobile(language, 'mobile.settings.locationSessionGrantsCleared'));
                  }}
                  style={[styles.sizePill, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '500' }}>
                    {tMobile(language, 'mobile.settings.locationClearSessionGrants', {
                      count: locationPrefs.sessionCityGrantCount,
                    })}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>

          <View
            style={{
              padding: 18,
              gap: 10,
              borderBottomColor: theme.colors.border,
              borderBottomWidth: StyleSheet.hairlineWidth,
            }}
          >
            <View style={styles.settingRowLeft}>
              <Reicon name="image" color={theme.colors.textSecondary} size={17} />
              <View style={{ flex: 1 }}>
                <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                  {tMobile(language, 'mobile.settings.screenshotQuickAttach')}
                </Text>
                <Text style={{ color: theme.colors.muted, fontSize: 12, marginTop: 2 }}>
                  {tMobile(language, 'mobile.settings.screenshotQuickAttachHint')}
                </Text>
              </View>
            </View>
            <View style={styles.pills}>
              {([true, false] as const).map((enabledOption) => {
                const active = screenshotQuickAttachEnabled === enabledOption;
                return (
                  <Pressable
                    key={enabledOption ? 'screenshot-on' : 'screenshot-off'}
                    onPress={() => {
                      tapHaptic();
                      setScreenshotQuickAttachEnabled(enabledOption);
                    }}
                    style={[
                      styles.sizePill,
                      {
                        backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                        borderColor: active ? theme.colors.accent : 'transparent',
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.accent : theme.colors.textSecondary,
                        fontSize: 12.5,
                        fontWeight: active ? '600' : '500',
                      }}
                    >
                      {tMobile(language, enabledOption ? 'mobile.settings.on' : 'mobile.settings.off')}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View
            style={[
              styles.settingRow,
              { borderBottomColor: theme.colors.border, borderBottomWidth: StyleSheet.hairlineWidth },
            ]}
          >
            <View style={styles.settingRowLeft}>
              <Reicon
                name="shieldCheck"
                color={pushStatus?.registered ? theme.colors.successFg : theme.colors.muted}
                size={17}
              />
              <View style={{ flex: 1 }}>
                <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                  {translateMobile(language, 'pushSectionTitle')}
                </Text>
                <Text style={{ color: theme.colors.muted, fontSize: 12, marginTop: 2 }}>
                  {pushStatus?.registered
                    ? translateMobile(language, 'pushRegistered')
                    : Platform.OS === 'android' && !gmsAvailable
                      ? tMobile(language, 'mobile.settings.noGmsDetectedUsingEncrypted')
                      : translateMobile(language, 'pushUnavailable')}
                </Text>
              </View>
            </View>
          </View>

          {ownerAccess && isOnline ? (
            <View
              style={{
                padding: 18,
                gap: 10,
                borderBottomColor: theme.colors.border,
                borderBottomWidth: StyleSheet.hairlineWidth,
              }}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                <Text style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '500' }}>
                  {tMobile(language, 'mobile.settings.pushNotificationLevel')}
                </Text>
                <Pressable
                  disabled={pushTestBusy}
                  onPress={() => void handleSendTestPush()}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 999,
                    backgroundColor: theme.colors.quiet,
                    opacity: pushTestBusy ? 0.5 : 1,
                  }}
                >
                  <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
                    {pushTestBusy
                      ? tMobile(language, 'mobile.settings.sending')
                      : tMobile(language, 'mobile.settings.testPush')}
                  </Text>
                </Pressable>
              </View>
              <View style={styles.pills}>
                {(
                  [
                    ['needs_me', tMobile(language, 'mobile.settings.needsMe')],
                    ['all', tMobile(language, 'mobile.inbox.all')],
                    ['off', tMobile(language, 'common.state.off')],
                  ] as const
                ).map(([opt, label]) => {
                  const active = pushLevel === opt;
                  return (
                    <Pressable
                      key={opt}
                      onPress={() => void handleSelectPushLevel(opt)}
                      style={[
                        styles.sizePill,
                        {
                          backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                          borderColor: active ? theme.colors.accent : 'transparent',
                        },
                      ]}
                    >
                      <Text
                        style={{
                          color: active ? theme.colors.accent : theme.colors.textSecondary,
                          fontSize: 12.5,
                          fontWeight: active ? '600' : '500',
                        }}
                      >
                        {label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <Text
                style={{
                  color: pushTestFeedback
                    ? pushTestFeedback.ok
                      ? theme.colors.successFg
                      : theme.colors.dangerFg
                    : theme.colors.muted,
                  fontSize: 12,
                }}
              >
                {pushTestFeedback
                  ? pushTestFeedback.text
                  : tMobile(language, 'mobile.settings.defaultAlertsOnlyOnApprovals')}
              </Text>
              {hostCapabilities.has('proactive-v1') && quietHours ? (
                <View
                  style={{
                    marginTop: 8,
                    paddingTop: 10,
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: theme.colors.border,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                  }}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '500' }}>
                      {tMobile(language, 'mobile.bots.proactiveQuietHours')}
                    </Text>
                    <Text style={{ color: theme.colors.muted, fontSize: 12, marginTop: 2 }}>
                      {quietHours.start}–{quietHours.end}
                    </Text>
                  </View>
                  <View style={styles.pills}>
                    {([true, false] as const).map((opt) => {
                      const active = quietHours.enabled === opt;
                      return (
                        <Pressable
                          key={opt ? 'qh-on' : 'qh-off'}
                          onPress={() => void handleToggleQuietHours(opt)}
                          style={[
                            styles.sizePill,
                            {
                              backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                              borderColor: active ? theme.colors.accent : 'transparent',
                            },
                          ]}
                        >
                          <Text
                            style={{
                              color: active ? theme.colors.accent : theme.colors.textSecondary,
                              fontSize: 12.5,
                              fontWeight: active ? '600' : '500',
                            }}
                          >
                            {tMobile(language, opt ? 'common.state.on' : 'common.state.off')}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ) : null}
            </View>
          ) : null}

          {Platform.OS === 'android' ? (
            <View
              style={{
                padding: 18,
                gap: 10,
                borderBottomColor: theme.colors.border,
                borderBottomWidth: StyleSheet.hairlineWidth,
              }}
            >
              <Text style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '500' }}>
                {tMobile(language, 'mobile.settings.androidBackgroundKeepalive')}
              </Text>
              <View style={styles.pills}>
                {(
                  [
                    ['auto', tMobile(language, 'mobile.settings.autoNoGms')],
                    ['always', tMobile(language, 'mobile.settings.alwaysOn')],
                    ['off', tMobile(language, 'common.state.off')],
                  ] as const
                ).map(([opt, label]) => {
                  const active = nonGmsKeepaliveMode === opt;
                  return (
                    <Pressable
                      key={opt}
                      onPress={() => {
                        tapHaptic();
                        setNonGmsKeepaliveMode(opt);
                      }}
                      style={[
                        styles.sizePill,
                        {
                          backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                          borderColor: active ? theme.colors.accent : 'transparent',
                        },
                      ]}
                    >
                      <Text
                        style={{
                          color: active ? theme.colors.accent : theme.colors.textSecondary,
                          fontSize: 12.5,
                          fontWeight: active ? '600' : '500',
                        }}
                      >
                        {label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          <Pressable
            onPress={() => {
              tapHaptic();
              setShowAuditPreview((v) => !v);
            }}
            style={styles.settingRow}
          >
            <View style={styles.settingRowLeft}>
              <Reicon name="fileText" color={theme.colors.textSecondary} size={17} />
              <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                {tMobile(language, 'mobile.settings.connectionSecurityDiagnostics')}
              </Text>
            </View>
            <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
          </Pressable>

          {showAuditPreview ? (
            <View
              style={[
                styles.auditBox,
                { backgroundColor: theme.colors.quiet, borderTopColor: theme.colors.border, gap: 6 },
              ]}
            >
              <Text style={{ color: theme.colors.textSecondary, fontSize: 12, lineHeight: 18 }}>
                {tMobile(language, 'mobile.settings.diagnosticsSummary', {
                  client: `${clientBuildLabel}${updateSnapshot.currentUpdateId && !updateSnapshot.isEmbeddedLaunch ? ` · ${otaTagLabel}` : ''}`,
                  host: activeHost
                    ? `${activeHost.hostName}${remoteHostBuildLabel ? ` · ${remoteHostBuildLabel}` : ''}`
                    : tMobile(language, 'mobile.settings.unpaired'),
                  role: getAclRoleLabel(effectiveAcl, language),
                  route: mobileConnectionStatusLabel(
                    language,
                    resolveClientConnectionIndicator(connectionState).status,
                  ),
                  hostKey: activeHost?.hostPubKey
                    ? `${activeHost.hostPubKey.slice(0, 14)}…`
                    : tMobile(language, 'mobile.settings.unpaired'),
                  deviceId: activeHost?.deviceId ?? tMobile(language, 'mobile.settings.unassigned'),
                })}
              </Text>
              {securityEvents.length > 0 ? (
                <Text style={{ color: theme.colors.muted, fontSize: 11.5, lineHeight: 17 }}>
                  {securityEvents
                    .slice(0, 5)
                    .map((ev) => `${new Date(ev.at).toLocaleTimeString()} · [${ev.route}] ${ev.event}`)
                    .join('\n')}
                </Text>
              ) : null}
              <View style={{ flexDirection: 'row', gap: 10, marginTop: 4 }}>
                <Pressable
                  onPress={async () => {
                    tapHaptic();
                    const report = buildRedactedMobileDiagnostics({
                      appVersion: updateSnapshot.appVersion,
                      buildNumber: updateSnapshot.buildNumber,
                      gitCommit: updateSnapshot.gitCommit,
                      runtimeVersion: String(Constants.expoConfig?.runtimeVersion ?? 'unknown'),
                      otaUpdateId: updateSnapshot.currentUpdateId,
                      platform: Platform.OS,
                      language,
                      relayEnv,
                      connectionState,
                      activeHost: diagnosticActiveHost,
                      hostCount: hostPoolEntries.length,
                      effectiveAcl,
                      pushStatus,
                      events: securityEvents,
                    });
                    await Clipboard.setStringAsync(report).catch(() => {});
                    setDiagNotice(tMobile(language, 'mobile.settings.redactedDiagnosticsCopied'));
                    setTimeout(() => setDiagNotice(null), 2_000);
                  }}
                  style={[styles.diagBtn, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '600' }}>
                    {tMobile(language, 'mobile.settings.copyDiagnostics')}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={async () => {
                    tapHaptic();
                    const report = buildRedactedMobileDiagnostics({
                      appVersion: updateSnapshot.appVersion,
                      buildNumber: updateSnapshot.buildNumber,
                      gitCommit: updateSnapshot.gitCommit,
                      runtimeVersion: String(Constants.expoConfig?.runtimeVersion ?? 'unknown'),
                      otaUpdateId: updateSnapshot.currentUpdateId,
                      platform: Platform.OS,
                      language,
                      relayEnv,
                      connectionState,
                      activeHost: diagnosticActiveHost,
                      hostCount: hostPoolEntries.length,
                      effectiveAcl,
                      pushStatus,
                      events: securityEvents,
                    });
                    const target = `${FileSystem.cacheDirectory ?? ''}tidehand-diagnostics-${Date.now()}.json`;
                    await FileSystem.writeAsStringAsync(target, report).catch(() => {});
                    if (await Sharing.isAvailableAsync().catch(() => false)) {
                      await Sharing.shareAsync(target, { mimeType: 'application/json' }).catch(() => {});
                    } else {
                      await Clipboard.setStringAsync(report).catch(() => {});
                      setDiagNotice(tMobile(language, 'mobile.settings.copiedToClipboard'));
                      setTimeout(() => setDiagNotice(null), 2_000);
                    }
                  }}
                  style={[styles.diagBtn, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '600' }}>
                    {tMobile(language, 'mobile.settings.exportJson')}
                  </Text>
                </Pressable>
              </View>
              {diagNotice ? (
                <Text style={{ color: theme.colors.successFg, fontSize: 11.5, fontWeight: '600' }}>{diagNotice}</Text>
              ) : null}
            </View>
          ) : null}
        </View>

        {telemetryState.anyConfigured ? (
          <View
            style={[
              styles.groupCard,
              { backgroundColor: theme.colors.surface, borderColor: theme.colors.border, padding: 18, gap: 14 },
            ]}
          >
            <Text style={{ color: theme.colors.text, fontSize: 15.5, fontWeight: '600' }}>
              {tMobile(language, 'mobile.settings.privacyDiagnosticsSharing')}
            </Text>

            {telemetryState.configured ? (
              <View style={styles.rowBetween}>
                <View style={{ flex: 1, paddingRight: 12, gap: 3 }}>
                  <Text style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '500' }}>
                    {tMobile(language, 'mobile.settings.shareAnonymousDiagnostics')}
                  </Text>
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, lineHeight: 17 }}>
                    {tMobile(language, 'mobile.settings.shareAnonymousDiagnosticsDesc')}
                  </Text>
                </View>
                <Switch
                  value={telemetryState.diagnosticsEnabled}
                  onValueChange={(next) => {
                    tapHaptic();
                    void setMobileDiagnosticsEnabled(next);
                  }}
                  trackColor={{ false: theme.colors.quiet, true: theme.colors.accent }}
                />
              </View>
            ) : null}

            {telemetryState.sentryConfigured ? (
              <View style={styles.rowBetween}>
                <View style={{ flex: 1, paddingRight: 12, gap: 3 }}>
                  <Text style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '500' }}>
                    {tMobile(language, 'mobile.settings.sendCrashReports')}
                  </Text>
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, lineHeight: 17 }}>
                    {tMobile(language, 'mobile.settings.sendCrashReportsDesc')}
                  </Text>
                </View>
                <Switch
                  value={telemetryState.crashReportsEnabled}
                  onValueChange={(next) => {
                    tapHaptic();
                    void setMobileCrashReportsEnabled(next);
                  }}
                  trackColor={{ false: theme.colors.quiet, true: theme.colors.accent }}
                />
              </View>
            ) : null}

            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <Pressable
                onPress={async () => {
                  tapHaptic();
                  await resetMobileAnonymousId();
                  setTelemetryNotice(tMobile(language, 'mobile.settings.anonymousIdReset'));
                  setTimeout(() => setTelemetryNotice(null), 2_000);
                }}
                style={[styles.diagBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(language, 'mobile.settings.resetAnonymousId')}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  tapHaptic();
                  setShowRecentReportsModal(true);
                }}
                style={[styles.diagBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(language, 'mobile.settings.viewRecentReports')}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  tapHaptic();
                  void WebBrowser.openBrowserAsync(MOBILE_TELEMETRY_POLICY_URL).catch(() => {});
                }}
                style={[styles.diagBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(language, 'mobile.settings.telemetryPolicy')}
                </Text>
              </Pressable>
            </View>
            <SafeModal
              visible={showRecentReportsModal}
              animationType="slide"
              presentationStyle="pageSheet"
              onRequestClose={() => setShowRecentReportsModal(false)}
            >
              {() => (
                <SafeAreaView style={{ flex: 1, backgroundColor: theme.colors.background }}>
                  <View
                    style={{
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      paddingHorizontal: 18,
                      paddingVertical: 14,
                      borderBottomWidth: StyleSheet.hairlineWidth,
                      borderBottomColor: theme.colors.border,
                    }}
                  >
                    <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '600' }}>
                      {tMobile(language, 'mobile.settings.recentReportsTitle')}
                    </Text>
                    <Pressable onPress={() => setShowRecentReportsModal(false)} hitSlop={8}>
                      <Text style={{ color: theme.colors.accent, fontSize: 14, fontWeight: '600' }}>
                        {tMobile(language, 'mobile.settings.telemetryNoticeGotIt')}
                      </Text>
                    </Pressable>
                  </View>
                  <ScrollView contentContainerStyle={{ padding: 18, gap: 12 }}>
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, lineHeight: 18 }}>
                      {tMobile(language, 'mobile.settings.recentReportsSubtitle')}
                    </Text>
                    {telemetryState.recentDispatched.length === 0 ? (
                      <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
                        {tMobile(language, 'mobile.settings.noRecentReportsYet')}
                      </Text>
                    ) : (
                      <View
                        style={{
                          backgroundColor: theme.colors.quiet,
                          borderRadius: 12,
                          padding: 12,
                        }}
                      >
                        <Text
                          selectable
                          style={{
                            color: theme.colors.text,
                            fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
                            fontSize: 11.5,
                            lineHeight: 16,
                          }}
                        >
                          {JSON.stringify(telemetryState.recentDispatched, null, 2)}
                        </Text>
                      </View>
                    )}
                  </ScrollView>
                </SafeAreaView>
              )}
            </SafeModal>
            {telemetryNotice ? (
              <Text style={{ color: theme.colors.successFg, fontSize: 11.5, fontWeight: '600' }}>
                {telemetryNotice}
              </Text>
            ) : null}
          </View>
        ) : null}

        {/* Software updates (P1 signed OTA & cold update status) */}
        <View
          style={[
            styles.groupCard,
            { backgroundColor: theme.colors.surface, borderColor: theme.colors.border, padding: 18, gap: 14 },
          ]}
        >
          <View style={styles.rowBetween}>
            <View style={{ flex: 1 }}>
              <Text style={{ color: theme.colors.text, fontSize: 15.5, fontWeight: '600' }}>
                {translateMobile(language, 'updateSectionTitle')}
              </Text>
              <Text style={{ color: theme.colors.muted, fontSize: 12, marginTop: 2 }}>
                {clientBuildLabel} · {otaTagLabel}
              </Text>
            </View>
            {updateSnapshot.pendingUpdate ? (
              <Pressable
                onPress={() => {
                  tapHaptic();
                  void applyMobileUpdate();
                }}
                style={[styles.sizePill, { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent }]}
              >
                <Text style={{ color: '#FFFFFF', fontSize: 12.5, fontWeight: '600' }}>
                  {updateSnapshot.pendingUpdate.kind === 'ota_ready'
                    ? translateMobile(language, 'updateRestartNow')
                    : translateMobile(language, 'updateNowAction')}
                </Text>
              </Pressable>
            ) : (
              <Pressable
                disabled={updateSnapshot.checking}
                onPress={() => {
                  tapHaptic();
                  void checkMobileUpdates();
                }}
                style={[
                  styles.sizePill,
                  {
                    backgroundColor: theme.colors.quiet,
                    borderColor: 'transparent',
                    opacity: updateSnapshot.checking ? 0.5 : 1,
                  },
                ]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                  {updateSnapshot.checking
                    ? translateMobile(language, 'updateChecking')
                    : translateMobile(language, 'updateCheckNow')}
                </Text>
              </Pressable>
            )}
          </View>

          <Pressable
            onPress={() => {
              tapHaptic();
              void setMobileUpdatePrefs({ autoOtaEnabled: !updateSnapshot.preferences.autoOtaEnabled });
            }}
            style={styles.rowBetween}
          >
            <Text style={{ color: theme.colors.textSecondary, fontSize: 13.5, fontWeight: '500' }}>
              {translateMobile(language, 'updateAutoOtaLabel')}
            </Text>
            <View
              style={[
                styles.badge,
                {
                  backgroundColor: updateSnapshot.preferences.autoOtaEnabled
                    ? theme.colors.selected
                    : theme.colors.quiet,
                  borderRadius: theme.radius.pill,
                },
              ]}
            >
              <Text
                style={{
                  color: updateSnapshot.preferences.autoOtaEnabled ? theme.colors.accent : theme.colors.muted,
                  fontSize: 12,
                  fontWeight: '600',
                }}
              >
                {updateSnapshot.preferences.autoOtaEnabled
                  ? tMobile(language, 'mobile.settings.on')
                  : tMobile(language, 'mobile.settings.off')}
              </Text>
            </View>
          </Pressable>
        </View>

        {/* Test build environment switcher (strictly hidden in production store releases) */}
        {testEntryEnabled ? (
          <View
            testID="mobile-test-env-entry"
            style={[
              styles.groupCard,
              { backgroundColor: theme.colors.surface, borderColor: theme.colors.border, padding: 18, gap: 14 },
            ]}
          >
            <View style={styles.rowBetween}>
              <View style={{ flex: 1 }}>
                <Text style={{ color: theme.colors.text, fontSize: 15.5, fontWeight: '600' }}>
                  {translateMobile(language, 'testEntryTitle')} · {translateMobile(language, 'testEntryRelayEnv')}
                </Text>
                <Text
                  style={{
                    color: envProbeText
                      ? envProbeText.ok
                        ? theme.colors.successFg
                        : theme.colors.dangerFg
                      : theme.colors.muted,
                    fontSize: 12,
                    marginTop: 2,
                  }}
                >
                  {envProbeText ? envProbeText.text : OFFICIAL_RELAY_URLS[relayEnv]}
                </Text>
              </View>
              <Pressable
                disabled={probingEnv}
                onPress={async () => {
                  tapHaptic();
                  setProbingEnv(true);
                  const res = await probeRelayEnv(relayEnv);
                  setProbingEnv(false);
                  setEnvProbeText(
                    res.ok
                      ? {
                          ok: true,
                          text: `${translateMobile(language, 'testEntryProbeOk')} · v${res.protocolVersion ?? 1} · ${res.latencyMs ?? 0} ms`,
                        }
                      : {
                          ok: false,
                          text: `${translateMobile(language, 'testEntryProbeFail')} (${res.url})`,
                        },
                  );
                }}
                style={[
                  styles.sizePill,
                  {
                    backgroundColor: theme.colors.quiet,
                    borderColor: 'transparent',
                    opacity: probingEnv ? 0.5 : 1,
                  },
                ]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                  {probingEnv
                    ? translateMobile(language, 'testEntryProbing')
                    : translateMobile(language, 'testEntryProbe')}
                </Text>
              </Pressable>
            </View>

            <View style={[styles.modeBar, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}>
              {(['production', 'staging'] as readonly RelayEnvironment[]).map((envOption) => {
                const active = relayEnv === envOption;
                return (
                  <Pressable
                    key={envOption}
                    onPress={() => {
                      tapHaptic();
                      setEnvProbeText(null);
                      void setRelayEnv(envOption);
                    }}
                    style={[
                      styles.modeSeg,
                      {
                        backgroundColor: active ? theme.colors.surface : 'transparent',
                        borderRadius: theme.radius.pill,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.text : theme.colors.muted,
                        fontSize: 13,
                        fontWeight: active ? '600' : '500',
                      }}
                    >
                      {envOption === 'production'
                        ? translateMobile(language, 'testEntryEnvProduction')
                        : translateMobile(language, 'testEntryEnvStaging')}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        {/* Language */}
        <View
          style={[
            styles.groupCard,
            { backgroundColor: theme.colors.surface, borderColor: theme.colors.border, padding: 18, gap: 12 },
          ]}
        >
          <Text style={{ color: theme.colors.text, fontSize: 15.5, fontWeight: '600' }}>
            {translateMobile(language, 'settingsLanguage')}
          </Text>
          <View style={styles.pills}>
            {(
              [
                ['zh-CN', tMobile(language, 'mobile.settings.langZhWithBrand')],
                ['en', tMobile(language, 'mobile.settings.langEnWithBrand')],
              ] as const
            ).map(([code, label]) => {
              const active = language === code;
              return (
                <Pressable
                  key={code}
                  onPress={() => {
                    tapHaptic();
                    setLanguage(code);
                  }}
                  style={[
                    styles.langPill,
                    {
                      backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                      borderColor: active ? theme.colors.accent : 'transparent',
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.accent : theme.colors.text,
                      fontSize: 13,
                      fontWeight: active ? '600' : '500',
                    }}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        <Pressable
          onPress={async () => {
            tapHaptic();
            await disconnectAndReset();
            router.replace('/pair');
          }}
          style={({ pressed }) => [
            styles.dangerBtn,
            {
              backgroundColor: theme.colors.dangerBg,
              borderRadius: theme.radius.pill,
              paddingVertical: 14,
              opacity: pressed ? 0.8 : 1,
            },
          ]}
        >
          <Text style={{ color: theme.colors.dangerFg, fontSize: 14.5, fontWeight: '600' }}>
            {tMobile(language, 'mobile.settings.disconnectPairAgain')}
          </Text>
        </Pressable>
      </ScrollView>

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
          if (empty) router.replace('/pair');
        }}
        onAddNew={() => router.push('/pair')}
        onClose={() => setShowHostSwitcher(false)}
      />

      <UsageOverviewModal
        visible={showUsageModal}
        language={language}
        onLoadSummary={getUsageSummary}
        onLoadBreakdown={getUsageBreakdown}
        onLoadQuotas={getUsageQuotas}
        onClose={() => setShowUsageModal(false)}
      />

      <CapabilitiesOverviewModal
        visible={showCapabilitiesModal}
        language={language}
        canManage={allowManageCaps}
        onListMcpServers={listMcpServers}
        onListMcpOptOuts={listMcpOptOuts}
        onSetMcpEnabled={setMcpServerEnabled}
        onListSkills={listSkills}
        onSetSkillEnabled={setSkillEnabled}
        onClose={() => setShowCapabilitiesModal(false)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  groupCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 22,
    borderCurve: 'continuous',
  },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  badge: { paddingHorizontal: 11, paddingVertical: 4 },
  cipherRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  modeBar: { flexDirection: 'row', padding: 4 },
  modeSeg: { flex: 1, paddingVertical: 8, alignItems: 'center', justifyContent: 'center' },
  swatchRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  presetChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: 1.2,
  },
  dualSwatch: {
    width: 16,
    height: 16,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  swatchDot: { width: 7, height: 7, borderRadius: 4 },
  accentRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  accentRing: {
    width: 32,
    height: 32,
    borderRadius: 16,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  accentCircle: { width: 22, height: 22, borderRadius: 11 },
  appIconGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  appIconTile: { alignItems: 'center', gap: 4, width: 56 },
  appIconRing: {
    width: 52,
    height: 52,
    borderRadius: 15,
    borderCurve: 'continuous',
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  appIconArtwork: {
    width: 44,
    height: 44,
    borderRadius: 11,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
  },
  pills: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  sizePill: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: 1.2,
  },
  langPill: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: 1.2,
  },
  settingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 14,
    gap: 12,
  },
  settingRowLeft: { flexDirection: 'row', alignItems: 'center', gap: 12, flex: 1 },
  auditBox: {
    paddingHorizontal: 18,
    paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  diagBtn: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  dangerBtn: { alignItems: 'center', justifyContent: 'center' },
});
