import { createSignal, onCleanup } from 'solid-js';
import type { FlowGroup } from '../features/flows/live-types';
import type { BotGroup, SidebarItemRef, SidebarSortMode } from '../features/groups/live-types';
import {
  type DropPlacement,
  reorderOrderedRefs,
  reorderPinnedRefs,
  resolveDropPlacement,
  resolveTileDropPlacement,
} from './sidebar-reorder';

export interface DragRosterItemLike {
  kind: 'bot' | 'group';
  id: string;
  groupId?: string;
}

export interface UseSidebarDragOptions<TRoster extends DragRosterItemLike> {
  isPinned: (kind: 'bot' | 'group' | 'flow', id: string) => boolean;
  pinOrder: () => readonly SidebarItemRef[] | undefined;
  sortMode: () => SidebarSortMode;
  allRosterItems: () => readonly TRoster[];
  sortItems: (items: readonly TRoster[]) => TRoster[];
  botGroups: () => readonly BotGroup[];
  flowGroups: () => readonly FlowGroup[];
  canManageGroups: () => boolean;
  canManageFlowGroups: () => boolean;
  toggleCollapsed: (collapseKey: string) => void;
  onReorderPins?: () => ((pins: SidebarItemRef[]) => void) | undefined;
  onReorderItems?: () => ((itemOrder: SidebarItemRef[]) => void) | undefined;
  onSetSortMode?: () => ((mode: SidebarSortMode) => void) | undefined;
  onAssignGroup?: () => ((ref: { kind: 'bot' | 'group'; id: string }, groupId: string | null) => void) | undefined;
  onReorderGroups?: () => ((orderedIds: string[]) => void) | undefined;
  onAssignFlowGroup?: () => ((flowId: string, groupId: string | null) => void) | undefined;
  onReorderFlowGroups?: () => ((groupIds: string[]) => void) | undefined;
}

/**
 * Encapsulates Desktop sidebar HTML5 drag-and-drop state and drop handlers across
 * pinned BOT/Group Chats, regular BOT/Group Chats, pinned Flows, and folder headers.
 */
export function useSidebarDrag<TRoster extends DragRosterItemLike>(options: UseSidebarDragOptions<TRoster>) {
  const [draggingItem, setDraggingItem] = createSignal<{ kind: 'bot' | 'group'; id: string }>();
  const [draggingFlowId, setDraggingFlowId] = createSignal<string>();
  const [draggingGroupId, setDraggingGroupId] = createSignal<string>();
  const [draggingFlowGroupId, setDraggingFlowGroupId] = createSignal<string>();
  const [dropTargetGroupId, setDropTargetGroupId] = createSignal<string | '__ungrouped__'>();
  const [dropIndicator, setDropIndicator] = createSignal<{ key: string; placement: DropPlacement }>();
  let hoverExpandTimer: ReturnType<typeof setTimeout> | undefined;

  function clearHoverExpandTimer() {
    if (hoverExpandTimer) {
      clearTimeout(hoverExpandTimer);
      hoverExpandTimer = undefined;
    }
  }

  onCleanup(clearHoverExpandTimer);

  function clearDrag() {
    setDraggingItem(undefined);
    setDraggingFlowId(undefined);
    setDraggingGroupId(undefined);
    setDraggingFlowGroupId(undefined);
    setDropTargetGroupId(undefined);
    setDropIndicator(undefined);
    clearHoverExpandTimer();
  }

  function scheduleHoverExpand(collapseKey: string) {
    if (hoverExpandTimer) return;
    hoverExpandTimer = setTimeout(() => {
      hoverExpandTimer = undefined;
      options.toggleCollapsed(collapseKey);
    }, 400);
  }

  function handleDropOntoFlowGroup(targetGroupId: string | null) {
    const flowId = draggingFlowId();
    const draggedGrp = draggingFlowGroupId();
    clearDrag();
    if (flowId && options.canManageFlowGroups()) {
      options.onAssignFlowGroup?.()?.(flowId, targetGroupId);
      return;
    }
    const reorderFlowGroups = options.onReorderFlowGroups?.();
    if (draggedGrp && targetGroupId && draggedGrp !== targetGroupId && reorderFlowGroups) {
      const ids = options
        .flowGroups()
        .map((g) => g.id)
        .filter((id) => id !== draggedGrp);
      const targetIdx = ids.indexOf(targetGroupId);
      if (targetIdx >= 0) {
        ids.splice(targetIdx, 0, draggedGrp);
        reorderFlowGroups(ids);
      }
    }
  }

  function handleDropOnFlow(targetFlowId: string, placement: DropPlacement) {
    const draggedId = draggingFlowId();
    clearDrag();
    if (!draggedId || draggedId === targetFlowId) return;
    if (!options.isPinned('flow', draggedId) || !options.isPinned('flow', targetFlowId)) return;
    const onReorderPins = options.onReorderPins?.();
    const pins = options.pinOrder();
    if (!onReorderPins || !pins) return;
    const nextPins = reorderPinnedRefs(
      pins,
      { kind: 'flow', id: draggedId },
      { kind: 'flow', id: targetFlowId },
      placement,
    );
    if (nextPins) onReorderPins(nextPins);
  }

  function handleDropOntoGroup(targetGroupId: string | null) {
    const item = draggingItem();
    const draggedGrp = draggingGroupId();
    clearDrag();
    if (item && options.canManageGroups()) {
      options.onAssignGroup?.()?.(item, targetGroupId);
      return;
    }
    const reorderGroups = options.onReorderGroups?.();
    if (draggedGrp && targetGroupId && draggedGrp !== targetGroupId && reorderGroups) {
      const ids = options
        .botGroups()
        .map((g) => g.id)
        .filter((id) => id !== draggedGrp);
      const targetIdx = ids.indexOf(targetGroupId);
      if (targetIdx >= 0) {
        ids.splice(targetIdx, 0, draggedGrp);
        reorderGroups(ids);
      }
    }
  }

  function handleDropOnRosterItem(target: TRoster, placement: DropPlacement) {
    const dragged = draggingItem();
    clearDrag();
    if (!dragged) return;
    if (dragged.kind === target.kind && dragged.id === target.id) return;

    const draggedPinned = options.isPinned(dragged.kind, dragged.id);
    const targetPinned = options.isPinned(target.kind, target.id);

    // Pinned reordering updates sidebarPrefs.pins only without mutating itemOrder, sortMode, or groupId.
    if (draggedPinned && targetPinned) {
      const onReorderPins = options.onReorderPins?.();
      const pins = options.pinOrder();
      if (!onReorderPins || !pins) return;
      const nextPins = reorderPinnedRefs(pins, dragged, { kind: target.kind, id: target.id }, placement);
      if (nextPins) onReorderPins(nextPins);
      return;
    }

    // Ignore cross-boundary row drops between pinned and regular sections.
    if (draggedPinned !== targetPinned) return;

    const currentItems = options.allRosterItems();
    const draggedEntry = currentItems.find((i) => i.kind === dragged.kind && i.id === dragged.id);
    if (options.canManageGroups() && draggedEntry && (draggedEntry.groupId ?? null) !== (target.groupId ?? null)) {
      options.onAssignGroup?.()?.(dragged, target.groupId ?? null);
    }

    const onReorderItems = options.onReorderItems?.();
    if (onReorderItems) {
      const ordered = options.sortItems(currentItems).map((i): SidebarItemRef => ({ kind: i.kind, id: i.id }));
      const nextOrder = reorderOrderedRefs(ordered, dragged, { kind: target.kind, id: target.id }, placement);
      if (nextOrder) {
        onReorderItems(nextOrder);
        if (options.sortMode() !== 'manual') {
          options.onSetSortMode?.()?.('manual');
        }
      }
    }
  }

  function onFlowDragOver(
    e: DragEvent & { currentTarget: HTMLElement },
    flowId: string,
    waiting: boolean,
    isTile = false,
  ) {
    if (waiting) return;
    const draggedId = draggingFlowId();
    if (!draggedId || draggedId === flowId) return;
    if (
      !options.onReorderPins?.() ||
      !options.pinOrder() ||
      !options.isPinned('flow', draggedId) ||
      !options.isPinned('flow', flowId)
    )
      return;
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    setDropIndicator({
      key: `flow:${flowId}`,
      placement: isTile ? resolveTileDropPlacement(e, rect) : resolveDropPlacement(e.clientY, rect),
    });
  }

  function onFlowDrop(e: DragEvent & { currentTarget: HTMLElement }, flowId: string, waiting: boolean, isTile = false) {
    if (waiting) return;
    const draggedId = draggingFlowId();
    if (!draggedId || !options.isPinned('flow', draggedId) || !options.isPinned('flow', flowId)) return;
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    handleDropOnFlow(flowId, isTile ? resolveTileDropPlacement(e, rect) : resolveDropPlacement(e.clientY, rect));
  }

  function onRosterDragOver(
    e: DragEvent & { currentTarget: HTMLElement },
    current: TRoster,
    inAttention: boolean,
    isTile = false,
  ) {
    if (inAttention) return;
    const dragged = draggingItem();
    if (!dragged || (dragged.kind === current.kind && dragged.id === current.id)) return;
    const draggedPinned = options.isPinned(dragged.kind, dragged.id);
    const targetPinned = options.isPinned(current.kind, current.id);
    if (draggedPinned !== targetPinned) return;
    if (draggedPinned && (!options.onReorderPins?.() || !options.pinOrder())) return;
    if (!draggedPinned && !options.onReorderItems?.() && !options.canManageGroups()) return;
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    setDropIndicator({
      key: `${current.kind}:${current.id}`,
      placement: isTile ? resolveTileDropPlacement(e, rect) : resolveDropPlacement(e.clientY, rect),
    });
  }

  function onRosterDrop(
    e: DragEvent & { currentTarget: HTMLElement },
    current: TRoster,
    inAttention: boolean,
    isTile = false,
  ) {
    if (inAttention) return;
    const dragged = draggingItem();
    if (!dragged) return;
    if (options.isPinned(dragged.kind, dragged.id) !== options.isPinned(current.kind, current.id)) return;
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    handleDropOnRosterItem(current, isTile ? resolveTileDropPlacement(e, rect) : resolveDropPlacement(e.clientY, rect));
  }

  function onRowDragLeave(e: DragEvent & { currentTarget: HTMLElement }, key: string) {
    if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
    if (dropIndicator()?.key === key) setDropIndicator(undefined);
  }

  return {
    draggingItem,
    setDraggingItem,
    draggingFlowId,
    setDraggingFlowId,
    draggingGroupId,
    setDraggingGroupId,
    draggingFlowGroupId,
    setDraggingFlowGroupId,
    dropTargetGroupId,
    setDropTargetGroupId,
    dropIndicator,
    clearDrag,
    clearHoverExpandTimer,
    scheduleHoverExpand,
    handleDropOntoFlowGroup,
    handleDropOntoGroup,
    onFlowDragOver,
    onFlowDrop,
    onRosterDragOver,
    onRosterDrop,
    onRowDragLeave,
  };
}
