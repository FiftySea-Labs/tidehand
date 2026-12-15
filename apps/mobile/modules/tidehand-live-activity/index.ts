export type LiveActivityStatus = 'running' | 'attention' | 'completed' | 'failed';

export interface LiveActivityPayload {
  cycleId: string;
  status: LiveActivityStatus;
  entityName: string;
  detail: string;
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
  startOrUpdate?: (payload: LiveActivityPayload) => Promise<boolean>;
  end?: (payload?: Partial<LiveActivityPayload> & { immediate?: boolean }) => Promise<boolean>;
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
