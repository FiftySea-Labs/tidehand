import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeTelemetryEvent } from '@tidehand/telemetry';
import { buildMobileRemoteConnectEvent, buildMobileStartupEvent } from './features/telemetry/healthSignals';
import { createMobileTelemetryController } from './features/telemetry/mobileTelemetry';

function createMemoryStorage(initialPrefs: string | null = null) {
  let prefs = initialPrefs;
  let queue: string | null = null;
  let clearCount = 0;
  return {
    get prefs() {
      return prefs;
    },
    get queue() {
      return queue;
    },
    get clearCount() {
      return clearCount;
    },
    storage: {
      readPreferences: async () => prefs,
      writePreferences: async (raw: string) => {
        prefs = raw;
      },
      readQueue: async () => queue,
      writeQueue: async (raw: string) => {
        queue = raw;
      },
      clearQueue: async () => {
        queue = null;
        clearCount += 1;
      },
    },
  };
}

test('mobile telemetry: OSS self-build stays silent and emits 0 bytes', async () => {
  const mem = createMemoryStorage();
  let networkCalls = 0;
  const ctrl = createMobileTelemetryController({
    platform: 'ios',
    appVersion: '0.1.2',
    gitCommit: '3506091',
    buildNumber: '29',
    endpointRaw: '',
    sentryDsnRaw: '',
    regionRestrictedOverride: false,
    storage: mem.storage,
    fetchImpl: (async () => {
      networkCalls += 1;
      return new Response('{}', { status: 200 });
    }) as typeof fetch,
  });

  const state = await ctrl.hydrate();
  assert.equal(state.anyConfigured, false);
  assert.equal(state.diagnosticsEnabled, false);
  assert.equal(state.crashReportsEnabled, false);
  assert.equal(await ctrl.captureException(new Error('crash')), false);
  assert.equal(ctrl.recordEvent({ name: 'app_active', ts: Date.now(), props: { trigger: 'launch' } }), false);
  assert.equal(networkCalls, 0);
});

test('mobile telemetry: official build enforces tiered defaults, opt-in crash scrubbing, and fail-closed corruption', async () => {
  const mem = createMemoryStorage();
  const requests: Array<{ url: string; body: string }> = [];
  const ctrl = createMobileTelemetryController({
    platform: 'ios',
    appVersion: '0.1.2',
    gitCommit: '3506091',
    buildNumber: '29',
    otaUpdateId: 'ota-9a8b7c',
    endpointRaw: 'https://telemetry.tidehand.app/v1/ingest',
    sentryDsnRaw: 'https://abcdef0123456789abcdef0123456789@o12345.ingest.sentry.io/99',
    regionRestrictedOverride: false,
    storage: mem.storage,
    fetchImpl: (async (url: unknown, init?: RequestInit) => {
      requests.push({ url: String(url), body: String(init?.body ?? '') });
      return new Response('{}', { status: 202 });
    }) as typeof fetch,
  });

  const initial = await ctrl.hydrate();
  assert.equal(initial.anyConfigured, true);
  assert.equal(initial.diagnosticsEnabled, true);
  assert.equal(initial.crashReportsEnabled, false);

  // Blocked while crash opt-in is OFF
  assert.equal(await ctrl.captureException(new Error('not allowed')), false);
  assert.equal(requests.length, 0);

  // Opt in -> captures scrubbed Sentry Envelope tagged with ota_update_id
  const optedIn = await ctrl.setCrashReportsEnabled(true);
  assert.equal(optedIn.crashReportsEnabled, true);
  const err = new Error('Fatal error token=super_secret_1234567890 for bob@example.com');
  assert.equal(await ctrl.captureException(err, { errRef: 'mobile/ERROR_BOUNDARY' }), true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.body.includes('super_secret_1234567890'), false);
  assert.equal(requests[0]!.body.includes('bob@example.com'), false);
  assert.equal(requests[0]!.body.includes('ota-9a8b7c'), true);

  // Turning diagnostics OFF emits final event & clears queue
  await ctrl.setDiagnosticsEnabled(false);
  assert.equal(ctrl.getSnapshot().diagnosticsEnabled, false);
  assert.ok(mem.clearCount >= 1);

  // Corrupt storage fails closed
  const corruptMem = createMemoryStorage('{corrupt');
  const corruptCtrl = createMobileTelemetryController({
    platform: 'android',
    appVersion: '0.1.2',
    gitCommit: '3506091',
    endpointRaw: 'https://telemetry.tidehand.app/v1/ingest',
    sentryDsnRaw: 'https://abcdef0123456789abcdef0123456789@o12345.ingest.sentry.io/99',
    regionRestrictedOverride: false,
    storage: corruptMem.storage,
  });
  const corruptState = await corruptCtrl.hydrate();
  assert.equal(corruptState.diagnosticsEnabled, false);
  assert.equal(corruptState.crashReportsEnabled, false);

  // Storage read failure (e.g. iOS locked Keychain) fails CLOSED without overwriting storage
  let writeCount = 0;
  let networkCount = 0;
  const lockedCtrl = createMobileTelemetryController({
    platform: 'ios',
    appVersion: '0.1.2',
    gitCommit: '3506091',
    endpointRaw: 'https://telemetry.tidehand.app/v1/ingest',
    sentryDsnRaw: 'https://abcdef0123456789abcdef0123456789@o12345.ingest.sentry.io/99',
    regionRestrictedOverride: false,
    storage: {
      readPreferences: async () => {
        throw new Error('Keychain locked');
      },
      writePreferences: async () => {
        writeCount += 1;
      },
      readQueue: async () => null,
      writeQueue: async () => {},
      clearQueue: async () => {},
    },
    fetchImpl: (async () => {
      networkCount += 1;
      return new Response('{}', { status: 202 });
    }) as typeof fetch,
  });
  const lockedState = await lockedCtrl.hydrate();
  assert.equal(lockedState.diagnosticsEnabled, false);
  assert.equal(lockedState.crashReportsEnabled, false);
  assert.equal(
    lockedCtrl.recordEvent({ name: 'app_active', ts: 1_760_000_000_000, props: { trigger: 'launch' } }),
    false,
  );
  assert.equal(writeCount, 0);
  assert.equal(networkCount, 0);
});

test('mobile telemetry: Layer B startup and remote-connect health signals pass allowlist with zero PII', () => {
  const startup = buildMobileStartupEvent(640, 1_760_000_000_000);
  assert.ok(sanitizeTelemetryEvent(startup));

  const connected = buildMobileRemoteConnectEvent(
    {
      route: 'lan',
      outcome: 'connected',
      isReconnect: false,
      totalMs: 185,
      networkKind: 'wifi',
    },
    1_760_000_000_000,
  );
  assert.ok(sanitizeTelemetryEvent(connected));
  assert.equal(connected.name, 'health_remote_connect');

  const failed = buildMobileRemoteConnectEvent(
    {
      route: 'none',
      outcome: 'failed',
      isReconnect: true,
      totalMs: 15_000,
      networkKind: 'cellular',
      error: new Error('connect timeout talking to macbook.local (192.168.1.42)'),
    },
    1_760_000_000_000,
  );
  assert.ok(sanitizeTelemetryEvent(failed));
  const wire = JSON.stringify(failed);
  assert.equal(wire.includes('macbook.local'), false);
  assert.equal(wire.includes('192.168.1.42'), false);
  assert.equal(failed.name === 'health_remote_connect' ? failed.props.failStage : undefined, 'timeout');
});
