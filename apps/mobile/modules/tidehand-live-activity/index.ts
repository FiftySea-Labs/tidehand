export type LiveActivityStatus = 'running' | 'attention' | 'completed' | 'failed';

export type LiveActivityPhase =
  | 'starting'
  | 'thinking'
  | 'tool'
  | 'responding'
  | 'attention'
  | 'completed'
  | 'failed'
  | 'stale';

export type LiveActivityEntityKind = 'bot' | 'flow' | 'group';

export type LiveActivityAvatarKind = 'image' | 'emoji' | 'initials' | 'brand';

export type LiveActivityProgressMode = 'none' | 'indeterminate' | 'determinate';

export interface LiveActivityPayload {
  cycleId: string;
  status: LiveActivityStatus;
  phase: LiveActivityPhase;
  phaseLabel: string;
  entityKind: LiveActivityEntityKind;
  entityName: string;
  avatarKind: LiveActivityAvatarKind;
  avatarTone: string;
  avatarGlyph: string;
  /** Filename inside the shared App Group `live-activity-avatars/` cache when `avatarKind === 'image'`. */
  avatarFileName?: string;
  detail: string;
  progressMode: LiveActivityProgressMode;
  runningCount: number;
  attentionCount: number;
  stepCompleted: number;
  stepTotal: number;
  deepLink: string;
  startedAtEpochSec: number;
  isStale?: boolean;
  /** Safe generic lock-screen text used on Android `publicVersion` notifications. */
  publicTitle?: string;
  publicBody?: string;
  /** Short chip label for Android 16+ promoted Live Updates (`setShortCriticalText`). */
  shortCriticalText?: string;
}

export interface LiveActivitySupportInfo {
  supported: boolean;
  enabled: boolean;
  promotedSupported: boolean;
  promotedEnabled: boolean;
}

export interface LiveActivityDismissEvent {
  cycleId: string;
}

interface NativeLiveActivityModuleShape {
  getSupportInfo?: () => LiveActivitySupportInfo;
  hasActiveNotification?: () => boolean;
  startOrUpdate?: (payload: LiveActivityPayload) => Promise<boolean>;
  end?: (payload?: Partial<LiveActivityPayload> & { immediate?: boolean }) => Promise<boolean>;
  cacheAvatarImage?: (fileName: string, sourceUri: string) => Promise<string | null>;
  openPromotionSettings?: () => boolean;
  addListener?: (
    eventName: 'onDismissed',
    listener: (event: LiveActivityDismissEvent) => void,
  ) => {
    remove: () => void;
  };
}

let cachedNativeModule: NativeLiveActivityModuleShape | null | undefined;

function isReactNativeRuntime(): boolean {
  return typeof navigator !== 'undefined' && (navigator as { product?: string }).product === 'ReactNative';
}

function getNativeModule(): NativeLiveActivityModuleShape | null {
  if (cachedNativeModule !== undefined) return cachedNativeModule;
  if (!isReactNativeRuntime()) {
    cachedNativeModule = null;
    return null;
  }
  try {
    // Lazy require keeps pure Node unit tests free of native Expo module bindings.
    const { requireOptionalNativeModule } = require('expo-modules-core') as {
      requireOptionalNativeModule?: <T>(name: string) => T | null;
    };
    cachedNativeModule = requireOptionalNativeModule?.<NativeLiveActivityModuleShape>('TideHandLiveActivity') ?? null;
  } catch {
    cachedNativeModule = null;
  }
  return cachedNativeModule;
}

export function getLiveActivitySupportInfo(): LiveActivitySupportInfo {
  const mod = getNativeModule();
  if (!mod?.getSupportInfo) {
    return {
      supported: false,
      enabled: false,
      promotedSupported: false,
      promotedEnabled: false,
    };
  }
  try {
    const info = mod.getSupportInfo();
    return {
      supported: Boolean(info?.supported),
      enabled: Boolean(info?.enabled),
      promotedSupported: Boolean(info?.promotedSupported),
      promotedEnabled: Boolean(info?.promotedEnabled),
    };
  } catch {
    return {
      supported: false,
      enabled: false,
      promotedSupported: false,
      promotedEnabled: false,
    };
  }
}

export function hasActiveNativeLiveActivity(): boolean {
  const mod = getNativeModule();
  if (!mod?.hasActiveNotification) return false;
  try {
    return Boolean(mod.hasActiveNotification());
  } catch {
    return false;
  }
}

export async function startOrUpdateNativeLiveActivity(payload: LiveActivityPayload): Promise<boolean> {
  const mod = getNativeModule();
  if (!mod?.startOrUpdate) return false;
  try {
    return Boolean(await mod.startOrUpdate(payload));
  } catch {
    return false;
  }
}

export async function endNativeLiveActivity(
  payload?: Partial<LiveActivityPayload> & { immediate?: boolean },
): Promise<boolean> {
  const mod = getNativeModule();
  if (!mod?.end) return false;
  try {
    return Boolean(await mod.end(payload ?? { immediate: true }));
  } catch {
    return false;
  }
}

/**
 * Resizes and writes a local custom avatar image into the shared App Group
 * directory so the iOS WidgetKit extension can render it without exceeding the
 * 4 KB ActivityKit ContentState payload budget.
 */
export async function cacheLiveActivityAvatarImage(fileName: string, sourceUri: string): Promise<string | null> {
  const mod = getNativeModule();
  if (!mod?.cacheAvatarImage) return null;
  try {
    const saved = await mod.cacheAvatarImage(fileName, sourceUri);
    return typeof saved === 'string' && saved.trim() ? saved.trim() : null;
  } catch {
    return null;
  }
}

export function openLiveActivityPromotionSettings(): boolean {
  const mod = getNativeModule();
  if (!mod?.openPromotionSettings) return false;
  try {
    return Boolean(mod.openPromotionSettings());
  } catch {
    return false;
  }
}

export function addLiveActivityDismissListener(listener: (event: LiveActivityDismissEvent) => void): {
  remove: () => void;
} {
  const mod = getNativeModule();
  if (!mod?.addListener) {
    return { remove: () => {} };
  }
  try {
    return mod.addListener('onDismissed', listener);
  } catch {
    return { remove: () => {} };
  }
}
