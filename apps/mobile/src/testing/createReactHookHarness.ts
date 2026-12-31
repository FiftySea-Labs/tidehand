import React from 'react';

interface React19ClientInternals {
  H: Record<string, unknown> | null;
}

export function createReactHookHarness<P, R>(hook: (props: P) => R) {
  const internals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: React19ClientInternals;
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

  const slots: unknown[] = [];
  const effectCleanups = new Map<number, (() => void) | undefined>();
  let pendingEffects: Array<{ idx: number; fn: () => (() => void) | undefined }> = [];
  let cursor = 0;
  let lastProps!: P;
  let result!: R;
  let dirty = false;

  function depsEqual(a: readonly unknown[] | undefined, b: readonly unknown[] | undefined): boolean {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }

  const dispatcher = {
    useRef<T>(initial: T): { current: T } {
      const i = cursor++;
      if (!(i in slots)) slots[i] = { current: initial };
      return slots[i] as { current: T };
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const i = cursor++;
      if (!(i in slots)) {
        const value = typeof initial === 'function' ? (initial as () => T)() : initial;
        const setter = (next: T | ((prev: T) => T)) => {
          const entry = slots[i] as { value: T; setter: typeof setter };
          const resolved = typeof next === 'function' ? (next as (prev: T) => T)(entry.value) : next;
          if (!Object.is(entry.value, resolved)) {
            entry.value = resolved;
            dirty = true;
          }
        };
        slots[i] = { value, setter };
      }
      const entry = slots[i] as { value: T; setter: (next: T | ((prev: T) => T)) => void };
      return [entry.value, entry.setter];
    },
    useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
      const i = cursor++;
      const prev = slots[i] as { value: T; deps?: readonly unknown[] } | undefined;
      if (prev && depsEqual(prev.deps, deps)) return prev.value;
      const value = factory();
      slots[i] = { value, deps };
      return value;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T {
      const i = cursor++;
      const prev = slots[i] as { fn: T; deps?: readonly unknown[] } | undefined;
      if (prev && depsEqual(prev.deps, deps)) return prev.fn;
      slots[i] = { fn, deps };
      return fn;
    },
    useEffect(fn: () => (() => void) | undefined, deps?: readonly unknown[]): void {
      const i = cursor++;
      const prev = slots[i] as { deps?: readonly unknown[] } | undefined;
      if (!prev || !depsEqual(prev.deps, deps)) {
        slots[i] = { deps };
        pendingEffects.push({ idx: i, fn });
      }
    },
  };

  function runRender(props: P): R {
    lastProps = props;
    let passes = 0;
    do {
      dirty = false;
      cursor = 0;
      pendingEffects = [];
      const prevDispatcher = internals.H;
      internals.H = dispatcher;
      try {
        result = hook(lastProps);
      } finally {
        internals.H = prevDispatcher;
      }
      const effects = pendingEffects;
      pendingEffects = [];
      for (const eff of effects) {
        const prevCleanup = effectCleanups.get(eff.idx);
        if (typeof prevCleanup === 'function') prevCleanup();
        effectCleanups.set(eff.idx, eff.fn());
      }
      passes += 1;
    } while (dirty && passes < 10);
    return result;
  }

  return {
    render: runRender,
    async flush(rounds = 4): Promise<R> {
      for (let i = 0; i < rounds; i += 1) {
        await Promise.resolve();
        if (dirty) runRender(lastProps);
      }
      return result;
    },
    get current(): R {
      return result;
    },
    unmount() {
      for (const cleanup of effectCleanups.values()) {
        if (typeof cleanup === 'function') cleanup();
      }
      effectCleanups.clear();
    },
  };
}
