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
  preferPlacement?: 'up' | 'down';
  maxHeight?: number;
}): MenuPosition {
  const { anchorRect, menuWidth, menuHeight, viewportWidth, viewportHeight } = params;
  const align = params.align ?? 'end';
  const preferPlacement = params.preferPlacement ?? 'down';
  const maxAllowed = params.maxHeight ?? 360;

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
