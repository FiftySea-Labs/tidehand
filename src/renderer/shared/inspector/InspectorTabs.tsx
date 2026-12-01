import { For, Show } from 'solid-js';

export interface InspectorTabItem<T extends string> {
  value: T;
  label: string;
  count?: number;
}

/**
 * Sticky underline tab bar for the Quiet Inspector.
 * Uses semantic `<button>` elements inside `.workspace-inspector` for clear keyboard focus
 * and consistent navigation across BOT, Group, and Flow inspectors.
 */
export function InspectorTabs<T extends string>(props: {
  label: string;
  items: readonly InspectorTabItem<T>[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div class="inspector-tabs" role="tablist" aria-label={props.label}>
      <For each={props.items}>
        {(item) => {
          const active = () => item.value === props.value;
          return (
            <button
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
    </div>
  );
}
