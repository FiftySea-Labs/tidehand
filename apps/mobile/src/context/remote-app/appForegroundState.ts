export type EffectiveAppState = 'active' | 'inactive' | 'background' | 'unknown' | 'extension';

export const DEFAULT_FOREGROUND_RECONCILE_GRACE_MS = 500;

export interface AppForegroundStateController {
  getState(): EffectiveAppState;
  subscribe(listener: (nextState: EffectiveAppState) => void): () => void;
  notifyForegroundInteraction(): boolean;
  dispose(): void;
}

function normalizeRawAppState(raw: string | undefined): EffectiveAppState {
  if (raw === 'active' || raw === 'inactive' || raw === 'background' || raw === 'extension') {
    return raw;
  }
  return 'unknown';
}

/**
 * Wraps OS `AppState` with a foreground interaction reconciliation hook so binaries
 * stuck in `'background'` after an iOS UIScene cold background launch recover cleanly
 * as soon as the user interacts, while ignoring transient touches within `graceMs`
 * of backgrounding (such as a swipe-home gesture).
 */
export function createAppForegroundStateController(options?: {
  initialState?: string;
  graceMs?: number;
  now?: () => number;
  subscribeOs?: (listener: (nextState: string) => void) => () => void;
}): AppForegroundStateController {
  const graceMs = options?.graceMs ?? DEFAULT_FOREGROUND_RECONCILE_GRACE_MS;
  const now = options?.now ?? Date.now;
  const listeners = new Set<(nextState: EffectiveAppState) => void>();

  let effectiveState: EffectiveAppState = normalizeRawAppState(options?.initialState ?? 'active');
  let lastNonActiveAt = effectiveState === 'active' ? 0 : now() - graceMs;

  const emitIfChanged = (nextState: EffectiveAppState) => {
    if (nextState === effectiveState) return;
    effectiveState = nextState;
    for (const listener of [...listeners]) {
      listener(nextState);
    }
  };

  const unsubOs =
    options?.subscribeOs?.((rawNext) => {
      const next = normalizeRawAppState(rawNext);
      if (next !== 'active') {
        lastNonActiveAt = now();
      }
      emitIfChanged(next);
    }) ?? (() => {});

  return {
    getState(): EffectiveAppState {
      return effectiveState;
    },

    subscribe(listener: (nextState: EffectiveAppState) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    notifyForegroundInteraction(): boolean {
      if (effectiveState === 'active') return false;
      if (now() - lastNonActiveAt < graceMs) return false;
      emitIfChanged('active');
      return true;
    },

    dispose(): void {
      unsubOs();
      listeners.clear();
    },
  };
}

let sharedController: AppForegroundStateController | null = null;

function getSharedAppForegroundController(): AppForegroundStateController {
  if (sharedController) return sharedController;
  let initialState: string = 'active';
  let subscribeOs: ((listener: (nextState: string) => void) => () => void) | undefined;

  try {
    // Lazy require avoids loading React Native Flow sources in pure Node unit tests.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require('react-native') as {
      AppState?: {
        currentState?: string;
        addEventListener?: (type: 'change', listener: (next: string) => void) => { remove(): void };
      };
    };
    if (rn?.AppState) {
      initialState = rn.AppState.currentState ?? 'active';
      subscribeOs = (listener) => {
        const sub = rn.AppState?.addEventListener?.('change', listener);
        return () => sub?.remove?.();
      };
    }
  } catch {
    // Pure Node environment without React Native bridge.
  }

  sharedController = createAppForegroundStateController({
    initialState,
    subscribeOs,
  });
  return sharedController;
}

export function getEffectiveAppState(): EffectiveAppState {
  return getSharedAppForegroundController().getState();
}

export function subscribeEffectiveAppState(listener: (nextState: EffectiveAppState) => void): () => void {
  return getSharedAppForegroundController().subscribe(listener);
}

export function notifyForegroundInteraction(): boolean {
  return getSharedAppForegroundController().notifyForegroundInteraction();
}

/**
 * Subscribes to OS low-memory warnings (`AppState` `'memoryWarning'`) through the
 * centralized `appForegroundState` facade so direct `AppState.addEventListener` calls
 * stay confined to this module.
 */
export function subscribeMemoryWarning(listener: () => void): () => void {
  try {
    const rn = require('react-native') as {
      AppState?: {
        addEventListener?: (type: string, fn: () => void) => { remove?: () => void };
      };
    };
    const sub = rn?.AppState?.addEventListener?.('memoryWarning', listener);
    return () => sub?.remove?.();
  } catch {
    return () => {};
  }
}
