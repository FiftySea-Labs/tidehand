export type ModalBackAction = 'reset_and_close' | 'step_back' | 'close';

/**
 * Pure decision function for unified modal dismissal across Android hardware Back,
 * hardware-keyboard Escape, and iOS `pageSheet` swipe-down gestures.
 *
 * On iOS `pageSheet`, UIKit has already committed native dismissal before invoking
 * `onRequestClose`. Swallowing the callback to step back or show an Alert leaves the
 * React `visible` prop wedged at `true` while the native sheet is gone.
 */
export function resolveModalBackAction(input: { canStepBack: boolean; isIosPageSheet?: boolean }): ModalBackAction {
  if (input.isIosPageSheet) return 'reset_and_close';
  if (input.canStepBack) return 'step_back';
  return 'close';
}
