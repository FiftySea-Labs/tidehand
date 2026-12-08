import type { EntityAttentionEntry } from '@tidehand/remote-protocol';
import { createEffect, createMemo, createSignal, onCleanup } from 'solid-js';

const GRACE_SETTLE_MS = 900;

/**
 * Holds recently-resolved attention entries in place for a brief 900ms grace period
 * (and freezes eviction while the pointer is hovering the attention section) so rapid
 * sidebar triage never shifts the next row directly underneath the pointer.
 */
export function useAttentionGraceSettle(
  attentionMap: () => ReadonlyMap<string, EntityAttentionEntry> | undefined,
  isHovered: () => boolean,
) {
  const [leaving, setLeaving] = createSignal<ReadonlyMap<string, EntityAttentionEntry>>(new Map());
  let prevMap: ReadonlyMap<string, EntityAttentionEntry> = new Map();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  function scheduleClear(key: string) {
    const existing = timers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      timers.delete(key);
      if (isHovered()) {
        // Defer eviction until the pointer leaves the section.
        return;
      }
      setLeaving((curr) => {
        if (!curr.has(key)) return curr;
        const next = new Map(curr);
        next.delete(key);
        return next;
      });
    }, GRACE_SETTLE_MS);
    timers.set(key, timer);
  }

  createEffect(
    () => attentionMap() ?? new Map<string, EntityAttentionEntry>(),
    (current) => {
      const removed: Array<[string, EntityAttentionEntry]> = [];
      for (const [key, entry] of prevMap) {
        if (!current.has(key)) {
          removed.push([key, entry]);
        }
      }
      prevMap = current;

      // Cancel leaving status for any key that re-entered attention.
      let nextLeaving: Map<string, EntityAttentionEntry> | null = null;
      const currLeaving = leaving();
      for (const key of currLeaving.keys()) {
        if (current.has(key)) {
          const timer = timers.get(key);
          if (timer) {
            clearTimeout(timer);
            timers.delete(key);
          }
          nextLeaving ??= new Map(currLeaving);
          nextLeaving.delete(key);
        }
      }

      if (removed.length > 0) {
        nextLeaving ??= new Map(currLeaving);
        for (const [key, entry] of removed) {
          nextLeaving.set(key, entry);
          scheduleClear(key);
        }
      }

      if (nextLeaving) {
        setLeaving(nextLeaving);
      }
    },
  );

  // Flush any deferred entries once the pointer leaves the section.
  createEffect(
    () => isHovered(),
    (hovered) => {
      if (hovered) return;
      const currLeaving = leaving();
      if (currLeaving.size === 0) return;
      const next = new Map(currLeaving);
      let changed = false;
      for (const key of currLeaving.keys()) {
        if (!timers.has(key)) {
          next.delete(key);
          changed = true;
        }
      }
      if (changed) setLeaving(next);
    },
  );

  onCleanup(() => {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  });

  const effectiveMap = createMemo<ReadonlyMap<string, EntityAttentionEntry>>(() => {
    const live = attentionMap() ?? new Map<string, EntityAttentionEntry>();
    const grace = leaving();
    if (grace.size === 0) return live;
    const merged = new Map(live);
    for (const [key, entry] of grace) {
      if (!merged.has(key)) merged.set(key, entry);
    }
    return merged;
  });

  const isSettledGrace = (key: string) => leaving().has(key) && !(attentionMap()?.has(key) ?? false);

  return { effectiveMap, isSettledGrace };
}
