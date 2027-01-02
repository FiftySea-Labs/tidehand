import { useCallback } from 'react';
import { Keyboard, Platform } from 'react-native';
import { resolveModalBackAction } from './modalStepBackLogic';

export { resolveModalBackAction, type ModalBackAction } from './modalStepBackLogic';

export interface UseModalStepBackParams {
  canStepBack: boolean;
  onStepBack: () => void;
  onClose: () => void;
  /** Optional cleanup for nested sub-views when an iOS `pageSheet` dismisses directly. */
  onResetSubViews?: () => void;
  /** Set `true` only when hosted inside a native iOS `pageSheet` `<Modal>` (`AdaptiveSheetModal` on iOS). */
  isPageSheet?: boolean;
  /** Optional guard that skips stepping back on non-pageSheet platforms while a mutation is in flight. */
  busy?: boolean;
}

/**
 * Returns a single `handleRequestClose` callback for `<SafeModal onRequestClose>`,
 * `<KeyboardAwareBottomSheet onClose>`, and `<AdaptiveSheetModal onClose>` so Android
 * hardware Back and hardware-keyboard `Esc` step backward cleanly through drill-down
 * sub-views instead of dismissing the entire modal, while preventing iOS `pageSheet`
 * state desyncs.
 */
export function useModalStepBack(params: UseModalStepBackParams): () => void {
  const { canStepBack, onStepBack, onClose, onResetSubViews, isPageSheet = false, busy = false } = params;

  return useCallback(() => {
    const isIosPageSheet = Platform.OS === 'ios' && isPageSheet;
    const action = resolveModalBackAction({ canStepBack, isIosPageSheet });

    if (action === 'reset_and_close') {
      Keyboard.dismiss();
      onResetSubViews?.();
      onClose();
      return;
    }

    if (busy) return;
    Keyboard.dismiss();

    if (action === 'step_back') {
      onStepBack();
      return;
    }
    onClose();
  }, [busy, canStepBack, isPageSheet, onClose, onResetSubViews, onStepBack]);
}
