import type React from 'react';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { Platform, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native';
import type { LegendListRef } from '@legendapp/list';
import * as Haptics from 'expo-haptics';
import type { InitialBottomScrollTracker } from '../bots/initialScrollBottom';
import {
  createMobileScrollToBottomTracker,
  EMPTY_MOBILE_SCROLL_TO_BOTTOM_SNAPSHOT,
  MOBILE_SCROLL_TO_BOTTOM_DEFAULT_NEAR_BOTTOM_PX,
  type MobileScrollToBottomSnapshot,
} from './mobileScrollToBottomModel';

export interface MobileScrollToBottomController {
  /** External-store subscription consumed by `MobileScrollToBottomButton` (zero parent screen re-renders). */
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => MobileScrollToBottomSnapshot;
  /** Feed LegendList scroll events without triggering React state updates on the screen. */
  readonly onScroll: (ev: NativeSyntheticEvent<NativeScrollEvent>) => { readonly nearBottom: boolean };
  /** Cancel any in-flight scroll-to-bottom or keyboard guard as soon as the user drags the list. */
  readonly onScrollBeginDrag: () => void;
  /** Re-verify landing position when variable-height items measure during an explicit jump. */
  readonly onContentSizeChange: (width?: number, height?: number) => void;
  /** Notify when another navigation control programmatically jumps away from the bottom. */
  readonly onProgrammaticJumpAway: () => void;
  /** Suppress transient viewport-shrink scroll events while the keyboard lifts from the bottom. */
  readonly onKeyboardOpenFollow: () => void;
  /** Reset button state and scroll to bottom when the user sends a message while scrolled up. */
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
  /** Optional hook invoked before jumping to bottom (e.g. cancels active unread-start settle timers). */
  readonly onBeforeJumpToBottom?: () => void;
}

const VERIFY_EARLIEST_ANIMATED_MS = 260;
const VERIFY_EARLIEST_REDUCED_MS = 40;
const VERIFY_TIMER_ANIMATED_MS = 360;
const VERIFY_TIMER_REDUCED_MS = 60;
const RETRY_FOLLOWUP_DELAY_MS = 140;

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
    onBeforeJumpToBottom,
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
    onBeforeJumpToBottom,
    reduceMotion,
  });
  envRef.current = {
    listRef,
    nearBottomRef,
    initialScrollRef,
    onBeforeJumpToBottom,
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

  const scheduleVerifyCheck = useCallback(
    (delayMs: number) => {
      clearVerifyTimer();
      verifyTimerRef.current = setTimeout(() => {
        verifyTimerRef.current = null;
        const tracker = trackerRef.current;
        if (!tracker) return;
        const decision = tracker.evaluateJumpVerify(Date.now());
        if (decision === 'retry') {
          envRef.current.nearBottomRef.current = true;
          envRef.current.listRef.current?.scrollToEnd({ animated: false });
          scheduleVerifyCheck(RETRY_FOLLOWUP_DELAY_MS);
        }
      }, delayMs);
    },
    [clearVerifyTimer],
  );

  const runVerifyCheck = useCallback(() => {
    const tracker = trackerRef.current;
    if (!tracker) return;
    const decision = tracker.evaluateJumpVerify(Date.now());
    if (decision === 'retry') {
      envRef.current.nearBottomRef.current = true;
      envRef.current.listRef.current?.scrollToEnd({ animated: false });
      scheduleVerifyCheck(RETRY_FOLLOWUP_DELAY_MS);
    }
  }, [scheduleVerifyCheck]);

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
    () => trackerRef.current?.getSnapshot() ?? EMPTY_MOBILE_SCROLL_TO_BOTTOM_SNAPSHOT,
    [],
  );

  const onScroll = useCallback(
    (ev: NativeSyntheticEvent<NativeScrollEvent>) => {
      const tracker = trackerRef.current!;
      const nowMs = Date.now();
      const { contentOffset, contentSize, layoutMeasurement } = ev.nativeEvent;
      const isInitialSettling = envRef.current.initialScrollRef.current.isSettling();
      const result = tracker.onScroll(
        {
          offsetY: contentOffset.y,
          contentHeight: contentSize.height,
          viewportHeight: layoutMeasurement.height,
        },
        { isInitialSettling, nowMs },
      );
      if (!tracker.isJumpGuardActive(nowMs)) {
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

  const onContentSizeChange = useCallback(
    (_width?: number, height?: number) => {
      const tracker = trackerRef.current;
      if (!tracker) return;
      const nowMs = Date.now();
      if (typeof height === 'number' && Number.isFinite(height) && height > 0) {
        tracker.onContentSizeChange(height, nowMs);
      }
      if (!tracker.isJumpGuardActive(nowMs)) return;
      runVerifyCheck();
    },
    [runVerifyCheck],
  );

  const onProgrammaticJumpAway = useCallback(() => {
    clearVerifyTimer();
    if (trackerRef.current?.onProgrammaticJumpAway()) {
      emit();
    }
  }, [clearVerifyTimer, emit]);

  const onKeyboardOpenFollow = useCallback(() => {
    if (trackerRef.current?.onKeyboardOpenFollow(Date.now())) {
      emit();
    }
  }, [emit]);

  const performJumpToBottom = useCallback(
    (withHaptic: boolean) => {
      const tracker = trackerRef.current!;
      const {
        listRef: activeListRef,
        nearBottomRef: activeNearBottomRef,
        initialScrollRef: activeInitialRef,
        onBeforeJumpToBottom: beforeJump,
        reduceMotion: reduced,
      } = envRef.current;

      if (withHaptic && (Platform.OS === 'ios' || Platform.OS === 'android')) {
        void Haptics.selectionAsync().catch(() => {});
      }

      beforeJump?.();
      activeInitialRef.current.onLoadOlder();
      activeNearBottomRef.current = true;
      const verifyDelayMs = reduced ? VERIFY_EARLIEST_REDUCED_MS : VERIFY_EARLIEST_ANIMATED_MS;
      if (tracker.onJumpToBottom(Date.now(), { verifyDelayMs })) {
        emit();
      }

      activeListRef.current?.scrollToEnd({ animated: !reduced });
      scheduleVerifyCheck(reduced ? VERIFY_TIMER_REDUCED_MS : VERIFY_TIMER_ANIMATED_MS);
    },
    [emit, scheduleVerifyCheck],
  );

  const jumpToBottom = useCallback(() => {
    performJumpToBottom(true);
  }, [performJumpToBottom]);

  const onUserSend = useCallback(() => {
    const tracker = trackerRef.current;
    if (!tracker) return;
    envRef.current.nearBottomRef.current = true;
    if (tracker.shouldScrollOnUserSend()) {
      performJumpToBottom(false);
    } else if (tracker.onClearActivity()) {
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
      onKeyboardOpenFollow,
      onUserSend,
      jumpToBottom,
    }),
    [
      getSnapshot,
      jumpToBottom,
      onContentSizeChange,
      onKeyboardOpenFollow,
      onProgrammaticJumpAway,
      onScroll,
      onScrollBeginDrag,
      onUserSend,
      subscribe,
    ],
  );
}
