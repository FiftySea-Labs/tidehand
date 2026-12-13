import { createEffect, createSignal, onCleanup } from 'solid-js';

export const INBOX_GRACE_LEAVE_MS = 900;

export interface LeavingEntry<T extends { id: string }> {
  item: T;
  index: number;
}

/**
 * Merges live items with recently settled `leaving` items while preserving each leaving
 * item's original index so the next row never jumps under the pointer during rapid triage.
 */
export function mergeWithLeavingInPlace<T extends { id: string }>(
  base: readonly T[],
  leavingMap: ReadonlyMap<string, LeavingEntry<T>>,
): T[] {
  if (leavingMap.size === 0) return [...base];
  const seen = new Set(base.map((item) => item.id));
  const merged: T[] = [...base];
  const entries = [...leavingMap.values()]
    .filter((entry) => !seen.has(entry.item.id))
    .sort((a, b) => a.index - b.index);
  for (const entry of entries) {
    seen.add(entry.item.id);
    const insertAt = Math.max(0, Math.min(merged.length, entry.index));
    merged.splice(insertAt, 0, entry.item);
  }
  return merged;
}

/**
 * Tracks items that have just resolved so they remain visible in place as a quiet
 * "Handled" strip for 900ms before collapsing, preventing the next card from jumping
 * under the user's pointer during rapid triage. If an item reappears (e.g., RPC error),
 * it is immediately removed from the leaving map.
 */
export function createLeavingTracker<T extends { id: string }>(getItems: () => readonly T[]) {
  const [leaving, setLeaving] = createSignal<ReadonlyMap<string, LeavingEntry<T>>>(new Map());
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
      const justLeft: Array<LeavingEntry<T>> = [];
      prevItems.forEach((item, index) => {
        if (!currentIds.has(item.id)) {
          justLeft.push({ item, index });
        }
      });
      prevItems = current;

      setLeaving((prev) => {
        const returned = [...prev.keys()].filter((id) => currentIds.has(id));
        if (returned.length === 0 && justLeft.length === 0) return prev;
        const next = new Map(prev);
        for (const id of returned) next.delete(id);
        for (const entry of justLeft) next.set(entry.item.id, entry);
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
          for (const entry of justLeft) {
            if (next.get(entry.item.id) === entry) {
              next.delete(entry.item.id);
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
