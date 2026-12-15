export interface ResolvedLanServiceEvent {
  instanceName: string;
  host?: string;
  addresses: string[];
  port: number;
  txt: Record<string, string>;
}

export interface LostLanServiceEvent {
  instanceName: string;
}

interface NativeLanDiscoveryModuleShape {
  isAvailable?: () => boolean;
  startDiscovery?: () => boolean;
  stopDiscovery?: () => boolean;
  addListener?: <K extends 'onServiceResolved' | 'onServiceLost'>(
    eventName: K,
    listener: (event: K extends 'onServiceResolved' ? ResolvedLanServiceEvent : LostLanServiceEvent) => void,
  ) => { remove: () => void };
}

let cachedNativeModule: NativeLanDiscoveryModuleShape | null | undefined;

function isReactNativeRuntime(): boolean {
  return typeof navigator !== 'undefined' && (navigator as { product?: string }).product === 'ReactNative';
}

function getNativeModule(): NativeLanDiscoveryModuleShape | null {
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
    cachedNativeModule = requireOptionalNativeModule?.<NativeLanDiscoveryModuleShape>('TideHandLanDiscovery') ?? null;
  } catch {
    cachedNativeModule = null;
  }
  return cachedNativeModule;
}

export function isNativeLanDiscoveryAvailable(): boolean {
  const mod = getNativeModule();
  if (!mod?.startDiscovery) return false;
  try {
    return mod.isAvailable ? Boolean(mod.isAvailable()) : true;
  } catch {
    return false;
  }
}

export function startNativeLanDiscovery(): boolean {
  const mod = getNativeModule();
  if (!mod?.startDiscovery) return false;
  try {
    return Boolean(mod.startDiscovery());
  } catch {
    return false;
  }
}

export function stopNativeLanDiscovery(): boolean {
  const mod = getNativeModule();
  if (!mod?.stopDiscovery) return false;
  try {
    return Boolean(mod.stopDiscovery());
  } catch {
    return false;
  }
}

export function addLanServiceResolvedListener(listener: (event: ResolvedLanServiceEvent) => void): {
  remove: () => void;
} {
  const mod = getNativeModule();
  if (!mod?.addListener) {
    return { remove: () => {} };
  }
  try {
    return mod.addListener('onServiceResolved', listener);
  } catch {
    return { remove: () => {} };
  }
}

export function addLanServiceLostListener(listener: (event: LostLanServiceEvent) => void): { remove: () => void } {
  const mod = getNativeModule();
  if (!mod?.addListener) {
    return { remove: () => {} };
  }
  try {
    return mod.addListener('onServiceLost', listener);
  } catch {
    return { remove: () => {} };
  }
}
