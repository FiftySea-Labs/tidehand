import { createMemo, createEffect, createSignal } from 'solid-js';

interface Bucket<T> {
  id: string;
  items: T[];
}
interface Layout<T, G extends Bucket<T>> {
  groups: G[];
  pinned: T[];
  filteredTotal: number;
}

// Keep filtering and counts synchronous. Only defer mounting off-screen DOM
// nodes on a large cold restore. Once present, rows never shrink on live sync.
export function createSessionRenderWindow<T, G extends Bucket<T>>(
  layout: () => Layout<T, G>,
  enabled: () => boolean,
  collapsed: (id: string) => boolean,
) {
  const initial = 12;
  const [limit, setLimit] = createSignal(initial);
  const target = createMemo(() => {
    const count = layout().filteredTotal;
    return enabled() && count > 32 && typeof requestAnimationFrame === 'function'
      ? count * 2 + layout().groups.length
      : 0;
  });
  createEffect(target, (total) => {
    if (!total) {
      setLimit(initial);
      return;
    }
    let size = initial;
    const extend = () => {
      size += 16;
      setLimit(size);
      if (size < total) frame = requestAnimationFrame(extend);
    };
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(extend);
    });
    return () => cancelAnimationFrame(frame);
  });
  const visible = createMemo(() => {
    const { groups, pinned } = layout();
    if (!target() || limit() >= target()) return;
    let room = limit();
    const top = collapsed('sec:pinned') ? [] : pinned.slice(0, room);
    room -= top.length;
    const shown: G[] = [];
    const rows = new Map<G, T[]>();
    for (const group of groups) {
      if (room <= 0) break;
      shown.push(group);
      room--;
      if (!collapsed(group.id)) {
        const batch = group.items.slice(0, room);
        rows.set(group, batch);
        room -= batch.length;
      }
    }
    return { shown, rows, top };
  });
  return {
    pinned: () => visible()?.top ?? layout().pinned,
    groups: () => visible()?.shown ?? layout().groups,
    items: (group: G) => visible()?.rows.get(group) ?? group.items,
  };
}
