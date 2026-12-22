import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import type { SystemPermissionStatus } from '../../../shared/system-permissions';

export interface DisplayNotchMetrics {
  topInset: number;
  leftInset?: number;
  rightInset?: number;
}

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
  getDisplayNotchMetrics?(): DisplayNotchMetrics;
  canEvaluateSystemAuth?(): boolean;
  evaluateSystemAuth?(reason: string): Promise<'ok' | 'cancelled' | 'failed' | 'unavailable'>;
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

/**
 * Queries real macOS primary display `NSScreen.safeAreaInsets` when the native
 * addon exposes `getDisplayNotchMetrics()`. Safely falls back to `{ topInset: 0 }`
 * on non-macOS hosts or when the native addon has not been rebuilt yet.
 */
export function getDisplayNotchMetrics(): DisplayNotchMetrics {
  if (process.platform !== 'darwin') {
    return { topInset: 0 };
  }
  const addon = loadMacosNativePermissionsAddon();
  if (!addon || typeof addon.getDisplayNotchMetrics !== 'function') {
    return { topInset: 0 };
  }
  try {
    const raw = addon.getDisplayNotchMetrics();
    const topInset =
      raw && typeof raw.topInset === 'number' && Number.isFinite(raw.topInset) && raw.topInset > 0 ? raw.topInset : 0;
    const leftInset =
      raw && typeof raw.leftInset === 'number' && Number.isFinite(raw.leftInset) && raw.leftInset > 0
        ? raw.leftInset
        : 0;
    const rightInset =
      raw && typeof raw.rightInset === 'number' && Number.isFinite(raw.rightInset) && raw.rightInset > 0
        ? raw.rightInset
        : 0;
    return { topInset, leftInset, rightInset };
  } catch {
    return { topInset: 0 };
  }
}

/**
 * Returns true when macOS `LAContext.canEvaluatePolicy(.deviceOwnerAuthentication)`
 * is available via the native permissions addon (covering Touch ID, Apple Watch,
 * and macOS login password authentication).
 */
export function canEvaluateMacosSystemAuth(): boolean {
  if (process.platform !== 'darwin') return false;
  const addon = loadMacosNativePermissionsAddon();
  if (!addon || typeof addon.canEvaluateSystemAuth !== 'function') return false;
  try {
    return addon.canEvaluateSystemAuth() === true;
  } catch {
    return false;
  }
}

export interface MacosSystemAuthOutcome {
  ok: boolean;
  cancelled?: boolean;
  /** True when the native LAContext helper is absent or unavailable and callers should fall back. */
  fallback?: boolean;
  error?: string;
}

/**
 * Invokes macOS `LAContext.evaluatePolicy(.deviceOwnerAuthentication)` via the native
 * addon when available. Signals `{ ok: false, fallback: true }` when callers should
 * fall back to `systemPreferences.promptTouchID` or local passcode authentication.
 */
export async function evaluateMacosSystemAuth(reason: string): Promise<MacosSystemAuthOutcome> {
  if (process.platform !== 'darwin') {
    return { ok: false, fallback: true };
  }
  const addon = loadMacosNativePermissionsAddon();
  if (!addon || typeof addon.evaluateSystemAuth !== 'function') {
    return { ok: false, fallback: true };
  }
  try {
    const result = await addon.evaluateSystemAuth(reason);
    if (result === 'ok') return { ok: true };
    if (result === 'cancelled') return { ok: false, cancelled: true };
    if (result === 'unavailable') return { ok: false, fallback: true };
    return { ok: false, error: 'Authentication failed' };
  } catch (err) {
    return { ok: false, fallback: true, error: err instanceof Error ? err.message : String(err) };
  }
}
