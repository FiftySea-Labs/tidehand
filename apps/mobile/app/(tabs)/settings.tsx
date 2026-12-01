import React, { useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import Constants from 'expo-constants';
import * as FileSystem from 'expo-file-system';
import * as Haptics from 'expo-haptics';
import { Image as ExpoImage } from 'expo-image';
import * as Sharing from 'expo-sharing';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { OFFICIAL_RELAY_URLS, type RelayEnvironment } from '@tidehand/remote-protocol';
import { useAppLock } from '../../src/components/AppLockGate';
import { CapabilitiesOverviewModal } from '../../src/components/CapabilitiesOverviewModal';
import { FLOATING_TAB_BAR_CLEARANCE } from '../../src/components/FloatingGlassTabBar';
import { HostSwitcherModal } from '../../src/components/HostSwitcherModal';
import { Reicon } from '../../src/components/Reicon';
import { useAdaptiveLayout } from '../../src/components/ResponsiveLayout';
import { UsageOverviewModal } from '../../src/components/UsageOverviewModal';
import { useMobileUpdates } from '../../src/context/MobileUpdateContext';
import { useRemoteActions } from '../../src/context/RemoteAppContext';
import { useHostSessionStore } from '../../src/stores/remoteStores';
import { useMobileAppIcon } from '../../src/features/appearance/appIcon';
import { MOBILE_APP_ICON_PREVIEWS } from '../../src/features/appearance/appIconPreviews';
import { formatMobileClientBuild, formatRemoteHostBuild } from '../../src/features/diagnostics/buildInfo';
import { buildRedactedMobileDiagnostics } from '../../src/features/diagnostics/connectionDiagnostics';
import { formatHostHealthSummary } from '../../src/features/hosts/hostHealth';
import {
  canInspectCapabilitiesOnHost,
  canManageCapabilitiesOnHost,
  canViewUsageOnHost,
  getAclRoleLabel,
  isOwnerAcl,
} from '../../src/features/security/aclPermissions';
import type { AppLockTimeoutPreset } from '../../src/features/security/appLock';
import { translateMobile } from '../../src/i18n';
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

const DENSITY_LABELS: Record<MobileDensityPreset, { 'zh-CN': string; en: string }> = {
  compact: { 'zh-CN': '紧凑', en: 'Compact' },
  standard: { 'zh-CN': '标准', en: 'Standard' },
  spacious: { 'zh-CN': '宽松', en: 'Spacious' },
};

const PRESET_LABELS: Record<MobileThemePresetId, { 'zh-CN': string; en: string }> = {
  stone: { 'zh-CN': '暖石', en: 'Stone' },
  paper: { 'zh-CN': '素纸', en: 'Paper' },
  slate: { 'zh-CN': '灰岩', en: 'Slate' },
  sage: { 'zh-CN': '鼠尾草', en: 'Sage' },
  'high-contrast': { 'zh-CN': '高对比', en: 'Contrast' },
};

const FONT_LABELS: Record<MobileFontSizePreset, { 'zh-CN': string; en: string }> = {
  small: { 'zh-CN': '小', en: 'Small' },
  default: { 'zh-CN': '标准', en: 'Default' },
  large: { 'zh-CN': '大', en: 'Large' },
  xlarge: { 'zh-CN': '特大', en: 'Extra large' },
};

function tapHaptic() {
  if (Platform.OS === 'ios') {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
  }
}

export default function SettingsTab() {
  const router = useRouter();
  const adaptive = useAdaptiveLayout();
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
    listMcpOptOuts,
    setMcpServerEnabled,
    listSkills,
    setSkillEnabled,
    getPushPreferences,
    setPushNotificationLevel,
    sendTestPush,
    disconnectAndReset,
  } = useRemoteActions();
  const [showAuditPreview, setShowAuditPreview] = useState(false);
  const [diagNotice, setDiagNotice] = useState<string | null>(null);
  const [showHostSwitcher, setShowHostSwitcher] = useState(false);
  const [showUsageModal, setShowUsageModal] = useState(false);
  const [showCapabilitiesModal, setShowCapabilitiesModal] = useState(false);
  const [probingEnv, setProbingEnv] = useState(false);
  const [envProbeText, setEnvProbeText] = useState<{ ok: boolean; text: string } | null>(null);
  const [pushLevel, setPushLevel] = useState<'needs_me' | 'all' | 'off'>('needs_me');
  const [pushTestBusy, setPushTestBusy] = useState(false);
  const [pushTestFeedback, setPushTestFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const isOnline = connectionState.kind === 'online';
  const ownerAccess = isOwnerAcl(effectiveAcl);

  React.useEffect(() => {
    if (!isOnline || !ownerAccess) return;
    let active = true;
    void getPushPreferences().then((prefs) => {
      if (active && prefs) setPushLevel(prefs.pushNotificationLevel);
    });
    return () => {
      active = false;
    };
  }, [isOnline, ownerAccess, activeHost?.hostId, getPushPreferences]);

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
          text:
            language === 'zh-CN'
              ? '测试推送已投递，请留意系统通知横幅。'
              : 'Test push forwarded. Watch for the notification banner.',
        });
      } else {
        const reason = res.results[0]?.error || res.results[0]?.outcome || 'unforwarded';
        setPushTestFeedback({
          ok: false,
          text: language === 'zh-CN' ? `网关未转发推送（${reason}）` : `Gateway did not forward push (${reason})`,
        });
      }
    } catch (err) {
      setPushTestFeedback({
        ok: false,
        text: err instanceof Error ? err.message : language === 'zh-CN' ? '测试推送失败' : 'Test push failed',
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
          paddingBottom: FLOATING_TAB_BAR_CLEARANCE + 20,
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
              {activeHost?.hostName ?? (language === 'zh-CN' ? '未连接 Mac' : 'Not connected')}
            </Text>
            <View
              style={[
                styles.badge,
                {
                  backgroundColor: isOnline ? theme.colors.successBg : theme.colors.quiet,
                  borderRadius: theme.radius.pill,
                },
              ]}
            >
              <Text
                style={{
                  color: isOnline ? theme.colors.successFg : theme.colors.muted,
                  fontSize: 12,
                  fontWeight: '600',
                }}
              >
                {isOnline
                  ? connectionState.route === 'lan'
                    ? translateMobile(language, 'settingsRouteLan')
                    : connectionState.route === 'overlay'
                      ? translateMobile(language, 'settingsRouteOverlay')
                      : translateMobile(language, 'settingsRouteRelay')
                  : connectionState.kind}
              </Text>
            </View>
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

        {/* Host Insights, AI Capabilities & Shared Access Role (Phase 2) */}
        {activeHost ? (
          <View
            style={[
              styles.groupCard,
              { backgroundColor: theme.colors.surface, borderColor: theme.colors.border, overflow: 'hidden' },
            ]}
          >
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
                      {language === 'zh-CN' ? '用量与配额' : 'Usage & Quotas'}
                    </Text>
                    <Text style={{ color: theme.colors.muted, fontSize: 12, marginTop: 2 }}>
                      {effectiveAcl && !effectiveAcl.isOwner
                        ? language === 'zh-CN'
                          ? '查看个人 Token 消耗与配额进度'
                          : 'View personal token usage and quota limits'
                        : language === 'zh-CN'
                          ? '主机 Token 分布、费用估算与账号配额'
                          : 'Host token breakdown, estimated cost & account quotas'}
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
                      {language === 'zh-CN' ? 'AI 能力与扩展' : 'AI Capabilities'}
                    </Text>
                    <Text style={{ color: theme.colors.muted, fontSize: 12, marginTop: 2 }}>
                      {language === 'zh-CN'
                        ? '查看并启停本机已有 MCP 服务与技能'
                        : 'Inspect and toggle existing MCP servers & skills'}
                    </Text>
                  </View>
                </View>
                <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
              </Pressable>
            ) : null}

            <View style={{ paddingHorizontal: 18, paddingVertical: 14, gap: 8 }}>
              <View style={styles.rowBetween}>
                <Text style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '600' }}>
                  {language === 'zh-CN' ? '当前共享身份与权限' : 'Access role & permissions'}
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
                    ? language === 'zh-CN'
                      ? '完整管理权限'
                      : 'Full management'
                    : effectiveAcl?.capabilities?.canCreateDedicatedBot
                      ? language === 'zh-CN'
                        ? `专属 BOT 额度剩余 ${effectiveAcl.capabilities.remainingDedicatedBotSlots ?? 0}`
                        : `Dedicated BOT slots: ${effectiveAcl.capabilities.remainingDedicatedBotSlots ?? 0}`
                      : language === 'zh-CN'
                        ? '仅限授权 BOT'
                        : 'Granted BOTs only',
                  effectiveAcl?.capabilities?.canApproveTools === 'full'
                    ? language === 'zh-CN'
                      ? '可审批工具'
                      : 'Tool approvals'
                    : effectiveAcl?.capabilities?.canApproveTools === 'low_risk_only'
                      ? language === 'zh-CN'
                        ? '低风险自审批'
                        : 'Low-risk approvals'
                      : language === 'zh-CN'
                        ? '审批委托主机主人'
                        : 'Approvals delegated to owner',
                  effectiveAcl?.capabilities?.workspaceBrowseAndDiff
                    ? language === 'zh-CN'
                      ? '可浏览工作区'
                      : 'Workspace browse'
                    : null,
                  effectiveAcl?.capabilities?.memoryAccess === 'full'
                    ? language === 'zh-CN'
                      ? '记忆可读写'
                      : 'Full memory'
                    : effectiveAcl?.capabilities?.memoryAccess === 'dedicated_only'
                      ? language === 'zh-CN'
                        ? '仅专属 BOT 记忆'
                        : 'Dedicated memory'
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
                {language === 'zh-CN'
                  ? '新增成员、调整共享权限、管理配对设备与模型密钥请在 Mac 桌面端设置中操作。'
                  : 'Managing members, ACL permissions, paired devices, and model credentials is available on Mac.'}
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
                      {PRESET_LABELS[p][language]}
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
                {language === 'zh-CN' ? '应用图标' : 'App icon'}
              </Text>
              <View style={styles.appIconGrid} accessibilityRole="radiogroup">
                {appIconState.icons.map((item) => {
                  const selected = appIconState.current === item.id;
                  const label = language === 'zh-CN' ? item.labelZh : item.labelEn;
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
                  {language === 'zh-CN'
                    ? '返回主屏幕后自动切换新图标。'
                    : 'Applies when you return to the home screen.'}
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
                      {FONT_LABELS[sz][language]}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {/* 3 density presets aligned to 4px grid (AGENTS.md §3 & §6) */}
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
              {language === 'zh-CN' ? '布局密度' : 'Layout density'}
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
                      {DENSITY_LABELS[d][language]}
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
                {language === 'zh-CN'
                  ? `高对比增强：${highContrastBoost ? '开' : '关'}`
                  : `High contrast: ${highContrastBoost ? 'On' : 'Off'}`}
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
                {language === 'zh-CN'
                  ? `减弱动效：${reduceMotion ? '开' : '关'}`
                  : `Reduce motion: ${reduceMotion ? 'On' : 'Off'}`}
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
                      ? language === 'zh-CN'
                        ? '未检测到 GMS · 已启用无 FCM 加密后台保活通知'
                        : 'No GMS detected · Using encrypted foreground keepalive'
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
                  {language === 'zh-CN' ? '推送触发级别' : 'Push notification level'}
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
                      ? language === 'zh-CN'
                        ? '发送中…'
                        : 'Sending…'
                      : language === 'zh-CN'
                        ? '测试推送'
                        : 'Test push'}
                  </Text>
                </Pressable>
              </View>
              <View style={styles.pills}>
                {(
                  [
                    ['needs_me', language === 'zh-CN' ? '仅需介入' : 'Needs me'],
                    ['all', language === 'zh-CN' ? '全部' : 'All'],
                    ['off', language === 'zh-CN' ? '关闭' : 'Off'],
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
                  : language === 'zh-CN'
                    ? '默认仅在需要授权、提问输入或运行失败时推送，Mac 窗口在前台时自动抑制。'
                    : 'Default alerts only on approvals, input requests, and failures, paused when Mac is active.'}
              </Text>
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
                {language === 'zh-CN' ? '安卓后台保活（无 GMS 机型）' : 'Android background keepalive'}
              </Text>
              <View style={styles.pills}>
                {(
                  [
                    ['auto', language === 'zh-CN' ? '自动（无 GMS 开启）' : 'Auto (No GMS)'],
                    ['always', language === 'zh-CN' ? '始终开启' : 'Always on'],
                    ['off', language === 'zh-CN' ? '关闭' : 'Off'],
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
                {language === 'zh-CN' ? '连接安全与状态详情' : 'Connection security & diagnostics'}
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
                {language === 'zh-CN'
                  ? `• 本机客户端：${clientBuildLabel}${updateSnapshot.currentUpdateId && !updateSnapshot.isEmbeddedLaunch ? ` · ${otaTagLabel}` : ''}\n• 远端宿主：${activeHost ? `${activeHost.hostName}${remoteHostBuildLabel ? ` · ${remoteHostBuildLabel}` : ''}` : '未配对'}\n• 身份角色：${getAclRoleLabel(effectiveAcl, language)}\n• 当前链路：${isOnline ? (connectionState.route === 'lan' ? '局域网直连 (LAN)' : connectionState.route === 'overlay' ? '虚拟内网直连 (Overlay)' : '端到端加密中继 (Relay)') : connectionState.kind}\n• 主机指纹：${activeHost?.hostPubKey ? `${activeHost.hostPubKey.slice(0, 14)}…` : '未配对'}\n• 本机设备 ID：${activeHost?.deviceId ?? '未分配'}\n• 完整操作审计请在 Mac「设置 → 远程与手机」查看`
                  : `• Local client: ${clientBuildLabel}${updateSnapshot.currentUpdateId && !updateSnapshot.isEmbeddedLaunch ? ` · ${otaTagLabel}` : ''}\n• Remote host: ${activeHost ? `${activeHost.hostName}${remoteHostBuildLabel ? ` · ${remoteHostBuildLabel}` : ''}` : 'Unpaired'}\n• Role: ${getAclRoleLabel(effectiveAcl, language)}\n• Active route: ${isOnline ? (connectionState.route === 'lan' ? 'LAN direct' : connectionState.route === 'overlay' ? 'Virtual LAN direct' : 'E2EE relay') : connectionState.kind}\n• Host key: ${activeHost?.hostPubKey ? `${activeHost.hostPubKey.slice(0, 14)}…` : 'Unpaired'}\n• Device ID: ${activeHost?.deviceId ?? 'Unassigned'}\n• Full remote audit history is stored on your Mac host`}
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
                    setDiagNotice(language === 'zh-CN' ? '已复制脱敏诊断报告' : 'Redacted diagnostics copied');
                    setTimeout(() => setDiagNotice(null), 2_000);
                  }}
                  style={[styles.diagBtn, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '600' }}>
                    {language === 'zh-CN' ? '复制诊断' : 'Copy diagnostics'}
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
                      setDiagNotice(language === 'zh-CN' ? '已复制到剪贴板' : 'Copied to clipboard');
                      setTimeout(() => setDiagNotice(null), 2_000);
                    }
                  }}
                  style={[styles.diagBtn, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '600' }}>
                    {language === 'zh-CN' ? '导出日志' : 'Export JSON'}
                  </Text>
                </Pressable>
              </View>
              {diagNotice ? (
                <Text style={{ color: theme.colors.successFg, fontSize: 11.5, fontWeight: '600' }}>{diagNotice}</Text>
              ) : null}
            </View>
          ) : null}
        </View>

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
                  ? language === 'zh-CN'
                    ? '已开启'
                    : 'On'
                  : language === 'zh-CN'
                    ? '已关闭'
                    : 'Off'}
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
                ['zh-CN', '简体中文（搭把手）'],
                ['en', 'English (TideHand)'],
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
            {language === 'zh-CN' ? '断开并重新配对 Mac' : 'Disconnect & Pair Again'}
          </Text>
        </Pressable>
      </ScrollView>

      {showHostSwitcher ? (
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
      ) : null}

      {showUsageModal ? (
        <UsageOverviewModal
          visible={showUsageModal}
          language={language}
          onLoadSummary={getUsageSummary}
          onLoadBreakdown={getUsageBreakdown}
          onLoadQuotas={getUsageQuotas}
          onClose={() => setShowUsageModal(false)}
        />
      ) : null}

      {showCapabilitiesModal ? (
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
      ) : null}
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
