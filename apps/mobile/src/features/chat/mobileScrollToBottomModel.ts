/**
 * Pure platform-agnostic state machine for the Mobile chat "Scroll to bottom" button
 * shared across 1:1 BOT conversations and multi-BOT Group Chats.
 *
 * Uses hysteresis thresholds (show > 200px, hide <= 72px), short-conversation guards,
 * initial-settlement suppression, keyboard viewport-shrink suppression, programmatic
 * jump guards with minimum animation delay, post-landing tail-expansion verification,
 * immediate user-drag cancellation, and tail-key-based new activity detection so
 * prepending older history never triggers false unread indicators.
 */

export const MOBILE_SCROLL_TO_BOTTOM_SHOW_THRESHOLD_PX = 200;
export const MOBILE_SCROLL_TO_BOTTOM_HIDE_THRESHOLD_PX = 72;
export const MOBILE_SCROLL_TO_BOTTOM_SETTLE_TOLERANCE_PX = 32;
export const MOBILE_SCROLL_TO_BOTTOM_JUMP_GUARD_MS = 900;
export const MOBILE_SCROLL_TO_BOTTOM_POST_LAND_SETTLE_MS = 320;
export const MOBILE_SCROLL_TO_BOTTOM_KEYBOARD_GUARD_MS = 350;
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
  readonly postLandSettleMs?: number;
  readonly keyboardGuardMs?: number;
  readonly maxVerifyRetries?: number;
  readonly nearBottomThresholdPx?: number;
}

export type MobileJumpVerifyResult = 'wait' | 'retry' | 'done';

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
  onContentSizeChange(contentHeight: number, nowMs?: number): void;
  onUserDragStart(): boolean;
  onProgrammaticJumpAway(): boolean;
  onKeyboardOpenFollow(nowMs?: number, durationMs?: number): boolean;
  onTailUpdate(input: { readonly tailKey: string | undefined; readonly isStreaming: boolean }): boolean;
  onJumpToBottom(nowMs?: number, options?: { readonly verifyDelayMs?: number }): boolean;
  onClearActivity(): boolean;
  shouldScrollOnUserSend(): boolean;
  setSuppressed(suppressed: boolean): boolean;
  evaluateJumpVerify(nowMs?: number): MobileJumpVerifyResult;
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
  const postLandSettleMs = options.postLandSettleMs ?? MOBILE_SCROLL_TO_BOTTOM_POST_LAND_SETTLE_MS;
  const defaultKeyboardGuardMs = options.keyboardGuardMs ?? MOBILE_SCROLL_TO_BOTTOM_KEYBOARD_GUARD_MS;
  const maxVerifyRetries = options.maxVerifyRetries ?? MOBILE_SCROLL_TO_BOTTOM_MAX_VERIFY_RETRIES;
  const nearBottomThresholdPx = options.nearBottomThresholdPx ?? MOBILE_SCROLL_TO_BOTTOM_DEFAULT_NEAR_BOTTOM_PX;

  let activeSessionKey: string | undefined;
  let awayFromBottom = false;
  let hasNewActivity = false;
  let suppressed = false;
  let streamingActive = false;
  let lastTailKey: string | undefined;
  let lastOffsetY = 0;
  let lastContentHeight = 0;
  let lastViewportHeight = 0;
  let lastDistanceFromBottom = 0;
  let hasMeasuredScroll = false;
  let jumpActive = false;
  let jumpingUntilMs = 0;
  let verifyEarliestAtMs = 0;
  let landedAtMs = 0;
  let verifyRetries = 0;
  let keyboardGuardUntilMs = 0;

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
    verifyEarliestAtMs = 0;
    landedAtMs = 0;
    verifyRetries = 0;
  }

  function isJumpWindowExpired(nowMs: number): boolean {
    if (!jumpActive) return true;
    if (nowMs > jumpingUntilMs) return true;
    if (landedAtMs > 0 && lastDistanceFromBottom <= settleTolerancePx && nowMs >= landedAtMs + postLandSettleMs) {
      return true;
    }
    return false;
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
      lastOffsetY = 0;
      lastContentHeight = 0;
      lastViewportHeight = 0;
      lastDistanceFromBottom = 0;
      hasMeasuredScroll = false;
      keyboardGuardUntilMs = 0;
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
      lastOffsetY = clampedOffset;
      lastContentHeight = metrics.contentHeight;
      lastViewportHeight = metrics.viewportHeight;
      lastDistanceFromBottom = distanceFromBottom;
      hasMeasuredScroll = true;

      if (scrollOpts?.isInitialSettling) {
        awayFromBottom = false;
        hasNewActivity = false;
        keyboardGuardUntilMs = 0;
        clearJumpGuard();
        return { nearBottom: true, changed: syncSnapshot() };
      }

      // Short conversations never show a scroll-to-bottom affordance.
      if (maxScrollable <= showThresholdPx) {
        awayFromBottom = false;
        hasNewActivity = false;
        keyboardGuardUntilMs = 0;
        clearJumpGuard();
        return { nearBottom: true, changed: syncSnapshot() };
      }

      // Suppress transient viewport-shrink scrolls while the software keyboard rises from bottom.
      if (keyboardGuardUntilMs > 0) {
        if (nowMs < keyboardGuardUntilMs) {
          awayFromBottom = false;
          hasNewActivity = false;
          return { nearBottom: true, changed: syncSnapshot() };
        }
        keyboardGuardUntilMs = 0;
      }

      if (jumpActive) {
        if (distanceFromBottom <= settleTolerancePx && landedAtMs === 0) {
          landedAtMs = nowMs;
        }
        if (isJumpWindowExpired(nowMs)) {
          clearJumpGuard();
          if (distanceFromBottom <= settleTolerancePx) {
            awayFromBottom = false;
            hasNewActivity = false;
            return { nearBottom: true, changed: syncSnapshot() };
          }
        } else {
          // Ignore intermediate scroll events while smooth scroll-to-bottom or post-land settle is active.
          return { nearBottom: true, changed: syncSnapshot() };
        }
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

    onContentSizeChange(contentHeight, nowMs = Date.now()) {
      if (!Number.isFinite(contentHeight) || contentHeight <= 0) {
        return;
      }
      lastContentHeight = contentHeight;
      if (lastViewportHeight > 0) {
        const maxScrollable = Math.max(0, contentHeight - lastViewportHeight);
        lastDistanceFromBottom = Math.max(0, maxScrollable - lastOffsetY);
        hasMeasuredScroll = true;
      }
      if (jumpActive && isJumpWindowExpired(nowMs)) {
        clearJumpGuard();
      }
    },

    onUserDragStart() {
      const hadGuard = jumpActive || keyboardGuardUntilMs > 0;
      keyboardGuardUntilMs = 0;
      if (!hadGuard) {
        return false;
      }
      clearJumpGuard();
      return syncSnapshot();
    },

    onProgrammaticJumpAway() {
      const hadGuard = jumpActive || keyboardGuardUntilMs > 0;
      keyboardGuardUntilMs = 0;
      if (!hadGuard) {
        return false;
      }
      clearJumpGuard();
      return syncSnapshot();
    },

    onKeyboardOpenFollow(nowMs = Date.now(), durationMs = defaultKeyboardGuardMs) {
      if (awayFromBottom) {
        return false;
      }
      keyboardGuardUntilMs = Math.max(keyboardGuardUntilMs, nowMs + durationMs);
      hasNewActivity = false;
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

    onJumpToBottom(nowMs = Date.now(), jumpOpts) {
      const verifyDelayMs = Math.max(0, jumpOpts?.verifyDelayMs ?? 0);
      awayFromBottom = false;
      hasNewActivity = false;
      keyboardGuardUntilMs = 0;
      jumpActive = true;
      jumpingUntilMs = nowMs + jumpGuardMs;
      verifyEarliestAtMs = nowMs + verifyDelayMs;
      landedAtMs = 0;
      verifyRetries = 0;
      return syncSnapshot();
    },

    onClearActivity() {
      if (!hasNewActivity) {
        return false;
      }
      hasNewActivity = false;
      return syncSnapshot();
    },

    shouldScrollOnUserSend() {
      return awayFromBottom || (hasMeasuredScroll && lastDistanceFromBottom > hideThresholdPx);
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

      // If we already landed on the estimated end and the tail has not grown past tolerance,
      // stay quietly inside the post-land settle window so late tall blocks can still trigger a retry.
      if (landedAtMs > 0 && lastDistanceFromBottom <= settleTolerancePx) {
        if (nowMs >= landedAtMs + postLandSettleMs) {
          clearJumpGuard();
          return 'done';
        }
        return 'wait';
      }

      // Never interrupt an in-flight smooth scroll animation before its minimum settle delay.
      if (landedAtMs === 0 && nowMs < verifyEarliestAtMs) {
        return 'wait';
      }

      if (!hasMeasuredScroll || lastDistanceFromBottom <= settleTolerancePx) {
        if (landedAtMs === 0) {
          landedAtMs = nowMs;
        }
        if (nowMs >= landedAtMs + postLandSettleMs) {
          clearJumpGuard();
          return 'done';
        }
        return 'wait';
      }

      if (verifyRetries >= maxVerifyRetries) {
        clearJumpGuard();
        return 'done';
      }

      verifyRetries += 1;
      // Re-open the landing marker so subsequent tail growth after this retry is also detected.
      landedAtMs = 0;
      return 'retry';
    },

    isJumpGuardActive(nowMs = Date.now()) {
      if (!jumpActive) return false;
      if (isJumpWindowExpired(nowMs)) {
        clearJumpGuard();
        return false;
      }
      return true;
    },
  };
}
