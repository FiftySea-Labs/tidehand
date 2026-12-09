import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import type { SystemPermissionStatus } from '../../../shared/system-permissions';

export interface MacosNativePermissionsAddon {
  getNotificationStatus(): Promise<SystemPermissionStatus>;
  requestNotificationAccess(): Promise<SystemPermissionStatus>;
  getEventStoreStatus(kind: 'calendar' | 'reminders'): SystemPermissionStatus;
  requestEventStoreAccess(kind: 'calendar' | 'reminders'): Promise<SystemPermissionStatus>;
  getContactsStatus(): SystemPermissionStatus;
  requestContactsAccess(): Promise<SystemPermissionStatus>;
  getAutomationStatus(bundleId: string): SystemPermissionStatus;
  requestAutomationAccess(bundleId: string): Promise<SystemPermissionStatus>;
  getFullDiskAccessStatus(): SystemPermissionStatus;
  getScreenRecordingStatus(): SystemPermissionStatus;
  requestScreenRecordingAccess(): boolean;
  getAccessibilityStatus(): SystemPermissionStatus;
  promptAccessibilityAccess(): boolean;
}

let cachedAddon: MacosNativePermissionsAddon | null | undefined;

function resolveModuleBaseDir(): string | undefined {
  if (typeof __dirname === 'string' && __dirname) {
    return __dirname;
  }
  const mainFilename = typeof require !== 'undefined' && require.main?.filename ? require.main.filename : undefined;
  if (mainFilename) {
    return dirname(mainFilename);
  }
  return undefined;
}

function getNativeRequire(): NodeJS.Require {
  if (typeof __filename === 'string' && __filename) {
    return createRequire(__filename);
  }
  return createRequire(join(process.cwd(), 'package.json'));
}

function isPackagedAppRuntime(): boolean {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (!resourcesPath) return false;
  return resourcesPath.includes('.app/Contents/Resources') && process.env.NODE_ENV !== 'test';
}

function candidateAddonPaths(): string[] {
  const candidates: string[] = [];
  // Only allow explicit path overrides in unpackaged/dev/test runs (never in signed packaged apps).
  if (!isPackagedAppRuntime()) {
    const envOverride = process.env.TIDEHAND_MACOS_PERMISSIONS_ADDON?.trim();
    if (envOverride) candidates.push(envOverride);
  }

  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    candidates.push(join(resourcesPath, 'native', 'macos-permissions.node'));
  }

  const baseDir = resolveModuleBaseDir();
  if (baseDir) {
    // Packaged or built bundle (`out/main/index.cjs`) -> `out/native/...`
    candidates.push(resolve(baseDir, '..', 'native', 'macos-permissions.node'));
    candidates.push(resolve(baseDir, '..', 'native', 'macos-permissions-darwin-universal.node'));
    // Source checkout (`src/main/platform/system-permissions/...`) -> `out/native/...`
    candidates.push(resolve(baseDir, '..', '..', '..', '..', 'out', 'native', 'macos-permissions.node'));
    candidates.push(
      resolve(baseDir, '..', '..', '..', '..', 'out', 'native', 'macos-permissions-darwin-universal.node'),
    );
  }

  candidates.push(resolve(process.cwd(), 'out', 'native', 'macos-permissions.node'));
  candidates.push(resolve(process.cwd(), 'out', 'native', 'macos-permissions-darwin-universal.node'));
  return [...new Set(candidates)];
}

function isValidAddon(mod: unknown): mod is MacosNativePermissionsAddon {
  if (!mod || typeof mod !== 'object') return false;
  const candidate = mod as Record<string, unknown>;
  return (
    typeof candidate.getNotificationStatus === 'function' &&
    typeof candidate.requestNotificationAccess === 'function' &&
    typeof candidate.getEventStoreStatus === 'function' &&
    typeof candidate.requestEventStoreAccess === 'function' &&
    typeof candidate.getContactsStatus === 'function' &&
    typeof candidate.requestContactsAccess === 'function' &&
    typeof candidate.getAutomationStatus === 'function' &&
    typeof candidate.requestAutomationAccess === 'function' &&
    typeof candidate.getFullDiskAccessStatus === 'function' &&
    typeof candidate.getScreenRecordingStatus === 'function' &&
    typeof candidate.requestScreenRecordingAccess === 'function' &&
    typeof candidate.getAccessibilityStatus === 'function' &&
    typeof candidate.promptAccessibilityAccess === 'function'
  );
}

/**
 * Lazily loads the compiled macOS Objective-C++ Node-API v8 permissions addon.
 * Returns `null` safely on non-macOS hosts or when the native binary is absent.
 */
export function loadMacosNativePermissionsAddon(): MacosNativePermissionsAddon | null {
  if (cachedAddon !== undefined) return cachedAddon;
  if (process.platform !== 'darwin') {
    cachedAddon = null;
    return null;
  }
  const requireFn = getNativeRequire();
  for (const candidate of candidateAddonPaths()) {
    if (!existsSync(candidate)) continue;
    try {
      const loaded = requireFn(candidate);
      if (isValidAddon(loaded)) {
        cachedAddon = loaded;
        return cachedAddon;
      }
    } catch {
      // Try next candidate path before falling back to JS/Electron probes.
    }
  }
  cachedAddon = null;
  return null;
}

export function resetMacosNativePermissionsAddonCacheForTest(): void {
  cachedAddon = undefined;
}
