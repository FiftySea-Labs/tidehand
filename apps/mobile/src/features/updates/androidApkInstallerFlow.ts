import { computeSafeApkCachePath, type AndroidApkReleaseManifest } from './androidApkUpdater';

export type ApkPauseReason = 'user' | 'network' | 'cellular' | 'disk_full';
export type ApkActiveSource = 'primary' | 'fallback' | 'cache';

export interface NativeCachedApkInspection {
  state: 'none' | 'partial' | 'ready';
  downloadedBytes: number;
  totalBytes: number | null;
  pausedByUser: boolean;
  pausedReason: ApkPauseReason | null;
  activeSource: ApkActiveSource | null;
  updatedAt: number | null;
  fileUri: string | null;
}

export interface NativeApkDownloadStartOptions {
  version: string;
  primaryUrl: string;
  fallbackUrl?: string | null;
  expectedSha256: string;
  expectedSize?: number | null;
  notificationTitle?: string;
  pauseLabel?: string;
  cancelLabel?: string;
}

export interface NativeApkDownloadEvent {
  stage: 'downloading' | 'paused' | 'verifying' | 'ready_to_install' | 'failed';
  version: string;
  downloadedBytes: number;
  totalBytes: number | null;
  bytesPerSecond: number;
  percent: number | null;
  resumedFromBytes: number;
  activeSource: ApkActiveSource;
  failedOver?: boolean;
  pauseReason?: ApkPauseReason | null;
  errorCode?: string | null;
  fileUri?: string | null;
}

export interface NativeApkDownloadOutcome {
  ok: boolean;
  stage: string;
  fileUri?: string | null;
  code?: string | null;
  downloadedBytes?: number;
  totalBytes?: number | null;
  pauseReason?: ApkPauseReason | null;
}

export interface NativeAndroidInstallerModuleLike {
  isGooglePlayServicesAvailable?: () => boolean;
  isInstallerSupported?: () => boolean;
  isKeepaliveRunning?: () => boolean;
  startKeepaliveService?: (title: string, body: string) => Promise<boolean>;
  stopKeepaliveService?: () => Promise<boolean>;
  hasInstallPermission?: () => Promise<boolean>;
  requestInstallPermission?: () => Promise<boolean>;
  verifyAndInstallApk?: (fileUri: string, expectedVersion: string, expectedSha256: string) => Promise<void>;
  inspectCachedApkUpdate?: (
    version: string,
    expectedSha256: string,
    expectedSize?: number | null,
  ) => Promise<NativeCachedApkInspection>;
  startOrResumeApkDownload?: (options: NativeApkDownloadStartOptions) => Promise<NativeApkDownloadOutcome>;
  pauseApkDownload?: (
    reason?: ApkPauseReason | null,
  ) => Promise<{ paused: boolean; downloadedBytes: number; totalBytes?: number | null }>;
  cancelApkDownload?: (
    deletePartial: boolean,
    version?: string | null,
    expectedSha256?: string | null,
  ) => Promise<boolean>;
  addListener?: (
    eventName: 'onApkDownloadEvent',
    listener: (event: NativeApkDownloadEvent) => void,
  ) => { remove: () => void };
}

export interface ApkDownloadProgressData {
  totalBytesWritten: number;
  totalBytesExpectedToWrite: number;
}

export interface ApkDownloadResumableLike {
  downloadAsync(): Promise<{ status: number } | undefined>;
  cancelAsync(): Promise<void>;
}

export interface ApkInstallerFileSystemLike {
  cacheDirectory: string | null | undefined;
  readDirectoryAsync(dirUri: string): Promise<string[]>;
  makeDirectoryAsync(dirUri: string, options?: { intermediates?: boolean }): Promise<void>;
  deleteAsync(fileUri: string, options?: { idempotent?: boolean }): Promise<void>;
  getInfoAsync?(fileUri: string): Promise<{ exists: boolean; isDirectory?: boolean; size?: number }>;
  createDownloadResumable(
    uri: string,
    fileUri: string,
    options: Record<string, unknown>,
    callback: (progress: ApkDownloadProgressData) => void,
  ): ApkDownloadResumableLike;
}

export interface DirectApkInstallInput extends Pick<AndroidApkReleaseManifest, 'version' | 'apkUrl' | 'sha256'> {
  fallbackApkUrl?: string;
  expectedSize?: number;
  notificationTitle?: string;
  pauseLabel?: string;
  cancelLabel?: string;
}

export type DirectApkInstallStage =
  | 'requesting_permission'
  | 'downloading'
  | 'paused'
  | 'verifying'
  | 'ready_to_install';

export interface DirectApkProgressDetails {
  percent: number | null;
  downloadedBytes: number;
  totalBytes: number | null;
  bytesPerSecond: number;
  resumedFromBytes: number;
  activeSource: ApkActiveSource | null;
  failedOver?: boolean;
  pauseReason: ApkPauseReason | null;
}

export interface DirectApkInstallCallbacks {
  onProgress?: (percent: number | null, details?: DirectApkProgressDetails) => void;
  onStage?: (stage: DirectApkInstallStage) => void;
  stallTimeoutMs?: number;
}

export type DirectApkInstallResult =
  | { ok: true }
  | {
      ok: false;
      code: string;
      paused?: boolean;
      downloadedBytes?: number;
      totalBytes?: number | null;
      pauseReason?: ApkPauseReason | null;
    };

const DEFAULT_APK_DOWNLOAD_STALL_TIMEOUT_MS = 60_000;

export function classifyNativeVerifyError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (/sha-?256|digest/i.test(message)) return 'APK_CHECKSUM_MISMATCH';
  if (/permission/i.test(message)) return 'INSTALL_PERMISSION_DENIED';
  if (
    /packageName|versionName|not newer|invalid apk|expected valid|local file uri|cacheDir|tidehand-updates|apk path/i.test(
      message,
    )
  ) {
    return 'APK_VERIFY_FAILED';
  }
  return 'APK_INSTALL_FAILED';
}

async function pruneStaleCachedApks(
  fileSystem: ApkInstallerFileSystemLike,
  updatesDir: string,
  keepFileName: string,
): Promise<void> {
  try {
    const entries = await fileSystem.readDirectoryAsync(updatesDir);
    await Promise.all(
      entries
        .filter((name) => name.endsWith('.apk') && name !== keepFileName)
        .map((name) => fileSystem.deleteAsync(`${updatesDir}${name}`, { idempotent: true }).catch(() => {})),
    );
  } catch {
    // Best-effort cache cleanup before downloading.
  }
}

/**
 * Pure, dependency-injected Android direct-APK install flow:
 * 1. Verifies native installer capability and unknown-sources permission;
 * 2. When the native Kotlin resumable downloader (`startOrResumeApkDownload`) is available,
 *    delegates strict HTTP Range/If-Range 206 resume, cross-origin mirror-to-GitHub failover,
 *    foreground notification keepalive, cached verified APK reuse, and streaming SHA-256
 *    verification directly to native Kotlin;
 * 3. On legacy native shells (`<= 0.1.34`), reuses any intact cached APK first and falls back
 *    gracefully to the legacy `expo-file-system` download path.
 */
export async function runVerifiedApkInstallFlow(
  manifest: DirectApkInstallInput,
  deps: {
    nativeModule: NativeAndroidInstallerModuleLike | null;
    fileSystem: ApkInstallerFileSystemLike;
  },
  callbacks: DirectApkInstallCallbacks = {},
): Promise<DirectApkInstallResult> {
  const { nativeModule: mod, fileSystem } = deps;
  const { onProgress, onStage, stallTimeoutMs = DEFAULT_APK_DOWNLOAD_STALL_TIMEOUT_MS } = callbacks;

  let supported = false;
  try {
    supported = Boolean(mod?.isInstallerSupported?.() && mod.verifyAndInstallApk);
  } catch {
    supported = false;
  }
  if (!supported || !mod?.verifyAndInstallApk) {
    return { ok: false, code: 'INSTALLER_UNSUPPORTED' };
  }

  let permitted = Boolean(await mod.hasInstallPermission?.().catch(() => false));
  if (!permitted) {
    onStage?.('requesting_permission');
    permitted = Boolean(await mod.requestInstallPermission?.().catch(() => false));
  }
  if (!permitted) {
    return { ok: false, code: 'INSTALL_PERMISSION_DENIED' };
  }

  // Preferred path: native Kotlin resumable downloader + foreground dataSync service.
  if (typeof mod.startOrResumeApkDownload === 'function') {
    let settled = false;
    const subscription = mod.addListener?.('onApkDownloadEvent', (ev) => {
      if (settled || !ev || (ev.version && ev.version !== manifest.version)) return;
      if (ev.stage === 'downloading') {
        onStage?.('downloading');
        onProgress?.(ev.percent, {
          percent: ev.percent,
          downloadedBytes: ev.downloadedBytes,
          totalBytes: ev.totalBytes,
          bytesPerSecond: ev.bytesPerSecond,
          resumedFromBytes: ev.resumedFromBytes,
          activeSource: ev.activeSource,
          failedOver: ev.failedOver === true,
          pauseReason: null,
        });
      } else if (ev.stage === 'paused') {
        onStage?.('paused');
        onProgress?.(ev.percent, {
          percent: ev.percent,
          downloadedBytes: ev.downloadedBytes,
          totalBytes: ev.totalBytes,
          bytesPerSecond: 0,
          resumedFromBytes: ev.resumedFromBytes,
          activeSource: ev.activeSource,
          failedOver: ev.failedOver === true,
          pauseReason: ev.pauseReason ?? 'network',
        });
      } else if (ev.stage === 'verifying') {
        onStage?.('verifying');
      } else if (ev.stage === 'ready_to_install') {
        onStage?.('ready_to_install');
      }
    });

    try {
      const outcome = await mod.startOrResumeApkDownload({
        version: manifest.version,
        primaryUrl: manifest.apkUrl,
        fallbackUrl: manifest.fallbackApkUrl ?? null,
        expectedSha256: manifest.sha256,
        expectedSize: manifest.expectedSize ?? null,
        ...(manifest.notificationTitle ? { notificationTitle: manifest.notificationTitle } : {}),
        ...(manifest.pauseLabel ? { pauseLabel: manifest.pauseLabel } : {}),
        ...(manifest.cancelLabel ? { cancelLabel: manifest.cancelLabel } : {}),
      });
      settled = true;
      if (outcome.stage === 'paused') {
        return {
          ok: false,
          code: outcome.code ?? 'APK_DOWNLOAD_PAUSED',
          paused: true,
          downloadedBytes: outcome.downloadedBytes ?? 0,
          totalBytes: outcome.totalBytes ?? manifest.expectedSize ?? null,
          pauseReason: outcome.pauseReason ?? 'network',
        };
      }
      if (!outcome.ok || !outcome.fileUri) {
        return { ok: false, code: outcome.code ?? 'APK_DOWNLOAD_FAILED' };
      }

      onStage?.('verifying');
      try {
        await mod.verifyAndInstallApk(outcome.fileUri, manifest.version, manifest.sha256);
        return { ok: true };
      } catch (error) {
        const code = classifyNativeVerifyError(error);
        if (code === 'APK_CHECKSUM_MISMATCH' || code === 'APK_VERIFY_FAILED') {
          await fileSystem.deleteAsync(outcome.fileUri, { idempotent: true }).catch(() => {});
        }
        return { ok: false, code };
      }
    } catch {
      settled = true;
      return { ok: false, code: 'APK_DOWNLOAD_FAILED' };
    } finally {
      settled = true;
      subscription?.remove();
    }
  }

  // Legacy native shell fallback (`<= 0.1.34`): reuse an already verified cached APK if present.
  const cacheDir = fileSystem.cacheDirectory ?? '';
  if (!cacheDir) return { ok: false, code: 'CACHE_DIR_UNAVAILABLE' };
  const targetUri = computeSafeApkCachePath(cacheDir, manifest.version, manifest.sha256);
  const updatesDir = `${cacheDir.endsWith('/') ? cacheDir : `${cacheDir}/`}tidehand-updates/`;
  const targetFileName = targetUri.slice(updatesDir.length);
  await fileSystem.makeDirectoryAsync(updatesDir, { intermediates: true }).catch(() => {});
  await pruneStaleCachedApks(fileSystem, updatesDir, targetFileName);

  if (typeof fileSystem.getInfoAsync === 'function') {
    const existingInfo = await fileSystem.getInfoAsync(targetUri).catch(() => null);
    if (existingInfo?.exists && !existingInfo.isDirectory && (existingInfo.size ?? 0) > 0) {
      onStage?.('verifying');
      try {
        await mod.verifyAndInstallApk(targetUri, manifest.version, manifest.sha256);
        return { ok: true };
      } catch (error) {
        const code = classifyNativeVerifyError(error);
        if (code === 'INSTALL_PERMISSION_DENIED') {
          return { ok: false, code };
        }
        await fileSystem.deleteAsync(targetUri, { idempotent: true }).catch(() => {});
      }
    }
  }

  onStage?.('downloading');
  onProgress?.(null);

  let downloadSettled = false;
  let stalled = false;
  let lastWrittenBytes = 0;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  let downloadResumable: ApkDownloadResumableLike | null = null;

  const clearStallTimer = () => {
    if (stallTimer !== null) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
  };
  const armStallTimer = () => {
    clearStallTimer();
    if (downloadSettled) return;
    stallTimer = setTimeout(
      () => {
        if (downloadSettled) return;
        stalled = true;
        void downloadResumable?.cancelAsync().catch(() => {});
      },
      Math.max(50, stallTimeoutMs),
    );
  };

  try {
    downloadResumable = fileSystem.createDownloadResumable(manifest.apkUrl, targetUri, {}, (progress) => {
      if (downloadSettled) return;
      if (progress.totalBytesWritten > lastWrittenBytes) {
        lastWrittenBytes = progress.totalBytesWritten;
        armStallTimer();
      }
      if (progress.totalBytesExpectedToWrite > 0) {
        const pct = Math.min(100, Math.round((progress.totalBytesWritten / progress.totalBytesExpectedToWrite) * 100));
        onProgress?.(pct, {
          percent: pct,
          downloadedBytes: progress.totalBytesWritten,
          totalBytes: progress.totalBytesExpectedToWrite,
          bytesPerSecond: 0,
          resumedFromBytes: 0,
          activeSource: 'primary',
          pauseReason: null,
        });
      }
    });

    armStallTimer();
    const result = await downloadResumable.downloadAsync();
    downloadSettled = true;
    clearStallTimer();
    if (stalled || !result || result.status < 200 || result.status >= 300) {
      await fileSystem.deleteAsync(targetUri, { idempotent: true }).catch(() => {});
      return { ok: false, code: 'APK_DOWNLOAD_FAILED' };
    }
  } catch {
    downloadSettled = true;
    clearStallTimer();
    await fileSystem.deleteAsync(targetUri, { idempotent: true }).catch(() => {});
    return { ok: false, code: 'APK_DOWNLOAD_FAILED' };
  } finally {
    downloadSettled = true;
    clearStallTimer();
  }

  onStage?.('verifying');
  try {
    await mod.verifyAndInstallApk(targetUri, manifest.version, manifest.sha256);
    return { ok: true };
  } catch (error) {
    await fileSystem.deleteAsync(targetUri, { idempotent: true }).catch(() => {});
    return { ok: false, code: classifyNativeVerifyError(error) };
  }
}
