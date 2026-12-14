import { equal, ok } from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import {
  clearForcedUpdate,
  enterForcedUpdate,
  getForcedUpdateRevision,
  getForcedUpdateTarget,
  resetForcedUpdateStoreForTest,
} from './features/updates/forcedUpdateStore';
import { createMobileUpdateService, type ExpoUpdatesAdapter } from './features/updates/mobileUpdateService';
import {
  createOtaReloadGuard,
  MAX_OTA_RELOAD_ATTEMPTS,
  type KeyValueStoreLike,
} from './features/updates/otaReloadGuard';

const require = createRequire(import.meta.url);

function createMemoryKv(): KeyValueStoreLike {
  const map = new Map<string, string>();
  return {
    async getItem(k) {
      return map.get(k) ?? null;
    },
    async setItem(k, v) {
      map.set(k, v);
    },
  };
}

test('AC-UPD-4: fingerprint.config.cjs tracks native modules/tidehand-glass sources strictly', () => {
  const fp = require('../fingerprint.config.cjs') as {
    preset: string;
    extraSources: Array<{ filePath: string }>;
  };
  equal(fp.preset, 'strict');
  ok(fp.extraSources.some((s) => s.filePath === 'modules/tidehand-glass/ios'));
  ok(fp.extraSources.some((s) => s.filePath === 'modules/tidehand-glass/expo-module.config.json'));
  ok(fp.extraSources.some((s) => s.filePath === 'modules/tidehand-push-seal/ios'));
  ok(fp.extraSources.some((s) => s.filePath === 'modules/tidehand-push-seal/android'));
  ok(fp.extraSources.some((s) => s.filePath === 'modules/tidehand-share-snapshot/ios'));
  ok(fp.extraSources.some((s) => s.filePath === 'modules/tidehand-share-snapshot/android'));
  ok(fp.extraSources.some((s) => s.filePath === 'modules/tidehand-share-snapshot/expo-module.config.json'));
  ok(fp.extraSources.some((s) => s.filePath === 'plugins/notification-service'));
});

test('AC-UPD-5: otaReloadGuard blocks after 2 failed reload attempts and resets on healthy boot', async () => {
  const kv = createMemoryKv();
  const guard = createOtaReloadGuard(kv);
  const id = '11111111-1111-4111-8111-111111111111';

  equal(await guard.isBlocked(id), false);
  for (let i = 0; i < MAX_OTA_RELOAD_ATTEMPTS; i++) {
    await guard.recordAttempt(id);
  }
  equal(await guard.isBlocked(id), true);

  await guard.markConfirmedGood(id);
  equal(await guard.isBlocked(id), false);
});

test('AC-UPD-6: forcedUpdateStore is memory-only and rejects stale async clear via monotonic revision CAS', () => {
  resetForcedUpdateStoreForTest();
  const target = {
    minimumVersion: '0.2.0',
    latestVersion: '0.3.0',
    installUrl: 'https://apps.apple.com/app/id123',
  };
  const staleRev = getForcedUpdateRevision();
  enterForcedUpdate(target);
  equal(getForcedUpdateTarget()?.minimumVersion, '0.2.0');

  // Stale revision cannot clear newer forced update state.
  clearForcedUpdate(staleRev);
  equal(getForcedUpdateTarget()?.minimumVersion, '0.2.0');

  // Matching current revision clears cleanly.
  clearForcedUpdate(getForcedUpdateRevision());
  equal(getForcedUpdateTarget(), null);
});

test('AC-UPD-3/5/6: MobileUpdateService handles background OTA, emergency recovery without reload, disabled zero-network, and fail-open policy', async () => {
  resetForcedUpdateStoreForTest();
  const kv = createMemoryKv();
  let reloads = 0;
  let otaChecks = 0;
  let policyFetches = 0;
  let emergency = false;
  let nextOtaId = '22222222-2222-4222-8222-222222222222';
  let policyPayload: unknown = {
    schemaVersion: 1,
    updatedAt: '2026-11-28T12:00:00Z',
    surfaces: {
      ios: {
        latestVersion: '0.3.0',
        minimumVersion: '0.2.0',
        storeUrl: 'https://apps.apple.com/app/id123',
      },
    },
  };

  const updates: ExpoUpdatesAdapter = {
    isEnabled: true,
    isEmbeddedLaunch: true,
    get isEmergencyLaunch() {
      return emergency;
    },
    updateId: null,
    runtimeVersion: 'fp-1',
    channel: 'production',
    async checkForUpdateAsync() {
      otaChecks++;
      return { isAvailable: true, manifest: { id: nextOtaId } };
    },
    async fetchUpdateAsync() {
      return { isNew: true, manifest: { id: nextOtaId } };
    },
    async reloadAsync() {
      reloads++;
    },
  };

  const svc = createMobileUpdateService({
    appVersion: '0.1.0',
    platform: 'ios',
    storage: kv,
    updates,
    officialPolicyBaseUrl: 'https://updates.tidehand.app',
    openUrl: async () => {},
    fetchImpl: async () => {
      policyFetches++;
      return new Response(JSON.stringify(policyPayload), { status: 200 });
    },
  });

  const snap = await svc.checkForUpdates({ manual: true });
  equal(snap.pendingUpdate?.kind, 'ota_ready');
  equal(getForcedUpdateTarget()?.minimumVersion, '0.2.0');

  // Applying OTA records attempt BEFORE reloadAsync.
  const applied = await svc.applyPendingUpdate();
  equal(applied.applied, true);
  equal(reloads, 1);
  equal(await svc.guard.getAttempts(nextOtaId), 1);

  // Second attempt reaches limit; third attempt is blocked by anti-loop guard!
  await svc.applyPendingUpdate();
  const third = await svc.applyPendingUpdate();
  equal(third.applied, false);
  equal(third.blockedByGuard, true);
  equal(reloads, 2);

  // Emergency launch recovery fetches a new healthy update in background and NEVER reloads.
  emergency = true;
  nextOtaId = '33333333-3333-4333-8333-333333333333';
  policyPayload = {
    schemaVersion: 1,
    updatedAt: '2026-11-28T12:05:00Z',
    surfaces: { ios: { latestVersion: '0.1.0', minimumVersion: null } },
  };
  await svc.checkForUpdates({ manual: true });
  equal(reloads, 2);
  equal(getForcedUpdateTarget(), null);

  // M3: Mobile update source is always pinned to official; legacy persisted/requested modes normalize cleanly.
  const updated = await svc.updatePreferences({
    sourceMode: 'disabled',
    customPolicyBaseUrl: 'https://mirror.example.com/mobile',
    autoOtaEnabled: false,
  });
  equal(updated.preferences.sourceMode, 'official');
  equal(updated.preferences.customPolicyBaseUrl, undefined);
  equal(updated.preferences.autoOtaEnabled, false);

  // Disabling autoOtaEnabled skips OTA checks while keeping official policy checks active.
  const checksBefore = otaChecks;
  const fetchesBefore = policyFetches;
  await svc.checkForUpdates({ manual: true });
  equal(otaChecks, checksBefore);
  equal(policyFetches, fetchesBefore + 1);
});

test('AC-CF-GOV-4: MobileUpdateService throttles automatic policy.json checks to 1 hour while keeping 15m OTA manifest cadence', async () => {
  resetForcedUpdateStoreForTest();
  let fakeNow = 1_760_000_000_000;
  let otaChecks = 0;
  let policyFetches = 0;

  const updates: ExpoUpdatesAdapter = {
    isEnabled: true,
    isEmbeddedLaunch: true,
    isEmergencyLaunch: false,
    updateId: null,
    runtimeVersion: 'fp-1',
    channel: 'production',
    async checkForUpdateAsync() {
      otaChecks++;
      return { isAvailable: false };
    },
    async fetchUpdateAsync() {
      return { isNew: false };
    },
    async reloadAsync() {},
  };

  const svc = createMobileUpdateService({
    appVersion: '0.1.0',
    platform: 'ios',
    storage: createMemoryKv(),
    updates,
    officialPolicyBaseUrl: 'https://ota.tidehand.app',
    openUrl: async () => {},
    now: () => fakeNow,
    fetchImpl: async () => {
      policyFetches++;
      return new Response(JSON.stringify({ schemaVersion: 1, surfaces: {} }), { status: 200 });
    },
  });

  // Initial automatic check fetches both policy.json and OTA manifest.
  await svc.checkForUpdates({ manual: false });
  equal(otaChecks, 1);
  equal(policyFetches, 1);

  // 20 minutes later: OTA manifest check runs again, but policy.json is still throttled (< 1 hour).
  fakeNow += 20 * 60 * 1_000;
  await svc.checkForUpdates({ manual: false });
  equal(otaChecks, 2);
  equal(policyFetches, 1);

  // 45 minutes later (65m total): both OTA manifest and policy.json run again.
  fakeNow += 45 * 60 * 1_000;
  await svc.checkForUpdates({ manual: false });
  equal(otaChecks, 3);
  equal(policyFetches, 2);

  // Manual check immediately bypasses both throttles.
  fakeNow += 10_000;
  await svc.checkForUpdates({ manual: true });
  equal(otaChecks, 4);
  equal(policyFetches, 3);
});
