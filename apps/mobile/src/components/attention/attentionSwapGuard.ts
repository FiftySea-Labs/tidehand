import { useCallback, useEffect, useRef, useState } from 'react';

export const ATTENTION_SWAP_GUARD_MS = 500;

export interface AttentionSwapGuardTrackerOptions {
  readonly guardWindowMs?: number;
  readonly now?: () => number;
}

export interface AttentionSwapGuardCardScope {
  observeItem: (itemId: string, isPending?: boolean) => number;
  isBlockedNow: (itemId?: string) => boolean;
}

export interface AttentionSwapGuardTracker {
  recordDecisionSubmitted: (itemId?: string) => void;
  createCardScope: () => AttentionSwapGuardCardScope;
  reset: () => void;
}

/**
 * Pure deterministic controller for the 500ms attention card-swap early-tap guard on Mobile.
 *
 * Invariants:
 * 1. Never blocks the very first initial mount of an isolated single card when no
 *    decision on a different card was submitted in the last `500ms`.
 * 2. Arms a `500ms` guard window whenever:
 *    (a) a mounted card transitions from a previous pending `itemId` to a different `itemId`, OR
 *    (b) another attention decision (`decidedItemId !== itemId`) was submitted within the last `500ms`.
 */
export function createAttentionSwapGuardTracker(
  options: AttentionSwapGuardTrackerOptions = {},
): AttentionSwapGuardTracker {
  const guardWindowMs = options.guardWindowMs ?? ATTENTION_SWAP_GUARD_MS;
  const readNow = options.now ?? (() => Date.now());
  let lastDecisionSubmittedAt = 0;
  let lastDecisionItemId: string | undefined;

  function activeRecentCrossItemDecisionAt(currentItemId: string | undefined, now: number): number {
    if (lastDecisionSubmittedAt <= 0) return 0;
    if (lastDecisionItemId !== undefined && currentItemId !== undefined && lastDecisionItemId === currentItemId) {
      return 0;
    }
    const sinceDecision = now - lastDecisionSubmittedAt;
    return sinceDecision >= 0 && sinceDecision < guardWindowMs ? lastDecisionSubmittedAt : 0;
  }

  return {
    recordDecisionSubmitted(itemId?: string) {
      lastDecisionSubmittedAt = readNow();
      lastDecisionItemId = itemId;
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
          return activeRecentCrossItemDecisionAt(itemId ?? prevItemId, now) > 0;
        },
      };
    },
    reset() {
      lastDecisionSubmittedAt = 0;
      lastDecisionItemId = undefined;
    },
  };
}

const defaultMobileSwapTracker = createAttentionSwapGuardTracker();

/**
 * React hook exposing `isSwapGuardActive`, synchronous `isSwapGuardBlocked()`,
 * and `recordDecisionSubmitted()` for Mobile `AttentionCard`.
 */
export function useAttentionSwapGuard(
  itemId: string,
  isPending = true,
  tracker: AttentionSwapGuardTracker = defaultMobileSwapTracker,
): {
  isSwapGuardActive: boolean;
  isSwapGuardBlocked: () => boolean;
  recordDecisionSubmitted: () => void;
} {
  const scopeRef = useRef<AttentionSwapGuardCardScope | null>(null);
  if (scopeRef.current === null) {
    scopeRef.current = tracker.createCardScope();
  }
  const [, setExpiryTick] = useState(0);

  const remainingMs = scopeRef.current.observeItem(itemId, isPending);
  const isSwapGuardActive = remainingMs > 0;

  useEffect(() => {
    if (remainingMs <= 0) return undefined;
    const timer = setTimeout(() => {
      setExpiryTick((tick) => tick + 1);
    }, remainingMs + 2);
    return () => clearTimeout(timer);
  }, [itemId, isPending, remainingMs]);

  const isSwapGuardBlocked = useCallback(() => {
    return (scopeRef.current?.isBlockedNow(itemId) ?? false) || remainingMs > 0;
  }, [itemId, remainingMs]);

  const recordDecisionSubmitted = useCallback(() => {
    tracker.recordDecisionSubmitted(itemId);
    setExpiryTick((tick) => tick + 1);
  }, [itemId, tracker]);

  return {
    isSwapGuardActive,
    isSwapGuardBlocked,
    recordDecisionSubmitted,
  };
}
