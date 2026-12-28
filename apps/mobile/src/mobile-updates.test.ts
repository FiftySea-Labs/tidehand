import { equal, ok } from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { getMobileToastSnapshot, mobileToast } from './components/toast/toastStore';
import {
  type ApkDownloadProgressData,
  type ApkInstallerFileSystemLike,
  classifyNativeVerifyError,
  runVerifiedApkInstallFlow,
} from './features/updates/androidApkInstallerFlow';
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
import {
  formatApkInstallStageLabel,
  resolveApplyErrorFeedback,
  resolveUpdatesInlineMessage,
  showApplyUpdateFeedbackToast,
  showManualUpdateCheckToast,
} from './features/updates/updateToastFeedback';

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
    sourceSkips?: string[];
    fileHookTransform?: (
      source: { type: 'file'; filePath: string } | { type: 'contents'; id: string },
      chunk: Buffer | string | null,
      isEndOfFile: boolean,
      encoding: BufferEncoding,
    ) => Buffer | string | null;
    extraSources: Array<{ filePath: string }>;
  };
  equal(fp.preset, 'strict');
  ok(fp.sourceSkips?.includes('ExpoConfigEASProject'));
  equal(typeof fp.fileHookTransform, 'function');

  // Verify `fileHookTransform` strips non-ABI `slug` and signing-only `ios.appleTeamId`
  // while preserving native deep-link `scheme` and bundle/package identifiers.
  const rawExpoConfig = JSON.stringify({
    name: 'TideHand',
    slug: 'tidehand-mobile',
    scheme: 'tidehand',
    ios: { bundleIdentifier: 'com.fiftysea.tidehand.mobile', appleTeamId: 'TEAM123456', buildNumber: '95' },
    android: { package: 'com.fiftysea.tidehand.mobile', versionCode: 61 },
  });
  const transformed = fp.fileHookTransform?.({ type: 'contents', id: 'expoConfig' }, rawExpoConfig, true, 'utf8');
  const parsed = JSON.parse(String(transformed)) as {
    slug?: string;
    scheme?: string;
    ios?: { appleTeamId?: string; bundleIdentifier?: string };
  };
  equal(parsed.slug, undefined);
  equal(parsed.scheme, 'tidehand');
  equal(parsed.ios?.appleTeamId, undefined);
  equal(parsed.ios?.bundleIdentifier, 'com.fiftysea.tidehand.mobile');

  // Verify `app.config.ts` defaults `expo.slug` to `tidehand` when `EAS_SLUG` is unset or whitespace-only.
  const appConfigPath = require.resolve('../app.config.ts');
  const prevEasSlug = process.env.EAS_SLUG;
  try {
    delete process.env.EAS_SLUG;
    delete require.cache[appConfigPath];
    const defaultCfg = (require('../app.config.ts') as { default: { expo: { slug: string; scheme: string } } }).default;
    equal(defaultCfg.expo.slug, 'tidehand');
    equal(defaultCfg.expo.scheme, 'tidehand');

    process.env.EAS_SLUG = '   ';
    delete require.cache[appConfigPath];
    const whitespaceCfg = (require('../app.config.ts') as { default: { expo: { slug: string } } }).default;
    equal(whitespaceCfg.expo.slug, 'tidehand');

    process.env.EAS_SLUG = 'custom-fork-slug';
    delete require.cache[appConfigPath];
    const overrideCfg = (require('../app.config.ts') as { default: { expo: { slug: string } } }).default;
    equal(overrideCfg.expo.slug, 'custom-fork-slug');
  } finally {
    if (prevEasSlug === undefined) delete process.env.EAS_SLUG;
    else process.env.EAS_SLUG = prevEasSlug;
    delete require.cache[appConfigPath];
  }

  // Non-expoConfig sources must pass through unmodified.
  const passthrough = fp.fileHookTransform?.({ type: 'file', filePath: 'eas.json' }, '{"keep":true}', true, 'utf8');
  equal(passthrough, '{"keep":true}');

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

test('AC-ANDROID-UPD-3: Android direct-APK uses verified in-app installer with safe fallbacks and Google Play AAB ignores external APKs', async () => {
  resetForcedUpdateStoreForTest();
  const validSha = 'c'.repeat(64);
  const apkUrl =
    'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.4/tidehand-mobile-0.1.4-android-production-apk.apk';
  const disabledUpdates: ExpoUpdatesAdapter = {
    isEnabled: false,
    isEmbeddedLaunch: true,
    isEmergencyLaunch: false,
    updateId: null,
    runtimeVersion: null,
    channel: 'production',
    async checkForUpdateAsync() {
      return { isAvailable: false };
    },
    async fetchUpdateAsync() {
      return { isNew: false };
    },
    async reloadAsync() {},
  };

  // 1) Google Play AAB build (inAppApkInstallerSupported = false) must ignore apkUrl/releaseUrl.
  const playSvc = createMobileUpdateService({
    appVersion: '0.1.2',
    platform: 'android',
    storage: createMemoryKv(),
    updates: disabledUpdates,
    officialPolicyBaseUrl: 'https://ota.tidehand.app',
    inAppApkInstallerSupported: false,
    openUrl: async () => {},
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          schemaVersion: 1,
          surfaces: {
            android: {
              latestVersion: '0.1.4',
              minimumVersion: null,
              apkUrl,
              apkSha256: validSha,
              releaseUrl: 'https://github.com/FiftySea-Labs/tidehand/releases/tag/mobile-v0.1.4',
            },
          },
        }),
        { status: 200 },
      ),
  });
  const playSnap = await playSvc.checkForUpdates({ manual: true });
  equal(playSnap.pendingUpdate, null);
  equal(playSnap.lastCheckOutcome, 'up_to_date');

  // 2) Direct APK build (inAppApkInstallerSupported = true) detects 0.1.4 and installs in-app.
  const openedUrls: string[] = [];
  const observedProgress: Array<number | null> = [];
  let installOutcome: { ok: true } | { ok: false; code: string } = { ok: true };

  const directSvc = createMobileUpdateService({
    appVersion: '0.1.2',
    platform: 'android',
    storage: createMemoryKv(),
    updates: disabledUpdates,
    officialPolicyBaseUrl: 'https://ota-staging.tidehand.app',
    inAppApkInstallerSupported: true,
    installApk: async ({ version, apkUrl: url, sha256, onProgress }) => {
      equal(version, '0.1.4');
      equal(url, apkUrl);
      equal(sha256, validSha);
      onProgress(40);
      onProgress(100);
      return installOutcome;
    },
    openUrl: async (url) => {
      openedUrls.push(url);
    },
    onChange: (snap) => {
      if (snap.installingApk) observedProgress.push(snap.apkDownloadProgress);
    },
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          schemaVersion: 1,
          surfaces: {
            android: {
              latestVersion: '0.1.4',
              minimumVersion: null,
              apkUrl,
              apkSha256: validSha,
            },
          },
        }),
        { status: 200 },
      ),
  });

  const snap = await directSvc.checkForUpdates({ manual: true });
  equal(snap.lastCheckOutcome, 'update_available');
  equal(snap.pendingUpdate?.kind, 'store_available');
  if (snap.pendingUpdate?.kind === 'store_available') {
    equal(snap.pendingUpdate.version, '0.1.4');
    equal(snap.pendingUpdate.canInstallInApp, true);
  }

  // Successful in-app install reports progress and does not open browser.
  const okResult = await directSvc.applyPendingUpdate();
  equal(okResult.applied, true);
  if (okResult.applied) equal(okResult.method, 'in_app_apk');
  ok(observedProgress.includes(40));
  ok(observedProgress.includes(100));
  equal(openedUrls.length, 0);

  // Permission denial keeps user in-flow without opening browser.
  installOutcome = { ok: false, code: 'INSTALL_PERMISSION_DENIED' };
  const permResult = await directSvc.applyPendingUpdate();
  equal(permResult.applied, false);
  if (!permResult.applied) equal(permResult.code, 'INSTALL_PERMISSION_DENIED');
  equal(openedUrls.length, 0);

  // Checksum mismatch MUST NOT fall back to unverified browser download.
  installOutcome = { ok: false, code: 'APK_CHECKSUM_MISMATCH' };
  const mismatchResult = await directSvc.applyPendingUpdate();
  equal(mismatchResult.applied, false);
  if (!mismatchResult.applied) equal(mismatchResult.code, 'APK_CHECKSUM_MISMATCH');
  equal(openedUrls.length, 0);

  // Transient download error falls back cleanly to browser download.
  installOutcome = { ok: false, code: 'APK_DOWNLOAD_FAILED' };
  const fallbackResult = await directSvc.applyPendingUpdate();
  equal(fallbackResult.applied, true);
  if (fallbackResult.applied) {
    equal(fallbackResult.method, 'external_url');
    equal(fallbackResult.fallbackCode, 'APK_DOWNLOAD_FAILED');
  }
  equal(openedUrls.length, 1);
  equal(openedUrls[0], apkUrl);

  // Dismissing update hides it until an explicit manual check resurfaces it.
  await directSvc.dismissPendingUpdate();
  equal(directSvc.getSnapshot().pendingUpdate, null);
  const rechecked = await directSvc.checkForUpdates({ manual: true });
  equal(rechecked.pendingUpdate?.kind, 'store_available');
});

test('AC-ANDROID-UPD-4: Manual check distinguishes failed vs up-to-date and emits unified mobile Toast feedback', async () => {
  resetForcedUpdateStoreForTest();
  mobileToast.reset();
  const disabledUpdates: ExpoUpdatesAdapter = {
    isEnabled: false,
    isEmbeddedLaunch: true,
    isEmergencyLaunch: false,
    updateId: null,
    runtimeVersion: null,
    channel: 'production',
    async checkForUpdateAsync() {
      return { isAvailable: false };
    },
    async fetchUpdateAsync() {
      return { isNew: false };
    },
    async reloadAsync() {},
  };

  let failPolicy = true;
  const svc = createMobileUpdateService({
    appVersion: '0.1.4',
    platform: 'android',
    storage: createMemoryKv(),
    updates: disabledUpdates,
    officialPolicyBaseUrl: 'https://ota.tidehand.app',
    inAppApkInstallerSupported: true,
    openUrl: async () => {},
    fetchImpl: async () => {
      if (failPolicy) return new Response('upstream error', { status: 503 });
      return new Response(
        JSON.stringify({
          schemaVersion: 1,
          surfaces: {
            android: {
              latestVersion: '0.1.4',
              minimumVersion: null,
              apkUrl: 'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.4/app.apk',
            },
          },
        }),
        { status: 200 },
      );
    },
  });

  const failedSnap = await svc.checkForUpdates({ manual: true });
  equal(failedSnap.lastCheckOutcome, 'failed');
  showManualUpdateCheckToast('zh-CN', failedSnap);
  equal(getMobileToastSnapshot().items.at(-1)?.tone, 'error');

  failPolicy = false;
  const upToDateSnap = await svc.checkForUpdates({ manual: true });
  equal(upToDateSnap.lastCheckOutcome, 'up_to_date');
  showManualUpdateCheckToast('zh-CN', upToDateSnap);
  equal(getMobileToastSnapshot().items.at(-1)?.tone, 'success');

  showApplyUpdateFeedbackToast('zh-CN', { applied: false, code: 'INSTALL_PERMISSION_DENIED' });
  equal(getMobileToastSnapshot().items.at(-1)?.tone, 'warning');
  showApplyUpdateFeedbackToast('zh-CN', { applied: false, code: 'APK_CHECKSUM_MISMATCH' });
  equal(getMobileToastSnapshot().items.at(-1)?.tone, 'error');
  showApplyUpdateFeedbackToast('zh-CN', {
    applied: true,
    method: 'external_url',
    fallbackCode: 'APK_DOWNLOAD_FAILED',
  });
  equal(getMobileToastSnapshot().items.at(-1)?.tone, 'info');
  mobileToast.reset();
});

test('AC-ANDROID-UPD-6: Production OTA 204 never masks /policy.json 503 failure, allowlist blocks APK_INSTALL_FAILED browser fallback, forced update preserves verified in-app install after dismiss, and openUrl rejection is contained', async () => {
  resetForcedUpdateStoreForTest();
  mobileToast.reset();
  const validSha = 'd'.repeat(64);
  const apkUrl =
    'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.4/tidehand-mobile-0.1.4-android-production-apk.apk';

  const enabledNoOtaUpdates: ExpoUpdatesAdapter = {
    isEnabled: true,
    isEmbeddedLaunch: true,
    isEmergencyLaunch: false,
    updateId: null,
    runtimeVersion: 'fp-prod',
    channel: 'production',
    async checkForUpdateAsync() {
      return { isAvailable: false };
    },
    async fetchUpdateAsync() {
      return { isNew: false };
    },
    async reloadAsync() {},
  };

  // P0-1: In production binaries with OTA enabled (204 / no update), a 503 policy.json must report `failed`, never `up_to_date`.
  const failingPolicySvc = createMobileUpdateService({
    appVersion: '0.1.2',
    platform: 'android',
    storage: createMemoryKv(),
    updates: enabledNoOtaUpdates,
    officialPolicyBaseUrl: 'https://ota.tidehand.app',
    inAppApkInstallerSupported: true,
    openUrl: async () => {},
    fetchImpl: async () => new Response('service unavailable', { status: 503 }),
  });

  // Idle snapshot before checking must not emit a misleading "Up to date" toast.
  showManualUpdateCheckToast('zh-CN', failingPolicySvc.getSnapshot());
  equal(getMobileToastSnapshot().items.length, 0);

  const prodFailSnap = await failingPolicySvc.checkForUpdates({ manual: true });
  equal(prodFailSnap.lastCheckOutcome, 'failed');
  showManualUpdateCheckToast('zh-CN', prodFailSnap);
  equal(getMobileToastSnapshot().items.at(-1)?.tone, 'error');

  // P0-2 + P0-3 + P1-3: strict allowlist blocks APK_INSTALL_FAILED browser fallback,
  // dismissed update entering forced gate still uses verified in-app installer via applyForcedUpdate(),
  // and openUrl failure returns OPEN_URL_FAILED cleanly without rejecting.
  let policyMinimum: string | null = null;
  let installResult: { ok: true } | { ok: false; code: string } = { ok: false, code: 'APK_INSTALL_FAILED' };
  let openCalls = 0;
  let failOpenUrl = false;
  let inAppCalls = 0;

  const svc = createMobileUpdateService({
    appVersion: '0.1.2',
    platform: 'android',
    storage: createMemoryKv(),
    updates: enabledNoOtaUpdates,
    officialPolicyBaseUrl: 'https://ota.tidehand.app',
    inAppApkInstallerSupported: true,
    installApk: async () => {
      inAppCalls += 1;
      return installResult;
    },
    openUrl: async () => {
      openCalls += 1;
      if (failOpenUrl) throw new Error('no browser available');
    },
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          schemaVersion: 1,
          surfaces: {
            android: {
              latestVersion: '0.1.4',
              minimumVersion: policyMinimum,
              apkUrl,
              apkSha256: validSha,
            },
          },
        }),
        { status: 200 },
      ),
  });

  await svc.checkForUpdates({ manual: true });
  const installFailed = await svc.applyPendingUpdate();
  equal(installFailed.applied, false);
  if (!installFailed.applied) equal(installFailed.code, 'APK_INSTALL_FAILED');
  equal(openCalls, 0);
  showApplyUpdateFeedbackToast('zh-CN', installFailed);
  equal(getMobileToastSnapshot().items.at(-1)?.tone, 'error');

  // Dismiss update, then server activates minimumVersion forced gate.
  await svc.dismissPendingUpdate();
  equal(svc.getSnapshot().pendingUpdate, null);
  policyMinimum = '0.1.4';
  installResult = { ok: true };
  await svc.checkForUpdates({ manual: true });
  const forcedTarget = getForcedUpdateTarget();
  equal(forcedTarget?.minimumVersion, '0.1.4');
  equal(forcedTarget?.canInstallInApp, true);
  equal(svc.getSnapshot().pendingUpdate?.kind, 'store_available');

  const forcedInstall = await svc.applyForcedUpdate();
  equal(forcedInstall.applied, true);
  if (forcedInstall.applied) equal(forcedInstall.method, 'in_app_apk');
  equal(inAppCalls, 2);
  equal(openCalls, 0);

  // When browser fallback fails to open, return OPEN_URL_FAILED cleanly instead of rejecting.
  installResult = { ok: false, code: 'APK_DOWNLOAD_FAILED' };
  failOpenUrl = true;
  const openFailed = await svc.applyForcedUpdate();
  equal(openFailed.applied, false);
  if (!openFailed.applied) equal(openFailed.code, 'OPEN_URL_FAILED');
  equal(openCalls, 1);

  mobileToast.reset();
});

test('AC-ANDROID-UPD-7: Policy check works without AbortSignal.timeout (Hermes), enforces AbortController timeout, and differentiates stage & error UX', async () => {
  resetForcedUpdateStoreForTest();
  mobileToast.reset();
  const validSha = 'e'.repeat(64);
  const apkUrl =
    'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.7/tidehand-mobile-0.1.7-android-production-apk.apk';
  const disabledUpdates: ExpoUpdatesAdapter = {
    isEnabled: false,
    isEmbeddedLaunch: true,
    isEmergencyLaunch: false,
    updateId: null,
    runtimeVersion: null,
    channel: 'production',
    async checkForUpdateAsync() {
      return { isAvailable: false };
    },
    async fetchUpdateAsync() {
      return { isNew: false };
    },
    async reloadAsync() {},
  };

  // Simulate React Native 0.79 / Hermes (`abort-controller@3.0.0`), where `AbortSignal.timeout` is undefined.
  const originalTimeout = Object.getOwnPropertyDescriptor(AbortSignal, 'timeout');
  Object.defineProperty(AbortSignal, 'timeout', {
    value: undefined,
    configurable: true,
    writable: true,
  });

  try {
    const observedStages: string[] = [];
    const observedLabels: string[] = [];
    let observedSignal: AbortSignal | undefined;

    const svc = createMobileUpdateService({
      appVersion: '0.1.6',
      platform: 'android',
      storage: createMemoryKv(),
      updates: disabledUpdates,
      officialPolicyBaseUrl: 'https://ota.tidehand.app',
      inAppApkInstallerSupported: true,
      installApk: async ({ onStage, onProgress }) => {
        onStage?.('requesting_permission');
        onStage?.('downloading');
        onProgress(null);
        onProgress(55);
        onStage?.('verifying');
        return { ok: true };
      },
      openUrl: async () => {},
      onChange: (snap) => {
        if (snap.installingApk) {
          observedStages.push(`${snap.apkInstallStage}:${snap.apkDownloadProgress}`);
          const label = formatApkInstallStageLabel('zh-CN', snap);
          if (label) observedLabels.push(label);
        }
      },
      fetchImpl: async (_url, init) => {
        observedSignal = init?.signal ?? undefined;
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            surfaces: {
              android: {
                latestVersion: '0.1.7',
                minimumVersion: null,
                apkUrl,
                apkSha256: validSha,
              },
            },
          }),
          { status: 200 },
        );
      },
    });

    const snap = await svc.checkForUpdates({ manual: true });
    equal(snap.lastCheckOutcome, 'update_available');
    equal(snap.pendingUpdate?.kind, 'store_available');
    ok(observedSignal && typeof observedSignal.aborted === 'boolean');

    const applied = await svc.applyPendingUpdate();
    equal(applied.applied, true);
    ok(observedStages.includes('requesting_permission:null'));
    ok(observedStages.includes('downloading:null'));
    ok(observedStages.includes('downloading:55'));
    ok(observedStages.includes('verifying:100'));
    ok(observedLabels.includes('正在请求安装权限…'));
    ok(observedLabels.includes('正在下载更新…'));
    ok(observedLabels.includes('正在下载更新（55%）…'));
    ok(observedLabels.includes('正在校验安装包…'));

    // Verify AbortController timeout cleanly aborts stalled policy fetches without AbortSignal.timeout.
    let abortedByTimeout = false;
    const timeoutSvc = createMobileUpdateService({
      appVersion: '0.1.6',
      platform: 'android',
      storage: createMemoryKv(),
      updates: disabledUpdates,
      officialPolicyBaseUrl: 'https://ota.tidehand.app',
      inAppApkInstallerSupported: true,
      policyTimeoutMs: 120,
      openUrl: async () => {},
      fetchImpl: async (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            abortedByTimeout = true;
            reject(new Error('aborted'));
          });
        }),
    });
    const timeoutSnap = await timeoutSvc.checkForUpdates({ manual: true });
    equal(abortedByTimeout, true);
    equal(timeoutSnap.lastCheckOutcome, 'failed');
    equal(timeoutSnap.errorMessage, 'Policy request timed out');
    equal(resolveUpdatesInlineMessage('zh-CN', timeoutSnap)?.testID, 'settings.updates.checkFailed');
  } finally {
    if (originalTimeout) {
      Object.defineProperty(AbortSignal, 'timeout', originalTimeout);
    }
  }

  // Distinct install error messages for permission, checksum, installer, openUrl, and OTA reload failures.
  equal(resolveApplyErrorFeedback('zh-CN', 'INSTALL_PERMISSION_DENIED')?.tone, 'warning');
  ok(resolveApplyErrorFeedback('zh-CN', 'APK_CHECKSUM_MISMATCH')?.message.includes('校验失败'));
  ok(resolveApplyErrorFeedback('zh-CN', 'APK_INSTALL_FAILED')?.message.includes('系统安装程序'));
  ok(resolveApplyErrorFeedback('zh-CN', 'OPEN_URL_FAILED')?.message.includes('更新链接'));
  ok(resolveApplyErrorFeedback('zh-CN', 'OTA_RELOAD_FAILED')?.message.includes('手动重启'));

  const inlinePerm = resolveUpdatesInlineMessage('zh-CN', {
    checking: false,
    installingApk: false,
    lastCheckOutcome: 'update_available',
    lastApplyErrorCode: 'INSTALL_PERMISSION_DENIED',
    pendingUpdate: { kind: 'store_available', id: 'store:0.1.7', version: '0.1.7', installUrl: apkUrl },
  });
  equal(inlinePerm?.testID, 'settings.updates.applyError');
  equal(inlinePerm?.tone, 'warning');
  ok(inlinePerm?.text.includes('系统设置'));

  mobileToast.reset();
});

test('AC-ANDROID-UPD-8: runVerifiedApkInstallFlow guards late progress callbacks, enforces stall watchdog, cleans up failed APKs, and service handles dismiss/offline-retry/late-progress safely', async () => {
  resetForcedUpdateStoreForTest();
  mobileToast.reset();
  const validSha = 'f'.repeat(64);
  const apkUrl =
    'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.7/tidehand-mobile-0.1.7-android-production-apk.apk';

  // 1) Happy path + late progress callback after downloadAsync resolves must be ignored and never regress verifying.
  const stages: string[] = [];
  const progresses: Array<number | null> = [];
  const deletedFiles: string[] = [];
  let capturedProgressCb: ((p: ApkDownloadProgressData) => void) | null = null;
  let verifyCalls = 0;

  const happyFs: ApkInstallerFileSystemLike = {
    cacheDirectory: 'file:///cache/',
    async readDirectoryAsync() {
      return ['stale-old.apk'];
    },
    async makeDirectoryAsync() {},
    async deleteAsync(uri) {
      deletedFiles.push(uri);
    },
    createDownloadResumable(_uri, _fileUri, _opts, cb) {
      capturedProgressCb = cb;
      return {
        async downloadAsync() {
          cb({ totalBytesWritten: 50, totalBytesExpectedToWrite: 100 });
          return { status: 200 };
        },
        async cancelAsync() {},
      };
    },
  };

  const happyResult = await runVerifiedApkInstallFlow(
    { version: '0.1.7', apkUrl, sha256: validSha },
    {
      nativeModule: {
        isInstallerSupported: () => true,
        hasInstallPermission: async () => false,
        requestInstallPermission: async () => true,
        verifyAndInstallApk: async () => {
          verifyCalls += 1;
          // Simulate expo-file-system delivering a trailing 100% progress event during verify.
          capturedProgressCb?.({ totalBytesWritten: 100, totalBytesExpectedToWrite: 100 });
        },
      },
      fileSystem: happyFs,
    },
    {
      stallTimeoutMs: 200,
      onStage: (s) => stages.push(s),
      onProgress: (p) => progresses.push(p),
    },
  );
  equal(happyResult.ok, true);
  equal(verifyCalls, 1);
  equal(stages.join(','), 'requesting_permission,downloading,verifying');
  equal(progresses.join(','), ',50');
  ok(deletedFiles.some((f) => f.endsWith('stale-old.apk')));

  // 2) Stall watchdog cancels hung download (0-byte progress must not extend timer) and deletes partial APK.
  let cancelled = false;
  const stallDeletes: string[] = [];
  const stallFs: ApkInstallerFileSystemLike = {
    cacheDirectory: 'file:///cache/',
    async readDirectoryAsync() {
      return [];
    },
    async makeDirectoryAsync() {},
    async deleteAsync(uri) {
      stallDeletes.push(uri);
    },
    createDownloadResumable(_uri, _fileUri, _opts, cb) {
      let rejectDownload: ((err: Error) => void) | null = null;
      return {
        downloadAsync() {
          cb({ totalBytesWritten: 0, totalBytesExpectedToWrite: 100 });
          return new Promise((_resolve, reject) => {
            rejectDownload = reject;
          });
        },
        async cancelAsync() {
          cancelled = true;
          rejectDownload?.(new Error('cancelled'));
        },
      };
    },
  };
  const stallResult = await runVerifiedApkInstallFlow(
    { version: '0.1.7', apkUrl, sha256: validSha },
    {
      nativeModule: {
        isInstallerSupported: () => true,
        hasInstallPermission: async () => true,
        verifyAndInstallApk: async () => {},
      },
      fileSystem: stallFs,
    },
    { stallTimeoutMs: 60 },
  );
  equal(cancelled, true);
  equal(stallResult.ok, false);
  if (!stallResult.ok) equal(stallResult.code, 'APK_DOWNLOAD_FAILED');
  equal(stallDeletes.length, 1);

  // 3) Checksum failure classifies cleanly and deletes cached APK; unexpected createDownloadResumable throw is contained.
  equal(classifyNativeVerifyError(new Error('APK SHA-256 digest mismatch')), 'APK_CHECKSUM_MISMATCH');
  const throwFs: ApkInstallerFileSystemLike = {
    cacheDirectory: 'file:///cache/',
    async readDirectoryAsync() {
      return [];
    },
    async makeDirectoryAsync() {},
    async deleteAsync() {},
    createDownloadResumable() {
      throw new Error('disk full');
    },
  };
  const throwResult = await runVerifiedApkInstallFlow(
    { version: '0.1.7', apkUrl, sha256: validSha },
    {
      nativeModule: {
        isInstallerSupported: () => true,
        hasInstallPermission: async () => true,
        verifyAndInstallApk: async () => {},
      },
      fileSystem: throwFs,
    },
  );
  equal(throwResult.ok, false);
  if (!throwResult.ok) equal(throwResult.code, 'APK_DOWNLOAD_FAILED');

  // 4) Service guards late progress callbacks, catches installApk throw, clears lastApplyErrorCode on dismiss,
  //    and reports manual offline retry failure even when a cached pendingUpdate exists.
  const leakedProgressBox: { cb?: (p: number | null) => void } = {};
  let shouldFailFetch = false;
  let throwInstall = false;
  const disabledUpdates: ExpoUpdatesAdapter = {
    isEnabled: false,
    isEmbeddedLaunch: true,
    isEmergencyLaunch: false,
    updateId: null,
    runtimeVersion: null,
    channel: 'production',
    async checkForUpdateAsync() {
      return { isAvailable: false };
    },
    async fetchUpdateAsync() {
      return { isNew: false };
    },
    async reloadAsync() {},
  };

  const svc = createMobileUpdateService({
    appVersion: '0.1.6',
    platform: 'android',
    storage: createMemoryKv(),
    updates: disabledUpdates,
    officialPolicyBaseUrl: 'https://ota.tidehand.app',
    inAppApkInstallerSupported: true,
    installApk: async ({ onStage, onProgress }) => {
      if (throwInstall) throw new Error('native bridge crash');
      leakedProgressBox.cb = onProgress;
      onStage?.('verifying');
      // Late progress during verifying must not regress stage to downloading.
      onProgress(100);
      return { ok: false, code: 'INSTALL_PERMISSION_DENIED' };
    },
    openUrl: async () => {},
    fetchImpl: async () => {
      if (shouldFailFetch) throw new Error('network offline');
      return new Response(
        JSON.stringify({
          schemaVersion: 1,
          surfaces: {
            android: {
              latestVersion: '0.1.7',
              minimumVersion: null,
              apkUrl,
              apkSha256: validSha,
            },
          },
        }),
        { status: 200 },
      );
    },
  });

  await svc.checkForUpdates({ manual: true });
  const permDenied = await svc.applyPendingUpdate();
  equal(permDenied.applied, false);
  equal(svc.getSnapshot().lastApplyErrorCode, 'INSTALL_PERMISSION_DENIED');

  // Late progress after finally must not pollute settled snapshot.
  leakedProgressBox.cb?.(88);
  equal(svc.getSnapshot().installingApk, false);
  equal(svc.getSnapshot().apkInstallStage, 'idle');
  equal(svc.getSnapshot().apkDownloadProgress, null);

  // Offline manual retry while cached pendingUpdate exists must surface 'failed', not misleading 'update_available'.
  shouldFailFetch = true;
  const offlineRetrySnap = await svc.checkForUpdates({ manual: true });
  equal(offlineRetrySnap.lastCheckOutcome, 'failed');
  showManualUpdateCheckToast('zh-CN', offlineRetrySnap);
  equal(getMobileToastSnapshot().items.at(-1)?.tone, 'error');

  // Unexpected throw inside installApk is contained as APK_INSTALL_FAILED.
  throwInstall = true;
  const crashed = await svc.applyPendingUpdate();
  equal(crashed.applied, false);
  if (!crashed.applied) equal(crashed.code, 'APK_INSTALL_FAILED');
  equal(svc.getSnapshot().lastApplyErrorCode, 'APK_INSTALL_FAILED');

  // Dismissing update clears stale lastApplyErrorCode.
  await svc.dismissPendingUpdate();
  equal(svc.getSnapshot().pendingUpdate, null);
  equal(svc.getSnapshot().lastApplyErrorCode, null);

  mobileToast.reset();
});

test('AC-ANDROID-UPD-9: primary R2 mirror APK_DOWNLOAD_FAILED retries once against GitHub fallbackApkUrl with same sha256, while checksum mismatch never retries', async () => {
  resetForcedUpdateStoreForTest();
  const validSha = 'c'.repeat(64);
  const mirrorUrl = 'https://ota.tidehand.app/android/tidehand-mobile-0.1.25-android-production-apk.apk';
  const fallbackUrl =
    'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.25/tidehand-mobile-0.1.25-android-production-apk.apk';

  const attempts: Array<{ apkUrl: string; sha256: string }> = [];
  const openedExternal: string[] = [];
  let mode: 'failover_ok' | 'checksum_fail' | 'env_fallback' | 'both_download_fail' = 'failover_ok';
  const disabledUpdates: ExpoUpdatesAdapter = {
    isEnabled: false,
    isEmbeddedLaunch: true,
    isEmergencyLaunch: false,
    updateId: null,
    runtimeVersion: 'fp-prod',
    channel: 'production',
    async checkForUpdateAsync() {
      return { isAvailable: false };
    },
    async fetchUpdateAsync() {
      return { isNew: false };
    },
    async reloadAsync() {},
  };

  const svc = createMobileUpdateService({
    appVersion: '0.1.24',
    platform: 'android',
    storage: createMemoryKv(),
    updates: disabledUpdates,
    officialPolicyBaseUrl: 'https://ota.tidehand.app',
    inAppApkInstallerSupported: true,
    openUrl: async (url) => {
      openedExternal.push(url);
    },
    installApk: async ({ apkUrl, sha256 }) => {
      attempts.push({ apkUrl, sha256 });
      if (mode === 'checksum_fail') {
        return { ok: false, code: 'APK_CHECKSUM_MISMATCH' };
      }
      if (mode === 'env_fallback') {
        return { ok: false, code: 'INSTALLER_UNSUPPORTED' };
      }
      if (mode === 'both_download_fail') {
        return { ok: false, code: 'APK_DOWNLOAD_FAILED' };
      }
      if (apkUrl === mirrorUrl) {
        return { ok: false, code: 'APK_DOWNLOAD_FAILED' };
      }
      return { ok: true };
    },
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: '2026-12-28T00:00:00Z',
          surfaces: {
            android: {
              latestVersion: '0.1.25',
              minimumVersion: null,
              apkUrl: mirrorUrl,
              fallbackApkUrl: fallbackUrl,
              apkSha256: validSha,
            },
          },
        }),
        { status: 200 },
      ),
  });

  await svc.checkForUpdates({ manual: true });
  const okRes = await svc.applyPendingUpdate();
  equal(okRes.applied, true);
  equal(attempts.length, 2);
  equal(attempts[0]?.apkUrl, mirrorUrl);
  equal(attempts[1]?.apkUrl, fallbackUrl);
  equal(attempts[1]?.sha256, validSha);

  // Checksum mismatch must fail closed immediately without falling over.
  attempts.length = 0;
  mode = 'checksum_fail';
  const badRes = await svc.applyPendingUpdate();
  equal(badRes.applied, false);
  if (!badRes.applied) equal(badRes.code, 'APK_CHECKSUM_MISMATCH');
  equal(attempts.length, 1);

  // Local environment degradation (INSTALLER_UNSUPPORTED) must open primary fast R2 URL in browser, not GitHub.
  attempts.length = 0;
  openedExternal.length = 0;
  mode = 'env_fallback';
  const envRes = await svc.applyPendingUpdate();
  equal(envRes.applied, true);
  equal(attempts.length, 1);
  equal(openedExternal[0], mirrorUrl);

  // When both mirror and fallback downloads fail, external browser opens fallbackApkUrl.
  attempts.length = 0;
  openedExternal.length = 0;
  mode = 'both_download_fail';
  const bothFailRes = await svc.applyPendingUpdate();
  equal(bothFailRes.applied, true);
  equal(attempts.length, 2);
  equal(openedExternal[0], fallbackUrl);
});
