/**
 * Pure responsive layout metrics for phone vs iPad / wide tablets (P2-3).
 * Keeps reading lines comfortable and aligns padding to the 4px spacing grid.
 */
export interface AdaptiveLayoutMetrics {
  width: number;
  isWide: boolean;
  isDesktopWide: boolean;
  columns: 1 | 2;
  maxContentWidth: number;
  horizontalPadding: number;
}

export function computeAdaptiveLayout(width: number): AdaptiveLayoutMetrics {
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 390;
  const isWide = safeWidth >= 768;
  const isDesktopWide = safeWidth >= 1024;
  return {
    width: safeWidth,
    isWide,
    isDesktopWide,
    columns: isWide ? 2 : 1,
    maxContentWidth: isDesktopWide ? 840 : isWide ? 680 : safeWidth,
    horizontalPadding: isWide ? 28 : 20,
  };
}
