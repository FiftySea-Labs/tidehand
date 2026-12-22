import type React from 'react';
import { useCallback, useEffect, useRef } from 'react';
import type { NativeScrollEvent, NativeSyntheticEvent } from 'react-native';
import type { LegendListRef } from '@legendapp/list';
import {
  createInitialBottomScrollTracker,
  createMobileChatListResetKeyTracker,
  createMobileInitialSettleScheduler,
  type InitialBottomScrollTracker,
  type MobileChatListResetKeyTracker,
  type MobileInitialSettleScheduler,
} from '../bots/initialScrollBottom';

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

  const envRef = useRef({ listRef, nearBottomRef, displayCount });
  envRef.current = { listRef, nearBottomRef, displayCount };

  const initialScrollRef = useRef<InitialBottomScrollTracker | null>(null);
  if (!initialScrollRef.current) {
    initialScrollRef.current = createInitialBottomScrollTracker();
  }
  const tracker = initialScrollRef.current;

  const listKeyTrackerRef = useRef<MobileChatListResetKeyTracker | null>(null);
  if (!listKeyTrackerRef.current) {
    listKeyTrackerRef.current = createMobileChatListResetKeyTracker();
  }
  const listInstanceKey = listKeyTrackerRef.current.resolve(entityId, sessionId);

  const schedulerRef = useRef<MobileInitialSettleScheduler | null>(null);
  if (!schedulerRef.current) {
    schedulerRef.current = createMobileInitialSettleScheduler({
      tracker,
      onMarkNearBottom: () => {
        envRef.current.nearBottomRef.current = true;
      },
      scrollToEnd: () => {
        envRef.current.listRef.current?.scrollToEnd({ animated: false });
      },
    });
  }
  const scheduler = schedulerRef.current;

  // Cancel any prior session's settle burst strictly on session switch or unmount —
  // never when `displayCount` or `tailKey` updates on the same session.
  useEffect(() => {
    scheduler.cancel();
    return () => {
      scheduler.cancel();
    };
  }, [scheduler, sessionScrollKey]);

  useEffect(() => {
    const action = tracker.onTailUpdate(sessionScrollKey, displayCount, tailKey, {
      isNearBottom: envRef.current.nearBottomRef.current,
    });
    if (action !== 'none') {
      scheduler.schedule(action);
    }
  }, [displayCount, scheduler, sessionScrollKey, tailKey, tracker]);

  const onScroll = useCallback(
    (ev: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement } = ev.nativeEvent;
      tracker.onScrollMetrics({
        offsetY: contentOffset.y,
        contentHeight: contentSize.height,
        viewportHeight: layoutMeasurement.height,
      });
    },
    [tracker],
  );

  const onContentSizeChange = useCallback(
    (_width: number, height: number) => {
      if (!tracker.onContentSizeChange(envRef.current.displayCount, Date.now(), height)) {
        return;
      }
      envRef.current.nearBottomRef.current = true;
      envRef.current.listRef.current?.scrollToEnd({ animated: false });
    },
    [tracker],
  );

  const onUserDrag = useCallback(() => {
    scheduler.cancel();
    tracker.onUserDrag();
  }, [scheduler, tracker]);

  const onLoadOlder = useCallback(() => {
    scheduler.cancel();
    tracker.onLoadOlder();
  }, [scheduler, tracker]);

  const onBeforeNavigate = useCallback(() => {
    scheduler.cancel();
    tracker.onUserDrag();
  }, [scheduler, tracker]);

  return {
    initialScrollRef: initialScrollRef as React.RefObject<InitialBottomScrollTracker>,
    listInstanceKey,
    onScroll,
    onContentSizeChange,
    onUserDrag,
    onLoadOlder,
    onBeforeNavigate,
  };
}
