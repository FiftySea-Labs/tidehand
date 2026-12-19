import { createEffect, createSignal, For, Show } from 'solid-js';
import { Icon, type IconName } from '../../ui/icons';

export interface SlidingSegmentOption<T extends string> {
  value: T;
  label: string;
  icon?: IconName;
  badgeDot?: 'danger' | 'warning' | 'accent';
  badgeCount?: number;
}

/**
 * Liquid spring-gliding segmented control for Project Studio surfaces.
 * Measures the active button's exact horizontal offset and width so the
 * elevated indicator glides and settles smoothly on every switch.
 */
export function SlidingSegmentedControl<T extends string>(props: {
  options: readonly SlidingSegmentOption<T>[];
  value: T;
  onChange: (value: T) => void;
  size?: 'sm' | 'md';
  fullWidth?: boolean;
  ariaLabel?: string;
  class?: string;
}) {
  let trackRef: HTMLDivElement | undefined;
  const buttonRefs = new Map<T, HTMLButtonElement>();
  const [indicator, setIndicator] = createSignal<{ x: number; w: number; ready: boolean }>({
    x: 0,
    w: 0,
    ready: false,
  });

  function measure(val: T) {
    const btn = buttonRefs.get(val);
    const track = trackRef;
    if (!btn || !track) return;
    const x = btn.offsetLeft;
    const w = btn.offsetWidth;
    if (w > 0) {
      setIndicator({ x, w, ready: true });
    }
  }

  createEffect(
    () => [props.value, props.options.length] as const,
    ([val]) => {
      measure(val);
      const raf = requestAnimationFrame(() => measure(val));
      const track = trackRef;
      let ro: ResizeObserver | undefined;
      if (track && typeof ResizeObserver !== 'undefined') {
        ro = new ResizeObserver(() => measure(val));
        ro.observe(track);
      }
      return () => {
        cancelAnimationFrame(raf);
        ro?.disconnect();
      };
    },
  );

  return (
    <div
      ref={trackRef}
      role="tablist"
      aria-label={props.ariaLabel}
      class={[
        'project-sliding-tabs',
        props.size === 'sm' ? 'is-sm' : 'is-md',
        { 'is-full': Boolean(props.fullWidth) },
        props.class,
      ]}
    >
      <Show when={indicator().ready}>
        <span
          class="project-sliding-pill"
          aria-hidden="true"
          style={{
            width: `${indicator().w}px`,
            transform: `translate3d(${indicator().x}px, 0, 0)`,
          }}
        />
      </Show>
      <For each={props.options}>
        {(opt) => {
          const active = () => props.value === opt.value;
          return (
            <button
              ref={(el) => {
                buttonRefs.set(opt.value, el);
              }}
              type="button"
              role="tab"
              aria-selected={active() ? 'true' : 'false'}
              class={['project-sliding-tab', { 'is-active': active() }]}
              onClick={() => props.onChange(opt.value)}
            >
              <Show when={opt.icon}>{(iconName) => <Icon name={iconName()} size="xs" />}</Show>
              <span>{opt.label}</span>
              <Show when={typeof opt.badgeCount === 'number' && opt.badgeCount > 0}>
                <span class="project-sliding-count">{opt.badgeCount}</span>
              </Show>
              <Show when={opt.badgeDot}>
                {(dot) => <span class={['project-tab-dot', `is-${dot()}`]} aria-hidden="true" />}
              </Show>
            </button>
          );
        }}
      </For>
    </div>
  );
}
