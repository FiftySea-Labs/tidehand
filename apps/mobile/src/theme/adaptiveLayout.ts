/**
 * Pure responsive layout metrics for phone, tablet portrait/split-view, and
 * wide tablet landscape viewports. Keeps reading lines comfortable, aligns
 * spacing to the 4px grid, and supports pane-scoped measurements.
 */

export type WindowSizeClass = 'compact' | 'medium' | 'expanded';

export const COMPACT_MAX_WIDTH = 699;
export const MEDIUM_MIN_WIDTH = 700;
export const EXPANDED_MIN_WIDTH = 960;
export const CENTERED_MODAL_MIN_WIDTH = 600;
export const SHORT_VIEWPORT_MAX_HEIGHT = 519;

export interface AdaptiveLayoutMetrics {
  /** Effective container width (pane width when nested, otherwise window width). */
  width: number;
  /** Current viewport height. */
  height: number;
  /** Three-tier responsive window size class. */
  sizeClass: WindowSizeClass;
  /** True on tablet portrait / Split View / landscape (`width >= 700`). */
  isWide: boolean;
  /** True on wide tablet landscape (`width >= 960`). */
  isDesktopWide: boolean;
  isLandscape: boolean;
  isShortViewport: boolean;
  columns: 1 | 2;
  /** Maximum container width for lists, tabs, and general overview screens. */
  maxContentWidth: number;
  /** Comfortable editorial reading width for chat streams and floating composers. */
  readingMaxWidth: number;
  /** Maximum container width for Flow details, run details, and structured views. */
  detailMaxWidth: number;
  /** Maximum width for user prompt bubbles (capped at 540pt on wide screens). */
  userBubbleMaxWidth: number;
  /** Maximum card width for centered floating bottom-sheet modals on wide screens. */
  modalCardWidth: number;
  /** Maximum card width for large sheet/preview modals on wide Android tablets. */
  sheetModalMaxWidth: number;
  /** Whether sheet modals should float centered instead of spanning full bottom width. */
  useCenteredModal: boolean;
  /** Responsive grid column count for Workspace Library tiles. */
  libraryGridColumns: 2 | 3 | 4;
  horizontalPadding: number;
}

export function resolveWindowSizeClass(width: number): WindowSizeClass {
  if (width >= EXPANDED_MIN_WIDTH) return 'expanded';
  if (width >= MEDIUM_MIN_WIDTH) return 'medium';
  return 'compact';
}

export function computeAdaptiveLayout(width: number, height = 844): AdaptiveLayoutMetrics {
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 390;
  const safeHeight = Number.isFinite(height) && height > 0 ? height : 844;
  const sizeClass = resolveWindowSizeClass(safeWidth);
  const isWide = sizeClass !== 'compact';
  const isDesktopWide = sizeClass === 'expanded';
  const isLandscape = safeWidth > safeHeight;
  const isShortViewport = safeHeight <= SHORT_VIEWPORT_MAX_HEIGHT;
  const useCenteredModal = safeWidth >= CENTERED_MODAL_MIN_WIDTH;

  const readingMaxWidth = isDesktopWide ? 760 : isWide ? 720 : safeWidth;
  const detailMaxWidth = isDesktopWide ? 820 : isWide ? 720 : safeWidth;
  const maxContentWidth = isDesktopWide ? 840 : isWide ? 720 : safeWidth;
  const userBubbleMaxWidth = isWide ? Math.min(Math.round(readingMaxWidth * 0.74), 540) : Math.round(safeWidth * 0.84);
  const modalCardWidth = useCenteredModal
    ? Math.min(560, Math.max(320, safeWidth - 40))
    : Math.max(280, safeWidth - 32);
  const sheetModalMaxWidth = useCenteredModal ? Math.min(820, Math.max(480, safeWidth - 48)) : safeWidth;
  const libraryGridColumns: 2 | 3 | 4 = safeWidth > 820 ? 4 : safeWidth >= 520 ? 3 : 2;

  return {
    width: safeWidth,
    height: safeHeight,
    sizeClass,
    isWide,
    isDesktopWide,
    isLandscape,
    isShortViewport,
    columns: isWide ? 2 : 1,
    maxContentWidth,
    readingMaxWidth,
    detailMaxWidth,
    userBubbleMaxWidth,
    modalCardWidth,
    sheetModalMaxWidth,
    useCenteredModal,
    libraryGridColumns,
    horizontalPadding: isWide ? 28 : 20,
  };
}
