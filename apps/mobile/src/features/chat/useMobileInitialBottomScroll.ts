import type React from 'react';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { NativeScrollEvent, NativeSyntheticEvent } from 'react-native';
import type { LegendListRef } from '@legendapp/list';
import {
  createInitialBottomScrollTracker,
  createMobileChatListResetKeyTracker,
  createMobileInitialSettleScheduler,
  createMobileUnreadAnchorCoordinator,
  type InitialBottomScrollTracker,
  type MobileChatListResetKeyTracker,
  type MobileInitialSettleScheduler,
  type MobileUnreadAnchorCoordinator,
} from '../bots/initialScrollBottom';

const INITIAL_ANCHOR_CHECKPOINTS_MS = [60, 180, 380] as const;
const INITIAL_ANCHOR_SETTLE_WINDOW_MS = 1200;

export interface UseMobileInitialBottomScrollOptions {
  readonly entityId: string | undefined;
  readonly sessionId: string | undefined;
  readonly sessionScrollKey: string | undefined;
  readonly displayCount: number;
  readonly tailKey: string | undefined;
  /** Optional index of the first unread message to align to the top on initial open. */
  readonly initialAnchorIndex?: number;
  /** Positive `LegendList` `viewOffset` (for `viewPosition: 0`) clearing the floating header. */
  readonly initialAnchorViewOffset?: number;
  readonly listRef: React.RefObject<LegendListRef | null>;
  readonly nearBottomRef: React.MutableRefObject<boolean>;
}

export interface MobileInitialBottomScrollController {
  readonly initialScrollRef: React.RefObject<InitialBottomScrollTracker>;
  readonly listInstanceKey: string;
  readonly initialScrollIndex: number | undefined;
  readonly maintainScrollAtEnd: boolean;
  readonly onScroll: (ev: NativeSyntheticEvent<NativeScrollEvent>) => void;
  readonly onContentSizeChange: (width: number, height: number) => void;
  readonly onUserDrag: () => void;
  readonly onLoadOlder: () => void;
  readonly onBeforeNavigate: () => void;
  readonly onUserSend: () => void;
}

/**
 * Coordinates reliable initial hydration, session-switch list resets, landing-verified
 * retry checkpoints, and cache-to-Relay tail updates for Mobile `LegendList` chat streams:
 * - Already-read conversations anchor to the true bottom (`scrollToEnd` checkpoints);
 * - Unread conversations (`initialAnchorIndex !== undefined`) align the first unread
 *   message cleanly below the floating top bar without pulling the viewport down to bottom;
 * - Intermediate `messages.length` changes never cancel in-flight settle timers.
 */
export function useMobileInitialBottomScroll(
  options: UseMobileInitialBottomScrollOptions,
): MobileInitialBottomScrollController {
  const {
    entityId,
    sessionId,
    sessionScrollKey,
    displayCount,
    tailKey,
    initialAnchorIndex,
    initialAnchorViewOffset = 0,
    listRef,
    nearBottomRef,
  } = options;

  const envRef = useRef({
    listRef,
    nearBottomRef,
    displayCount,
    initialAnchorIndex,
    initialAnchorViewOffset,
  });
  envRef.current = {
    listRef,
    nearBottomRef,
    displayCount,
    initialAnchorIndex,
    initialAnchorViewOffset,
  };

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

  const anchorCoordinatorRef = useRef<MobileUnreadAnchorCoordinator | null>(null);
  if (!anchorCoordinatorRef.current) {
    anchorCoordinatorRef.current = createMobileUnreadAnchorCoordinator();
  }
  const anchorCoordinator = anchorCoordinatorRef.current;

  const anchorStateRef = useRef<{
    settleUntilMs: number;
    targetIndex: number | undefined;
    rafId: number | null;
    timers: Array<ReturnType<typeof setTimeout>>;
  }>({
    settleUntilMs: 0,
    targetIndex: undefined,
    rafId: null,
    timers: [],
  });

  const cancelAnchorSettle = useCallback(() => {
    const st = anchorStateRef.current;
    if (st.rafId !== null) {
      cancelAnimationFrame(st.rafId);
      st.rafId = null;
    }
    for (const tid of st.timers) clearTimeout(tid);
    st.timers = [];
    st.settleUntilMs = 0;
    st.targetIndex = undefined;
  }, []);

  const alignAnchorIndexNow = useCallback((index: number) => {
    const list = envRef.current.listRef.current;
    if (!list) return;
    if (index < 0 || index >= envRef.current.displayCount) return;
    list.scrollToIndex({
      index,
      viewPosition: 0,
      viewOffset: envRef.current.initialAnchorViewOffset,
      animated: false,
    });
  }, []);

  const scheduleAnchorSettle = useCallback(
    (index: number) => {
      cancelAnchorSettle();
      const st = anchorStateRef.current;
      st.targetIndex = index;
      st.settleUntilMs = Date.now() + INITIAL_ANCHOR_SETTLE_WINDOW_MS;
      envRef.current.nearBottomRef.current = false;

      st.rafId = requestAnimationFrame(() => {
        st.rafId = null;
        if (st.targetIndex !== index || Date.now() > st.settleUntilMs) return;
        alignAnchorIndexNow(index);
      });

      for (const delay of INITIAL_ANCHOR_CHECKPOINTS_MS) {
        const tid = setTimeout(() => {
          if (st.targetIndex !== index || Date.now() > st.settleUntilMs) return;
          alignAnchorIndexNow(index);
        }, delay);
        st.timers.push(tid);
      }
    },
    [alignAnchorIndexNow, cancelAnchorSettle],
  );

  const scrollListToBottom = useCallback((preferNative = false) => {
    const list = envRef.current.listRef.current;
    if (!list) return;
    const nativeScroller = list.getNativeScrollRef?.() as
      | { scrollToEnd?: (opts?: { animated?: boolean }) => void }
      | null
      | undefined;
    if (preferNative && typeof nativeScroller?.scrollToEnd === 'function') {
      // Once tail containers are mounted, scroll the native ScrollView directly so
      // ultra-tall single messages (> viewport height) land at exact contentSize bottom
      // without LegendList's `scrollingTo` MVCP clamping them back upward.
      nativeScroller.scrollToEnd({ animated: false });
      return;
    }
    list.scrollToEnd({ animated: false });
  }, []);

  const schedulerRef = useRef<MobileInitialSettleScheduler | null>(null);
  if (!schedulerRef.current) {
    schedulerRef.current = createMobileInitialSettleScheduler({
      tracker,
      onMarkNearBottom: () => {
        envRef.current.nearBottomRef.current = true;
      },
      scrollToEnd: (phase) => scrollListToBottom(phase === 'verify'),
    });
  }
  const scheduler = schedulerRef.current;

  // Cancel any prior session's settle burst strictly on session switch or unmount —
  // never when `displayCount` or `tailKey` updates on the same session.
  useEffect(() => {
    scheduler.cancel();
    cancelAnchorSettle();
    return () => {
      scheduler.cancel();
      cancelAnchorSettle();
    };
  }, [cancelAnchorSettle, scheduler, sessionScrollKey]);

  useEffect(() => {
    const action = tracker.onTailUpdate(sessionScrollKey, displayCount, tailKey, {
      isNearBottom: envRef.current.nearBottomRef.current,
    });
    const anchorDecision = anchorCoordinator.evaluate({
      sessionKey: sessionScrollKey,
      displayCount,
      initialAnchorIndex,
    });
    if (anchorDecision.action === 'anchor') {
      // Unread-start entry (including cache-to-Relay hydration and late-arriving session
      // metadata): cancel bottom checkpoints and align to the first unread row.
      scheduler.cancel();
      tracker.onUserDrag();
      scheduleAnchorSettle(anchorDecision.index);
      return;
    }
    if (action !== 'none') {
      scheduler.schedule(action);
    }
  }, [
    anchorCoordinator,
    displayCount,
    initialAnchorIndex,
    scheduleAnchorSettle,
    scheduler,
    sessionScrollKey,
    tailKey,
    tracker,
  ]);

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
      const st = anchorStateRef.current;
      if (st.targetIndex !== undefined && Date.now() <= st.settleUntilMs) {
        alignAnchorIndexNow(st.targetIndex);
        return;
      }
      if (!tracker.onContentSizeChange(envRef.current.displayCount, Date.now(), height)) {
        return;
      }
      envRef.current.nearBottomRef.current = true;
      scrollListToBottom(true);
    },
    [alignAnchorIndexNow, scrollListToBottom, tracker],
  );

  const onUserDrag = useCallback(() => {
    scheduler.cancel();
    cancelAnchorSettle();
    anchorCoordinator.onInterrupt();
    tracker.onUserDrag();
  }, [anchorCoordinator, cancelAnchorSettle, scheduler, tracker]);

  const onLoadOlder = useCallback(() => {
    scheduler.cancel();
    cancelAnchorSettle();
    anchorCoordinator.onInterrupt();
    tracker.onLoadOlder();
  }, [anchorCoordinator, cancelAnchorSettle, scheduler, tracker]);

  const onBeforeNavigate = useCallback(() => {
    scheduler.cancel();
    cancelAnchorSettle();
    anchorCoordinator.onInterrupt();
    tracker.onUserDrag();
  }, [anchorCoordinator, cancelAnchorSettle, scheduler, tracker]);

  const onUserSend = useCallback(() => {
    cancelAnchorSettle();
    anchorCoordinator.onInterrupt();
  }, [anchorCoordinator, cancelAnchorSettle]);

  const initialScrollIndex =
    displayCount > 0
      ? initialAnchorIndex !== undefined
        ? Math.min(displayCount - 1, Math.max(0, initialAnchorIndex))
        : displayCount - 1
      : undefined;
  const maintainScrollAtEnd = displayCount > 0 && initialAnchorIndex === undefined;

  return useMemo(
    () => ({
      initialScrollRef: initialScrollRef as React.RefObject<InitialBottomScrollTracker>,
      listInstanceKey,
      initialScrollIndex,
      maintainScrollAtEnd,
      onScroll,
      onContentSizeChange,
      onUserDrag,
      onLoadOlder,
      onBeforeNavigate,
      onUserSend,
    }),
    [
      initialScrollIndex,
      listInstanceKey,
      maintainScrollAtEnd,
      onBeforeNavigate,
      onContentSizeChange,
      onLoadOlder,
      onScroll,
      onUserDrag,
      onUserSend,
    ],
  );
}
