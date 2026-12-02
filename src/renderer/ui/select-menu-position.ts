export interface SelectMenuCoords {
  top: number;
  left: number;
  minWidth: number;
  maxHeight: number;
  openUpward: boolean;
}

export const SELECT_MENU_DEFAULT_MAX_HEIGHT = 280;

const VIEWPORT_MARGIN = 8;
const MENU_GAP = 6;

/**
 * Pure viewport-aware placement calculator for floating select popovers.
 * Flips upward when space below is tight and clamps horizontal bounds.
 */
export function computeSelectMenuPosition(
  trigger: { left: number; right: number; top: number; bottom: number; width: number },
  viewport: { width: number; height: number },
  align: 'start' | 'end' = 'start',
  estimatedHeight = SELECT_MENU_DEFAULT_MAX_HEIGHT,
): SelectMenuCoords {
  const minWidth = Math.min(
    Math.max(Math.round(trigger.width), 176),
    Math.max(176, viewport.width - 2 * VIEWPORT_MARGIN),
  );
  const spaceBelow = Math.max(0, viewport.height - trigger.bottom - VIEWPORT_MARGIN - MENU_GAP);
  const spaceAbove = Math.max(0, trigger.top - VIEWPORT_MARGIN - MENU_GAP);
  const openUpward = spaceBelow < Math.min(estimatedHeight, 200) && spaceAbove > spaceBelow;
  const maxHeight = Math.max(120, Math.min(SELECT_MENU_DEFAULT_MAX_HEIGHT, openUpward ? spaceAbove : spaceBelow));
  const top = openUpward
    ? Math.max(VIEWPORT_MARGIN, trigger.top - MENU_GAP - Math.min(estimatedHeight, maxHeight))
    : Math.min(viewport.height - VIEWPORT_MARGIN - 40, trigger.bottom + MENU_GAP);

  const rawLeft = align === 'end' ? trigger.right - minWidth : trigger.left;
  const left = Math.max(VIEWPORT_MARGIN, Math.min(rawLeft, viewport.width - minWidth - VIEWPORT_MARGIN));

  return {
    top: Math.round(top),
    left: Math.round(left),
    minWidth,
    maxHeight: Math.round(maxHeight),
    openUpward,
  };
}
