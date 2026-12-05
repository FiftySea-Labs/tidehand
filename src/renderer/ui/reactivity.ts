import { createEffect, createMemo } from 'solid-js';

const UNSET = Symbol('unset');

/**
 * Runs `effect` only when the value returned by `source` genuinely changes
 * (`Object.is` via `createMemo`). In SolidJS 2.0, raw `createEffect(fn, effect)`
 * re-runs whenever any upstream object signal updates even if the derived
 * primitive key (such as `props.item.id`) is unchanged.
 *
 * Defaults to `skipInitial: true` so mount does not redundantly reset local
 * state initialized from props. Pass `{ skipInitial: false }` when the effect
 * must also run once on mount (for example registering listeners, observers,
 * or async loaders tied to a key).
 */
export type KeyedEffectFn<T> =
  | ((value: T, prev: T | undefined) => (() => void) | undefined)
  | ((value: T, prev: T | undefined) => void);

export function createKeyedEffect<T>(
  source: () => T,
  effect: KeyedEffectFn<T>,
  options?: { skipInitial?: boolean },
): void {
  const memoized = createMemo(source);
  const skipInitial = options?.skipInitial ?? true;
  let lastValue: T | typeof UNSET = UNSET;

  createEffect(memoized, (value) => {
    if (lastValue === UNSET) {
      lastValue = value;
      if (skipInitial) return undefined;
      const cleanup = effect(value, undefined);
      return typeof cleanup === 'function' ? cleanup : undefined;
    }
    if (Object.is(value, lastValue)) return undefined;
    const prev = lastValue;
    lastValue = value;
    const cleanup = effect(value, prev);
    return typeof cleanup === 'function' ? cleanup : undefined;
  });
}
