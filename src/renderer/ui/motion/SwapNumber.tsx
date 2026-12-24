import { For } from 'solid-js';

/**
 * Compact rolling numeric readout with `tabular-nums` vertical slide-in on updates.
 * Ideal for live execution step counts and queued approval counters without layout shift.
 */
export function SwapNumber(props: { value: number | string; class?: string }) {
  return (
    <span class={['ui-swap-num', props.class]}>
      <For each={[props.value]}>{(current) => <span class="ui-swap-num-inner">{current}</span>}</For>
    </span>
  );
}
