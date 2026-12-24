import { type Accessor, createEffect, createSignal, onCleanup } from 'solid-js';
import { isReducedMotion } from '../ui/motion/reduced-motion';

const PEEK_OPEN_DELAY_MS = 180;
const PEEK_CLOSE_DELAY_MS = 200;
const PEEK_EXIT_MS = 140;

function hasOpenSidebarOverlay(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(document.querySelector('[data-anchored-menu-portal="true"], :popover-open'));
}

function isNonAnimatedTestRuntime(): boolean {
  return typeof navigator !== 'undefined' && /\bjsdom\b/i.test(navigator.userAgent || '');
}

/**
 * Manages left-edge Hover-Peek overlay state when the desktop sidebar is collapsed
 * at wide viewports. Uses intentional dwell delays, stays clear of macOS traffic lights
 * and the top expand button, closes reliably on outside clicks or after anchored menus
 * dismiss, and plays a symmetric slide-out exit transition.
 */
export function useSidebarPeek(enabled: Accessor<boolean>) {
  const [phase, setPhase] = createSignal<'closed' | 'open' | 'exiting'>('closed');
  let openTimer: ReturnType<typeof setTimeout> | undefined;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;

  function clearTimers() {
    if (openTimer !== undefined) {
      clearTimeout(openTimer);
      openTimer = undefined;
    }
    if (closeTimer !== undefined) {
      clearTimeout(closeTimer);
      closeTimer = undefined;
    }
    if (exitTimer !== undefined) {
      clearTimeout(exitTimer);
      exitTimer = undefined;
    }
  }

  function closeNow() {
    clearTimers();
    setPhase('closed');
  }

  function startExit() {
    clearTimers();
    if (phase() === 'closed') return;
    if (isReducedMotion() || isNonAnimatedTestRuntime()) {
      setPhase('closed');
      return;
    }
    setPhase('exiting');
    exitTimer = setTimeout(() => {
      exitTimer = undefined;
      setPhase('closed');
    }, PEEK_EXIT_MS + 20);
  }

  function onEdgeEnter() {
    if (!enabled()) return;
    if (closeTimer !== undefined) {
      clearTimeout(closeTimer);
      closeTimer = undefined;
    }
    if (exitTimer !== undefined) {
      clearTimeout(exitTimer);
      exitTimer = undefined;
      setPhase('open');
      return;
    }
    if (phase() === 'open' || openTimer !== undefined) return;
    openTimer = setTimeout(() => {
      openTimer = undefined;
      if (enabled()) setPhase('open');
    }, PEEK_OPEN_DELAY_MS);
  }

  function onEdgeLeave() {
    if (openTimer !== undefined) {
      clearTimeout(openTimer);
      openTimer = undefined;
    }
  }

  function onSidebarEnter() {
    if (closeTimer !== undefined) {
      clearTimeout(closeTimer);
      closeTimer = undefined;
    }
    if (phase() === 'exiting' && enabled()) {
      if (exitTimer !== undefined) {
        clearTimeout(exitTimer);
        exitTimer = undefined;
      }
      setPhase('open');
    }
  }

  function scheduleClose() {
    clearTimers();
    closeTimer = setTimeout(() => {
      closeTimer = undefined;
      if (!hasOpenSidebarOverlay()) {
        startExit();
      }
    }, PEEK_CLOSE_DELAY_MS);
  }

  function onSidebarLeave(event: PointerEvent) {
    if (phase() !== 'open') return;
    const related = event.relatedTarget as Node | null;
    if (related instanceof HTMLElement && related.closest('.sidebar-peek-edge')) return;
    if (hasOpenSidebarOverlay()) return;
    scheduleClose();
  }

  // Close peek cleanly on outside clicks or Escape (including after dismissing an anchored entity menu).
  createEffect(
    () => phase() === 'open',
    (isOpen) => {
      if (!isOpen || typeof document === 'undefined') return;
      const onDocumentPointerDown = (event: PointerEvent) => {
        const target = event.target as HTMLElement | null;
        if (!target) return;
        if (
          target.closest?.(
            '#workspace-navigation, .sidebar-peek-edge, [data-anchored-menu-portal="true"], :popover-open',
          )
        ) {
          return;
        }
        startExit();
      };
      const onDocumentKeyDown = (event: KeyboardEvent) => {
        if (event.key !== 'Escape') return;
        if (hasOpenSidebarOverlay() || document.querySelector('dialog[open]')) return;
        startExit();
      };
      document.addEventListener('pointerdown', onDocumentPointerDown, true);
      document.addEventListener('keydown', onDocumentKeyDown, true);
      return () => {
        document.removeEventListener('pointerdown', onDocumentPointerDown, true);
        document.removeEventListener('keydown', onDocumentKeyDown, true);
      };
    },
  );

  createEffect(enabled, (isEnabled) => {
    if (!isEnabled) closeNow();
  });

  onCleanup(clearTimers);

  const peeking = () => phase() === 'open' || phase() === 'exiting';
  const exiting = () => phase() === 'exiting';

  return {
    peeking,
    exiting,
    closeNow,
    onEdgeEnter,
    onEdgeLeave,
    onSidebarEnter,
    onSidebarLeave,
    edgeProps: { 'aria-hidden': 'true' as const, onPointerEnter: onEdgeEnter, onPointerLeave: onEdgeLeave },
    sidebarProps: { onPointerEnter: onSidebarEnter, onPointerLeave: onSidebarLeave },
  };
}
