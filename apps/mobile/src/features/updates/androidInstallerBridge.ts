import * as FileSystem from 'expo-file-system';
import { requireOptionalNativeModule } from 'expo-modules-core';
import {
  type ApkActiveSource,
  type ApkPauseReason,
  type DirectApkInstallCallbacks,
  type DirectApkInstallInput,
  type DirectApkInstallResult,
  type DirectApkInstallStage,
  type DirectApkProgressDetails,
  type NativeAndroidInstallerModuleLike,
  type NativeCachedApkInspection,
  runVerifiedApkInstallFlow,
} from './androidApkInstallerFlow';

export type {
  ApkActiveSource,
  ApkPauseReason,
  DirectApkInstallCallbacks,
  DirectApkInstallInput,
  DirectApkInstallResult,
  DirectApkInstallStage,
  DirectApkProgressDetails,
  NativeCachedApkInspection,
};

function getNativeInstaller(): NativeAndroidInstallerModuleLike | null {
  return requireOptionalNativeModule<NativeAndroidInstallerModuleLike>('TideHandAndroidInstaller');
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

export function isNativeResumableApkSupported(): boolean {
  const mod = getNativeInstaller();
  return Boolean(mod?.isInstallerSupported?.() && typeof mod.startOrResumeApkDownload === 'function');
}

export async function inspectCachedApkUpdate(params: {
  version: string;
  sha256: string;
  expectedSize?: number;
}): Promise<NativeCachedApkInspection | null> {
  const mod = getNativeInstaller();
  if (!mod?.inspectCachedApkUpdate) return null;
  try {
    return await mod.inspectCachedApkUpdate(params.version, params.sha256, params.expectedSize ?? null);
  } catch {
    return null;
  }
}

export async function pauseNativeApkDownload(reason: ApkPauseReason = 'user'): Promise<{
  paused: boolean;
  downloadedBytes: number;
  totalBytes?: number | null;
} | null> {
  const mod = getNativeInstaller();
  if (!mod?.pauseApkDownload) return null;
  try {
    return await mod.pauseApkDownload(reason);
  } catch {
    return null;
  }
}

export async function cancelNativeApkDownload(
  deletePartial: boolean,
  target?: { version: string; sha256: string },
): Promise<boolean> {
  const mod = getNativeInstaller();
  if (!mod?.cancelApkDownload) return false;
  try {
    return Boolean(await mod.cancelApkDownload(deletePartial, target?.version ?? null, target?.sha256 ?? null));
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
 * Downloads a signed Android APK over HTTPS with native Kotlin breakpoint resume
 * (falling back gracefully on legacy native shells) and delegates streaming SHA-256,
 * package identity, version monotonicity verification, and FileProvider system
 * installation directly to the native Kotlin verifier.
 */
export async function downloadAndInstallVerifiedApk(
  manifest: DirectApkInstallInput,
  callbacksOrOnProgress?: DirectApkInstallCallbacks | ((percent: number | null) => void),
): Promise<DirectApkInstallResult> {
  const callbacks: DirectApkInstallCallbacks =
    typeof callbacksOrOnProgress === 'function' ? { onProgress: callbacksOrOnProgress } : (callbacksOrOnProgress ?? {});
  return runVerifiedApkInstallFlow(
    manifest,
    {
      nativeModule: getNativeInstaller(),
      fileSystem: FileSystem,
    },
    callbacks,
  );
}
