import type { SidebarItemRef } from '../features/groups/live-types';

export type DropPlacement = 'before' | 'after';

export function resolveDropPlacement(clientY: number, rect: { top: number; height: number }): DropPlacement {
  return clientY < rect.top + rect.height / 2 ? 'before' : 'after';
}

/**
 * Resolves drop placement for horizontal pinned dock tiles while staying compatible with
 * vertical fallback coordinates (such as keyboard/synthetic tests that only supply clientY).
 */
export function resolveTileDropPlacement(
  point: { clientX: number; clientY: number },
  rect: { left: number; width: number; top: number; height: number },
): DropPlacement {
  const horizontalHit =
    rect.width > 0 && rect.width < 150 && point.clientX >= rect.left && point.clientX <= rect.left + rect.width;
  if (horizontalHit) {
    return point.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
  }
  return resolveDropPlacement(point.clientY, rect);
}

export function isSameSidebarItemRef(a: SidebarItemRef, b: SidebarItemRef): boolean {
  return a.kind === b.kind && a.id === b.id;
}

function areRefListsEqual(a: readonly SidebarItemRef[], b: readonly SidebarItemRef[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!isSameSidebarItemRef(a[i]!, b[i]!)) return false;
  }
  return true;
}

/**
 * Reorders a dragged item relative to a target item inside an ordered ref list (`pins` or
 * `itemOrder`), preserving all unrelated entries (other tabs, archived entries, or items
 * temporarily promoted to Needs Attention). Returns `null` for invalid or no-op moves.
 */
export function reorderOrderedRefs(
  list: readonly SidebarItemRef[],
  dragged: SidebarItemRef,
  target: SidebarItemRef,
  placement: DropPlacement,
): SidebarItemRef[] | null {
  if (isSameSidebarItemRef(dragged, target)) return null;
  const draggedIdx = list.findIndex((item) => isSameSidebarItemRef(item, dragged));
  const targetIdx = list.findIndex((item) => isSameSidebarItemRef(item, target));
  if (draggedIdx < 0 || targetIdx < 0) return null;

  const filtered = list.filter((item) => !isSameSidebarItemRef(item, dragged));
  const nextTargetIdx = filtered.findIndex((item) => isSameSidebarItemRef(item, target));
  if (nextTargetIdx < 0) return null;
  const insertIdx = placement === 'after' ? nextTargetIdx + 1 : nextTargetIdx;
  filtered.splice(insertIdx, 0, list[draggedIdx]!);

  return areRefListsEqual(list, filtered) ? null : filtered;
}

/**
 * Reorders two pinned items within the full per-principal `sidebarPrefs.pins` array without
 * losing pins from the other tab (BOT/Group Chat vs Flow) or promoted Needs Attention pins.
 */
export function reorderPinnedRefs(
  allPins: readonly SidebarItemRef[],
  dragged: SidebarItemRef,
  target: SidebarItemRef,
  placement: DropPlacement,
): SidebarItemRef[] | null {
  return reorderOrderedRefs(allPins, dragged, target, placement);
}
