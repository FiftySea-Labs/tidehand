import { equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { parseRemoteHostUpdateState } from '@tidehand/remote-protocol';
import {
  type ApkInstallerFileSystemLike,
  type NativeApkDownloadEvent,
  runVerifiedApkInstallFlow,
} from './features/updates/androidApkInstallerFlow';
import { createMobileUpdateService, type ExpoUpdatesAdapter } from './features/updates/mobileUpdateService';
import type { KeyValueStoreLike } from './features/updates/otaReloadGuard';
import {
  formatApkInstallStageLabel,
  formatMobileUpdateBytes,
  resolveApplyErrorFeedback,
  resolveUpdatesInlineMessage,
} from './features/updates/updateToastFeedback';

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

function createDisabledUpdatesAdapter(): ExpoUpdatesAdapter {
  return {
    isEnabled: false,
    isEmbeddedLaunch: true,
    isEmergencyLaunch: false,
    updateId: null,
    runtimeVersion: null,
    channel: 'production',
    checkForUpdateAsync: async () => ({ isAvailable: false }),
    fetchUpdateAsync: async () => ({ isNew: false }),
    reloadAsync: async () => {},
  };
}

function createStubFs(existingFile?: { exists: boolean; size?: number }): ApkInstallerFileSystemLike & {
  deleted: string[];
  downloadCreated: number;
} {
  const deleted: string[] = [];
  let downloadCreated = 0;
  return {
    cacheDirectory: 'file:///cache/',
    deleted,
    get downloadCreated() {
      return downloadCreated;
    },
    async readDirectoryAsync() {
      return [];
    },
    async makeDirectoryAsync() {},
    async deleteAsync(uri) {
      deleted.push(uri);
    },
    async getInfoAsync() {
      return existingFile ?? { exists: false };
    },
    createDownloadResumable() {
      downloadCreated += 1;
      return {
        async downloadAsync() {
          return { status: 200 };
        },
        async cancelAsync() {},
      };
    },
  };
}

const VALID_SHA = 'a'.repeat(64);
const PRIMARY_APK = 'https://ota.tidehand.app/android/tidehand-mobile-0.1.35-android-production-apk.apk';
const FALLBACK_APK =
  'https://github.com/FiftySea-Labs/tidehand/releases/download/mobile-v0.1.35/tidehand-mobile-0.1.35-android-production-apk.apk';

test('runVerifiedApkInstallFlow uses native resumable downloader, streams progress, preserves paused bytes, and installs on completion', async () => {
  const fs = createStubFs();
  const listeners = new Set<(ev: NativeApkDownloadEvent) => void>();
  const stages: string[] = [];
  const verifiedCalls: string[] = [];
  let mode: 'pause' | 'complete' = 'pause';

  const nativeModule = {
    isInstallerSupported: () => true,
    hasInstallPermission: async () => true,
    addListener: (_name: 'onApkDownloadEvent', fn: (ev: NativeApkDownloadEvent) => void) => {
      listeners.add(fn);
      return { remove: () => listeners.delete(fn) };
    },
    startOrResumeApkDownload: async () => {
      for (const fn of listeners) {
        fn({
          stage: 'downloading',
          version: '0.1.35',
          downloadedBytes: 50_000_000,
          totalBytes: 120_000_000,
          bytesPerSecond: 2_500_000,
          percent: 42,
          resumedFromBytes: 0,
          activeSource: 'primary',
        });
      }
      if (mode === 'pause') {
        return {
          ok: false,
          stage: 'paused',
          code: 'APK_DOWNLOAD_INTERRUPTED',
          downloadedBytes: 50_000_000,
          totalBytes: 120_000_000,
          pauseReason: 'network' as const,
        };
      }
      return {
        ok: true,
        stage: 'ready_to_install',
        fileUri: 'file:///cache/tidehand-updates/tidehand-0.1.35-aaaaaaaaaaaa.apk',
        downloadedBytes: 120_000_000,
        totalBytes: 120_000_000,
      };
    },
    verifyAndInstallApk: async (uri: string) => {
      verifiedCalls.push(uri);
    },
  };

  const first = await runVerifiedApkInstallFlow(
    {
      version: '0.1.35',
      apkUrl: PRIMARY_APK,
      fallbackApkUrl: FALLBACK_APK,
      sha256: VALID_SHA,
      expectedSize: 120_000_000,
    },
    { nativeModule, fileSystem: fs },
    { onStage: (s) => stages.push(s) },
  );
  equal(first.ok, false);
  if (!first.ok) {
    equal(first.paused, true);
    equal(first.downloadedBytes, 50_000_000);
    equal(first.pauseReason, 'network');
  }
  equal(fs.deleted.length, 0);
  equal(fs.downloadCreated, 0);

  mode = 'complete';
  const second = await runVerifiedApkInstallFlow(
    {
      version: '0.1.35',
      apkUrl: PRIMARY_APK,
      fallbackApkUrl: FALLBACK_APK,
      sha256: VALID_SHA,
      expectedSize: 120_000_000,
    },
    { nativeModule, fileSystem: fs },
    { onStage: (s) => stages.push(s) },
  );
  equal(second.ok, true);
  equal(verifiedCalls.length, 1);
  ok(stages.includes('downloading'));
  ok(stages.includes('verifying'));
});

test('legacy native shell fallback reuses intact cached APK without re-downloading', async () => {
  const fs = createStubFs({ exists: true, size: 124_000_000 });
  let verifiedCount = 0;
  const legacyNative = {
    isInstallerSupported: () => true,
    hasInstallPermission: async () => true,
    verifyAndInstallApk: async () => {
      verifiedCount += 1;
    },
  };

  const res = await runVerifiedApkInstallFlow(
    { version: '0.1.35', apkUrl: PRIMARY_APK, sha256: VALID_SHA },
    { nativeModule: legacyNative, fileSystem: fs },
  );
  equal(res.ok, true);
  equal(verifiedCount, 1);
  equal(fs.downloadCreated, 0);
});

test('createMobileUpdateService hydrates cached breakpoint, avoids browser redirect on pause, and auto-resumes only network pauses', async () => {
  const openedUrls: string[] = [];
  let installCalls = 0;
  let cancelCleared = 0;
  const slowAttempt: {
    resolve?: (res: {
      ok: false;
      code: string;
      paused: true;
      pauseReason: 'cellular';
      downloadedBytes: number;
      totalBytes: number;
    }) => void;
  } = {};

  const service = createMobileUpdateService({
    appVersion: '0.1.34',
    platform: 'android',
    storage: createMemoryKv(),
    updates: createDisabledUpdatesAdapter(),
    officialPolicyBaseUrl: 'https://ota.tidehand.app',
    inAppApkInstallerSupported: true,
    inspectCachedApk: async () => ({
      state: 'partial',
      downloadedBytes: 48 * 1024 * 1024,
      totalBytes: 120 * 1024 * 1024,
      pausedByUser: false,
      pausedReason: 'network',
      activeSource: 'primary',
      updatedAt: Date.now(),
      fileUri: null,
    }),
    pauseApkDownload: async () => ({
      paused: true,
      downloadedBytes: 60 * 1024 * 1024,
      totalBytes: 120 * 1024 * 1024,
    }),
    cancelApkDownload: async (deletePartial) => {
      if (deletePartial) cancelCleared += 1;
      return true;
    },
    installApk: async () => {
      installCalls += 1;
      if (installCalls === 1) {
        return {
          ok: false,
          code: 'APK_DOWNLOAD_INTERRUPTED',
          paused: true,
          downloadedBytes: 72 * 1024 * 1024,
          totalBytes: 120 * 1024 * 1024,
          pauseReason: 'network',
        };
      }
      if (installCalls === 4) {
        return await new Promise((resolve) => {
          slowAttempt.resolve = resolve;
        });
      }
      return { ok: true };
    },
    openUrl: async (url) => {
      openedUrls.push(url);
    },
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: '2027-01-02T00:00:00.000Z',
          surfaces: {
            android: {
              latestVersion: '0.1.35',
              apkUrl: PRIMARY_APK,
              fallbackApkUrl: FALLBACK_APK,
              apkSha256: VALID_SHA,
              apkSize: 120 * 1024 * 1024,
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  });

  await service.checkForUpdates({ manual: true });
  // Wait a microtask for async inspectCachedApk hydration.
  await new Promise((r) => setTimeout(r, 10));
  const hydrated = service.getSnapshot();
  equal(hydrated.apkInstallStage, 'paused');
  equal(hydrated.apkDownloadProgress, 40);
  equal(hydrated.apkPauseReason, 'network');
  equal(
    hydrated.pendingUpdate?.kind === 'store_available' ? hydrated.pendingUpdate.apkSize : undefined,
    120 * 1024 * 1024,
  );

  // First resume fails mid-way -> remains paused (does NOT open external browser).
  const interrupted = await service.resumeApkDownload();
  equal(interrupted.applied, false);
  equal(openedUrls.length, 0);
  equal(service.getSnapshot().apkInstallStage, 'paused');
  equal(service.getSnapshot().apkDownloadProgress, 60);

  // Network recovery auto-resumes network-paused download and completes.
  await service.onNetworkBecameOnline();
  equal(installCalls, 2);
  equal(service.getSnapshot().apkInstallStage, 'ready_to_install');

  // Restart clears partial cache before starting over.
  await service.restartApkDownload();
  equal(cancelCleared, 1);

  // Cellular auto-pause during an active download sets pauseReason='cellular', ignores cellular reconnect,
  // and auto-resumes once Wi-Fi returns.
  const slowDl = service.restartApkDownload();
  await new Promise((r) => setTimeout(r, 5));
  await service.pauseApkDownload('cellular');
  slowAttempt.resolve?.({
    ok: false,
    code: 'APK_DOWNLOAD_PAUSED',
    paused: true,
    pauseReason: 'cellular',
    downloadedBytes: 60 * 1024 * 1024,
    totalBytes: 120 * 1024 * 1024,
  });
  await slowDl;
  equal(service.getSnapshot().apkInstallStage, 'paused');
  equal(service.getSnapshot().apkPauseReason, 'cellular');
  const callsBeforeCellularOnline = installCalls;
  await service.onNetworkBecameOnline({ isWifi: false });
  equal(installCalls, callsBeforeCellularOnline);
  await service.onNetworkBecameOnline({ isWifi: true });
  equal(installCalls, callsBeforeCellularOnline + 1);
});

test('same-session Android failover surfaces failover hint even when resumedFromBytes is 0 and cellular pause surfaces dedicated notice', () => {
  const failoverMsg = resolveUpdatesInlineMessage('zh-CN', {
    checking: false,
    installingApk: true,
    apkInstallStage: 'downloading',
    apkResumedFromBytes: 0,
    apkActiveSource: 'fallback',
    apkFailedOver: true,
    lastCheckOutcome: 'update_available',
    lastApplyErrorCode: null,
    pendingUpdate: { kind: 'store_available', id: 'store:0.1.35', version: '0.1.35', installUrl: PRIMARY_APK },
  });
  equal(failoverMsg?.testID, 'settings.updates.apkFailoverHint');

  const cellularMsg = resolveUpdatesInlineMessage('en', {
    checking: false,
    installingApk: false,
    apkInstallStage: 'paused',
    apkDownloadedBytes: 40 * 1024 * 1024,
    apkTotalBytes: 120 * 1024 * 1024,
    apkPauseReason: 'cellular',
    lastCheckOutcome: 'update_available',
    lastApplyErrorCode: null,
    pendingUpdate: { kind: 'store_available', id: 'store:0.1.35', version: '0.1.35', installUrl: PRIMARY_APK },
  });
  equal(cellularMsg?.testID, 'settings.updates.apkPausedCellular');
});

test('remote host update protocol parses paused status and progress resume metadata cleanly', () => {
  const parsed = parseRemoteHostUpdateState({
    currentVersion: '0.1.48',
    platform: 'darwin',
    channel: 'stable',
    status: 'paused',
    nativeSupported: true,
    availableRelease: { version: '0.1.49' },
    downloadProgress: {
      percent: 58.4,
      transferredBytes: 92_000_000,
      totalBytes: 158_000_000,
      bytesPerSecond: 0,
      resumedFromBytes: 64_000_000,
      source: 'github',
      pausedReason: 'network',
    },
    readiness: { safeToRestart: true, reasons: [] },
  });
  ok(parsed);
  equal(parsed.status, 'paused');
  equal(parsed.downloadProgress?.resumedFromBytes, 64_000_000);
  equal(parsed.downloadProgress?.source, 'github');
  equal(parsed.downloadProgress?.pausedReason, 'network');

  equal(formatMobileUpdateBytes(52.3 * 1024 * 1024), '52.3 MB');
  equal(
    formatApkInstallStageLabel('zh-CN', { apkInstallStage: 'ready_to_install', apkDownloadProgress: 100 }),
    '立即安装',
  );
  equal(resolveApplyErrorFeedback('en', 'APK_DISK_FULL')?.tone, 'warning');
  const pausedMsg = resolveUpdatesInlineMessage('zh-CN', {
    checking: false,
    installingApk: false,
    apkInstallStage: 'paused',
    apkDownloadedBytes: 50 * 1024 * 1024,
    apkTotalBytes: 120 * 1024 * 1024,
    apkPauseReason: 'network',
    lastCheckOutcome: 'update_available',
    lastApplyErrorCode: null,
    pendingUpdate: { kind: 'store_available', id: 'store:0.1.35', version: '0.1.35', installUrl: PRIMARY_APK },
  });
  equal(pausedMsg?.testID, 'settings.updates.apkPausedNetwork');
});
