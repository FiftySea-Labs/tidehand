/**
 * Monotonic request-sequence & manual-override guard for mobile conversation switching.
 *
 * Prevents two classes of session-selection regressions across BOT and Group chat screens:
 * 1. Route initialization effects re-running with a stale `initialSessionParam` after the
 *    user has manually switched, created, or forked a conversation.
 * 2. Out-of-order async responses (e.g., initial load or switch A resolving after switch B)
 *    overwriting the user's latest selected session.
 */
export interface RouteInitDecision {
  /** Monotonic sequence number for this route load; pass to `isCurrent` / `markInitSettled`. */
  seq: number;
  /** True when the route target (`entityId::initialSessionParam`) changed from the previous one. */
  routeChanged: boolean;
}

export interface SessionSwitchGuard {
  /**
   * Begins an initial load for `routeKey` (typically `${entityId}::${initialSessionParam ?? ''}`).
   * Returns `null` if the same route was already settled or overridden by a manual switch/create/fork.
   * When `routeKey` changes, resets manual override and returns a fresh sequence token.
   */
  beginRouteInit(routeKey: string): RouteInitDecision | null;
  /**
   * Marks an initial route load as settled once its response applies, preventing duplicate
   * re-initialization for the same `routeKey` while still allowing StrictMode remounts before settlement.
   */
  markInitSettled(seq: number, routeKey: string): void;
  /**
   * Starts a user-initiated switch, creation, or fork. Locks out stale route init for the current
   * `routeKey` and invalidates any earlier in-flight load or switch request.
   */
  beginManualSwitch(): number;
  /** Returns true iff `seq` is still the active, non-superseded request. */
  isCurrent(seq: number): boolean;
  /** Invalidates any currently in-flight request without changing the route key (e.g., unmount). */
  invalidate(): void;
}

export function createSessionSwitchGuard(): SessionSwitchGuard {
  let seq = 0;
  let currentRouteKey: string | null = null;
  let settledInitRouteKey: string | null = null;
  let manualOverride = false;

  return {
    beginRouteInit(routeKey: string): RouteInitDecision | null {
      const routeChanged = currentRouteKey !== routeKey;
      if (!routeChanged && (manualOverride || settledInitRouteKey === routeKey)) {
        return null;
      }
      if (routeChanged) {
        currentRouteKey = routeKey;
        settledInitRouteKey = null;
        manualOverride = false;
      }
      seq += 1;
      return { seq, routeChanged };
    },

    markInitSettled(requestSeq: number, routeKey: string): void {
      if (requestSeq === seq && currentRouteKey === routeKey) {
        settledInitRouteKey = routeKey;
      }
    },

    beginManualSwitch(): number {
      manualOverride = true;
      seq += 1;
      return seq;
    },

    isCurrent(requestSeq: number): boolean {
      return requestSeq === seq;
    },

    invalidate(): void {
      seq += 1;
    },
  };
}
