import { createEffect, createSignal, For, Show } from 'solid-js';

export interface InspectorTabItem<T extends string> {
  value: T;
  label: string;
  count?: number;
}

/**
 * Sticky underline tab bar for the Quiet Inspector with a spring-gliding active underline.
 * Uses semantic `<button>` elements inside `.workspace-inspector` for clear keyboard focus
 * and consistent navigation across BOT, Group, and Flow inspectors.
 */
export function InspectorTabs<T extends string>(props: {
  label: string;
  items: readonly InspectorTabItem<T>[];
  value: T;
  onChange: (value: T) => void;
}) {
  let trackRef: HTMLDivElement | undefined;
  const tabRefs = new Map<T, HTMLButtonElement>();
  const [bar, setBar] = createSignal<{ x: number; w: number; ready: boolean }>({ x: 0, w: 0, ready: false });

  function measure(val: T) {
    const track = trackRef;
    const btn = tabRefs.get(val);
    if (!track || !btn || btn.offsetWidth <= 0) {
      setBar((prev) => (prev.ready ? { x: 0, w: 0, ready: false } : prev));
      return;
    }
    setBar({ x: btn.offsetLeft, w: btn.offsetWidth, ready: true });
  }

  createEffect(
    () =>
      [props.value, props.items.map((item) => `${item.value}:${item.label}:${item.count ?? ''}`).join('|')] as const,
    ([val]) => {
      for (const [key, el] of tabRefs) {
        if (!el.isConnected) tabRefs.delete(key);
      }
      measure(val);
      const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => measure(val)) : undefined;
      const track = trackRef;
      let ro: ResizeObserver | undefined;
      if (track && typeof ResizeObserver !== 'undefined') {
        ro = new ResizeObserver(() => measure(val));
        ro.observe(track);
        for (const btn of tabRefs.values()) {
          if (btn.isConnected) ro.observe(btn);
        }
      }
      return () => {
        if (raf !== undefined) cancelAnimationFrame(raf);
        ro?.disconnect();
      };
    },
  );

  return (
    <div
      ref={trackRef}
      class={['inspector-tabs', { 'has-glider': bar().ready }]}
      role="tablist"
      aria-label={props.label}
    >
      <For each={props.items}>
        {(item) => {
          const active = () => item.value === props.value;
          return (
            <button
              ref={(el) => {
                tabRefs.set(item.value, el);
              }}
              type="button"
              role="tab"
              class={['inspector-tab', { 'is-active': active() }]}
              aria-selected={active() ? 'true' : 'false'}
              onClick={() => props.onChange(item.value)}
            >
              <span>{item.label}</span>
              <Show when={typeof item.count === 'number' && item.count > 0}>
                <span class="inspector-tab-count">{item.count}</span>
              </Show>
            </button>
          );
        }}
      </For>
      <Show when={bar().ready}>
        <span
          class="inspector-tabs-glider"
          aria-hidden="true"
          style={{
            width: `${bar().w}px`,
            transform: `translate3d(${bar().x}px, 0, 0)`,
          }}
        />
      </Show>
    </div>
  );
}
