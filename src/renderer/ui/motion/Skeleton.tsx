import { For, Show } from 'solid-js';

/**
 * Calm warm-stone shimmer skeleton block using strictly semantic tokens.
 * Delays entrance by `--delay-loading-show` (240ms) by default so fast local IPC
 * requests never flash skeleton placeholders.
 */
function Skeleton(props: { width?: string; height?: string; radius?: string; immediate?: boolean; class?: string }) {
  return (
    <span
      class={['ui-skeleton', { 'is-immediate': Boolean(props.immediate) }, props.class]}
      aria-hidden="true"
      style={{
        width: props.width ?? '100%',
        height: props.height ?? '12px',
        'border-radius': props.radius,
      }}
    />
  );
}

/**
 * Multi-row warm-stone editorial skeleton placeholder for lists and panels.
 */
export function SkeletonRows(props: { count?: number; avatar?: boolean; immediate?: boolean; class?: string }) {
  const rows = () => Array.from({ length: Math.max(1, props.count ?? 3) }, (_, index) => index);
  return (
    <div class={['ui-skeleton-stack', { 'is-immediate': Boolean(props.immediate) }, props.class]} aria-hidden="true">
      <For each={rows()}>
        {(index) => (
          <div class="ui-skeleton-row">
            <Show when={props.avatar}>
              <Skeleton class="ui-skeleton-avatar" width="34px" height="34px" radius="10px" immediate />
            </Show>
            <div class="ui-skeleton-copy">
              <Skeleton width={index % 2 === 0 ? '64%' : '52%'} height="12px" immediate />
              <Skeleton width={index % 2 === 0 ? '38%' : '46%'} height="10px" immediate />
            </div>
          </div>
        )}
      </For>
    </div>
  );
}
