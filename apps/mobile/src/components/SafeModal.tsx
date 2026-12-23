import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Modal, Platform, type ModalProps } from 'react-native';
import { DEFAULT_MODAL_DISMISS_FALLBACK_MS, shouldKeepModalChildrenMounted } from '../features/ui/modalTransition';
import { enterModalKeyScope } from '../features/keyboard/keyCommands';
import { useKeyCommand } from '../features/keyboard/useKeyCommand';
import { currentMobileLanguage } from '../i18n';
import { KeyCommandHost } from './KeyCommandHost';

export interface SafeModalProps extends Omit<ModalProps, 'visible' | 'children'> {
  visible: boolean;
  onDismiss?: () => void;
  children: React.ReactNode | (() => React.ReactNode);
}

/**
 * Keep-mounted wrapper around React Native `<Modal>` that prevents iOS Fabric's stale
 * `_modalContentsSnapshot` recycling flash while keeping closed modal trees unmounted.
 *
 * Callers MUST keep `<SafeModal visible={...}>` mounted in the React tree rather than
 * wrapping it in `{visible ? <SafeModal visible /> : null}`. React Native's own `Modal`
 * returns `null` internally when hidden, so keeping `<SafeModal>` mounted has negligible cost
 * while guaranteeing `visible` transitions `true -> false` cleanly before native unmount.
 */
export function SafeModal({ visible, onDismiss, children, ...modalProps }: SafeModalProps) {
  const isIos = Platform.OS === 'ios';
  const [awaitingDismiss, setAwaitingDismiss] = useState(visible && isIos);

  // Arm `awaitingDismiss` synchronously while open on iOS so the very first render after
  // `visible` flips `true -> false` keeps live children mounted through UIKit's exit animation.
  if (isIos && visible && !awaitingDismiss) {
    setAwaitingDismiss(true);
  }

  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const wasVisibleRef = useRef(visible);
  const dismissedForCurrentCloseRef = useRef(false);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nonIosFrameRef = useRef<number | null>(null);

  const clearTimers = useCallback(() => {
    if (fallbackTimerRef.current !== null) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
    if (nonIosFrameRef.current !== null) {
      cancelAnimationFrame(nonIosFrameRef.current);
      nonIosFrameRef.current = null;
    }
  }, []);

  const finalizeDismiss = useCallback(() => {
    clearTimers();
    if (visibleRef.current || dismissedForCurrentCloseRef.current) return;
    dismissedForCurrentCloseRef.current = true;
    setAwaitingDismiss(false);
    onDismissRef.current?.();
  }, [clearTimers]);

  useEffect(() => {
    const wasVisible = wasVisibleRef.current;
    wasVisibleRef.current = visible;

    if (visible) {
      dismissedForCurrentCloseRef.current = false;
      clearTimers();
      return;
    }

    if (!wasVisible) return;

    if (isIos) {
      clearTimers();
      // Guard against rare iOS cases where a modal closes before presentation finishes
      // and UIKit omits the `onDismiss` callback.
      fallbackTimerRef.current = setTimeout(() => {
        fallbackTimerRef.current = null;
        finalizeDismiss();
      }, DEFAULT_MODAL_DISMISS_FALLBACK_MS);
    } else {
      clearTimers();
      // React Native `<Modal onDismiss>` is iOS-only; mirror it on Android/Web on the next frame.
      nonIosFrameRef.current = requestAnimationFrame(() => {
        nonIosFrameRef.current = null;
        if (!visibleRef.current) {
          onDismissRef.current?.();
        }
      });
    }
  }, [clearTimers, finalizeDismiss, isIos, visible]);

  useEffect(() => {
    return () => {
      clearTimers();
    };
  }, [clearTimers]);

  useEffect(() => {
    if (!visible) return;
    return enterModalKeyScope();
  }, [visible]);

  useKeyCommand(
    'escape',
    () => {
      if (!modalProps.onRequestClose) return false;
      modalProps.onRequestClose({} as never);
      return true;
    },
    visible && Boolean(modalProps.onRequestClose),
  );

  const shouldRenderChildren = shouldKeepModalChildrenMounted(visible, awaitingDismiss, isIos);

  return (
    <Modal {...modalProps} visible={visible} onDismiss={finalizeDismiss}>
      {shouldRenderChildren ? (
        <KeyCommandHost language={currentMobileLanguage()} scope="modal">
          {typeof children === 'function' ? children() : children}
        </KeyCommandHost>
      ) : null}
    </Modal>
  );
}

/**
 * Retains the last non-null payload while a nullable-state modal is playing its iOS dismiss
 * animation so content does not blank out mid-fade/slide. Call `clearRetained` from `onDismiss`.
 */
export function useRetainedModalValue<T>(value: T | null | undefined): readonly [T | null, () => void] {
  const [retained, setRetained] = useState<T | null>(value ?? null);
  if (value !== null && value !== undefined && retained !== value) {
    setRetained(value);
  }
  const clearRetained = useCallback(() => {
    setRetained(null);
  }, []);
  return [value ?? retained, clearRetained] as const;
}

/**
 * Fabric-safe lazy mount latch for heavy modal/sheet wrappers.
 * Stays `false` until the modal is opened at least once so unopened modals mount
 * zero hooks or views on screen entry, then stays `true` so `<SafeModal>` always
 * observes the full `visible: true -> false` dismissal transition without recycling flashes.
 */
export function useModalEverOpened(open: boolean): boolean {
  const [everOpened, setEverOpened] = useState(open);
  if (open && !everOpened) {
    setEverOpened(true);
  }
  return everOpened;
}
