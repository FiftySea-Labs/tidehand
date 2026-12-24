import { createEffect, createSignal, Show } from 'solid-js';
import { isReducedMotion } from './reduced-motion';

/**
 * Raycast-style gliding active-row highlight for keyboard-navigable listboxes.
 * Glides with `--ease-spring-calm` on keyboard navigation and snaps instantaneously
 * (`data-instant="true"`) on pointer hover so mouse and keyboard focus never fight.
 */
export function GlidingHighlight(props: {
  container: () => HTMLElement | undefined;
  activeSelector: () => string | undefined;
  /** True when the latest active-row change came from pointer hover rather than keyboard. */
  instant?: () => boolean;
  /** Reactive key bumped when list contents change so geometry re-measures accurately. */
  layoutKey?: () => number | string;
  class?: string;
}) {
  const [rect, setRect] = createSignal<{ top: number; height: number; ready: boolean }>({
    top: 0,
    height: 0,
    ready: false,
  });

  function measure(host: HTMLElement | undefined, sel: string | undefined) {
    if (!host || !sel) {
      setRect((prev) => (prev.ready ? { top: 0, height: 0, ready: false } : prev));
      return;
    }
    const target = host.querySelector<HTMLElement>(sel);
    if (!target || target.offsetHeight <= 0) {
      setRect((prev) => (prev.ready ? { top: 0, height: 0, ready: false } : prev));
      return;
    }
    setRect({ top: target.offsetTop, height: target.offsetHeight, ready: true });
  }

  createEffect(
    () => [props.container(), props.activeSelector(), props.layoutKey?.()] as const,
    ([host, sel]) => {
      measure(host, sel);
      const raf =
        typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => measure(host, sel)) : undefined;
      return () => {
        if (raf !== undefined) cancelAnimationFrame(raf);
      };
    },
  );

  return (
    <Show when={rect().ready}>
      <div
        class={['ui-gliding-highlight', props.class]}
        data-instant={props.instant?.() || isReducedMotion() ? 'true' : undefined}
        aria-hidden="true"
        style={{
          height: `${rect().height}px`,
          transform: `translate3d(0, ${rect().top}px, 0)`,
        }}
      />
    </Show>
  );
}
