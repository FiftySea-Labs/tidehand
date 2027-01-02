import { createEffect, createMemo, createSignal, onCleanup } from 'solid-js';

export const ATTENTION_SWAP_GUARD_MS = 500;

export interface AttentionSwapGuardTrackerOptions {
  readonly guardWindowMs?: number;
  readonly now?: () => number;
}

export interface AttentionDecisionHostLike {
  readonly isConnected: boolean;
}

export interface AttentionSwapGuardCardScope {
  /**
   * Observes the current `itemId` for a mounted card instance and returns the remaining
   * guard duration in milliseconds (`0` when clicks should be allowed immediately).
   */
  observeItem: (itemId: string, isPending?: boolean) => number;
  /** Synchronous check valid even within the same tick as `recordDecisionSubmitted()`. */
  isBlockedNow: (itemId?: string) => boolean;
}

export interface AttentionSwapGuardTracker {
  recordDecisionSubmitted: (itemId?: string, hostContainer?: AttentionDecisionHostLike | null) => void;
  createCardScope: () => AttentionSwapGuardCardScope;
  reset: () => void;
}

/**
 * Pure deterministic controller for the 500ms attention card-swap early-tap guard.
 *
 * Invariants:
 * 1. Does NOT block the very first initial mount of an isolated single card when no
 *    decision on a different card was submitted in the last `500ms` within a still-mounted surface.
 * 2. Arms a `500ms` guard window whenever:
 *    (a) a mounted card transitions from a previous pending `itemId` to a different `itemId`, OR
 *    (b) another attention decision (`decidedItemId !== itemId`) was submitted within the last `500ms`
 *        on a host surface that remains connected to the document.
 */
export function createAttentionSwapGuardTracker(
  options: AttentionSwapGuardTrackerOptions = {},
): AttentionSwapGuardTracker {
  const guardWindowMs = options.guardWindowMs ?? ATTENTION_SWAP_GUARD_MS;
  const readNow = options.now ?? (() => Date.now());
  let lastDecisionSubmittedAt = 0;
  let lastDecisionItemId: string | undefined;
  let lastDecisionContainer: AttentionDecisionHostLike | null | undefined;

  function activeRecentCrossItemDecisionAt(currentItemId: string | undefined, now: number): number {
    if (lastDecisionSubmittedAt <= 0) return 0;
    if (lastDecisionContainer && !lastDecisionContainer.isConnected) {
      lastDecisionSubmittedAt = 0;
      lastDecisionItemId = undefined;
      lastDecisionContainer = undefined;
      return 0;
    }
    if (lastDecisionItemId !== undefined && currentItemId !== undefined && lastDecisionItemId === currentItemId) {
      return 0;
    }
    const sinceDecision = now - lastDecisionSubmittedAt;
    return sinceDecision >= 0 && sinceDecision < guardWindowMs ? lastDecisionSubmittedAt : 0;
  }

  return {
    recordDecisionSubmitted(itemId?: string, hostContainer?: AttentionDecisionHostLike | null) {
      lastDecisionSubmittedAt = readNow();
      lastDecisionItemId = itemId;
      lastDecisionContainer = hostContainer;
    },
    createCardScope(): AttentionSwapGuardCardScope {
      let prevItemId: string | undefined;
      let armedUntilMs = 0;

      return {
        observeItem(itemId: string, isPending = true): number {
          const now = readNow();
          const swappedFromPrevious = prevItemId !== undefined && prevItemId !== itemId;
          prevItemId = itemId;

          if (!isPending) {
            armedUntilMs = 0;
            return 0;
          }

          if (swappedFromPrevious) {
            armedUntilMs = Math.max(armedUntilMs, now + guardWindowMs);
          }
          const recentDecisionAt = activeRecentCrossItemDecisionAt(itemId, now);
          if (recentDecisionAt > 0) {
            armedUntilMs = Math.max(armedUntilMs, recentDecisionAt + guardWindowMs);
          }

          return Math.max(0, armedUntilMs - now);
        },
        isBlockedNow(itemId?: string): boolean {
          const now = readNow();
          if (armedUntilMs > now) return true;
          const targetId = itemId ?? prevItemId;
          return activeRecentCrossItemDecisionAt(targetId, now) > 0;
        },
      };
    },
    reset() {
      lastDecisionSubmittedAt = 0;
      lastDecisionItemId = undefined;
      lastDecisionContainer = undefined;
    },
  };
}

const defaultDesktopSwapTracker = createAttentionSwapGuardTracker();

/**
 * Reactive SolidJS 2 hook exposing `isSwapGuardActive()` and synchronous `isSwapGuardBlocked()`
 * for `AttentionCardView`, clearing automatically via `setTimeout` once the 500ms window expires.
 */
export function createAttentionSwapGuard(
  itemId: () => string,
  isPending: () => boolean = () => true,
  getHostContainer?: () => AttentionDecisionHostLike | null | undefined,
  tracker: AttentionSwapGuardTracker = defaultDesktopSwapTracker,
): {
  isSwapGuardActive: () => boolean;
  isSwapGuardBlocked: () => boolean;
  recordDecisionSubmitted: () => void;
} {
  const scope = tracker.createCardScope();
  const [expiryTick, setExpiryTick] = createSignal(0);

  const remainingMs = createMemo(() => {
    expiryTick();
    return scope.observeItem(itemId(), isPending());
  });

  createEffect(remainingMs, (remaining) => {
    if (remaining <= 0) return;
    const timer = setTimeout(() => {
      setExpiryTick((tick) => tick + 1);
    }, remaining + 2);
    return () => clearTimeout(timer);
  });

  onCleanup(() => {
    setExpiryTick(0);
  });

  return {
    isSwapGuardActive: () => remainingMs() > 0,
    isSwapGuardBlocked: () => remainingMs() > 0 || scope.isBlockedNow(itemId()),
    recordDecisionSubmitted: () => {
      tracker.recordDecisionSubmitted(itemId(), getHostContainer?.());
      setExpiryTick((tick) => tick + 1);
    },
  };
}
