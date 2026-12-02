/**
 * Pure lifecycle and transition helpers for React Native modals on iOS Fabric.
 *
 * Why this exists:
 * On React Native 0.79 (Fabric), conditionally unmounting `<Modal visible>` while `visible`
 * is still `true` leaves `_shouldPresent = YES` inside `RCTModalHostViewComponentView`.
 * Because `prepareForRecycle` does not clear `_modalContentsSnapshot`, recycled native modal
 * views inject the previous modal's stale snapshot into the dismissing `UIViewController`.
 *
 * Keeping `<Modal visible={visible}>` mounted and deferring chained modal opens until `onDismiss`
 * ensures `_shouldPresent` transitions cleanly to `NO` before dismissal and eliminates blind
 * `setTimeout` modal-to-modal race windows.
 */

export const DEFAULT_MODAL_DISMISS_FALLBACK_MS = 550;

/**
 * Determines whether heavy modal children should remain mounted.
 * - On iOS, children stay mounted from open through native dismissal (`awaitingDismiss`) so
 *   UIKit animates the live view hierarchy cleanly instead of blanking out mid-transition.
 * - On Android and Web, `<Modal>` unmounts synchronously when `visible` flips to `false`.
 */
export function shouldKeepModalChildrenMounted(visible: boolean, awaitingDismiss: boolean, isIos: boolean): boolean {
  if (visible) return true;
  return isIos && awaitingDismiss;
}

export type ModalTimerHandle = ReturnType<typeof setTimeout> | number;

export interface ModalTransitionControllerOptions {
  /** Fallback timeout (ms) in case native `onDismiss` is skipped on rapid toggles. */
  fallbackMs?: number;
  /** Post-dismiss frame scheduler (defaults to `requestAnimationFrame` or microtask). */
  scheduleFrame?: (callback: () => void) => () => void;
  setTimer?: (callback: () => void, ms: number) => ModalTimerHandle;
  clearTimer?: (handle: ModalTimerHandle) => void;
}

export interface ModalTransitionController {
  /** Queue a follow-up action (e.g. opening Modal B) to run once Modal A finishes dismissing. */
  scheduleAfterDismiss: (action: () => void) => void;
  /** Notify the controller that the dismissing modal has finished its native dismiss transition. */
  notifyDismissed: () => void;
  /** Returns true when a follow-up transition is currently waiting for dismiss completion. */
  hasPending: () => boolean;
  /** Cancel any pending follow-up action and timers (e.g. on re-open or screen unmount). */
  cancel: () => void;
}

function defaultScheduleFrame(callback: () => void): () => void {
  if (typeof requestAnimationFrame === 'function') {
    const id = requestAnimationFrame(callback);
    return () => {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(id);
      }
    };
  }
  const timer = setTimeout(callback, 0);
  return () => clearTimeout(timer);
}

/**
 * Creates a deterministic single-slot transition coordinator for chained modal handoffs.
 * Each queued action executes at most once, either on the frame immediately following
 * native `onDismiss` or after `fallbackMs` if the platform skips `onDismiss`.
 */
export function createModalTransitionController(
  options: ModalTransitionControllerOptions = {},
): ModalTransitionController {
  const fallbackMs = options.fallbackMs ?? DEFAULT_MODAL_DISMISS_FALLBACK_MS;
  const scheduleFrame = options.scheduleFrame ?? defaultScheduleFrame;
  const setTimer: (callback: () => void, ms: number) => ModalTimerHandle =
    options.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer: (handle: ModalTimerHandle) => void =
    options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let pendingAction: (() => void) | null = null;
  let fallbackHandle: ModalTimerHandle | null = null;
  let cancelFrame: (() => void) | null = null;

  const clearFallback = () => {
    if (fallbackHandle !== null) {
      clearTimer(fallbackHandle);
      fallbackHandle = null;
    }
  };

  const clearScheduledFrame = () => {
    if (cancelFrame !== null) {
      cancelFrame();
      cancelFrame = null;
    }
  };

  const flushNow = () => {
    clearFallback();
    clearScheduledFrame();
    const action = pendingAction;
    pendingAction = null;
    if (action) {
      action();
    }
  };

  return {
    scheduleAfterDismiss(action: () => void) {
      clearFallback();
      clearScheduledFrame();
      pendingAction = action;
      if (fallbackMs > 0) {
        fallbackHandle = setTimer(() => {
          fallbackHandle = null;
          flushNow();
        }, fallbackMs);
      }
    },

    notifyDismissed() {
      if (!pendingAction) {
        clearFallback();
        return;
      }
      clearFallback();
      clearScheduledFrame();
      const action = pendingAction;
      pendingAction = null;
      cancelFrame = scheduleFrame(() => {
        cancelFrame = null;
        action();
      });
    },

    hasPending() {
      return pendingAction !== null;
    },

    cancel() {
      pendingAction = null;
      clearFallback();
      clearScheduledFrame();
    },
  };
}
