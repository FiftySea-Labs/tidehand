import * as FileSystem from 'expo-file-system';
import { requireOptionalNativeModule } from 'expo-modules-core';
import {
  type DirectApkInstallCallbacks,
  type DirectApkInstallInput,
  type DirectApkInstallStage,
  type NativeAndroidInstallerModuleLike,
  runVerifiedApkInstallFlow,
} from './androidApkInstallerFlow';

export type { DirectApkInstallCallbacks, DirectApkInstallInput, DirectApkInstallStage };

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
  return runVerifiedApkInstallFlow(
    manifest,
    {
      nativeModule: getNativeInstaller(),
      fileSystem: FileSystem,
    },
    callbacks,
  );
}
