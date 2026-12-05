import { createEffect, createMemo, createSignal, onCleanup, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';

const UNMOUNT_FALLBACK_MS = 280;

function isReducedMotion(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.dataset.motion === 'reduce') {
    return true;
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }
  return false;
}

/**
 * Smooth height disclosure container using `grid-template-rows: 0fr <-> 1fr`.
 *
 * Renders initial state immediately without entrance replay on mount, keeps collapsed
 * content unmounted after the exit transition finishes so long transcripts stay light,
 * and degrades to an instant toggle under reduced motion.
 */
export function Collapse(props: { open: boolean; class?: string; innerClass?: string; children: JSX.Element }) {
  const isOpen = createMemo(() => Boolean(props.open));
  const [mounted, setMounted] = createSignal(isOpen());
  const [expanded, setExpanded] = createSignal(isOpen());
  let prevOpen = isOpen();
  let frameId: number | undefined;
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

  function clearFrame() {
    if (frameId !== undefined) {
      cancelAnimationFrame(frameId);
      frameId = undefined;
    }
  }

  function clearFallback() {
    if (fallbackTimer !== undefined) {
      clearTimeout(fallbackTimer);
      fallbackTimer = undefined;
    }
  }

  createEffect(isOpen, (open) => {
    if (open === prevOpen) return;
    prevOpen = open;
    clearFrame();
    clearFallback();
    if (open) {
      setMounted(true);
      if (isReducedMotion()) {
        setExpanded(true);
        return;
      }
      frameId = requestAnimationFrame(() => {
        frameId = undefined;
        setExpanded(true);
      });
      return () => clearFrame();
    }
    setExpanded(false);
    if (isReducedMotion()) {
      setMounted(false);
      return;
    }
    fallbackTimer = setTimeout(() => {
      fallbackTimer = undefined;
      setMounted(false);
    }, UNMOUNT_FALLBACK_MS);
    return () => clearFallback();
  });

  onCleanup(() => {
    clearFrame();
    clearFallback();
  });

  return (
    <Show when={mounted()}>
      <div
        class={['ui-collapse', { 'is-expanded': expanded() }, props.class]}
        onTransitionEnd={(event) => {
          if (event.target === event.currentTarget && event.propertyName === 'grid-template-rows' && !isOpen()) {
            clearFallback();
            setMounted(false);
          }
        }}
      >
        <div class={['ui-collapse-inner', props.innerClass]} aria-hidden={!expanded() ? 'true' : undefined}>
          {props.children}
        </div>
      </div>
    </Show>
  );
}
