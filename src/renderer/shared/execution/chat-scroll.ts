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
  /** True while an assistant reply is actively streaming. */
  streaming?: boolean;
  /** Originating user prompt message ID for the active streaming turn. */
  turnId?: string;
  /** True when the active streaming turn exceeds the readable viewport height. */
  replyExceedsViewport?: boolean;
}

export type ChatScrollDecision = 'none' | 'initial-settle' | 'follow-tail' | 'turn-top-anchor';

export interface ChatScrollState {
  /** Evaluate a reactive content update and decide how to position the viewport. */
  onUpdate(snapshot: ChatScrollSnapshot): ChatScrollDecision;
  /** Record the user's distance from the bottom after a non-programmatic scroll event. */
  onUserScrollPosition(distanceFromBottom: number, thresholdPx?: number): void;
  /** Cancel any in-flight initial bottom settlement when the user manually scrolls up. */
  onUserInterrupt(): void;
  /** Explicitly pin the viewport back to the bottom (e.g. after sending a message). */
  pinToBottom(): void;
  /** Restore `follow-tail` when collapsing a thinking trace while near the bottom. */
  onCollapseAtBottom(distanceFromBottom: number, thresholdPx?: number): boolean;
  /** True while the user is pinned near the bottom edge. */
  isPinned(): boolean;
  /** True while anchored to the top of the active streaming turn. */
  isTurnTopAnchored(): boolean;
  /** Originating turn ID currently anchored at the top of the viewport, if any. */
  getTurnAnchorId(): string | undefined;
  /** True while the active session has not yet settled its first non-empty batch. */
  isPendingInitial(): boolean;
}

export const DEFAULT_BOTTOM_THRESHOLD_PX = 144;

export function createChatScrollState(defaultThresholdPx = DEFAULT_BOTTOM_THRESHOLD_PX): ChatScrollState {
  let activeSessionKey: string | undefined;
  let pendingInitial = false;
  let pinnedToBottom = true;
  let lastTailKey: string | undefined;
  let turnTopAnchoredId: string | undefined;
  let releasedAnchorTurnId: string | undefined;

  return {
    onUpdate(snapshot) {
      if (snapshot.sessionKey !== activeSessionKey) {
        activeSessionKey = snapshot.sessionKey;
        pendingInitial = Boolean(snapshot.sessionKey);
        pinnedToBottom = true;
        lastTailKey = undefined;
        turnTopAnchoredId = undefined;
        releasedAnchorTurnId = undefined;
      }

      if (!activeSessionKey) {
        return 'none';
      }

      if (!snapshot.streaming) {
        turnTopAnchoredId = undefined;
        releasedAnchorTurnId = undefined;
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
      if (!tailChanged || snapshot.count <= 0) {
        return 'none';
      }

      if (
        snapshot.streaming &&
        snapshot.replyExceedsViewport &&
        snapshot.turnId &&
        releasedAnchorTurnId !== snapshot.turnId
      ) {
        if (turnTopAnchoredId === snapshot.turnId) {
          // Stay calmly anchored at the originating prompt top instead of pulling the reader down.
          return 'none';
        }
        if (pinnedToBottom) {
          turnTopAnchoredId = snapshot.turnId;
          pinnedToBottom = false;
          return 'turn-top-anchor';
        }
        return 'none';
      }

      if (pinnedToBottom) {
        return 'follow-tail';
      }
      return 'none';
    },

    onUserScrollPosition(distanceFromBottom, thresholdPx = defaultThresholdPx) {
      const atBottom = distanceFromBottom <= thresholdPx;
      pinnedToBottom = atBottom;
      if (atBottom && turnTopAnchoredId) {
        releasedAnchorTurnId = turnTopAnchoredId;
        turnTopAnchoredId = undefined;
      }
    },

    onUserInterrupt() {
      pendingInitial = false;
    },

    pinToBottom() {
      pinnedToBottom = true;
      if (turnTopAnchoredId) {
        releasedAnchorTurnId = turnTopAnchoredId;
        turnTopAnchoredId = undefined;
      }
    },

    onCollapseAtBottom(distanceFromBottom, thresholdPx = defaultThresholdPx) {
      if (distanceFromBottom <= thresholdPx) {
        pinnedToBottom = true;
        if (turnTopAnchoredId) {
          releasedAnchorTurnId = turnTopAnchoredId;
          turnTopAnchoredId = undefined;
        }
        return true;
      }
      return false;
    },

    isPinned() {
      return pinnedToBottom;
    },

    isTurnTopAnchored() {
      return Boolean(turnTopAnchoredId);
    },

    getTurnAnchorId() {
      return turnTopAnchoredId;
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
  /** Restores follow-tail when a thinking trace collapses while near the bottom edge. */
  restoreFollowTailIfAtBottom(): void;
  /** Adjusts `scrollTop` inside the programmatic-scroll guard so scroll anchoring never trips user-scroll detection. */
  adjustScrollTopProgrammatically(computeNextTop: (target: HTMLElement) => number): void;
  /** Registers an optional virtual-offset resolver used when an anchored prompt is currently unmounted. */
  setVirtualOffsetResolver(resolver: ((messageId: string) => number | undefined) | undefined): void;
  /** True while the controller is currently pinned near the bottom edge. */
  isPinned(): boolean;
  /** Returns the currently turn-top-anchored prompt message ID, if any. */
  getTurnAnchorId(): string | undefined;
  dispose(): void;
}

/**
 * DOM-backed scroll controller for SolidJS chat streams (`BotPage`, `GroupChatPage`,
 * `SecondarySessionPane`). Safely handles late ref attachment, multi-frame
 * `content-visibility: auto` height expansion, turn-top anchoring for tall streaming
 * replies, and user scroll-up cancellation.
 */
export function createChatScrollController(options?: {
  thresholdPx?: number;
  onPinnedChange?: (pinned: boolean) => void;
}): ChatScrollController {
  const thresholdPx = options?.thresholdPx ?? DEFAULT_BOTTOM_THRESHOLD_PX;
  const state = createChatScrollState(thresholdPx);

  let element: HTMLElement | undefined;
  let pendingDecision: ChatScrollDecision = 'none';
  let pendingTurnAnchorId: string | undefined;
  let settleToken = 0;
  let programmaticDepth = 0;
  let programmaticUntil = 0;
  let rafIds: number[] = [];
  let timerIds: ReturnType<typeof setTimeout>[] = [];
  let detachListeners: (() => void) | undefined;
  let virtualOffsetResolver: ((messageId: string) => number | undefined) | undefined;
  let lastNotifiedPinned = state.isPinned();
  let streamingActiveUntil = 0;
  let syncObservedContentChild: (() => void) | undefined;

  function notifyPinned() {
    const nextPinned = state.isPinned();
    if (nextPinned !== lastNotifiedPinned) {
      lastNotifiedPinned = nextPinned;
      options?.onPinnedChange?.(nextPinned);
    }
  }

  function clearScheduled() {
    for (const id of rafIds) cancelAnimationFrame(id);
    rafIds = [];
    for (const id of timerIds) clearTimeout(id);
    timerIds = [];
  }

  function isReducedMotionPreferred(): boolean {
    if (typeof document !== 'undefined' && document.documentElement.dataset.motion === 'reduce') {
      return true;
    }
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      try {
        return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      } catch {
        return false;
      }
    }
    return false;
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

  function smoothFollowBottom(target: HTMLElement, token: number) {
    let lastAt = performance.now();
    const step = () => {
      if (token !== settleToken || element !== target || !state.isPinned()) return;
      const maxTop = Math.max(0, target.scrollHeight - target.clientHeight);
      const remaining = maxTop - target.scrollTop;
      if (
        remaining <= 1.5 ||
        isReducedMotionPreferred() ||
        (target.clientHeight > 0 && remaining > target.clientHeight * 1.2)
      ) {
        if (remaining > 0.5) scrollToBottomNow(target);
        return;
      }
      const now = performance.now();
      const dt = Math.min(48, Math.max(8, now - lastAt));
      lastAt = now;
      const delta = Math.max(1.5, remaining * Math.min(1, dt / 65));
      const prevTop = target.scrollTop;
      programmaticDepth += 1;
      programmaticUntil = Date.now() + 90;
      try {
        target.scrollTop = Math.min(maxTop, prevTop + delta);
      } finally {
        programmaticDepth = Math.max(0, programmaticDepth - 1);
      }
      // Guard against high-DPI subpixel clamping where `scrollTop` stops advancing.
      if (Math.abs(target.scrollTop - prevTop) < 0.25) {
        return;
      }
      const nextId = requestAnimationFrame(step);
      rafIds.push(nextId);
    };
    const id = requestAnimationFrame(step);
    rafIds.push(id);
  }

  function findTurnPromptElement(target: HTMLElement, turnId?: string): HTMLElement | null {
    if (turnId) {
      const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(turnId) : turnId;
      const byId = target.querySelector<HTMLElement>(`[data-message-id="${escaped}"]`);
      if (byId) return byId;
    }
    const userNodes = target.querySelectorAll<HTMLElement>('.message-user, [data-role="user"]');
    return userNodes.length > 0 ? userNodes[userNodes.length - 1]! : null;
  }

  function resolveTurnPromptTopInScroll(target: HTMLElement, turnId?: string): number | undefined {
    const promptEl = findTurnPromptElement(target, turnId);
    if (promptEl) {
      const containerRect = target.getBoundingClientRect();
      const promptRect = promptEl.getBoundingClientRect();
      return target.scrollTop + (promptRect.top - containerRect.top);
    }
    if (turnId && virtualOffsetResolver) {
      const virtualTop = virtualOffsetResolver(turnId);
      if (typeof virtualTop === 'number' && Number.isFinite(virtualTop)) {
        return virtualTop;
      }
    }
    return undefined;
  }

  function scrollToTurnTopNow(target: HTMLElement, turnId?: string) {
    const promptTopInScroll = resolveTurnPromptTopInScroll(target, turnId);
    if (promptTopInScroll === undefined) return;
    const nextTop = Math.max(0, promptTopInScroll - 16);
    programmaticDepth += 1;
    programmaticUntil = Date.now() + 120;
    try {
      target.scrollTop = nextTop;
    } finally {
      programmaticDepth = Math.max(0, programmaticDepth - 1);
    }
  }

  function measureReplyExceedsViewport(target: HTMLElement, turnId?: string): boolean {
    if (target.clientHeight <= 0) return false;
    const promptTopInScroll = resolveTurnPromptTopInScroll(target, turnId);
    if (promptTopInScroll === undefined) return false;
    const activeTurnHeight = target.scrollHeight - promptTopInScroll;
    return activeTurnHeight > target.clientHeight * 0.92;
  }

  function runDecision(decision: ChatScrollDecision, turnId?: string, smoothFollow = false) {
    if (decision === 'none') return;
    if (!element) {
      pendingDecision =
        decision === 'initial-settle' || pendingDecision === 'initial-settle' ? 'initial-settle' : decision;
      pendingTurnAnchorId = turnId;
      return;
    }

    const target = element;
    pendingDecision = 'none';
    pendingTurnAnchorId = undefined;
    clearScheduled();
    const token = ++settleToken;

    if (decision === 'turn-top-anchor') {
      const anchorId = turnId ?? state.getTurnAnchorId();
      const id = requestAnimationFrame(() => {
        if (token !== settleToken || element !== target || !state.isTurnTopAnchored()) return;
        scrollToTurnTopNow(target, anchorId);
      });
      rafIds.push(id);
      return;
    }

    if (decision === 'follow-tail') {
      if (smoothFollow && !isReducedMotionPreferred()) {
        smoothFollowBottom(target, token);
      } else {
        const id = requestAnimationFrame(() => {
          if (token !== settleToken || element !== target || !state.isPinned()) return;
          scrollToBottomNow(target);
        });
        rafIds.push(id);
      }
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
    notifyPinned();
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
        notifyPinned();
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

      // Follow buffered reveal / 120ms end-drain height growth smoothly while pinned at bottom.
      let resizeObserver: ResizeObserver | undefined;
      let observedContentChild: Element | null = null;
      const syncObservedChild = () => {
        if (!resizeObserver) return;
        const firstChild = next.firstElementChild;
        if (firstChild && firstChild !== observedContentChild) {
          if (observedContentChild) resizeObserver.unobserve(observedContentChild);
          observedContentChild = firstChild;
          resizeObserver.observe(firstChild);
        }
      };
      if (typeof ResizeObserver === 'function') {
        resizeObserver = new ResizeObserver(() => {
          if (element !== next || !state.isPinned()) return;
          if (Date.now() > streamingActiveUntil) return;
          const remaining = Math.max(0, next.scrollHeight - next.clientHeight) - next.scrollTop;
          if (remaining > 1.5) {
            runDecision('follow-tail', undefined, true);
          }
        });
        syncObservedContentChild = syncObservedChild;
        syncObservedChild();
      }

      detachListeners = () => {
        next.removeEventListener('scroll', onScroll);
        next.removeEventListener('wheel', onWheel);
        next.removeEventListener('pointerdown', onPointerDown);
        next.removeEventListener('touchstart', onTouchStart);
        next.removeEventListener('keydown', onKeyDown);
        resizeObserver?.disconnect();
        syncObservedContentChild = undefined;
      };

      if (pendingDecision !== 'none') {
        runDecision(pendingDecision, pendingTurnAnchorId);
      }
    },

    update(snapshot) {
      if (snapshot.streaming) {
        streamingActiveUntil = Date.now() + 500;
        syncObservedContentChild?.();
      }
      const enrichedSnapshot: ChatScrollSnapshot =
        snapshot.streaming && snapshot.replyExceedsViewport === undefined && element
          ? { ...snapshot, replyExceedsViewport: measureReplyExceedsViewport(element, snapshot.turnId) }
          : snapshot;
      const decision = state.onUpdate(enrichedSnapshot);
      notifyPinned();
      if (decision !== 'none') {
        runDecision(decision, enrichedSnapshot.turnId, Boolean(enrichedSnapshot.streaming));
      }
    },

    pinToBottom(scrollNow = true) {
      state.pinToBottom();
      notifyPinned();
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
      notifyPinned();
    },

    restoreFollowTailIfAtBottom() {
      if (!element) return;
      const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
      if (state.onCollapseAtBottom(distance, thresholdPx)) {
        notifyPinned();
        runDecision('follow-tail');
      }
    },

    adjustScrollTopProgrammatically(computeNextTop) {
      if (!element) return;
      const nextTop = Math.max(0, computeNextTop(element));
      programmaticDepth += 1;
      programmaticUntil = Date.now() + 90;
      try {
        element.scrollTop = nextTop;
      } finally {
        programmaticDepth = Math.max(0, programmaticDepth - 1);
      }
    },

    setVirtualOffsetResolver(resolver) {
      virtualOffsetResolver = resolver;
    },

    isPinned() {
      return state.isPinned();
    },

    getTurnAnchorId() {
      return state.getTurnAnchorId();
    },

    dispose() {
      settleToken += 1;
      clearScheduled();
      detachListeners?.();
      detachListeners = undefined;
      virtualOffsetResolver = undefined;
      element = undefined;
    },
  };
}
