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
import { classifyMobileConnectError } from './features/telemetry/healthSignals';
import { createMobileUpdateService } from './features/updates/mobileUpdateService';
import { RemoteProtocolError } from '@tidehand/remote-protocol';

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

  // Reconnecting diagnostics must retain reason/attempt/nextRetryAt, sanitize object runtimeVersion, and keep failure events.
  const reconnectingRaw = buildRedactedMobileDiagnostics({
    appVersion: '0.1.2',
    buildNumber: '53',
    gitCommit: '71d2fb9',
    runtimeVersion: '[object Object]',
    otaUpdateId: null,
    platform: 'ios',
    language: 'zh-CN',
    relayEnv: 'production',
    connectionState: {
      kind: 'reconnecting',
      attempt: 4,
      nextRetryAt: 1_700_000_030_000,
      reason: 'RELAY_CONNECT_ERROR',
    },
    activeHost: null,
    hostCount: 1,
    effectiveAcl: null,
    pushStatus: null,
    events: [{ at: 1_700_000_010_000, hostId: 'host-1', route: 'none', event: 'connect_failed:RELAY_CONNECT_ERROR' }],
  });
  const reconnectingParsed = JSON.parse(reconnectingRaw) as {
    app: { runtimeVersion: string };
    connection: { state: string; attempt: number; nextRetryAt: string; reason: string };
    recentEvents: Array<{ event: string }>;
  };
  assert.equal(reconnectingParsed.app.runtimeVersion, 'unknown');
  assert.equal(reconnectingParsed.connection.state, 'reconnecting');
  assert.equal(reconnectingParsed.connection.attempt, 4);
  assert.equal(reconnectingParsed.connection.reason, 'RELAY_CONNECT_ERROR');
  assert.equal(reconnectingParsed.connection.nextRetryAt, new Date(1_700_000_030_000).toISOString());
  assert.equal(reconnectingParsed.recentEvents[0]?.event, 'connect_failed:RELAY_CONNECT_ERROR');

  const offlineRaw = buildRedactedMobileDiagnostics({
    appVersion: '0.1.2',
    platform: 'ios',
    language: 'en',
    relayEnv: 'production',
    connectionState: { kind: 'host_offline', reason: 'sleeping' },
    activeHost: null,
    hostCount: 1,
    effectiveAcl: null,
    pushStatus: null,
    events: [],
  });
  const offlineParsed = JSON.parse(offlineRaw) as { connection: { state: string; offlineReason: string } };
  assert.equal(offlineParsed.connection.state, 'host_offline');
  assert.equal(offlineParsed.connection.offlineReason, 'sleeping');

  // Non-finite nextRetryAt must not throw and unsafe reason characters must be sanitized & bounded.
  const malformedReconnectRaw = buildRedactedMobileDiagnostics({
    appVersion: '0.1.2',
    platform: 'ios',
    language: 'en',
    relayEnv: 'production',
    connectionState: {
      kind: 'reconnecting',
      attempt: 2,
      nextRetryAt: Number.NaN,
      reason: 'bad reason\nwith/chars?token=secret',
    },
    activeHost: null,
    hostCount: 1,
    effectiveAcl: null,
    pushStatus: null,
    events: [],
  });
  const malformedParsed = JSON.parse(malformedReconnectRaw) as {
    connection: { state: string; nextRetryAt?: string; reason?: string };
  };
  assert.equal(malformedParsed.connection.state, 'reconnecting');
  assert.equal(malformedParsed.connection.nextRetryAt, undefined);
  assert.equal(malformedParsed.connection.reason, 'bad_reason_with_chars_token_secret');
});

test('AC-2/M1: diagnostics export retains up to 25 recent events and classifyMobileConnectError reads details.reason', () => {
  const manyEvents = Array.from({ length: 30 }, (_, idx) => ({
    at: 1_700_000_000_000 + idx * 1000,
    hostId: 'host-1',
    route: 'none',
    event: `connect_failed:RELAY_CONNECT_ERROR:tls_failed:${idx}`,
  }));
  const raw = buildRedactedMobileDiagnostics({
    appVersion: '0.1.2',
    platform: 'ios',
    language: 'en',
    relayEnv: 'production',
    connectionState: {
      kind: 'reconnecting',
      attempt: 3,
      nextRetryAt: 1_700_000_040_000,
      reason: 'RELAY_CONNECT_ERROR',
    },
    activeHost: null,
    hostCount: 1,
    effectiveAcl: null,
    pushStatus: null,
    events: manyEvents,
  });
  const parsed = JSON.parse(raw) as { recentEvents: Array<{ event: string }> };
  assert.equal(parsed.recentEvents.length, 25);

  assert.deepEqual(
    classifyMobileConnectError(new RemoteProtocolError('RELAY_CONNECT_ERROR', { reason: 'dns_failed' })),
    { failStage: 'dns', failCode: 'remote/DNS_FAILED' },
  );
  assert.deepEqual(
    classifyMobileConnectError(new RemoteProtocolError('RELAY_CONNECT_ERROR', { reason: 'tls_failed' })),
    { failStage: 'ws', failCode: 'remote/WS_FAILED' },
  );
  assert.deepEqual(classifyMobileConnectError(new RemoteProtocolError('RATE_LIMITED', { reason: 'http_429' })), {
    failStage: 'ws',
    failCode: 'remote/RATE_LIMITED',
  });
  assert.deepEqual(
    classifyMobileConnectError(new RemoteProtocolError('RELAY_CONNECT_ERROR', { reason: 'auth_rejected', code: 401 })),
    { failStage: 'auth', failCode: 'remote/AUTH_REJECTED' },
  );
});
