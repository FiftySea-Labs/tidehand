/**
 * Shared scroll-to-bottom state machine and DOM controller for Desktop chat views.
 *
 * Ensures that:
 * 1. Opening a conversation or switching sessions lands cleanly at the bottom
 *    even when messages arrive asynchronously after the container mounts, and
 *    survives multi-frame height expansion from `content-visibility: auto`.
 * 2. Any manual upward user scroll immediately cancels pending initial
 *    settlement and unpins auto-scroll so the app never fights the reader.
 * 3. Prepending older history messages does not trigger a jump back to bottom.
 */

export interface ChatScrollSnapshot {
  sessionKey: string | undefined;
  count: number;
  tailKey: string | undefined;
}

export type ChatScrollDecision = 'none' | 'initial-settle' | 'follow-tail';

export interface ChatScrollState {
  /** Evaluate a reactive content update and decide whether to scroll to bottom. */
  onUpdate(snapshot: ChatScrollSnapshot): ChatScrollDecision;
  /** Record the user's distance from the bottom after a non-programmatic scroll event. */
  onUserScrollPosition(distanceFromBottom: number, thresholdPx?: number): void;
  /** Cancel any in-flight initial bottom settlement when the user manually scrolls up. */
  onUserInterrupt(): void;
  /** Explicitly pin the viewport back to the bottom (e.g. after sending a message). */
  pinToBottom(): void;
  /** True while the user is pinned near the bottom edge. */
  isPinned(): boolean;
  /** True while the active session has not yet settled its first non-empty batch. */
  isPendingInitial(): boolean;
}

export const DEFAULT_BOTTOM_THRESHOLD_PX = 144;

export function createChatScrollState(defaultThresholdPx = DEFAULT_BOTTOM_THRESHOLD_PX): ChatScrollState {
  let activeSessionKey: string | undefined;
  let pendingInitial = false;
  let pinnedToBottom = true;
  let lastTailKey: string | undefined;

  return {
    onUpdate(snapshot) {
      if (snapshot.sessionKey !== activeSessionKey) {
        activeSessionKey = snapshot.sessionKey;
        pendingInitial = Boolean(snapshot.sessionKey);
        pinnedToBottom = true;
        lastTailKey = undefined;
      }

      if (!activeSessionKey) {
        return 'none';
      }

      if (pendingInitial) {
        if (snapshot.count > 0) {
          pendingInitial = false;
          pinnedToBottom = true;
          lastTailKey = snapshot.tailKey;
          return 'initial-settle';
        }
        return 'none';
      }

      const tailChanged = snapshot.tailKey !== lastTailKey;
      lastTailKey = snapshot.tailKey;
      if (tailChanged && pinnedToBottom && snapshot.count > 0) {
        return 'follow-tail';
      }
      return 'none';
    },

    onUserScrollPosition(distanceFromBottom, thresholdPx = defaultThresholdPx) {
      pinnedToBottom = distanceFromBottom <= thresholdPx;
    },

    onUserInterrupt() {
      pendingInitial = false;
    },

    pinToBottom() {
      pinnedToBottom = true;
    },

    isPinned() {
      return pinnedToBottom;
    },

    isPendingInitial() {
      return pendingInitial;
    },
  };
}

export interface ChatScrollController {
  attach(element: HTMLElement | undefined): void;
  update(snapshot: ChatScrollSnapshot): void;
  pinToBottom(scrollNow?: boolean): void;
  /** Disengages bottom-pinning and cancels pending initial settlement before programmatic reading/turn jumps. */
  unpinForNavigation(): void;
  dispose(): void;
}

/**
 * DOM-backed scroll controller for SolidJS chat streams (`BotPage`, `GroupChatPage`,
 * `SecondarySessionPane`). Safely handles late ref attachment, multi-frame
 * `content-visibility: auto` height expansion, and user scroll-up cancellation.
 */
export function createChatScrollController(options?: { thresholdPx?: number }): ChatScrollController {
  const thresholdPx = options?.thresholdPx ?? DEFAULT_BOTTOM_THRESHOLD_PX;
  const state = createChatScrollState(thresholdPx);

  let element: HTMLElement | undefined;
  let pendingDecision: ChatScrollDecision = 'none';
  let settleToken = 0;
  let programmaticDepth = 0;
  let programmaticUntil = 0;
  let rafIds: number[] = [];
  let timerIds: ReturnType<typeof setTimeout>[] = [];
  let detachListeners: (() => void) | undefined;

  function clearScheduled() {
    for (const id of rafIds) cancelAnimationFrame(id);
    rafIds = [];
    for (const id of timerIds) clearTimeout(id);
    timerIds = [];
  }

  function scrollToBottomNow(target: HTMLElement) {
    programmaticDepth += 1;
    programmaticUntil = Date.now() + 90;
    try {
      target.scrollTop = target.scrollHeight;
    } finally {
      programmaticDepth = Math.max(0, programmaticDepth - 1);
    }
  }

  function runDecision(decision: ChatScrollDecision) {
    if (decision === 'none') return;
    if (!element) {
      pendingDecision =
        decision === 'initial-settle' || pendingDecision === 'initial-settle' ? 'initial-settle' : 'follow-tail';
      return;
    }

    const target = element;
    pendingDecision = 'none';
    clearScheduled();
    const token = ++settleToken;

    if (decision === 'follow-tail') {
      const id = requestAnimationFrame(() => {
        if (token !== settleToken || element !== target || !state.isPinned()) return;
        scrollToBottomNow(target);
      });
      rafIds.push(id);
      return;
    }

    // Initial settlement: jump immediately and re-settle across frames as
    // `content-visibility: auto` items and fenced code blocks resolve heights.
    scrollToBottomNow(target);
    const raf1 = requestAnimationFrame(() => {
      if (token !== settleToken || element !== target) return;
      scrollToBottomNow(target);
      const raf2 = requestAnimationFrame(() => {
        if (token !== settleToken || element !== target) return;
        scrollToBottomNow(target);
      });
      rafIds.push(raf2);
    });
    rafIds.push(raf1);

    for (const delay of [80, 180]) {
      const tid = setTimeout(() => {
        if (token !== settleToken || element !== target) return;
        if (target.scrollHeight - target.scrollTop - target.clientHeight > 2) {
          scrollToBottomNow(target);
        }
      }, delay);
      timerIds.push(tid);
    }
  }

  function cancelSettlementFromUser(target: HTMLElement) {
    settleToken += 1;
    clearScheduled();
    programmaticUntil = 0;
    state.onUserInterrupt();
    const distance = target.scrollHeight - target.scrollTop - target.clientHeight;
    state.onUserScrollPosition(distance, thresholdPx);
  }

  return {
    attach(next) {
      if (next === element) return;
      detachListeners?.();
      detachListeners = undefined;
      element = next;

      if (!next) {
        clearScheduled();
        return;
      }

      const onScroll = () => {
        if (programmaticDepth > 0 || Date.now() < programmaticUntil) return;
        const distance = next.scrollHeight - next.scrollTop - next.clientHeight;
        state.onUserScrollPosition(distance, thresholdPx);
      };

      const onWheel = (event: WheelEvent) => {
        if (event.deltaY < 0) cancelSettlementFromUser(next);
      };

      const onPointerDown = () => {
        cancelSettlementFromUser(next);
      };

      const onTouchStart = () => {
        cancelSettlementFromUser(next);
      };

      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'ArrowUp' || event.key === 'PageUp' || event.key === 'Home') {
          cancelSettlementFromUser(next);
        }
      };

      next.addEventListener('scroll', onScroll, { passive: true });
      next.addEventListener('wheel', onWheel, { passive: true });
      next.addEventListener('pointerdown', onPointerDown, { passive: true });
      next.addEventListener('touchstart', onTouchStart, { passive: true });
      next.addEventListener('keydown', onKeyDown, { passive: true });

      detachListeners = () => {
        next.removeEventListener('scroll', onScroll);
        next.removeEventListener('wheel', onWheel);
        next.removeEventListener('pointerdown', onPointerDown);
        next.removeEventListener('touchstart', onTouchStart);
        next.removeEventListener('keydown', onKeyDown);
      };

      if (pendingDecision !== 'none') {
        runDecision(pendingDecision);
      }
    },

    update(snapshot) {
      const decision = state.onUpdate(snapshot);
      if (decision !== 'none') {
        runDecision(decision);
      }
    },

    pinToBottom(scrollNow = true) {
      state.pinToBottom();
      if (scrollNow) {
        runDecision('follow-tail');
      }
    },

    unpinForNavigation() {
      settleToken += 1;
      clearScheduled();
      programmaticUntil = 0;
      state.onUserInterrupt();
      state.onUserScrollPosition(Number.POSITIVE_INFINITY, thresholdPx);
    },

    dispose() {
      settleToken += 1;
      clearScheduled();
      detachListeners?.();
      detachListeners = undefined;
      element = undefined;
    },
  };
}
