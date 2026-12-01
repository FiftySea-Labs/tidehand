import { createEffect, createSignal, onCleanup, Show } from 'solid-js';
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
  const [mounted, setMounted] = createSignal(props.open);
  const [expanded, setExpanded] = createSignal(props.open);
  let isFirstRun = true;
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

  function clearFallback() {
    if (fallbackTimer !== undefined) {
      clearTimeout(fallbackTimer);
      fallbackTimer = undefined;
    }
  }

  createEffect(
    () => props.open,
    (open) => {
      if (isFirstRun) {
        isFirstRun = false;
        return;
      }
      clearFallback();
      if (open) {
        setMounted(true);
        if (isReducedMotion()) {
          setExpanded(true);
          return;
        }
        const frame = requestAnimationFrame(() => setExpanded(true));
        onCleanup(() => cancelAnimationFrame(frame));
        return;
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
    },
  );

  onCleanup(clearFallback);

  return (
    <Show when={mounted()}>
      <div
        class={['ui-collapse', { 'is-expanded': expanded() }, props.class]}
        onTransitionEnd={(event) => {
          if (event.target === event.currentTarget && event.propertyName === 'grid-template-rows' && !props.open) {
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
