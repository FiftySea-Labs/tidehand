import { computeSafeApkCachePath, type AndroidApkReleaseManifest } from './androidApkUpdater';

export interface NativeAndroidInstallerModuleLike {
  isGooglePlayServicesAvailable?: () => boolean;
  isInstallerSupported?: () => boolean;
  isKeepaliveRunning?: () => boolean;
  startKeepaliveService?: (title: string, body: string) => Promise<boolean>;
  stopKeepaliveService?: () => Promise<boolean>;
  hasInstallPermission?: () => Promise<boolean>;
  requestInstallPermission?: () => Promise<boolean>;
  verifyAndInstallApk?: (fileUri: string, expectedVersion: string, expectedSha256: string) => Promise<void>;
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
  createDownloadResumable(
    uri: string,
    fileUri: string,
    options: Record<string, unknown>,
    callback: (progress: ApkDownloadProgressData) => void,
  ): ApkDownloadResumableLike;
}

export type DirectApkInstallInput = Pick<AndroidApkReleaseManifest, 'version' | 'apkUrl' | 'sha256'>;

export type DirectApkInstallStage = 'requesting_permission' | 'downloading' | 'verifying';

export interface DirectApkInstallCallbacks {
  onProgress?: (percent: number | null) => void;
  onStage?: (stage: DirectApkInstallStage) => void;
  stallTimeoutMs?: number;
}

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
 * 2. Downloads the APK into `cacheDir/tidehand-updates/` with an inactivity watchdog
 *    and settled-callback guard (preventing late `expo-file-system` progress events
 *    from re-arming orphan timers or regressing install stages);
 * 3. Delegates streaming SHA-256, package identity, version monotonicity verification,
 *    and FileProvider system installation to the native Kotlin verifier.
 */
export async function runVerifiedApkInstallFlow(
  manifest: DirectApkInstallInput,
  deps: {
    nativeModule: NativeAndroidInstallerModuleLike | null;
    fileSystem: ApkInstallerFileSystemLike;
  },
  callbacks: DirectApkInstallCallbacks = {},
): Promise<{ ok: true } | { ok: false; code: string }> {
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

  const cacheDir = fileSystem.cacheDirectory ?? '';
  if (!cacheDir) return { ok: false, code: 'CACHE_DIR_UNAVAILABLE' };
  const targetUri = computeSafeApkCachePath(cacheDir, manifest.version, manifest.sha256);
  const updatesDir = `${cacheDir.endsWith('/') ? cacheDir : `${cacheDir}/`}tidehand-updates/`;
  const targetFileName = targetUri.slice(updatesDir.length);
  await fileSystem.makeDirectoryAsync(updatesDir, { intermediates: true }).catch(() => {});
  await pruneStaleCachedApks(fileSystem, updatesDir, targetFileName);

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
        onProgress?.(pct);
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
