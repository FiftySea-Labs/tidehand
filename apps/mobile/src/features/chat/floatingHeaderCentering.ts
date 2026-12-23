/**
 * Pure geometry helpers for clamping mobile floating chat header title pills to
 * the true horizontal center of their header container (screen or iPad detail pane)
 * even when leading and trailing edge controls have asymmetric widths
 * (e.g., 40pt back/sidebar circle vs. 76pt `[squarePen | ...]` dual capsule).
 */

export interface FloatingHeaderCenteringMetrics {
  /** Measured width of the symmetric floating header container (`left: 16, right: 16`). */
  readonly headerWidth: number;
  /** Measured horizontal x-offset of the middle `flex: 1` slot inside the header container. */
  readonly slotX: number;
  /** Measured width of the middle `flex: 1` slot inside the header container. */
  readonly slotWidth: number;
  /** Measured width of the title pill wrapper inside the middle slot. */
  readonly pillWidth: number;
}

/** Suppress sub-pixel floating-point layout jitter when caching measured header metrics. */
export const FLOATING_HEADER_LAYOUT_EPSILON = 0.5;

/** Skip negligible sub-pixel transforms when the header is already effectively centered. */
export const FLOATING_HEADER_SHIFT_DEADZONE = 0.25;

/**
 * Returns true when two measured layout coordinates differ by at least one visual half-point.
 */
export function hasMeaningfulHeaderMetricDelta(prev: number, next: number): boolean {
  if (!Number.isFinite(next)) return false;
  if (!Number.isFinite(prev)) return true;
  return Math.abs(next - prev) >= FLOATING_HEADER_LAYOUT_EPSILON;
}

/**
 * Computes the horizontal `translateX` shift needed to align a flex-centered title pill
 * with the true horizontal midpoint of its floating header container, strictly clamped so
 * the pill never exits its safe middle slot or overlaps either edge control.
 *
 * Geometry:
 * - `targetCenter = headerWidth / 2` (true screen/pane center because header insets are symmetric)
 * - `slotCenter = slotX + slotWidth / 2` (default flex-centered midpoint of the pill)
 * - `desiredShift = targetCenter - slotCenter` (handles LTR, RTL, hairline widths, and dynamic buttons)
 * - `halfRoom = max(0, (slotWidth - pillWidth) / 2)` (available slack on each side inside the slot)
 * - `shiftX = clamp(desiredShift, -halfRoom, +halfRoom)`
 */
export function computeFloatingHeaderCenterShift(metrics: FloatingHeaderCenteringMetrics): number {
  const { headerWidth, slotX, slotWidth, pillWidth } = metrics;
  if (
    !Number.isFinite(headerWidth) ||
    !Number.isFinite(slotX) ||
    !Number.isFinite(slotWidth) ||
    !Number.isFinite(pillWidth)
  ) {
    return 0;
  }
  if (headerWidth <= 0 || slotWidth <= 0 || pillWidth <= 0) {
    return 0;
  }
  // Ignore transient stale measurements during rotation/Split View shrinks where slot bounds exceed headerWidth.
  if (slotX < -FLOATING_HEADER_LAYOUT_EPSILON || slotX + slotWidth > headerWidth + FLOATING_HEADER_LAYOUT_EPSILON) {
    return 0;
  }

  const targetCenter = headerWidth / 2;
  const slotCenter = slotX + slotWidth / 2;
  const desiredShift = targetCenter - slotCenter;
  const halfRoom = Math.max(0, (slotWidth - pillWidth) / 2);
  const clamped = Math.max(-halfRoom, Math.min(halfRoom, desiredShift));

  return Math.abs(clamped) < FLOATING_HEADER_SHIFT_DEADZONE ? 0 : clamped;
}
