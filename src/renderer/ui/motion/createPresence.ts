import { type Accessor, createEffect, createSignal, onCleanup, untrack } from 'solid-js';
import { isReducedMotion } from './reduced-motion';

export type PresenceState = 'entering' | 'open' | 'exiting' | 'closed';

export interface PresenceOptions {
  /** Fallback exit duration in ms if no transitionend/animationend fires. Defaults to 160ms. */
  exitMs?: number;
  /** Optional element getter so transition/animation events are filtered to the element itself. */
  element?: () => HTMLElement | undefined;
  /** Force async exit timers even inside non-animated test DOM runtimes (e.g. jsdom). */
  forceAnimate?: boolean;
}

function isNonAnimatedTestRuntime(): boolean {
  return typeof navigator !== 'undefined' && /\bjsdom\b/i.test(navigator.userAgent || '');
}

export interface PresenceResult {
  mounted: Accessor<boolean>;
  state: Accessor<PresenceState>;
  isExiting: Accessor<boolean>;
  onAnimationEnd: (event: AnimationEvent) => void;
  onTransitionEnd: (event: TransitionEvent) => void;
}

const DEFAULT_EXIT_MS = 160;

/**
 * Decouples a logical `open` signal from DOM mounting so overlays, popovers,
 * drawers, and scrims can play symmetric exit transitions before unmounting.
 *
 * - Renders initial open state immediately without spurious mount replay.
 * - Cancels in-flight exit cleanly if reopened before exit completes.
 * - Collapses to synchronous 0ms unmount under Reduce Motion or non-DOM test environments.
 */
export function createPresence(open: Accessor<boolean>, options: PresenceOptions = {}): PresenceResult {
  const exitMs = Math.max(0, options.exitMs ?? DEFAULT_EXIT_MS);
  const initialOpen = untrack(() => Boolean(open()));

  const [mounted, setMounted] = createSignal(initialOpen);
  const [state, setState] = createSignal<PresenceState>(initialOpen ? 'open' : 'closed');

  let prevOpen = initialOpen;
  let frameId: number | undefined;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;

  function clearFrame(): void {
    if (frameId !== undefined) {
      cancelAnimationFrame(frameId);
      frameId = undefined;
    }
  }

  function clearExitTimer(): void {
    if (exitTimer !== undefined) {
      clearTimeout(exitTimer);
      exitTimer = undefined;
    }
  }

  function finishExit(): void {
    clearExitTimer();
    if (!untrack(open)) {
      setState('closed');
      setMounted(false);
    }
  }

  createEffect(
    () => Boolean(open()),
    (isOpen) => {
      if (isOpen === prevOpen) return;
      prevOpen = isOpen;
      clearFrame();
      clearExitTimer();

      if (isOpen) {
        setMounted(true);
        if (isReducedMotion() || typeof requestAnimationFrame !== 'function') {
          setState('open');
          return;
        }
        setState('entering');
        frameId = requestAnimationFrame(() => {
          frameId = undefined;
          if (untrack(open)) {
            setState('open');
          }
        });
        return;
      }

      if (isReducedMotion() || exitMs === 0 || (!options.forceAnimate && isNonAnimatedTestRuntime())) {
        setState('closed');
        setMounted(false);
        return;
      }

      setState('exiting');
      exitTimer = setTimeout(() => {
        exitTimer = undefined;
        finishExit();
      }, exitMs + 40);
    },
  );

  onCleanup(() => {
    clearFrame();
    clearExitTimer();
  });

  function handleEnd(target: EventTarget | null, currentTarget: EventTarget | null): void {
    if (state() !== 'exiting') return;
    const expectedEl = options.element?.() ?? currentTarget;
    if (expectedEl && target !== expectedEl) return;
    finishExit();
  }

  return {
    mounted,
    state,
    isExiting: () => state() === 'exiting',
    onAnimationEnd: (event) => handleEnd(event.target, event.currentTarget),
    onTransitionEnd: (event) => handleEnd(event.target, event.currentTarget),
  };
}
