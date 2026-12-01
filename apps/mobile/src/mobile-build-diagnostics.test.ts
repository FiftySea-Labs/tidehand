import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatMobileClientBuild,
  formatRemoteHostBuild,
  resolveMobileBuildInfo,
  UNKNOWN_MOBILE_COMMIT,
} from './features/diagnostics/buildInfo';
import { buildRedactedMobileDiagnostics } from './features/diagnostics/connectionDiagnostics';
import { formatHostHealthSummary } from './features/hosts/hostHealth';
import { createMobileUpdateService } from './features/updates/mobileUpdateService';

test('resolveMobileBuildInfo handles iOS/Android embedded builds, OTA manifest commit precedence, and safe fallback', () => {
  const iosEmbedded = resolveMobileBuildInfo({
    appVersion: '0.1.0',
    platform: 'ios',
    iosBuildNumber: '11',
    envCommit: '5A08AAB1234567890',
    isEmbeddedLaunch: true,
  });
  assert.deepEqual(iosEmbedded, {
    appVersion: '0.1.0',
    buildNumber: '11',
    gitCommit: '5a08aab',
    source: 'embedded',
  });
  assert.equal(formatMobileClientBuild(iosEmbedded), 'v0.1.0 (11) · 5a08aab');

  const iosOta = resolveMobileBuildInfo({
    appVersion: '0.1.0',
    platform: 'ios',
    iosBuildNumber: '11',
    envCommit: '5a08aab',
    manifestCommit: '1697e1aabcdef',
    isEmbeddedLaunch: false,
  });
  assert.deepEqual(iosOta, {
    appVersion: '0.1.0',
    buildNumber: '11',
    gitCommit: '1697e1a',
    source: 'ota',
  });

  const androidFallback = resolveMobileBuildInfo({
    appVersion: '0.1.0',
    platform: 'android',
    androidVersionCode: 3,
    envCommit: '',
    isEmbeddedLaunch: true,
  });
  assert.deepEqual(androidFallback, {
    appVersion: '0.1.0',
    buildNumber: '3',
    gitCommit: UNKNOWN_MOBILE_COMMIT,
    source: 'embedded',
  });
  assert.equal(formatMobileClientBuild(androidFallback), 'v0.1.0 (3) · unknown');

  assert.equal(formatRemoteHostBuild({ hostVersion: '0.1.0', hostCommit: '1697e1a99' }), 'v0.1.0 (1697e1a)');
  assert.equal(formatRemoteHostBuild({ hostVersion: '0.1.0' }), 'v0.1.0');
  assert.equal(formatRemoteHostBuild(null), null);
});

test('mobile update snapshot and redacted diagnostics distinguish client build/commit from remote host version/commit', () => {
  const mem = new Map<string, string>();
  const service = createMobileUpdateService({
    appVersion: '0.1.0',
    buildNumber: '11',
    gitCommit: '5a08aab',
    platform: 'ios',
    storage: {
      getItem: async (k) => mem.get(k) ?? null,
      setItem: async (k, v) => {
        mem.set(k, v);
      },
    },
    updates: {
      isEnabled: true,
      isEmbeddedLaunch: false,
      isEmergencyLaunch: false,
      updateId: 'ota-uuid-12345678',
      runtimeVersion: 'fp-123',
      channel: 'production',
      manifestCommit: '9f8e7d654321',
      checkForUpdateAsync: async () => ({ isAvailable: false }),
      fetchUpdateAsync: async () => ({ isNew: false }),
      reloadAsync: async () => {},
    },
    openUrl: async () => {},
  });

  const snap = service.getSnapshot();
  assert.equal(snap.appVersion, '0.1.0');
  assert.equal(snap.buildNumber, '11');
  assert.equal(snap.gitCommit, '9f8e7d6');

  const raw = buildRedactedMobileDiagnostics({
    appVersion: snap.appVersion,
    buildNumber: snap.buildNumber,
    gitCommit: snap.gitCommit,
    runtimeVersion: 'fp-123',
    otaUpdateId: snap.currentUpdateId,
    platform: 'ios',
    language: 'zh-CN',
    relayEnv: 'production',
    connectionState: { kind: 'online', route: 'relay', connectedAt: 1_700_000_000_000 },
    activeHost: {
      hostId: 'host-1',
      hostName: 'Studio Mac',
      hostVersion: '0.1.0',
      hostCommit: '1697e1a000',
      hostPubKey: 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',
      deviceId: 'dev-1',
      relayUrl: 'https://relay.tidehand.app/v1/ws?token=SECRET_TOKEN',
      lanHint: '192.168.1.99:49218',
    },
    hostCount: 1,
    effectiveAcl: null,
    pushStatus: { registered: true },
    events: [],
  });

  const parsed = JSON.parse(raw) as {
    app: { version: string; buildNumber: string | null; gitCommit: string };
    connection: { activeHost: { hostVersion: string; hostCommit: string } };
  };
  assert.equal(parsed.app.version, '0.1.0');
  assert.equal(parsed.app.buildNumber, '11');
  assert.equal(parsed.app.gitCommit, '9f8e7d6');
  assert.equal(parsed.connection.activeHost.hostVersion, '0.1.0');
  assert.equal(parsed.connection.activeHost.hostCommit, '1697e1a');
  assert.equal(raw.includes('SECRET_TOKEN'), false);
  assert.equal(raw.includes('192.168.1.99'), false);

  const healthLine = formatHostHealthSummary(
    { hostVersion: '0.1.0', hostCommit: '1697e1a', activeRunCount: 1, onlineDeviceCount: 2 },
    'zh-CN',
  );
  assert.equal(healthLine, 'v0.1.0 (1697e1a) · 1 个运行中 · 2 台在线设备');
});
