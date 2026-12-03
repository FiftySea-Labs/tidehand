import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHostRouter } from '../desktop/host-router';
import { createDesktopTelemetryService, type CrashReporterSyncPayload } from './index';

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-telemetry-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('desktop telemetry: unconfigured OSS build emits 0 bytes and hides UI', async () => {
  await withTempDir(async (dir) => {
    let fetchCalls = 0;
    const syncCalls: CrashReporterSyncPayload[] = [];
    const svc = createDesktopTelemetryService({
      root: dir,
      appVersion: '0.1.0',
      gitCommit: '3506091',
      isPackaged: true,
      endpointOverride: '',
      sentryDsnOverride: '',
      env: {},
      regionRestrictedOverride: false,
      fetchImpl: (async () => {
        fetchCalls += 1;
        return new Response('{}', { status: 200 });
      }) as typeof fetch,
      onSyncCrashReporter: (payload) => syncCalls.push(payload),
    });

    await svc.initialize();
    const state = svc.getPublicState();
    assert.equal(state.anyConfigured, false);
    assert.equal(state.configured, false);
    assert.equal(state.sentryConfigured, false);
    assert.equal(state.diagnosticsEnabled, false);
    assert.equal(state.crashReportsEnabled, false);

    assert.equal(svc.recordEvent({ name: 'app_active', ts: Date.now(), props: { trigger: 'launch' } }), false);
    assert.equal(await svc.captureException(new Error('boom')), false);
    assert.equal(fetchCalls, 0);
    assert.equal(syncCalls.at(-1)?.uploadToServer, false);
    await svc.close();
  });
});

test('desktop telemetry: official build enforces tiered defaults, DO_NOT_TRACK, and scrubbed crash capture', async () => {
  await withTempDir(async (dir) => {
    const requests: Array<{ url: string; body: string }> = [];
    const syncCalls: CrashReporterSyncPayload[] = [];

    const svc = createDesktopTelemetryService({
      root: dir,
      appVersion: '0.1.0',
      gitCommit: '3506091',
      isPackaged: true,
      endpointOverride: 'https://telemetry.tidehand.app/v1/ingest',
      sentryDsnOverride: 'https://abcdef0123456789abcdef0123456789@o12345.ingest.sentry.io/42',
      environmentOverride: 'production',
      env: {},
      regionRestrictedOverride: false,
      fetchImpl: (async (input: unknown, init?: RequestInit) => {
        requests.push({ url: String(input), body: String(init?.body ?? '') });
        return new Response('{}', { status: 202 });
      }) as typeof fetch,
      onSyncCrashReporter: (payload) => syncCalls.push(payload),
    });

    await svc.initialize();
    const initial = svc.getPublicState();
    assert.equal(initial.anyConfigured, true);
    assert.equal(initial.diagnosticsEnabled, true);
    assert.equal(initial.crashReportsEnabled, false);
    assert.equal(syncCalls.at(-1)?.uploadToServer, false);

    // Crash report blocked while opted out
    assert.equal(await svc.captureException(new Error('should not send')), false);
    assert.equal(requests.length, 0);

    // Opt into crash reports -> enables native minidump upload & envelope capture
    const afterOptIn = await svc.updatePreferences({ crashReportsEnabled: true });
    assert.equal(afterOptIn.crashReportsEnabled, true);
    assert.equal(syncCalls.at(-1)?.uploadToServer, true);
    assert.match(syncCalls.at(-1)?.minidumpUrl ?? '', /\/api\/42\/minidump\/\?sentry_key=/);

    const err = new Error('Crash with secret sk-ant-api03-verysecretvalue999 at /Users/alice/private.txt');
    assert.equal(await svc.captureException(err, { errRef: 'process/UNCAUGHT_EXCEPTION' }), true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.body.includes('sk-ant-api03-verysecretvalue999'), false);
    assert.equal(requests[0]!.body.includes('/Users/alice'), false);

    // Turn off crash reports -> immediately disables uploadToServer
    await svc.updatePreferences({ crashReportsEnabled: false });
    assert.equal(syncCalls.at(-1)?.uploadToServer, false);
    assert.equal(await svc.captureException(new Error('blocked again')), false);

    // Reset install ID rotates preview
    const beforePreview = svc.getPublicState().installIdPreview;
    const afterReset = await svc.resetInstallId();
    assert.notEqual(afterReset.installIdPreview, 'none');
    assert.equal(afterReset.installIdPreview.endsWith('…'), true);
    assert.ok(beforePreview.endsWith('…'));

    await svc.close();
  });
});

test('desktop telemetry: DO_NOT_TRACK=1 and corrupt preferences file both fail closed', async () => {
  await withTempDir(async (dir) => {
    const dntSvc = createDesktopTelemetryService({
      root: dir,
      appVersion: '0.1.0',
      gitCommit: '3506091',
      isPackaged: true,
      endpointOverride: 'https://telemetry.tidehand.app/v1/ingest',
      sentryDsnOverride: 'https://abcdef0123456789abcdef0123456789@o12345.ingest.sentry.io/42',
      env: { DO_NOT_TRACK: '1' },
      regionRestrictedOverride: false,
    });
    await dntSvc.initialize();
    assert.equal(dntSvc.getPublicState().envDisabled, true);
    assert.equal(dntSvc.getPublicState().diagnosticsEnabled, false);
    assert.equal(dntSvc.getPublicState().crashReportsEnabled, false);
    await dntSvc.close();

    // Write corrupt preferences JSON
    writeFileSync(join(dir, 'telemetry-preferences.json'), '{not-valid-json', 'utf8');
    const corruptSvc = createDesktopTelemetryService({
      root: dir,
      appVersion: '0.1.0',
      gitCommit: '3506091',
      isPackaged: true,
      endpointOverride: 'https://telemetry.tidehand.app/v1/ingest',
      sentryDsnOverride: 'https://abcdef0123456789abcdef0123456789@o12345.ingest.sentry.io/42',
      env: {},
      regionRestrictedOverride: false,
    });
    await corruptSvc.initialize();
    assert.equal(corruptSvc.getPublicState().diagnosticsEnabled, false);
    assert.equal(corruptSvc.getPublicState().crashReportsEnabled, false);
    await corruptSvc.close();
  });
});

test('desktop telemetry: fresh install uses one single installId, opt-out persists immediately when offline, and host-router keeps telemetry.* local', async () => {
  await withTempDir(async (dir) => {
    const dispatchedInstallIds: string[] = [];
    let hangFetch = false;
    const svc = createDesktopTelemetryService({
      root: dir,
      appVersion: '0.1.0',
      gitCommit: '3506091',
      isPackaged: true,
      endpointOverride: 'https://telemetry.tidehand.app/v1/ingest',
      env: {},
      regionRestrictedOverride: false,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        if (hangFetch) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { installId?: string };
        if (body.installId) dispatchedInstallIds.push(body.installId);
        return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
      }) as typeof fetch,
      now: () => 1_760_000_000_000,
    });

    await svc.initialize();
    const persistedAfterInit = JSON.parse(readFileSync(join(dir, 'telemetry-preferences.json'), 'utf8')) as {
      installId?: string;
    };
    assert.ok(persistedAfterInit.installId);
    assert.equal(svc.getPublicState().installIdPreview, `${persistedAfterInit.installId!.slice(0, 8)}…`);
    await svc.flushNow();
    for (const id of dispatchedInstallIds) {
      assert.equal(id, persistedAfterInit.installId, 'Dispatched envelope installId must match persisted installId');
    }

    // Turn OFF while network is completely stalled -> must persist immediately without blocking 10s
    hangFetch = true;
    const t0 = Date.now();
    const afterOff = await svc.updatePreferences({ diagnosticsEnabled: false });
    const elapsedMs = Date.now() - t0;
    assert.equal(afterOff.diagnosticsEnabled, false);
    assert.ok(elapsedMs < 1_000, `Opt-out should persist immediately, took ${elapsedMs}ms`);
    const persistedAfterOff = JSON.parse(readFileSync(join(dir, 'telemetry-preferences.json'), 'utf8')) as {
      diagnosticsEnabled?: boolean;
      installId?: string;
    };
    assert.equal(persistedAfterOff.diagnosticsEnabled, false);
    assert.equal(persistedAfterOff.installId, persistedAfterInit.installId);
    await svc.close();

    // Verify host-router routes telemetry.* to localInvoke even while a remote host is active
    let localCalls = 0;
    const router = createHostRouter({
      localInvoke: async (action) => {
        localCalls += 1;
        return { ok: true, value: { routedLocally: action } };
      },
      remoteClients: {
        getActiveHostId: () => 'remote-host-1',
        getConnection: () => undefined,
        getHostRecord: () => undefined,
        getPublicState: () => ({ activeHostId: 'remote-host-1', hosts: [], discoveredLanHosts: [] }),
        subscribe: () => () => {},
      } as never,
    });
    const routed = await router.invoke('telemetry.getState', {});
    assert.equal(routed.ok, true);
    assert.equal(localCalls, 1);
  });
});

test('desktop telemetry: Phase 3 Layer C activity throttle, daily feature dedup, upgrade detection, and renderer allowlist', async () => {
  await withTempDir(async (dir) => {
    let clock = 1_764_756_000_000;
    const postedEvents: Array<{ name: string; props: Record<string, unknown> }> = [];
    const fetchMock = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        events?: Array<{ name: string; props: Record<string, unknown> }>;
      };
      if (Array.isArray(body.events)) postedEvents.push(...body.events);
      return new Response(JSON.stringify({ accepted: body.events?.length ?? 0 }), { status: 202 });
    }) as typeof fetch;

    const svc1 = createDesktopTelemetryService({
      root: dir,
      appVersion: '0.1.0',
      gitCommit: '115734e',
      isPackaged: true,
      endpointOverride: 'https://telemetry.tidehand.app/v1/ingest',
      env: {},
      regionRestrictedOverride: false,
      getLanguage: () => 'zh-CN',
      getAppearance: () => ({ mode: 'dark', preset: 'slate' }),
      fetchImpl: fetchMock,
      now: () => clock,
    });
    await svc1.initialize();

    // Rapid interaction within 30m is throttled
    assert.deepEqual(await svc1.handlers['telemetry.recordRendererEvent']!({ kind: 'interaction' }), {
      recorded: false,
    });
    // Allowlisted renderer feature & onboarding work; unknown values are rejected
    assert.deepEqual(await svc1.handlers['telemetry.recordRendererEvent']!({ kind: 'feature', feature: 'library' }), {
      recorded: true,
    });
    assert.deepEqual(await svc1.handlers['telemetry.recordRendererEvent']!({ kind: 'feature', feature: 'prompt' }), {
      recorded: false,
    });
    svc1.recordFeatureUsed('bot');
    assert.equal(svc1.recordOnboardingStep('model_configured'), true);
    assert.equal(svc1.recordOnboardingStep('model_configured'), false);

    // Acknowledge notice
    const acked = await svc1.updatePreferences({ noticeAcknowledged: true });
    assert.equal(acked.noticeAcknowledged, true);

    await svc1.close();

    // Verify first run emitted launch, opened, model_configured, feature_used_daily — and NOT app_upgraded
    const names1 = postedEvents.map((e) => e.name);
    assert.equal(names1.includes('app_active'), true);
    assert.equal(names1.includes('onboarding_step'), true);
    assert.equal(names1.includes('feature_used_daily'), true);
    assert.equal(names1.includes('app_upgraded'), false);

    // Restart with upgraded version on same day -> emits app_upgraded, does NOT duplicate opened or feature_used_daily
    postedEvents.length = 0;
    clock += 60_000;
    const svc2 = createDesktopTelemetryService({
      root: dir,
      appVersion: '0.2.0',
      gitCommit: '115734e',
      isPackaged: true,
      endpointOverride: 'https://telemetry.tidehand.app/v1/ingest',
      env: {},
      regionRestrictedOverride: false,
      fetchImpl: fetchMock,
      now: () => clock,
    });
    await svc2.initialize();
    svc2.recordFeatureUsed('flow');
    await svc2.close();

    const names2 = postedEvents.map((e) => e.name);
    assert.equal(names2.includes('app_upgraded'), true);
    assert.equal(names2.includes('onboarding_step'), false);
    assert.equal(names2.includes('feature_used_daily'), false);
  });
});
