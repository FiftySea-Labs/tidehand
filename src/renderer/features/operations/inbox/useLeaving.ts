import { createEffect, createSignal, onCleanup } from 'solid-js';

export const INBOX_GRACE_LEAVE_MS = 900;

/**
 * Tracks items that have just resolved so they remain visible in place as a quiet
 * "Handled" strip for 900ms before collapsing, preventing the next card from jumping
 * under the user's pointer during rapid triage. If an item reappears (e.g., RPC error),
 * it is immediately removed from the leaving map.
 */
export function createLeavingTracker<T extends { id: string }>(getItems: () => readonly T[]) {
  const [leaving, setLeaving] = createSignal<ReadonlyMap<string, T>>(new Map());
  let prevItems: readonly T[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();

  onCleanup(() => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  });

  createEffect(
    () => getItems(),
    (current) => {
      const currentIds = new Set(current.map((item) => item.id));
      const justLeft = prevItems.filter((item) => !currentIds.has(item.id));
      prevItems = current;

      setLeaving((prev) => {
        const returned = [...prev.keys()].filter((id) => currentIds.has(id));
        if (returned.length === 0 && justLeft.length === 0) return prev;
        const next = new Map(prev);
        for (const id of returned) next.delete(id);
        for (const item of justLeft) next.set(item.id, item);
        return next;
      });

      if (justLeft.length === 0) return;
      const reduced =
        typeof window !== 'undefined' &&
        (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ||
          document.documentElement?.dataset?.reduceMotion === 'true');
      const delay = reduced ? 350 : INBOX_GRACE_LEAVE_MS;

      const timer = setTimeout(() => {
        timers.delete(timer);
        setLeaving((prev) => {
          const next = new Map(prev);
          let changed = false;
          for (const item of justLeft) {
            if (next.get(item.id) === item) {
              next.delete(item.id);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }, delay);
      timers.add(timer);
    },
  );

  return leaving;
}
