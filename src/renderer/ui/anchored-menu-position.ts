const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 4;

export type MenuPosition = {
  top: number;
  left: number;
  maxHeight: number;
  openUpward: boolean;
};

/**
 * Pure viewport-clamped coordinate calculation for a fixed-position menu
 * anchored to either an element rect or a pointer point.
 */
export function computeAnchoredMenuPosition(params: {
  anchorRect: { top: number; bottom: number; left: number; right: number };
  menuWidth: number;
  menuHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  align?: 'start' | 'center' | 'end';
  side?: 'bottom' | 'right';
  preferPlacement?: 'up' | 'down';
  maxHeight?: number;
}): MenuPosition {
  const { anchorRect, menuWidth, menuHeight, viewportWidth, viewportHeight } = params;
  const align = params.align ?? 'end';
  const side = params.side ?? 'bottom';
  const preferPlacement = params.preferPlacement ?? 'down';
  const maxAllowed = params.maxHeight ?? 360;

  if (side === 'right') {
    const preferredRightLeft = anchorRect.right + ANCHOR_GAP * 2;
    const maxLeft = Math.max(VIEWPORT_MARGIN, viewportWidth - menuWidth - VIEWPORT_MARGIN);
    const fitsRight = preferredRightLeft + menuWidth + VIEWPORT_MARGIN <= viewportWidth;
    const left = fitsRight
      ? Math.max(VIEWPORT_MARGIN, preferredRightLeft)
      : Math.min(Math.max(VIEWPORT_MARGIN, anchorRect.left - menuWidth - ANCHOR_GAP * 2), maxLeft);
    const maxHeight = Math.max(120, Math.min(maxAllowed, viewportHeight - VIEWPORT_MARGIN * 2));
    const effectiveHeight = Math.min(menuHeight, maxHeight);
    const maxTop = Math.max(VIEWPORT_MARGIN, viewportHeight - effectiveHeight - VIEWPORT_MARGIN);
    const top = Math.min(Math.max(VIEWPORT_MARGIN, anchorRect.top), maxTop);
    return { top, left, maxHeight, openUpward: false };
  }

  const preferredLeft =
    align === 'start'
      ? anchorRect.left
      : align === 'center'
        ? (anchorRect.left + anchorRect.right) / 2 - menuWidth / 2
        : anchorRect.right - menuWidth;
  const maxLeft = Math.max(VIEWPORT_MARGIN, viewportWidth - menuWidth - VIEWPORT_MARGIN);
  const left = Math.min(Math.max(VIEWPORT_MARGIN, preferredLeft), maxLeft);

  const spaceBelow = Math.max(0, viewportHeight - anchorRect.bottom - ANCHOR_GAP - VIEWPORT_MARGIN);
  const spaceAbove = Math.max(0, anchorRect.top - ANCHOR_GAP - VIEWPORT_MARGIN);
  const desiredHeight = Math.min(menuHeight, maxAllowed);
  const openUpward =
    preferPlacement === 'up'
      ? spaceAbove >= desiredHeight || spaceAbove > spaceBelow
      : spaceBelow < desiredHeight && spaceAbove > spaceBelow;

  if (openUpward) {
    const maxHeight = Math.max(120, Math.min(maxAllowed, spaceAbove));
    const effectiveHeight = Math.min(menuHeight, maxHeight);
    const top = Math.max(VIEWPORT_MARGIN, anchorRect.top - ANCHOR_GAP - effectiveHeight);
    return { top, left, maxHeight, openUpward: true };
  }

  const maxHeight = Math.max(120, Math.min(maxAllowed, spaceBelow));
  const effectiveHeight = Math.min(menuHeight, maxHeight);
  const maxTop = Math.max(VIEWPORT_MARGIN, viewportHeight - effectiveHeight - VIEWPORT_MARGIN);
  const top = Math.min(Math.max(VIEWPORT_MARGIN, anchorRect.bottom + ANCHOR_GAP), maxTop);
  return { top, left, maxHeight, openUpward: false };
}

export type AnchoredPortalScrollAction = 'ignore' | 'reposition' | 'close';
export type AnchoredPortalResizeAction = 'reposition' | 'close';

export type RectLike = {
  top: number;
  bottom: number;
  left: number;
  right: number;
};

/**
 * Decides how an open `AnchoredMenuPortal` should respond to a capture-phase `scroll` event.
 * Ignores scrolls inside the portal itself and scrolls from unrelated sibling panes
 * (such as the chat transcript auto-scrolling during streaming output while an inspector
 * popover is open).
 */
export function resolveAnchoredPortalScrollAction(params: {
  role?: 'menu' | 'dialog';
  isInsideMenu: boolean;
  isRootScroll: boolean;
  hasAnchorEl: boolean;
  anchorInsideTarget: boolean;
  anchorPointInsideTarget?: boolean;
}): AnchoredPortalScrollAction {
  if (params.isInsideMenu) return 'ignore';
  if (params.hasAnchorEl) {
    if (!params.isRootScroll && !params.anchorInsideTarget) return 'ignore';
    return params.role === 'dialog' ? 'reposition' : 'close';
  }
  if (!params.isRootScroll && params.anchorPointInsideTarget === false) return 'ignore';
  return 'close';
}

/**
 * Decides whether a window `resize` should reposition a dialog-role popover anchored to a
 * connected trigger element or dismiss a transient menu.
 */
export function resolveAnchoredPortalResizeAction(params: {
  role?: 'menu' | 'dialog';
  anchorConnected: boolean;
}): AnchoredPortalResizeAction {
  return params.role === 'dialog' && params.anchorConnected ? 'reposition' : 'close';
}

/**
 * Returns whether an anchor rect has positive visible area and intersects the visible
 * bounds (viewport or its scrolling container). Rejects zero-area rects produced by
 * collapsed columns (e.g. a 0px-wide closed inspector).
 */
export function isRectIntersectingBounds(rect: RectLike, bounds: RectLike): boolean {
  if (rect.right <= rect.left || rect.bottom <= rect.top) return false;
  return rect.bottom > bounds.top && rect.top < bounds.bottom && rect.right > bounds.left && rect.left < bounds.right;
}
