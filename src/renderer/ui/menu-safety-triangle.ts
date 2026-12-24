/**
 * Multi-level desktop menu opening/closing delays and safety triangle controller
 * implementing AGENTS.md §4 (Interaction and Desktop Menus).
 *
 * When the pointer leaves a parent menu item toward its submenu, a triangle is formed
 * from the pointer's departure position and the top and bottom endpoints of the submenu
 * edge facing the parent. While the pointer stays inside that triangle, the submenu stays
 * open and switching to sibling menu items passed over is deferred.
 */

export interface Point2D {
  x: number;
  y: number;
}

export interface RectBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function cross(o: Point2D, a: Point2D, b: Point2D): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

/**
 * Returns true if `point` lies inside (or on the boundary of) the triangle formed by
 * `departure`, `edgeTop`, and `edgeBottom`.
 */
export function pointInSafetyTriangle(
  point: Point2D,
  departure: Point2D,
  edgeTop: Point2D,
  edgeBottom: Point2D,
): boolean {
  const area2 = Math.abs(cross(departure, edgeTop, edgeBottom));
  if (area2 < 1e-6) return false;

  const d1 = cross(point, departure, edgeTop);
  const d2 = cross(point, edgeTop, edgeBottom);
  const d3 = cross(point, edgeBottom, departure);

  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

/**
 * Resolves the top and bottom vertices of the submenu edge facing the departure point
 * (supports both right-opening and left-opening submenus).
 */
export function resolveFacingSubmenuEdge(
  departure: Point2D,
  submenuRect: RectBounds,
): { edgeTop: Point2D; edgeBottom: Point2D } {
  const submenuCenterX = (submenuRect.left + submenuRect.right) / 2;
  const facingX = departure.x <= submenuCenterX ? submenuRect.left : submenuRect.right;
  return {
    edgeTop: { x: facingX, y: submenuRect.top },
    edgeBottom: { x: facingX, y: submenuRect.bottom },
  };
}

export interface SubmenuSafetyControllerOptions {
  openDelayMs?: number;
  closeDelayMs?: number;
  onActivate: (itemId: string | null) => void;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface SubmenuSafetyController {
  getActiveId(): string | null;
  activateNow(itemId: string | null): void;
  onPointerEnterParent(itemId: string, pointer: Point2D, activeSubmenuRect?: RectBounds | null): void;
  onPointerMove(pointer: Point2D, activeSubmenuRect?: RectBounds | null): void;
  onPointerLeaveParent(pointer: Point2D, activeSubmenuRect?: RectBounds | null): void;
  onPointerEnterSubmenu(): void;
  onPointerLeaveMenu(): void;
  dispose(): void;
}

export function createSubmenuSafetyController(options: SubmenuSafetyControllerOptions): SubmenuSafetyController {
  const openDelayMs = options.openDelayMs ?? 120;
  const closeDelayMs = options.closeDelayMs ?? 260;
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));

  let activeId: string | null = null;
  let pendingId: string | null = null;
  let pendingDeferred = false;
  let departure: Point2D | null = null;
  let openTimer: ReturnType<typeof setTimeout> | undefined;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;

  function clearAllTimers() {
    if (openTimer !== undefined) {
      clearTimer(openTimer);
      openTimer = undefined;
    }
    if (closeTimer !== undefined) {
      clearTimer(closeTimer);
      closeTimer = undefined;
    }
  }

  function activate(nextId: string | null) {
    clearAllTimers();
    pendingId = null;
    pendingDeferred = false;
    if (activeId === nextId) return;
    activeId = nextId;
    options.onActivate(nextId);
  }

  function isProtectedByTriangle(pointer: Point2D, submenuRect?: RectBounds | null): boolean {
    if (!activeId || !departure || !submenuRect) return false;
    const { edgeTop, edgeBottom } = resolveFacingSubmenuEdge(departure, submenuRect);
    return pointInSafetyTriangle(pointer, departure, edgeTop, edgeBottom);
  }

  function scheduleSwitch(targetId: string, delayMs: number, deferred = false) {
    clearAllTimers();
    pendingId = targetId;
    pendingDeferred = deferred;
    openTimer = setTimer(() => {
      openTimer = undefined;
      activate(targetId);
    }, delayMs);
  }

  return {
    getActiveId() {
      return activeId;
    },

    activateNow(itemId) {
      departure = null;
      activate(itemId);
    },

    onPointerEnterParent(itemId, pointer, activeSubmenuRect) {
      if (itemId === activeId) {
        clearAllTimers();
        pendingId = null;
        pendingDeferred = false;
        departure = pointer;
        return;
      }
      if (isProtectedByTriangle(pointer, activeSubmenuRect)) {
        // Defer sibling switch while pointer travels inside the safety triangle toward the submenu.
        scheduleSwitch(itemId, closeDelayMs, true);
        return;
      }
      if (!activeId) {
        departure = pointer;
      }
      scheduleSwitch(itemId, openDelayMs, false);
    },

    onPointerMove(pointer, activeSubmenuRect) {
      if (!activeId) return;
      if (isProtectedByTriangle(pointer, activeSubmenuRect)) {
        if (pendingId !== null) {
          scheduleSwitch(pendingId, closeDelayMs, true);
        } else if (closeTimer !== undefined) {
          clearAllTimers();
          closeTimer = setTimer(() => {
            closeTimer = undefined;
            activate(null);
          }, closeDelayMs);
        }
        return;
      }
      // Pointer moved outside the triangle; promote only a previously deferred sibling switch once
      // so continuous 60Hz pointermove events outside the triangle never repeatedly reset openTimer.
      if (pendingDeferred && pendingId !== null && pendingId !== activeId) {
        const next = pendingId;
        pendingDeferred = false;
        scheduleSwitch(next, openDelayMs, false);
      }
    },

    onPointerLeaveParent(pointer, activeSubmenuRect) {
      departure = pointer;
      if (!activeId || !activeSubmenuRect) {
        clearAllTimers();
        pendingId = null;
        pendingDeferred = false;
        return;
      }
      clearAllTimers();
      pendingId = null;
      pendingDeferred = false;
      closeTimer = setTimer(() => {
        closeTimer = undefined;
        activate(null);
      }, closeDelayMs);
    },

    onPointerEnterSubmenu() {
      clearAllTimers();
      pendingId = null;
      pendingDeferred = false;
      departure = null;
    },

    onPointerLeaveMenu() {
      clearAllTimers();
      pendingId = null;
      pendingDeferred = false;
      closeTimer = setTimer(() => {
        closeTimer = undefined;
        departure = null;
        activate(null);
      }, closeDelayMs);
    },

    dispose() {
      clearAllTimers();
      pendingId = null;
      pendingDeferred = false;
      departure = null;
    },
  };
}
