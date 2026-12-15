import type React from 'react';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { Platform, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native';
import type { LegendListRef } from '@legendapp/list';
import * as Haptics from 'expo-haptics';
import type { InitialBottomScrollTracker } from '../bots/initialScrollBottom';
import {
  createMobileScrollToBottomTracker,
  MOBILE_SCROLL_TO_BOTTOM_DEFAULT_NEAR_BOTTOM_PX,
  type MobileScrollToBottomSnapshot,
} from './mobileScrollToBottomModel';

export interface MobileScrollToBottomController {
  /** External-store subscription consumed by `MobileScrollToBottomButton` (zero parent screen re-renders). */
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => MobileScrollToBottomSnapshot;
  /** Feed LegendList scroll events without triggering React state updates on the screen. */
  readonly onScroll: (ev: NativeSyntheticEvent<NativeScrollEvent>) => { readonly nearBottom: boolean };
  /** Cancel any in-flight scroll-to-bottom guard as soon as the user drags the list. */
  readonly onScrollBeginDrag: () => void;
  /** Re-verify landing position when variable-height items measure during an explicit jump. */
  readonly onContentSizeChange: () => void;
  /** Notify when another navigation control programmatically jumps away from the bottom. */
  readonly onProgrammaticJumpAway: () => void;
  /** Reset button state and scroll to bottom if the user sends a message while scrolled up. */
  readonly onUserSend: () => void;
  /** Smoothly scroll back to the latest message and restore bottom auto-follow. */
  readonly jumpToBottom: () => void;
}

export interface UseMobileScrollToBottomOptions {
  readonly sessionKey: string | undefined;
  readonly tailKey: string | undefined;
  readonly isStreaming: boolean;
  readonly suppressed: boolean;
  readonly reduceMotion: boolean;
  readonly nearBottomThresholdPx?: number;
  readonly listRef: React.RefObject<LegendListRef | null>;
  readonly nearBottomRef: React.MutableRefObject<boolean>;
  readonly initialScrollRef: React.RefObject<InitialBottomScrollTracker>;
}

const VERIFY_DELAY_ANIMATED_MS = 360;
const VERIFY_DELAY_REDUCED_MS = 60;

/**
 * Scroll-isolated controller for the floating "Scroll to bottom" button in Mobile
 * 1:1 BOT and Group chats. All high-frequency scroll metrics live inside mutable refs
 * so scrolling never re-renders the parent chat screen or `LegendList`.
 */
export function useMobileScrollToBottom(options: UseMobileScrollToBottomOptions): MobileScrollToBottomController {
  const {
    sessionKey,
    tailKey,
    isStreaming,
    suppressed,
    reduceMotion,
    nearBottomThresholdPx = MOBILE_SCROLL_TO_BOTTOM_DEFAULT_NEAR_BOTTOM_PX,
    listRef,
    nearBottomRef,
    initialScrollRef,
  } = options;

  const trackerRef = useRef<ReturnType<typeof createMobileScrollToBottomTracker> | null>(null);
  if (!trackerRef.current) {
    trackerRef.current = createMobileScrollToBottomTracker({ nearBottomThresholdPx });
  }

  const listenersRef = useRef<Set<() => void>>(new Set());
  const verifyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const envRef = useRef({
    listRef,
    nearBottomRef,
    initialScrollRef,
    reduceMotion,
  });
  envRef.current = {
    listRef,
    nearBottomRef,
    initialScrollRef,
    reduceMotion,
  };

  const emit = useCallback(() => {
    for (const listener of listenersRef.current) {
      listener();
    }
  }, []);

  const clearVerifyTimer = useCallback(() => {
    if (verifyTimerRef.current !== null) {
      clearTimeout(verifyTimerRef.current);
      verifyTimerRef.current = null;
    }
  }, []);

  const runVerifyCheck = useCallback(() => {
    const tracker = trackerRef.current;
    if (!tracker) return;
    if (tracker.evaluateJumpVerify(Date.now()) === 'retry') {
      envRef.current.nearBottomRef.current = true;
      envRef.current.listRef.current?.scrollToEnd({ animated: false });
    }
  }, []);

  const scheduleVerifyCheck = useCallback(
    (delayMs: number) => {
      clearVerifyTimer();
      verifyTimerRef.current = setTimeout(() => {
        verifyTimerRef.current = null;
        runVerifyCheck();
      }, delayMs);
    },
    [clearVerifyTimer, runVerifyCheck],
  );

  // Reset state on conversation or session switch.
  useEffect(() => {
    clearVerifyTimer();
    const tracker = trackerRef.current;
    if (tracker?.onSessionChange(sessionKey)) {
      emit();
    }
  }, [clearVerifyTimer, emit, sessionKey]);

  // Track tail message arrival and active streaming while away from bottom.
  useEffect(() => {
    const tracker = trackerRef.current;
    if (tracker?.onTailUpdate({ tailKey, isStreaming })) {
      emit();
    }
  }, [emit, isStreaming, tailKey]);

  // Sync temporary overlay suppression (modals, mention palette, share select, empty chat).
  useEffect(() => {
    const tracker = trackerRef.current;
    if (tracker?.setSuppressed(suppressed)) {
      emit();
    }
  }, [emit, suppressed]);

  useEffect(() => {
    return () => {
      clearVerifyTimer();
    };
  }, [clearVerifyTimer]);

  const subscribe = useCallback((listener: () => void) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const getSnapshot = useCallback(
    () => trackerRef.current?.getSnapshot() ?? createMobileScrollToBottomTracker().getSnapshot(),
    [],
  );

  const onScroll = useCallback(
    (ev: NativeSyntheticEvent<NativeScrollEvent>) => {
      const tracker = trackerRef.current!;
      const { contentOffset, contentSize, layoutMeasurement } = ev.nativeEvent;
      const isInitialSettling = envRef.current.initialScrollRef.current.isSettling();
      const result = tracker.onScroll(
        {
          offsetY: contentOffset.y,
          contentHeight: contentSize.height,
          viewportHeight: layoutMeasurement.height,
        },
        { isInitialSettling, nowMs: Date.now() },
      );
      if (!tracker.isJumpGuardActive(Date.now())) {
        clearVerifyTimer();
      }
      if (result.changed) {
        emit();
      }
      return { nearBottom: result.nearBottom };
    },
    [clearVerifyTimer, emit],
  );

  const onScrollBeginDrag = useCallback(() => {
    clearVerifyTimer();
    if (trackerRef.current?.onUserDragStart()) {
      emit();
    }
  }, [clearVerifyTimer, emit]);

  const onContentSizeChange = useCallback(() => {
    const tracker = trackerRef.current;
    if (!tracker || !tracker.isJumpGuardActive(Date.now())) return;
    runVerifyCheck();
  }, [runVerifyCheck]);

  const onProgrammaticJumpAway = useCallback(() => {
    clearVerifyTimer();
    if (trackerRef.current?.onProgrammaticJumpAway()) {
      emit();
    }
  }, [clearVerifyTimer, emit]);

  const performJumpToBottom = useCallback(
    (withHaptic: boolean) => {
      const tracker = trackerRef.current!;
      const {
        listRef: activeListRef,
        nearBottomRef: activeNearBottomRef,
        initialScrollRef: activeInitialRef,
        reduceMotion: reduced,
      } = envRef.current;

      if (withHaptic && (Platform.OS === 'ios' || Platform.OS === 'android')) {
        void Haptics.selectionAsync().catch(() => {});
      }

      activeInitialRef.current.onLoadOlder();
      activeNearBottomRef.current = true;
      if (tracker.onJumpToBottom(Date.now())) {
        emit();
      }

      activeListRef.current?.scrollToEnd({ animated: !reduced });
      scheduleVerifyCheck(reduced ? VERIFY_DELAY_REDUCED_MS : VERIFY_DELAY_ANIMATED_MS);
    },
    [emit, scheduleVerifyCheck],
  );

  const jumpToBottom = useCallback(() => {
    performJumpToBottom(true);
  }, [performJumpToBottom]);

  const onUserSend = useCallback(() => {
    const tracker = trackerRef.current;
    if (!tracker) return;
    const wasAway = tracker.getSnapshot().awayFromBottom;
    envRef.current.nearBottomRef.current = true;
    if (wasAway) {
      performJumpToBottom(false);
    } else if (tracker.onJumpToBottom(Date.now())) {
      emit();
    }
  }, [emit, performJumpToBottom]);

  return useMemo(
    () => ({
      subscribe,
      getSnapshot,
      onScroll,
      onScrollBeginDrag,
      onContentSizeChange,
      onProgrammaticJumpAway,
      onUserSend,
      jumpToBottom,
    }),
    [
      getSnapshot,
      jumpToBottom,
      onContentSizeChange,
      onProgrammaticJumpAway,
      onScroll,
      onScrollBeginDrag,
      onUserSend,
      subscribe,
    ],
  );
}
