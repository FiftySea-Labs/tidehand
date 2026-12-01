import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import * as FileSystem from 'expo-file-system';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { readPickedFileBytes } from '../media/pickerClient';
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

/**
 * Downloads a signed Android APK over HTTPS, verifies its SHA-256 digest in JS
 * before handing off to the native Kotlin verifier + FileProvider system installer.
 */
export async function downloadAndInstallVerifiedApk(
  manifest: AndroidApkReleaseManifest,
  onProgress?: (percent: number) => void,
): Promise<{ ok: true } | { ok: false; code: string }> {
  const mod = getNativeInstaller();
  if (!mod?.isInstallerSupported?.() || !mod.verifyAndInstallApk) {
    return { ok: false, code: 'INSTALLER_UNSUPPORTED' };
  }

  const permitted =
    (await mod.hasInstallPermission?.().catch(() => false)) ||
    (await mod.requestInstallPermission?.().catch(() => false));
  if (!permitted) {
    return { ok: false, code: 'INSTALL_PERMISSION_DENIED' };
  }

  const cacheDir = FileSystem.cacheDirectory ?? '';
  if (!cacheDir) return { ok: false, code: 'CACHE_DIR_UNAVAILABLE' };
  const targetUri = computeSafeApkCachePath(cacheDir, manifest.version, manifest.sha256);
  const updatesDir = `${cacheDir.endsWith('/') ? cacheDir : `${cacheDir}/`}tidehand-updates/`;
  await FileSystem.makeDirectoryAsync(updatesDir, { intermediates: true }).catch(() => {});

  const downloadResumable = FileSystem.createDownloadResumable(
    manifest.apkUrl,
    targetUri,
    {},
    (progress) => {
      if (progress.totalBytesExpectedToWrite > 0) {
        const pct = Math.min(100, Math.round((progress.totalBytesWritten / progress.totalBytesExpectedToWrite) * 100));
        onProgress?.(pct);
      }
    },
  );

  const result = await downloadResumable.downloadAsync();
  if (!result || result.status < 200 || result.status >= 300) {
    await FileSystem.deleteAsync(targetUri, { idempotent: true }).catch(() => {});
    return { ok: false, code: 'APK_DOWNLOAD_FAILED' };
  }

  // Verify SHA-256 in JS before passing to native verifier (defense in depth).
  const bytes = await readPickedFileBytes(targetUri);
  const actualSha256 = bytesToHex(sha256(bytes)).toLowerCase();
  if (actualSha256 !== manifest.sha256.toLowerCase()) {
    await FileSystem.deleteAsync(targetUri, { idempotent: true }).catch(() => {});
    return { ok: false, code: 'APK_CHECKSUM_MISMATCH' };
  }

  await mod.verifyAndInstallApk(targetUri, manifest.version, manifest.sha256);
  return { ok: true };
}
