/**
 * Pure keyboard overlap and adaptive modal geometry helpers for phones and tablets.
 *
 * Handles:
 * - iPad floating/split software keyboards (narrower than the viewport) without
 *   adding bogus full-height bottom padding;
 * - iPad external hardware keyboard shortcut bars (<= 64pt height) without lifting
 *   centered dialogs off-center;
 * - Android edge-to-edge layouts where `adjustResize` may or may not shrink the
 *   window frame when the IME opens.
 */

import { CENTERED_MODAL_MIN_WIDTH } from '../../theme/adaptiveLayout';

export const DOCKED_KEYBOARD_WIDTH_RATIO = 0.95;
export const HARDWARE_SHORTCUT_BAR_MAX_HEIGHT = 64;
export const ANDROID_RESIZE_DETECT_THRESHOLD = 10;

export interface KeyboardFrameMetrics {
  screenX?: number;
  screenY: number;
  width: number;
  height: number;
}

export interface ModalKeyboardLiftInput {
  platform: 'ios' | 'android' | 'other';
  frame: KeyboardFrameMetrics | null;
  viewportWidth: number;
  viewportHeight: number;
  /** Maximum observed height while keyboard is hidden (tracks whether Android shrank the window). */
  fullViewportHeight: number;
  systemBarBottom: number;
  isPad?: boolean;
}

export interface ModalPresentationInput {
  width: number;
  height: number;
  keyboardHeight: number;
  topInset: number;
  bottomInset: number;
  maxHeightRatio?: number;
  preferredMaxWidth?: number;
}

export interface ModalPresentationMetrics {
  centered: boolean;
  cardWidth: number;
  maxHeight: number;
  paddingTop: number;
  paddingBottom: number;
  paddingHorizontal: number;
}

/**
 * Tracks the unshrunk full viewport height within a given window width so Android
 * `adjustResize` shrinking the window before `keyboardDidShow` fires never overwrites
 * the baseline downward. Only resets downward when width changes (rotation / Split View).
 */
export function updateTrackedFullHeight(
  prevFullHeight: number,
  prevWidth: number,
  nextWidth: number,
  nextHeight: number,
): { fullHeight: number; width: number } {
  if (!Number.isFinite(nextHeight) || nextHeight <= 0) {
    return { fullHeight: prevFullHeight, width: prevWidth };
  }
  if (!Number.isFinite(prevFullHeight) || prevFullHeight <= 0 || Math.abs(nextWidth - prevWidth) > 1) {
    return { fullHeight: nextHeight, width: nextWidth };
  }
  return {
    fullHeight: Math.max(prevFullHeight, nextHeight),
    width: prevWidth,
  };
}

/**
 * A keyboard spanning at least 95% of the viewport width is considered docked.
 * Narrower keyboards on iPad / Android tablets are floating or split keyboards.
 */
export function isDockedKeyboard(frame: Pick<KeyboardFrameMetrics, 'width'>, viewportWidth: number): boolean {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return true;
  if (!Number.isFinite(frame.width) || frame.width <= 0) return true;
  return frame.width >= viewportWidth * DOCKED_KEYBOARD_WIDTH_RATIO;
}

/**
 * Computes how much bottom clearance a modal container needs above the active keyboard.
 */
export function computeModalKeyboardLift(input: ModalKeyboardLiftInput): number {
  const { platform, frame, viewportWidth, viewportHeight, fullViewportHeight, systemBarBottom } = input;
  if (!frame || !Number.isFinite(frame.height) || frame.height <= 0) {
    return 0;
  }

  const docked = isDockedKeyboard(frame, viewportWidth);
  if (!docked) {
    // Floating / undocked tablet keyboards should not push centered dialogs out of view.
    return 0;
  }

  if (platform === 'ios') {
    // External Magic Keyboard / Smart Keyboard attaches a thin ~50-55pt shortcut bar at the bottom.
    if (input.isPad && frame.height <= HARDWARE_SHORTCUT_BAR_MAX_HEIGHT) {
      return 0;
    }
    // Only apply screenY-based overlap when the keyboard actually touches the bottom of the window
    // (guards against Stage Manager windows positioned above the keyboard).
    if (Number.isFinite(frame.screenY) && frame.screenY > 0) {
      const overlap = Math.round(viewportHeight - frame.screenY);
      if (overlap <= 0) return 0;
      return Math.min(Math.round(frame.height), overlap);
    }
    return Math.max(0, Math.round(frame.height));
  }

  if (platform === 'android') {
    const viewportShrunk = fullViewportHeight - viewportHeight > ANDROID_RESIZE_DETECT_THRESHOLD;
    if (viewportShrunk) {
      // System `adjustResize` already shrank the modal host; avoid double-padding.
      return 0;
    }
    return Math.max(0, Math.round(frame.height - Math.max(0, systemBarBottom)));
  }

  return Math.max(0, Math.round(frame.height));
}

/**
 * Computes responsive bottom-sheet vs centered floating card dimensions for modals.
 */
export function computeModalPresentation(input: ModalPresentationInput): ModalPresentationMetrics {
  const safeWidth = Number.isFinite(input.width) && input.width > 0 ? input.width : 390;
  const safeHeight = Number.isFinite(input.height) && input.height > 0 ? input.height : 844;
  const kb = Math.max(0, Math.round(input.keyboardHeight || 0));
  const topInset = Math.max(0, Math.round(input.topInset || 0));
  const bottomInset = Math.max(0, Math.round(input.bottomInset || 0));
  const centered = safeWidth >= CENTERED_MODAL_MIN_WIDTH;

  if (centered) {
    const paddingHorizontal = 20;
    const paddingTop = Math.max(topInset + 20, 24);
    const paddingBottom = kb > 0 ? kb + 16 : Math.max(bottomInset + 20, 24);
    const availableHeight = Math.max(220, safeHeight - paddingTop - paddingBottom);
    const ratioCap = Math.round(safeHeight * Math.min(input.maxHeightRatio ?? 0.86, 0.88));
    const maxHeight = Math.min(availableHeight, ratioCap, 680);
    const cardWidth = Math.min(input.preferredMaxWidth ?? 560, Math.max(320, safeWidth - paddingHorizontal * 2));
    return {
      centered: true,
      cardWidth,
      maxHeight,
      paddingTop,
      paddingBottom,
      paddingHorizontal,
    };
  }

  const paddingHorizontal = 16;
  const paddingTop = topInset + 28;
  const paddingBottom = kb > 0 ? kb + 12 : Math.max(bottomInset, 16);
  const availableHeight = Math.max(200, safeHeight - paddingBottom - paddingTop);
  const ratioCap = Math.round(safeHeight * (input.maxHeightRatio ?? 0.86));
  const maxHeight = Math.min(availableHeight, ratioCap);

  return {
    centered: false,
    cardWidth: Math.max(280, safeWidth - paddingHorizontal * 2),
    maxHeight,
    paddingTop,
    paddingBottom,
    paddingHorizontal,
  };
}
