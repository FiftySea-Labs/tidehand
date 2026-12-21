/**
 * Coordinated background memory pressure handler for Mobile (iOS `memoryWarning`
 * and optional Android `ComponentCallbacks2.onTrimMemory`).
 *
 * Strictly preserves:
 * - currently viewed / active sessions,
 * - sessions with active streaming runs, and
 * - sessions with unsent `durableOutbox` entries.
 */

export const MEMORY_PRESSURE_TRIM_TTL_MS = 30_000;
export const MEMORY_PRESSURE_COOLDOWN_MS = 5 * 60_000;

export interface MemoryPressureNativeBridge {
  consumeTrim?: (trimId: number) => boolean;
}

export interface MemoryPressureControllerDeps {
  now?: () => number;
  getAppState: () => 'active' | 'inactive' | 'background';
  onEvict: () => void;
  nativeBridge?: MemoryPressureNativeBridge | null;
  cooldownMs?: number;
  pendingTtlMs?: number;
}

export interface MobileMemoryPressureController {
  /** Called immediately when iOS fires `memoryWarning` (evicts subject to cooldown). */
  onMemoryWarning: () => boolean;
  /**
   * Called when Android reports `ComponentCallbacks2.onTrimMemory(level >= BACKGROUND)`.
   * If JS `AppState` is not yet `'background'`, buffers the signal for up to `pendingTtlMs`
   * until `onAppStateChange('background')` confirms backgrounding.
   */
  onBackgroundTrimSignal: (trimId?: number) => boolean;
  /** Called on every effective `AppState` transition. */
  onAppStateChange: (nextState: 'active' | 'inactive' | 'background') => boolean;
}

export function createMobileMemoryPressureController(
  deps: MemoryPressureControllerDeps,
): MobileMemoryPressureController {
  const now = deps.now ?? (() => Date.now());
  const cooldownMs = deps.cooldownMs ?? MEMORY_PRESSURE_COOLDOWN_MS;
  const pendingTtlMs = deps.pendingTtlMs ?? MEMORY_PRESSURE_TRIM_TTL_MS;

  let lastEvictAt = Number.NEGATIVE_INFINITY;
  let pendingTrim: { id?: number; receivedAt: number } | null = null;

  const canEvict = (ts: number): boolean => ts - lastEvictAt >= cooldownMs;

  const runEviction = (ts: number, trimId?: number): boolean => {
    if (!canEvict(ts)) return false;
    if (trimId !== undefined && deps.nativeBridge?.consumeTrim) {
      if (!deps.nativeBridge.consumeTrim(trimId)) return false;
    }
    lastEvictAt = ts;
    deps.onEvict();
    return true;
  };

  return {
    onMemoryWarning() {
      const ts = now();
      pendingTrim = null;
      return runEviction(ts);
    },

    onBackgroundTrimSignal(trimId) {
      const ts = now();
      if (deps.getAppState() === 'background') {
        pendingTrim = null;
        return runEviction(ts, trimId);
      }
      pendingTrim = { id: trimId, receivedAt: ts };
      return false;
    },

    onAppStateChange(nextState) {
      if (nextState === 'active') {
        // Drop any stale background trim request once the user returns to foreground.
        pendingTrim = null;
        return false;
      }
      if (nextState !== 'background' || !pendingTrim) {
        return false;
      }
      const ts = now();
      const pending = pendingTrim;
      pendingTrim = null;
      if (ts - pending.receivedAt > pendingTtlMs) {
        return false;
      }
      return runEviction(ts, pending.id);
    },
  };
}

/**
 * Pure selector returning a pruned copy of `messagesBySession` with all idle sessions removed
 * while preserving every session in `protectedSessionIds`.
 */
export function pruneIdleSessionMessages<T>(
  messagesBySession: Record<string, T>,
  protectedSessionIds: ReadonlySet<string>,
): { next: Record<string, T>; evictedCount: number } {
  let evictedCount = 0;
  const next: Record<string, T> = {};
  for (const [sessionId, messages] of Object.entries(messagesBySession)) {
    if (protectedSessionIds.has(sessionId)) {
      next[sessionId] = messages;
    } else {
      evictedCount += 1;
    }
  }
  return {
    next: evictedCount > 0 ? next : messagesBySession,
    evictedCount,
  };
}
