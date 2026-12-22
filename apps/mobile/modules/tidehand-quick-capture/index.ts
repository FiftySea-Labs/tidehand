export interface QuickCaptureWidgetSnapshot {
  defaultProjectId: string | null;
  defaultProjectName: string | null;
  appLockEnabled: boolean;
  todayCaptured: boolean;
  capturedDate?: string | null;
  updatedAt: number;
  locale?: 'en' | 'zh-CN';
}

export interface PendingQuickCaptureIntentEvent {
  url: string;
}

export interface NativeQuickCaptureModuleShape {
  syncWidgetSnapshot?: (json: string) => Promise<boolean>;
  clearWidgetSnapshot?: () => Promise<boolean>;
  consumePendingIntentUrl?: () => Promise<string | null>;
  addListener?: (
    eventName: 'onPendingIntentUrl',
    listener: (event: PendingQuickCaptureIntentEvent) => void,
  ) => { remove: () => void };
}

let cachedNativeModule: NativeQuickCaptureModuleShape | null | undefined;

function isReactNativeRuntime(): boolean {
  return typeof navigator !== 'undefined' && (navigator as { product?: string }).product === 'ReactNative';
}

function getNativeModule(): NativeQuickCaptureModuleShape | null {
  if (cachedNativeModule !== undefined) return cachedNativeModule;
  if (!isReactNativeRuntime()) {
    cachedNativeModule = null;
    return null;
  }
  try {
    // Lazy require keeps pure Node unit tests and older native shells free of binding crashes.
    const { requireOptionalNativeModule } = require('expo-modules-core') as {
      requireOptionalNativeModule?: <T>(name: string) => T | null;
    };
    cachedNativeModule = requireOptionalNativeModule?.<NativeQuickCaptureModuleShape>('TideHandQuickCapture') ?? null;
  } catch {
    cachedNativeModule = null;
  }
  return cachedNativeModule;
}

export function isQuickCaptureNativeAvailable(): boolean {
  return getNativeModule() !== null;
}

/**
 * Syncs minimal non-sensitive quick-capture metadata to iOS App Group UserDefaults
 * (and reloads WidgetKit timelines) or Android SharedPreferences (and refreshes AppWidgets).
 */
export async function syncQuickCaptureWidgetSnapshot(
  snapshot: QuickCaptureWidgetSnapshot,
  nativeOverride?: NativeQuickCaptureModuleShape | null,
): Promise<boolean> {
  const mod = nativeOverride !== undefined ? nativeOverride : getNativeModule();
  if (!mod?.syncWidgetSnapshot) return false;
  try {
    // Strictly allowlist non-sensitive metadata fields — never serialize note or journal content.
    const normalizedCapturedDate =
      typeof snapshot.capturedDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(snapshot.capturedDate.trim())
        ? snapshot.capturedDate.trim()
        : null;
    const safePayload: QuickCaptureWidgetSnapshot = {
      defaultProjectId: snapshot.defaultProjectId ? String(snapshot.defaultProjectId).trim().slice(0, 64) : null,
      defaultProjectName: snapshot.defaultProjectName ? String(snapshot.defaultProjectName).trim().slice(0, 48) : null,
      appLockEnabled: Boolean(snapshot.appLockEnabled),
      todayCaptured: Boolean(snapshot.todayCaptured),
      capturedDate: normalizedCapturedDate,
      updatedAt: Number.isFinite(snapshot.updatedAt) ? Math.floor(snapshot.updatedAt) : Date.now(),
      ...(snapshot.locale ? { locale: snapshot.locale } : {}),
    };
    return Boolean(await mod.syncWidgetSnapshot(JSON.stringify(safePayload)));
  } catch {
    return false;
  }
}

/**
 * Clears all persisted widget snapshot metadata on host unpair, revocation, or ACL downgrade.
 */
export async function clearQuickCaptureWidgetSnapshot(
  nativeOverride?: NativeQuickCaptureModuleShape | null,
): Promise<boolean> {
  const mod = nativeOverride !== undefined ? nativeOverride : getNativeModule();
  if (!mod?.clearWidgetSnapshot) return false;
  try {
    return Boolean(await mod.clearWidgetSnapshot());
  } catch {
    return false;
  }
}

/**
 * Atomically consumes a pending Siri AppIntent deep link captured natively during cold start
 * or foreground handoff. Returns `null` when no pending intent URL is queued.
 */
export async function consumePendingQuickCaptureIntentUrl(
  nativeOverride?: NativeQuickCaptureModuleShape | null,
): Promise<string | null> {
  const mod = nativeOverride !== undefined ? nativeOverride : getNativeModule();
  if (!mod?.consumePendingIntentUrl) return null;
  try {
    const raw = await mod.consumePendingIntentUrl();
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    return trimmed || null;
  } catch {
    return null;
  }
}

/**
 * Subscribes to warm-start Siri AppIntent deep-link events emitted by `TideHandQuickCaptureModule`.
 */
export function addQuickCapturePendingIntentListener(
  listener: (event: PendingQuickCaptureIntentEvent) => void,
  nativeOverride?: NativeQuickCaptureModuleShape | null,
): { remove: () => void } {
  const mod = nativeOverride !== undefined ? nativeOverride : getNativeModule();
  if (!mod?.addListener) {
    return { remove: () => {} };
  }
  try {
    return mod.addListener('onPendingIntentUrl', listener);
  } catch {
    return { remove: () => {} };
  }
}
