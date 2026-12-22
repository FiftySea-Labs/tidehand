import type React from 'react';
import { useCallback, useEffect, useRef } from 'react';
import type { NativeScrollEvent, NativeSyntheticEvent } from 'react-native';
import type { LegendListRef } from '@legendapp/list';
import {
  createInitialBottomScrollTracker,
  createMobileChatListResetKeyTracker,
  type InitialBottomScrollTracker,
} from '../bots/initialScrollBottom';

const INITIAL_SETTLE_CHECKPOINTS_MS = [60, 180, 380, 750, 1250] as const;
const TAIL_APPEND_CHECKPOINTS_MS = [80, 240, 500] as const;
const UNCONDITIONAL_SETTLE_PREFIX_MS = 180;

export interface UseMobileInitialBottomScrollOptions {
  readonly entityId: string | undefined;
  readonly sessionId: string | undefined;
  readonly sessionScrollKey: string | undefined;
  readonly displayCount: number;
  readonly tailKey: string | undefined;
  readonly listRef: React.RefObject<LegendListRef | null>;
  readonly nearBottomRef: React.MutableRefObject<boolean>;
}

export interface MobileInitialBottomScrollController {
  readonly initialScrollRef: React.RefObject<InitialBottomScrollTracker>;
  readonly listInstanceKey: string;
  readonly onScroll: (ev: NativeSyntheticEvent<NativeScrollEvent>) => void;
  readonly onContentSizeChange: (width: number, height: number) => void;
  readonly onUserDrag: () => void;
  readonly onLoadOlder: () => void;
  readonly onBeforeNavigate: () => void;
}

/**
 * Coordinates reliable bottom-anchored initial hydration, session-switch list resets,
 * landing-verified retry checkpoints, and cache-to-Relay tail updates for Mobile
 * `LegendList` chat streams without letting intermediate `messages.length` changes
 * cancel in-flight settle timers.
 */
export function useMobileInitialBottomScroll(
  options: UseMobileInitialBottomScrollOptions,
): MobileInitialBottomScrollController {
  const { entityId, sessionId, sessionScrollKey, displayCount, tailKey, listRef, nearBottomRef } = options;

  const initialScrollRef = useRef<InitialBottomScrollTracker>(createInitialBottomScrollTracker());
  const listKeyTrackerRef = useRef(createMobileChatListResetKeyTracker());
  const listInstanceKey = listKeyTrackerRef.current.resolve(entityId, sessionId);

  const settleTimersRef = useRef<{
    rafId: number | null;
    timers: Array<ReturnType<typeof setTimeout>>;
  }>({ rafId: null, timers: [] });

  const envRef = useRef({ listRef, nearBottomRef, displayCount });
  envRef.current = { listRef, nearBottomRef, displayCount };

  const clearSettleTimers = useCallback(() => {
    const bag = settleTimersRef.current;
    if (bag.rafId !== null) {
      cancelAnimationFrame(bag.rafId);
      bag.rafId = null;
    }
    for (const tid of bag.timers) {
      clearTimeout(tid);
    }
    bag.timers = [];
  }, []);

  const scheduleSettleBurst = useCallback(
    (mode: 'initial' | 'tail-append') => {
      clearSettleTimers();
      const tracker = initialScrollRef.current;
      envRef.current.nearBottomRef.current = true;

      const bag = settleTimersRef.current;
      bag.rafId = requestAnimationFrame(() => {
        bag.rafId = null;
        if (!tracker.isSettling()) return;
        envRef.current.listRef.current?.scrollToEnd({ animated: false });
      });

      const checkpoints = mode === 'initial' ? INITIAL_SETTLE_CHECKPOINTS_MS : TAIL_APPEND_CHECKPOINTS_MS;
      for (const delay of checkpoints) {
        const tid = setTimeout(() => {
          if (!tracker.isSettling()) return;
          if (delay <= UNCONDITIONAL_SETTLE_PREFIX_MS || tracker.needsCorrection()) {
            envRef.current.listRef.current?.scrollToEnd({ animated: false });
          }
        }, delay);
        bag.timers.push(tid);
      }
    },
    [clearSettleTimers],
  );

  // Cancel any prior session's settle burst strictly on session switch or unmount —
  // never when `displayCount` or `tailKey` updates on the same session.
  useEffect(() => {
    clearSettleTimers();
    return () => {
      clearSettleTimers();
    };
  }, [clearSettleTimers, sessionScrollKey]);

  useEffect(() => {
    const action = initialScrollRef.current.onTailUpdate(sessionScrollKey, displayCount, tailKey, {
      isNearBottom: nearBottomRef.current,
    });
    if (action !== 'none') {
      scheduleSettleBurst(action);
    }
  }, [displayCount, nearBottomRef, scheduleSettleBurst, sessionScrollKey, tailKey]);

  const onScroll = useCallback((ev: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = ev.nativeEvent;
    initialScrollRef.current.onScrollMetrics({
      offsetY: contentOffset.y,
      contentHeight: contentSize.height,
      viewportHeight: layoutMeasurement.height,
    });
  }, []);

  const onContentSizeChange = useCallback((_width: number, height: number) => {
    if (!initialScrollRef.current.onContentSizeChange(envRef.current.displayCount, Date.now(), height)) {
      return;
    }
    envRef.current.nearBottomRef.current = true;
    envRef.current.listRef.current?.scrollToEnd({ animated: false });
  }, []);

  const onUserDrag = useCallback(() => {
    clearSettleTimers();
    initialScrollRef.current.onUserDrag();
  }, [clearSettleTimers]);

  const onLoadOlder = useCallback(() => {
    clearSettleTimers();
    initialScrollRef.current.onLoadOlder();
  }, [clearSettleTimers]);

  const onBeforeNavigate = useCallback(() => {
    clearSettleTimers();
    initialScrollRef.current.onUserDrag();
  }, [clearSettleTimers]);

  return {
    initialScrollRef,
    listInstanceKey,
    onScroll,
    onContentSizeChange,
    onUserDrag,
    onLoadOlder,
    onBeforeNavigate,
  };
}
