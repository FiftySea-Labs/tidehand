import { isReducedMotion } from './reduced-motion';

interface ViewTransitionLike {
  finished?: Promise<unknown>;
  skipTransition?: () => void;
}

type StartViewTransitionDoc = Document & {
  startViewTransition?: (update: () => void | Promise<void>) => ViewTransitionLike;
};

let activeTransition: ViewTransitionLike | undefined;

const activeTransitionAttr = 'mainStageTransition';

function normalizeTopLevelSection(rawPath: string): string {
  const base = rawPath.replace(/^#\/?/, '').split('?')[0] ?? '';
  const first = base.split('/').filter(Boolean)[0] ?? '';
  if (!first) return '';
  if (first === 'home') return 'bots';
  if (first === 'attention') return 'inbox';
  return first;
}

/**
 * Determines whether two hash route paths represent distinct top-level sections
 * worthy of a subtle main-stage cross-dissolve.
 *
 * Intra-section switches (BOT <-> BOT, session <-> session, new conversation,
 * first-send session resolution, Group <-> Group, Project <-> Project, Settings
 * tab <-> tab) return `false` so high-frequency workspace navigation stays
 * instantaneous without GPU full-frame capture or frame freezing.
 */
export function isCrossRouteTransition(currentHash: string, nextPath: string): boolean {
  const prevSection = normalizeTopLevelSection(currentHash);
  const nextSection = normalizeTopLevelSection(nextPath);
  if (!prevSection || !nextSection || prevSection === nextSection) return false;
  return true;
}

function clearTransitionFlag(): void {
  if (typeof document !== 'undefined') {
    delete document.documentElement.dataset[activeTransitionAttr];
  }
}

/**
 * Safely wraps a cross-section route DOM update in Chromium's native View Transitions API
 * scoped exclusively to `.workspace-content` (`view-transition-name: tidehand-main-stage`)
 * while disabling `:root` full-window capture (`view-transition-name: none`) via the
 * transient `data-main-stage-transition="true"` attribute.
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
    clearTransitionFlag();
  }

  try {
    document.documentElement.dataset[activeTransitionAttr] = 'true';
    const transition = doc.startViewTransition(update);
    activeTransition = transition;
    if (transition.finished) {
      void transition.finished
        .catch(() => {
          // `skipTransition()` rejects `finished` with AbortError; swallow cleanly to prevent unhandled rejections.
        })
        .finally(() => {
          if (activeTransition === transition) {
            activeTransition = undefined;
            clearTransitionFlag();
          }
        });
    } else {
      activeTransition = undefined;
      clearTransitionFlag();
    }
  } catch {
    activeTransition = undefined;
    clearTransitionFlag();
    void update();
  }
}
