import * as FileSystem from 'expo-file-system';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { computeSafeApkCachePath, type AndroidApkReleaseManifest } from './androidApkUpdater';

interface NativeAndroidInstallerModule {
  isGooglePlayServicesAvailable?: () => boolean;
  isInstallerSupported?: () => boolean;
  isKeepaliveRunning?: () => boolean;
  startKeepaliveService?: (title: string, body: string) => Promise<boolean>;
  stopKeepaliveService?: () => Promise<boolean>;
  hasInstallPermission?: () => Promise<boolean>;
  requestInstallPermission?: () => Promise<boolean>;
  verifyAndInstallApk?: (fileUri: string, expectedVersion: string, expectedSha256: string) => Promise<void>;
}

export type DirectApkInstallInput = Pick<AndroidApkReleaseManifest, 'version' | 'apkUrl' | 'sha256'>;

export type DirectApkInstallStage = 'requesting_permission' | 'downloading' | 'verifying';

export interface DirectApkInstallCallbacks {
  onProgress?: (percent: number | null) => void;
  onStage?: (stage: DirectApkInstallStage) => void;
  stallTimeoutMs?: number;
}

const DEFAULT_APK_DOWNLOAD_STALL_TIMEOUT_MS = 60_000;

function getNativeInstaller(): NativeAndroidInstallerModule | null {
  return requireOptionalNativeModule<NativeAndroidInstallerModule>('TideHandAndroidInstaller');
}

export function isAndroidGmsAvailable(): boolean {
  const mod = getNativeInstaller();
  if (!mod?.isGooglePlayServicesAvailable) return true;
  try {
    return Boolean(mod.isGooglePlayServicesAvailable());
  } catch {
    return false;
  }
}

export function isInAppApkInstallerSupported(): boolean {
  const mod = getNativeInstaller();
  if (!mod?.isInstallerSupported) return false;
  try {
    return Boolean(mod.isInstallerSupported());
  } catch {
    return false;
  }
}

export async function syncNativeKeepaliveService(params: {
  shouldRun: boolean;
  title: string;
  body: string;
}): Promise<boolean> {
  const mod = getNativeInstaller();
  if (!mod) return false;
  try {
    if (params.shouldRun) {
      return Boolean(await mod.startKeepaliveService?.(params.title, params.body));
    }
    return Boolean(await mod.stopKeepaliveService?.());
  } catch {
    return false;
  }
}

function classifyNativeVerifyError(error: unknown): string {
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

async function pruneStaleCachedApks(updatesDir: string, keepFileName: string): Promise<void> {
  try {
    const entries = await FileSystem.readDirectoryAsync(updatesDir);
    await Promise.all(
      entries
        .filter((name) => name.endsWith('.apk') && name !== keepFileName)
        .map((name) => FileSystem.deleteAsync(`${updatesDir}${name}`, { idempotent: true }).catch(() => {})),
    );
  } catch {
    // Best-effort cache cleanup before downloading.
  }
}

/**
 * Downloads a signed Android APK over HTTPS and delegates streaming SHA-256,
 * package identity, version monotonicity verification, and FileProvider system
 * installation directly to the native Kotlin verifier (avoiding loading ~120 MB
 * APKs into the JS heap).
 */
export async function downloadAndInstallVerifiedApk(
  manifest: DirectApkInstallInput,
  callbacksOrOnProgress?: DirectApkInstallCallbacks | ((percent: number | null) => void),
): Promise<{ ok: true } | { ok: false; code: string }> {
  const callbacks: DirectApkInstallCallbacks =
    typeof callbacksOrOnProgress === 'function' ? { onProgress: callbacksOrOnProgress } : (callbacksOrOnProgress ?? {});
  const { onProgress, onStage, stallTimeoutMs = DEFAULT_APK_DOWNLOAD_STALL_TIMEOUT_MS } = callbacks;

  const mod = getNativeInstaller();
  if (!mod?.isInstallerSupported?.() || !mod.verifyAndInstallApk) {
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

  const cacheDir = FileSystem.cacheDirectory ?? '';
  if (!cacheDir) return { ok: false, code: 'CACHE_DIR_UNAVAILABLE' };
  const targetUri = computeSafeApkCachePath(cacheDir, manifest.version, manifest.sha256);
  const updatesDir = `${cacheDir.endsWith('/') ? cacheDir : `${cacheDir}/`}tidehand-updates/`;
  const targetFileName = targetUri.slice(updatesDir.length);
  await FileSystem.makeDirectoryAsync(updatesDir, { intermediates: true }).catch(() => {});
  await pruneStaleCachedApks(updatesDir, targetFileName);

  onStage?.('downloading');
  onProgress?.(null);

  let stalled = false;
  let lastWrittenBytes = -1;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  let downloadResumable: ReturnType<typeof FileSystem.createDownloadResumable> | null = null;

  const clearStallTimer = () => {
    if (stallTimer !== null) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
  };
  const armStallTimer = () => {
    clearStallTimer();
    stallTimer = setTimeout(
      () => {
        stalled = true;
        void downloadResumable?.cancelAsync().catch(() => {});
      },
      Math.max(1_000, stallTimeoutMs),
    );
  };

  downloadResumable = FileSystem.createDownloadResumable(manifest.apkUrl, targetUri, {}, (progress) => {
    if (progress.totalBytesWritten > lastWrittenBytes) {
      lastWrittenBytes = progress.totalBytesWritten;
      armStallTimer();
    }
    if (progress.totalBytesExpectedToWrite > 0) {
      const pct = Math.min(100, Math.round((progress.totalBytesWritten / progress.totalBytesExpectedToWrite) * 100));
      onProgress?.(pct);
    }
  });

  armStallTimer();
  try {
    const result = await downloadResumable.downloadAsync();
    clearStallTimer();
    if (stalled || !result || result.status < 200 || result.status >= 300) {
      await FileSystem.deleteAsync(targetUri, { idempotent: true }).catch(() => {});
      return { ok: false, code: 'APK_DOWNLOAD_FAILED' };
    }
  } catch {
    clearStallTimer();
    await FileSystem.deleteAsync(targetUri, { idempotent: true }).catch(() => {});
    return { ok: false, code: 'APK_DOWNLOAD_FAILED' };
  }

  onStage?.('verifying');
  try {
    await mod.verifyAndInstallApk(targetUri, manifest.version, manifest.sha256);
    return { ok: true };
  } catch (error) {
    await FileSystem.deleteAsync(targetUri, { idempotent: true }).catch(() => {});
    return { ok: false, code: classifyNativeVerifyError(error) };
  }
}
