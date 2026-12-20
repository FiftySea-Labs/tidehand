/**
 * Pure viewport dimension resolution helpers that shield responsive layouts
 * (especially iPad Navigation Rail / Split View shells) against transient or
 * poisoned `{ width: 0, height: 0 }` window dimension updates emitted by iOS
 * `RCTDeviceInfo` / `RCTKeyWindowValuesProxy` across lock/unlock and UIScene
 * transitions, without disturbing Android `adjustResize` keyboard height metrics.
 */

export interface ViewportSize {
  width: number;
  height: number;
}

export const DEFAULT_FALLBACK_VIEWPORT: ViewportSize = {
  width: 390,
  height: 844,
};

/**
 * Returns true when `size` carries finite positive `width` and `height`.
 */
export function isPositiveViewportSize(size: Partial<ViewportSize> | null | undefined): size is ViewportSize {
  return (
    typeof size?.width === 'number' &&
    Number.isFinite(size.width) &&
    size.width > 0 &&
    typeof size?.height === 'number' &&
    Number.isFinite(size.height) &&
    size.height > 0
  );
}

/**
 * Filters sub-pixel layout jitter (< 0.5pt) so floating-point rounding changes
 * do not trigger redundant layout renders.
 */
export function hasMeaningfulViewportDelta(
  prev: ViewportSize | null | undefined,
  next: ViewportSize,
  epsilon = 0.5,
): boolean {
  if (!prev) return true;
  return Math.abs(prev.width - next.width) >= epsilon || Math.abs(prev.height - next.height) >= epsilon;
}

/**
 * Resolves the most trustworthy viewport dimensions available:
 * - When `preferMeasuredRoot` is true (iOS):
 *   1. Positive root `onLayout` bounds (`measuredRoot`) — tracks UIKit/Yoga bounds
 *      across full-screen, Split View, Slide Over, Stage Manager, rotation, and
 *      lock/unlock even if `Dimensions` stalls or emits `{ 0, 0 }`.
 *   2. Positive `useWindowDimensions()` (`windowDims`) before the first layout pass.
 *   3. Last known positive viewport (`lastValid`).
 *   4. Default fallback (`390 x 844`).
 * - When `preferMeasuredRoot` is false (Android / non-iOS):
 *   1. Positive `useWindowDimensions()` (`windowDims`) — preserves full window height
 *      when Android `softwareKeyboardLayoutMode: 'resize'` shrinks the root view for
 *      the soft keyboard.
 *   2. Positive root `onLayout` bounds (`measuredRoot`) if `windowDims` is non-positive.
 *   3. Last known positive viewport (`lastValid`).
 *   4. Default fallback (`390 x 844`).
 */
export function resolveReliableViewportSize(input: {
  measuredRoot?: Partial<ViewportSize> | null;
  windowDims?: Partial<ViewportSize> | null;
  lastValid?: Partial<ViewportSize> | null;
  preferMeasuredRoot?: boolean;
  fallback?: ViewportSize;
}): ViewportSize {
  const preferMeasuredRoot = input.preferMeasuredRoot ?? true;
  const primary = preferMeasuredRoot ? input.measuredRoot : input.windowDims;
  const secondary = preferMeasuredRoot ? input.windowDims : input.measuredRoot;

  if (isPositiveViewportSize(primary)) {
    return { width: primary.width, height: primary.height };
  }
  if (isPositiveViewportSize(secondary)) {
    return { width: secondary.width, height: secondary.height };
  }
  if (isPositiveViewportSize(input.lastValid)) {
    return { width: input.lastValid.width, height: input.lastValid.height };
  }
  return input.fallback ?? DEFAULT_FALLBACK_VIEWPORT;
}
