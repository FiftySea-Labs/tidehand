import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { RemoteSettingsOverviewSnapshot } from '@tidehand/remote-protocol';
import { resolveMobileSettingsTarget } from './features/bots/controlAndInsightsStore';
import { resolveTabletAndroidBackAction, resolveTabletRouteContext } from './features/navigation/tabletShell';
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
  resolveDefaultSettingsSection,
  resolveSettingsSplitMasterWidth,
} from './features/settings/settingsSummaries';

const here = dirname(fileURLToPath(import.meta.url));
const mobileRoot = resolve(here, '..');

function makeSnapshot(overrides: Partial<RemoteSettingsOverviewSnapshot> = {}): RemoteSettingsOverviewSnapshot {
  return {
    generatedAt: Date.now(),
    attention: [],
    models: {
      activeConnectionsCount: 2,
      usableModelsCount: 14,
      routesCount: 3,
      missingCredentialConnectionIds: [],
    },
    runtimes: { readyCount: 3, missingRequiredCount: 0, updatesAvailableCount: 0 },
    channels: { totalEnabled: 1, connectedCount: 1, errorCount: 0, enabledWebhooksCount: 0 },
    remote: {
      enabled: true,
      mode: 'both',
      connectedDevicesCount: 1,
      lanDevicesCount: 1,
      relayDevicesCount: 0,
      pendingPairingsCount: 0,
      lanListening: true,
      relayConnected: true,
    },
    capabilities: {
      connectedMcpCount: 3,
      errorMcpCount: 0,
      enabledSkillsCount: 6,
      approvalRulesCount: 2,
      browserEnabled: false,
      computerUseEnabled: false,
    },
    updates: {
      currentVersion: '0.1.0',
      status: 'up_to_date',
    },
    workspace: {
      activeBotsCount: 4,
      groupChatsCount: 1,
      activeFlowsCount: 2,
      activeSchedulesCount: 1,
    },
    usage7d: {
      totalTokens: 1_280_000,
      todayTokens: 120_000,
      apiCostUsd: 4.12,
      currency: 'USD',
    },
    ...overrides,
  };
}

test('Mobile Settings Hierarchy: summary formatters produce crisp single-line bilingual values', () => {
  assert.equal(resolveDefaultSettingsSection(true), 'host');
  assert.equal(resolveDefaultSettingsSection(false), 'appearance');

  assert.equal(formatAppearanceSummary('en', 'auto', 'stone'), 'Auto · Stone');
  assert.equal(formatAppearanceSummary('zh-CN', 'dark', 'slate'), '深色 · 灰岩');

  assert.equal(formatAppLockSummary('en', 'off'), 'Off');
  assert.equal(formatAppLockSummary('zh-CN', '1m'), '1 分钟');

  assert.equal(
    formatNotificationsSummary({
      language: 'en',
      pushRegistered: true,
      ownerAccess: true,
      isOnline: true,
      pushLevel: 'needs_me',
      quietHoursEnabled: true,
    }),
    'Needs me · Quiet hours',
  );
  assert.equal(
    formatNotificationsSummary({
      language: 'zh-CN',
      pushRegistered: false,
      ownerAccess: false,
      isOnline: false,
      pushLevel: 'needs_me',
      quietHoursEnabled: false,
    }),
    '已关闭',
  );

  assert.equal(formatDeviceCapabilitiesSummary('en', true, false), 'Location on · Screenshot off');
  assert.equal(formatDeviceCapabilitiesSummary('zh-CN', true, true), '位置开 · 截图开');

  assert.equal(
    formatPrivacySummary({
      language: 'en',
      diagnosticsConfigured: true,
      diagnosticsEnabled: true,
      sentryConfigured: true,
      crashReportsEnabled: false,
    }),
    'Partial',
  );
  assert.equal(
    formatPrivacySummary({
      language: 'zh-CN',
      diagnosticsConfigured: true,
      diagnosticsEnabled: true,
      sentryConfigured: true,
      crashReportsEnabled: true,
    }),
    '已开启',
  );

  const snap = makeSnapshot();
  assert.equal(formatUsageRowSummary(snap), '1.28M · $4.12');
  assert.equal(formatCapabilitiesRowSummary('en', snap), '3 MCP · 6 skills');
  assert.equal(formatCapabilitiesRowSummary('zh-CN', snap), '3 MCP · 6 技能');

  assert.deepEqual(formatUpdatesRowSummary({ language: 'en', appVersion: '0.1.2', hasPendingUpdate: false }), {
    text: 'v0.1.2',
    hasUpdate: false,
  });
  assert.deepEqual(formatUpdatesRowSummary({ language: 'zh-CN', appVersion: '0.1.2', hasPendingUpdate: true }), {
    text: '有可用更新',
    hasUpdate: true,
  });
});

test('Mobile Settings Hierarchy: host row summary prioritizes attention gaps over WeChat and role', () => {
  const withError = formatHostRowSummary({
    language: 'en',
    roleLabel: 'Host owner',
    weixinChannels: [],
    overview: makeSnapshot({
      attention: [
        {
          id: 'att-1',
          code: 'model_missing_credential',
          severity: 'error',
          params: { providerName: 'DeepSeek' },
        },
      ],
    }),
  });
  assert.equal(withError.tone, 'danger');
  assert.equal(withError.text, '1 needs attention');

  const withWeixinAlert = formatHostRowSummary({
    language: 'zh-CN',
    roleLabel: '主机管理员',
    weixinChannels: [
      {
        id: 'wx-1',
        name: 'WeChat',
        platform: 'weixin',
        enabled: true,
        status: 'error',
        errorCode: 'WEIXIN_SESSION_EXPIRED',
        ownerBound: true,
        updatedAt: Date.now(),
      },
    ],
    overview: makeSnapshot(),
  });
  assert.equal(withWeixinAlert.tone, 'danger');
  assert.equal(withWeixinAlert.text, '主机管理员 · 微信异常');

  const healthy = formatHostRowSummary({
    language: 'en',
    roleLabel: 'Host owner',
    weixinChannels: [],
    overview: makeSnapshot(),
  });
  assert.equal(healthy.tone, 'muted');
  assert.equal(healthy.text, 'Host owner');
});

test('Mobile Settings Hierarchy: tabletShell classifies /settings/* sub-routes and preserves Android Back pop', () => {
  const rootCtx = resolveTabletRouteContext('/(tabs)/settings');
  assert.equal(rootCtx.domain, 'settings');
  assert.equal(rootCtx.isDetail, false);
  assert.equal(rootCtx.supportsSplitMaster, false);
  assert.equal(rootCtx.hideRail, false);

  const subCtx = resolveTabletRouteContext('/settings/appearance');
  assert.equal(subCtx.domain, 'settings');
  assert.equal(subCtx.isDetail, true);
  assert.equal(subCtx.activeEntityId, 'appearance');
  assert.equal(subCtx.supportsSplitMaster, false);
  assert.equal(subCtx.hideRail, false);

  assert.equal(
    resolveTabletAndroidBackAction({
      showRail: true,
      hasModalScope: false,
      overlayDrawerOpen: false,
      routeContext: subCtx,
      showDockedMaster: false,
    }),
    'passthrough',
  );
  assert.equal(
    resolveTabletAndroidBackAction({
      showRail: true,
      hasModalScope: false,
      overlayDrawerOpen: false,
      routeContext: rootCtx,
      showDockedMaster: false,
    }),
    'navigateBots',
  );
});

test('Mobile Settings Hierarchy: structural guardrails enforce 10 routes, native Switch, and confirmed disconnect', () => {
  const routes = [
    'host.tsx',
    'usage.tsx',
    'capabilities.tsx',
    'appearance.tsx',
    'notifications.tsx',
    'app-lock.tsx',
    'device-capabilities.tsx',
    'privacy.tsx',
    'updates.tsx',
    'diagnostics.tsx',
  ];
  for (const file of routes) {
    assert.equal(existsSync(join(mobileRoot, 'app', 'settings', file)), true, `Missing app/settings/${file}`);
  }

  const settingsTabSrc = readFileSync(join(mobileRoot, 'app', '(tabs)', 'settings.tsx'), 'utf8');
  assert.ok(settingsTabSrc.includes('settings.splitView'));
  assert.ok(settingsTabSrc.split('\n').length < 450, 'settings.tsx must remain a lean orchestrator');

  const homeListSrc = readFileSync(
    join(mobileRoot, 'src', 'features', 'settings', 'components', 'SettingsHomeList.tsx'),
    'utf8',
  );
  assert.ok(homeListSrc.includes('Alert.alert'), 'Disconnect & reset must confirm via Alert.alert');
  assert.ok(homeListSrc.includes('disconnectConfirmTitle'));

  const appearanceSrc = readFileSync(
    join(mobileRoot, 'src', 'features', 'settings', 'sections', 'AppearanceSectionContent.tsx'),
    'utf8',
  );
  assert.ok(appearanceSrc.includes('SettingsSwitchRow'), 'Accessibility toggles must use unified Switch');

  const updatesSrc = readFileSync(
    join(mobileRoot, 'src', 'features', 'settings', 'sections', 'UpdatesSectionContent.tsx'),
    'utf8',
  );
  assert.ok(updatesSrc.includes('SettingsSwitchRow'), 'Auto-OTA toggle must use unified Switch');

  assert.deepEqual(resolveMobileSettingsTarget('settings/skills'), {
    kind: 'mobile_settings',
    route: '/settings/capabilities',
    initialTab: 'skills',
  });
});

test('Mobile Settings Hierarchy (CR Regressions): host switch reload, root SafeModal, Rail isDetail dep, and store reset', () => {
  // B1: Usage & Capabilities bind hostKey + isOnline and Capabilities guards concurrent reload via reqSeqRef.
  const settingsTabSrc = readFileSync(join(mobileRoot, 'app', '(tabs)', 'settings.tsx'), 'utf8');
  assert.ok(settingsTabSrc.includes('hostKey={activeHostKey}'));
  assert.ok(settingsTabSrc.includes('isOnline={isOnline}'));
  assert.ok(settingsTabSrc.includes('usageRefreshSignal'));
  assert.ok(settingsTabSrc.includes('capsRefreshSignal'));

  const capsSrc = readFileSync(join(mobileRoot, 'src', 'components', 'CapabilitiesOverviewModal.tsx'), 'utf8');
  assert.ok(capsSrc.includes('reqSeqRef'));
  assert.ok(capsSrc.includes('props.hostKey'));
  assert.ok(capsSrc.includes('props.isOnline'));

  const usageSrc = readFileSync(join(mobileRoot, 'src', 'components', 'UsageOverviewModal.tsx'), 'utf8');
  assert.ok(usageSrc.includes('lastRefreshSignalRef'));
  assert.ok(usageSrc.includes('props.hostKey'));
  assert.ok(usageSrc.includes('createMobileQuotaController'));
  assert.ok(usageSrc.includes('usage.quotas.refresh'));
  assert.ok(usageSrc.includes('AppState.addEventListener'));

  // B2: RecentReportsModal is permanently mounted at route roots, never nested inside PrivacySectionContent.
  const privacySectionSrc = readFileSync(
    join(mobileRoot, 'src', 'features', 'settings', 'sections', 'PrivacySectionContent.tsx'),
    'utf8',
  );
  assert.equal(privacySectionSrc.includes('<SafeModal'), false, 'PrivacySectionContent must not embed SafeModal');
  assert.ok(settingsTabSrc.includes('<RecentReportsModal'));
  const privacyRouteSrc = readFileSync(join(mobileRoot, 'app', 'settings', 'privacy.tsx'), 'utf8');
  assert.ok(privacyRouteSrc.includes('<RecentReportsModal'));
  assert.ok(privacyRouteSrc.includes('telemetryState.anyConfigured'));

  // B3: AdaptiveTabletShell.navigateDomain includes routeContext.isDetail in its useCallback deps.
  const tabletShellSrc = readFileSync(join(mobileRoot, 'src', 'components', 'AdaptiveTabletShell.tsx'), 'utf8');
  assert.ok(tabletShellSrc.includes('routeContext.isDetail,'));

  // S1: settingsDataStore resets pushLevel and clears hostOverview on resetForHost.
  const storeSrc = readFileSync(join(mobileRoot, 'src', 'features', 'settings', 'settingsDataStore.ts'), 'utf8');
  assert.ok(storeSrc.includes("pushLevel: 'needs_me'"));
  assert.ok(storeSrc.includes('globalOverviewSeq'));
  assert.ok(storeSrc.includes('lastSyncedSignature'));
  assert.ok(settingsTabSrc.includes('resetForHost(null)'));

  // S3 & S5: iPad expanded deep links, restricted sub-route guards, and dismissAll before /pair.
  const appliedSrc = readFileSync(join(mobileRoot, 'src', 'components', 'AppliedActionList.tsx'), 'utf8');
  assert.ok(appliedSrc.includes("shell.geometry.sizeClass === 'expanded'"));
  const telemetryPillSrc = readFileSync(join(mobileRoot, 'src', 'components', 'MobileTelemetryNoticePill.tsx'), 'utf8');
  assert.ok(telemetryPillSrc.includes('/settings/privacy'));
  assert.ok(telemetryPillSrc.includes('section=privacy'));
  const hostRouteSrc = readFileSync(join(mobileRoot, 'app', 'settings', 'host.tsx'), 'utf8');
  assert.ok(hostRouteSrc.includes('router.dismissAll()'));
  const usageRouteSrc = readFileSync(join(mobileRoot, 'app', 'settings', 'usage.tsx'), 'utf8');
  assert.ok(usageRouteSrc.includes('canViewUsageOnHost'));
  const capsRouteSrc = readFileSync(join(mobileRoot, 'app', 'settings', 'capabilities.tsx'), 'utf8');
  assert.ok(capsRouteSrc.includes('canInspectCapabilitiesOnHost'));

  // S4 & N1 & N3: probeRelayEnv try/finally, i18n back label, and consistent appearance anchor.
  const diagSrc = readFileSync(
    join(mobileRoot, 'src', 'features', 'settings', 'sections', 'DiagnosticsSectionContent.tsx'),
    'utf8',
  );
  assert.ok(diagSrc.includes('finally {\n                  setProbingEnv(false);'));
  const primitivesSrc = readFileSync(
    join(mobileRoot, 'src', 'features', 'settings', 'components', 'SettingsPrimitives.tsx'),
    'utf8',
  );
  assert.ok(primitivesSrc.includes("tMobile(language, 'common.action.back')"));
  assert.ok(primitivesSrc.includes('insets.bottom'));
  const appearanceSectionSrc = readFileSync(
    join(mobileRoot, 'src', 'features', 'settings', 'sections', 'AppearanceSectionContent.tsx'),
    'utf8',
  );
  assert.ok(appearanceSectionSrc.includes('testID="settings.appearance.screen"'));

  // iPad split-view Settings master pane widens on large iPads and preserves primary row label priority.
  assert.equal(resolveSettingsSplitMasterWidth(1298), 352);
  assert.equal(resolveSettingsSplitMasterWidth(1024), 352);
  assert.equal(resolveSettingsSplitMasterWidth(960), 328);
  assert.equal(resolveSettingsSplitMasterWidth(820), 308);
  assert.ok(settingsTabSrc.includes('resolveSettingsSplitMasterWidth(adaptive.width)'));
  assert.ok(primitivesSrc.includes('flexGrow: 1'));
  assert.ok(primitivesSrc.includes('flexShrink: 4'));
  assert.ok(primitivesSrc.includes("maxWidth: '52%'"));
});
