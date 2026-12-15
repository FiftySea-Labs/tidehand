/**
 * Pure platform-agnostic state machine for the Mobile chat "Scroll to bottom" button
 * shared across 1:1 BOT conversations and multi-BOT Group Chats.
 *
 * Uses hysteresis thresholds (show > 200px, hide <= 72px), short-conversation guards,
 * initial-settlement suppression, programmatic jump guards with user-drag cancellation,
 * and tail-key-based new activity detection so prepending older history never triggers
 * false unread indicators.
 */

export const MOBILE_SCROLL_TO_BOTTOM_SHOW_THRESHOLD_PX = 200;
export const MOBILE_SCROLL_TO_BOTTOM_HIDE_THRESHOLD_PX = 72;
export const MOBILE_SCROLL_TO_BOTTOM_SETTLE_TOLERANCE_PX = 32;
export const MOBILE_SCROLL_TO_BOTTOM_JUMP_GUARD_MS = 900;
export const MOBILE_SCROLL_TO_BOTTOM_MAX_VERIFY_RETRIES = 2;
export const MOBILE_SCROLL_TO_BOTTOM_DEFAULT_NEAR_BOTTOM_PX = 96;

export interface MobileScrollMetrics {
  readonly offsetY: number;
  readonly contentHeight: number;
  readonly viewportHeight: number;
}

export interface MobileScrollToBottomSnapshot {
  /** True when the floating button should be shown (takes temporary suppression into account). */
  readonly visible: boolean;
  /** True when new messages arrived at the tail or streaming is active while away from bottom. */
  readonly hasNewActivity: boolean;
  /** Logical away-from-bottom state preserved across temporary overlay suppression. */
  readonly awayFromBottom: boolean;
}

export interface MobileScrollToBottomOptions {
  readonly showThresholdPx?: number;
  readonly hideThresholdPx?: number;
  readonly settleTolerancePx?: number;
  readonly jumpGuardMs?: number;
  readonly maxVerifyRetries?: number;
  readonly nearBottomThresholdPx?: number;
}

export interface MobileScrollToBottomTracker {
  getSnapshot(): MobileScrollToBottomSnapshot;
  onSessionChange(sessionKey: string | undefined): boolean;
  onScroll(
    metrics: MobileScrollMetrics,
    options?: {
      readonly isInitialSettling?: boolean;
      readonly nowMs?: number;
    },
  ): { readonly nearBottom: boolean; readonly changed: boolean };
  onUserDragStart(): boolean;
  onProgrammaticJumpAway(): boolean;
  onTailUpdate(input: { readonly tailKey: string | undefined; readonly isStreaming: boolean }): boolean;
  onJumpToBottom(nowMs?: number): boolean;
  setSuppressed(suppressed: boolean): boolean;
  evaluateJumpVerify(nowMs?: number): 'retry' | 'done';
  isJumpGuardActive(nowMs?: number): boolean;
}

export const EMPTY_MOBILE_SCROLL_TO_BOTTOM_SNAPSHOT: MobileScrollToBottomSnapshot = Object.freeze({
  visible: false,
  hasNewActivity: false,
  awayFromBottom: false,
});

function isValidMetrics(metrics: MobileScrollMetrics): boolean {
  return (
    Number.isFinite(metrics.offsetY) &&
    Number.isFinite(metrics.contentHeight) &&
    Number.isFinite(metrics.viewportHeight) &&
    metrics.contentHeight > 0 &&
    metrics.viewportHeight > 0
  );
}

export function createMobileScrollToBottomTracker(
  options: MobileScrollToBottomOptions = {},
): MobileScrollToBottomTracker {
  const showThresholdPx = options.showThresholdPx ?? MOBILE_SCROLL_TO_BOTTOM_SHOW_THRESHOLD_PX;
  const hideThresholdPx = options.hideThresholdPx ?? MOBILE_SCROLL_TO_BOTTOM_HIDE_THRESHOLD_PX;
  const settleTolerancePx = options.settleTolerancePx ?? MOBILE_SCROLL_TO_BOTTOM_SETTLE_TOLERANCE_PX;
  const jumpGuardMs = options.jumpGuardMs ?? MOBILE_SCROLL_TO_BOTTOM_JUMP_GUARD_MS;
  const maxVerifyRetries = options.maxVerifyRetries ?? MOBILE_SCROLL_TO_BOTTOM_MAX_VERIFY_RETRIES;
  const nearBottomThresholdPx = options.nearBottomThresholdPx ?? MOBILE_SCROLL_TO_BOTTOM_DEFAULT_NEAR_BOTTOM_PX;

  let activeSessionKey: string | undefined;
  let awayFromBottom = false;
  let hasNewActivity = false;
  let suppressed = false;
  let streamingActive = false;
  let lastTailKey: string | undefined;
  let lastDistanceFromBottom = 0;
  let hasMeasuredScroll = false;
  let jumpActive = false;
  let jumpingUntilMs = 0;
  let verifyRetries = 0;

  let snapshot: MobileScrollToBottomSnapshot = EMPTY_MOBILE_SCROLL_TO_BOTTOM_SNAPSHOT;

  function syncSnapshot(): boolean {
    const nextVisible = awayFromBottom && !suppressed;
    const nextHasNewActivity = awayFromBottom && hasNewActivity;
    if (
      snapshot.visible === nextVisible &&
      snapshot.hasNewActivity === nextHasNewActivity &&
      snapshot.awayFromBottom === awayFromBottom
    ) {
      return false;
    }
    snapshot = Object.freeze({
      visible: nextVisible,
      hasNewActivity: nextHasNewActivity,
      awayFromBottom,
    });
    return true;
  }

  function clearJumpGuard(): void {
    jumpActive = false;
    jumpingUntilMs = 0;
    verifyRetries = 0;
  }

  return {
    getSnapshot() {
      return snapshot;
    },

    onSessionChange(sessionKey) {
      if (sessionKey === activeSessionKey) {
        return false;
      }
      activeSessionKey = sessionKey;
      awayFromBottom = false;
      hasNewActivity = false;
      streamingActive = false;
      lastTailKey = undefined;
      lastDistanceFromBottom = 0;
      hasMeasuredScroll = false;
      clearJumpGuard();
      return syncSnapshot();
    },

    onScroll(metrics, scrollOpts) {
      const nowMs = scrollOpts?.nowMs ?? Date.now();
      if (!isValidMetrics(metrics)) {
        return { nearBottom: !awayFromBottom, changed: false };
      }

      const maxScrollable = Math.max(0, metrics.contentHeight - metrics.viewportHeight);
      const clampedOffset = Math.max(0, metrics.offsetY);
      const distanceFromBottom = Math.max(0, maxScrollable - clampedOffset);
      lastDistanceFromBottom = distanceFromBottom;
      hasMeasuredScroll = true;

      if (scrollOpts?.isInitialSettling) {
        awayFromBottom = false;
        hasNewActivity = false;
        clearJumpGuard();
        return { nearBottom: true, changed: syncSnapshot() };
      }

      // Short conversations never show a scroll-to-bottom affordance.
      if (maxScrollable <= showThresholdPx) {
        awayFromBottom = false;
        hasNewActivity = false;
        clearJumpGuard();
        return { nearBottom: true, changed: syncSnapshot() };
      }

      if (jumpActive) {
        if (distanceFromBottom <= settleTolerancePx) {
          clearJumpGuard();
          awayFromBottom = false;
          hasNewActivity = false;
          return { nearBottom: true, changed: syncSnapshot() };
        }
        if (nowMs < jumpingUntilMs) {
          // Ignore intermediate scroll events while smooth scroll-to-bottom is in flight.
          return { nearBottom: true, changed: syncSnapshot() };
        }
        clearJumpGuard();
      }

      if (!awayFromBottom) {
        if (distanceFromBottom > showThresholdPx) {
          awayFromBottom = true;
          if (streamingActive) {
            hasNewActivity = true;
          }
        }
      } else if (distanceFromBottom <= hideThresholdPx) {
        awayFromBottom = false;
        hasNewActivity = false;
      }

      const nearBottom = distanceFromBottom < nearBottomThresholdPx;
      return { nearBottom, changed: syncSnapshot() };
    },

    onUserDragStart() {
      if (!jumpActive) {
        return false;
      }
      clearJumpGuard();
      return syncSnapshot();
    },

    onProgrammaticJumpAway() {
      if (!jumpActive) {
        return false;
      }
      clearJumpGuard();
      return syncSnapshot();
    },

    onTailUpdate({ tailKey, isStreaming }) {
      const prevTailKey = lastTailKey;
      lastTailKey = tailKey;
      streamingActive = isStreaming;

      if (!awayFromBottom || jumpActive) {
        if (hasNewActivity) {
          hasNewActivity = false;
          return syncSnapshot();
        }
        return false;
      }

      const tailAppended = Boolean(prevTailKey && tailKey && tailKey !== prevTailKey);
      if (tailAppended || isStreaming) {
        hasNewActivity = true;
        return syncSnapshot();
      }
      return false;
    },

    onJumpToBottom(nowMs = Date.now()) {
      awayFromBottom = false;
      hasNewActivity = false;
      jumpActive = true;
      jumpingUntilMs = nowMs + jumpGuardMs;
      verifyRetries = 0;
      return syncSnapshot();
    },

    setSuppressed(nextSuppressed) {
      if (suppressed === nextSuppressed) {
        return false;
      }
      suppressed = nextSuppressed;
      return syncSnapshot();
    },

    evaluateJumpVerify(nowMs = Date.now()) {
      if (!jumpActive) {
        return 'done';
      }
      if (nowMs > jumpingUntilMs) {
        clearJumpGuard();
        return 'done';
      }
      if (!hasMeasuredScroll || lastDistanceFromBottom <= settleTolerancePx) {
        clearJumpGuard();
        return 'done';
      }
      if (verifyRetries >= maxVerifyRetries) {
        clearJumpGuard();
        return 'done';
      }
      verifyRetries += 1;
      return 'retry';
    },

    isJumpGuardActive(nowMs = Date.now()) {
      if (!jumpActive) return false;
      if (nowMs > jumpingUntilMs) {
        clearJumpGuard();
        return false;
      }
      return true;
    },
  };
}
