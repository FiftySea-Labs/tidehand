import { isReducedMotion } from './reduced-motion';

interface ViewTransitionLike {
  finished?: Promise<unknown>;
  skipTransition?: () => void;
}

type StartViewTransitionDoc = Document & {
  startViewTransition?: (update: () => void | Promise<void>) => ViewTransitionLike;
};

let activeTransition: ViewTransitionLike | undefined;

/**
 * Determines whether two hash route paths represent distinct top-level sections
 * worthy of a subtle main-stage cross-dissolve (ignoring query-only anchor jumps).
 */
export function isCrossRouteTransition(currentHash: string, nextPath: string): boolean {
  const prevBase = currentHash.replace(/^#\/?/, '').split('?')[0] ?? '';
  const nextBase = nextPath.replace(/^#\/?/, '').split('?')[0] ?? '';
  if (!prevBase || !nextBase || prevBase === nextBase) return false;
  return true;
}

/**
 * Safely wraps a route/view DOM update in Chromium's native View Transitions API
 * scoped to the main stage (`view-transition-name: tidehand-main-stage`).
 *
 * - Supports synchronous or async DOM update callbacks.
 * - Skips cleanly under Reduce Motion, hidden windows, jsdom, or unsupported browsers.
 * - Cancels any in-flight transition so rapid keyboard/sidebar navigation never stalls.
 */
export function runMainStageTransition(update: () => void | Promise<void>): void {
  if (
    typeof document === 'undefined' ||
    isReducedMotion() ||
    document.visibilityState === 'hidden' ||
    (typeof navigator !== 'undefined' && /\bjsdom\b/i.test(navigator.userAgent || ''))
  ) {
    void update();
    return;
  }

  const doc = document as StartViewTransitionDoc;
  if (typeof doc.startViewTransition !== 'function') {
    void update();
    return;
  }

  if (activeTransition) {
    try {
      activeTransition.skipTransition?.();
    } catch {
      // Ignore already-finished transition errors.
    }
    activeTransition = undefined;
  }

  try {
    const transition = doc.startViewTransition(update);
    activeTransition = transition;
    void transition.finished?.finally(() => {
      if (activeTransition === transition) activeTransition = undefined;
    });
  } catch {
    void update();
  }
}
