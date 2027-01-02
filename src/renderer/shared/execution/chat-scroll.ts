/**
 * Shared scroll-to-bottom state machine and DOM controller for Desktop chat views.
 *
 * Ensures that:
 * 1. Opening a conversation or switching sessions always lands cleanly at the bottom
 *    even when messages arrive asynchronously after the container mounts, and
 *    survives multi-frame or post-mount height expansion from `content-visibility: auto`,
 *    virtualizer row measurement, images, Mermaid diagrams, and tail cards.
 * 2. Live streaming replies stay calmly pinned to the bottom while the reader is
 *    pinned, without automatically jumping upward to the prompt top.
 * 3. Any manual upward user scroll immediately cancels pending initial
 *    settlement and unpins auto-scroll so the app never fights the reader.
 * 4. Prepending older history messages does not trigger a jump back to bottom.
 */

export interface ChatScrollSnapshot {
  sessionKey: string | undefined;
  count: number;
  tailKey: string | undefined;
  /**
   * Optional message ID to align to the top on initial session open (e.g. first unread message).
   * When omitted, initial open settles cleanly to the bottom.
   */
  initialAnchorMessageId?: string;
  /**
   * Optional readiness gate for initial settlement (defaults to `true`).
   * Set to `false` while session metadata is still loading so `pendingInitial` waits
   * before choosing between bottom-anchor and unread-start anchor.
   */
  initialReady?: boolean;
  /** True while an assistant reply is actively streaming. */
  streaming?: boolean;
  /** Optional originating user prompt message ID for the active streaming turn. */
  turnId?: string;
  /** Optional legacy hint retained for call-site compatibility. */
  replyExceedsViewport?: boolean;
}

export type ChatScrollDecision = 'none' | 'initial-settle' | 'initial-anchor' | 'follow-tail' | 'turn-top-anchor';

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
  /** Always false: Desktop chat views stay bottom-anchored instead of jumping up mid-stream. */
  isTurnTopAnchored(): boolean;
  /** Always undefined: Desktop chat views stay bottom-anchored instead of jumping up mid-stream. */
  getTurnAnchorId(): string | undefined;
  /** True while the active session has not yet settled its first non-empty batch. */
  isPendingInitial(): boolean;
  /** Returns the target message ID when the initial settlement chose `'initial-anchor'`. */
  getInitialAnchorMessageId(): string | undefined;
}

export const DEFAULT_BOTTOM_THRESHOLD_PX = 144;
export const INITIAL_SETTLE_RESIZE_WINDOW_MS = 2000;
const SCROLLBAR_GUTTER_PX = 20;

export function createChatScrollState(defaultThresholdPx = DEFAULT_BOTTOM_THRESHOLD_PX): ChatScrollState {
  let activeSessionKey: string | undefined;
  let pendingInitial = false;
  let pinnedToBottom = true;
  let lastTailKey: string | undefined;
  let initialAnchorMessageId: string | undefined;
  let initialAnchorApplied = false;
  let userInterrupted = false;

  return {
    onUpdate(snapshot) {
      if (snapshot.sessionKey !== activeSessionKey) {
        activeSessionKey = snapshot.sessionKey;
        pendingInitial = Boolean(snapshot.sessionKey);
        pinnedToBottom = true;
        lastTailKey = undefined;
        initialAnchorMessageId = undefined;
        initialAnchorApplied = false;
        userInterrupted = false;
      }

      if (!activeSessionKey) {
        return 'none';
      }

      if (pendingInitial) {
        if (snapshot.count > 0 && snapshot.initialReady !== false) {
          pendingInitial = false;
          lastTailKey = snapshot.tailKey;
          if (snapshot.initialAnchorMessageId) {
            pinnedToBottom = false;
            initialAnchorMessageId = snapshot.initialAnchorMessageId;
            initialAnchorApplied = true;
            return 'initial-anchor';
          }
          pinnedToBottom = true;
          initialAnchorMessageId = undefined;
          return 'initial-settle';
        }
        return 'none';
      }

      // SWR stale-cache revisit: the cached page hydrated first without unread replies,
      // and the fresh page just arrived with the first unread message ID before any user
      // scroll interruption. Promote once to `'initial-anchor'` instead of following tail.
      if (
        !initialAnchorApplied &&
        !userInterrupted &&
        snapshot.count > 0 &&
        snapshot.initialReady !== false &&
        snapshot.initialAnchorMessageId
      ) {
        pinnedToBottom = false;
        initialAnchorMessageId = snapshot.initialAnchorMessageId;
        initialAnchorApplied = true;
        lastTailKey = snapshot.tailKey;
        return 'initial-anchor';
      }

      const tailChanged = snapshot.tailKey !== lastTailKey;
      lastTailKey = snapshot.tailKey;
      if (!tailChanged || snapshot.count <= 0) {
        return 'none';
      }

      if (pinnedToBottom) {
        return 'follow-tail';
      }
      return 'none';
    },

    onUserScrollPosition(distanceFromBottom, thresholdPx = defaultThresholdPx) {
      pinnedToBottom = distanceFromBottom <= thresholdPx;
    },

    onUserInterrupt() {
      pendingInitial = false;
      initialAnchorMessageId = undefined;
      userInterrupted = true;
    },

    pinToBottom() {
      pinnedToBottom = true;
      initialAnchorMessageId = undefined;
      userInterrupted = true;
    },

    onCollapseAtBottom(distanceFromBottom, thresholdPx = defaultThresholdPx) {
      if (distanceFromBottom <= thresholdPx) {
        pinnedToBottom = true;
        return true;
      }
      return false;
    },

    isPinned() {
      return pinnedToBottom;
    },

    isTurnTopAnchored() {
      return false;
    },

    getTurnAnchorId() {
      return undefined;
    },

    isPendingInitial() {
      return pendingInitial;
    },

    getInitialAnchorMessageId() {
      return initialAnchorMessageId;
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
  /** Retains compatibility with callers that register a virtual-offset resolver. */
  setVirtualOffsetResolver(resolver: ((messageId: string) => number | undefined) | undefined): void;
  /** True while the controller is currently pinned near the bottom edge. */
  isPinned(): boolean;
  /** Always undefined now that Desktop stays bottom-anchored instead of jumping to prompt top. */
  getTurnAnchorId(): string | undefined;
  dispose(): void;
}

/**
 * DOM-backed scroll controller for SolidJS chat streams (`BotPage`, `GroupChatPage`,
 * `EmbeddedBotChatPane`, `EmbeddedGroupChatPane`). Safely handles late ref attachment,
 * split-view container swaps, post-mount height expansion (`content-visibility: auto`,
 * virtualizer measurement, images, Mermaid, and tail cards), and user scroll-up cancellation.
 */
export function createChatScrollController(options?: {
  thresholdPx?: number;
  initialSettleResizeWindowMs?: number;
  onPinnedChange?: (pinned: boolean) => void;
  /** Aligns an initial unread-anchor message (and its divider) to the top of the scroll container. */
  anchorToMessage?: (messageId: string) => boolean;
}): ChatScrollController {
  const thresholdPx = options?.thresholdPx ?? DEFAULT_BOTTOM_THRESHOLD_PX;
  const initialSettleResizeWindowMs = options?.initialSettleResizeWindowMs ?? INITIAL_SETTLE_RESIZE_WINDOW_MS;
  const state = createChatScrollState(thresholdPx);

  let element: HTMLElement | undefined;
  let pendingDecision: ChatScrollDecision = 'none';
  let pendingAnchorMessageId: string | undefined;
  let activeAnchorMessageId: string | undefined;
  let settleToken = 0;
  let programmaticDepth = 0;
  let programmaticUntil = 0;
  let rafIds: number[] = [];
  let timerIds: ReturnType<typeof setTimeout>[] = [];
  let detachListeners: (() => void) | undefined;
  let lastNotifiedPinned = state.isPinned();
  let streamingActiveUntil = 0;
  let initialSettleUntil = 0;
  let initialAnchorStartedAt = 0;
  let anchorResizeRafId: number | undefined;
  let anchorStableFrames = 0;
  let anchorResizeAttempts = 0;
  let syncObservedContentChildren: (() => void) | undefined;

  function cancelAnchorResizeRaf() {
    if (anchorResizeRafId !== undefined) {
      cancelAnimationFrame(anchorResizeRafId);
      anchorResizeRafId = undefined;
    }
  }

  function notifyPinned() {
    const nextPinned = state.isPinned();
    if (nextPinned !== lastNotifiedPinned) {
      lastNotifiedPinned = nextPinned;
      options?.onPinnedChange?.(nextPinned);
    }
  }

  function clearScheduled() {
    cancelAnchorResizeRaf();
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

  function alignAnchorNow(target: HTMLElement, messageId: string, isFinalAttempt = false) {
    // Guard virtualizer `scrollToIndex` and DOM `scrollTop` writes inside the programmatic
    // window so browser `scroll` events never falsely cancel subsequent rAF/timer refinement.
    programmaticDepth += 1;
    programmaticUntil = Date.now() + 90;
    let aligned = false;
    try {
      aligned = options?.anchorToMessage?.(messageId) ?? false;
    } finally {
      programmaticDepth = Math.max(0, programmaticDepth - 1);
    }
    if (!aligned) {
      // Avoid flashing to bottom on early attempts before virtualizer/DOM mounts;
      // fall back cleanly only if the final checkpoint still cannot find the target.
      if (isFinalAttempt) {
        activeAnchorMessageId = undefined;
        scrollToBottomNow(target);
        state.pinToBottom();
        notifyPinned();
      }
      return;
    }
    const distance = Math.max(0, target.scrollHeight - target.scrollTop - target.clientHeight);
    state.onUserScrollPosition(distance, thresholdPx);
    notifyPinned();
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

  function isScrollbarPointerDown(target: HTMLElement, event: PointerEvent): boolean {
    if (event.target !== target) return false;
    if (target.scrollHeight <= target.clientHeight + 1) return false;
    if (typeof target.getBoundingClientRect !== 'function') return false;
    const rect = target.getBoundingClientRect();
    if (rect.width <= 0) return false;
    // Detect clicks on the vertical scrollbar gutter (both classic and macOS overlay scrollbars)
    // without treating normal clicks on empty transcript whitespace as scroll interrupts.
    return event.clientX >= rect.right - SCROLLBAR_GUTTER_PX;
  }

  function runDecision(decision: ChatScrollDecision, smoothFollow = false, anchorMessageId?: string) {
    if (decision === 'none') return;
    if (!element) {
      if (decision === 'initial-anchor') {
        pendingDecision = 'initial-anchor';
        pendingAnchorMessageId = anchorMessageId;
      } else {
        pendingDecision =
          decision === 'initial-settle' || pendingDecision === 'initial-settle' || pendingDecision === 'initial-anchor'
            ? pendingDecision === 'initial-anchor'
              ? 'initial-anchor'
              : 'initial-settle'
            : decision;
      }
      return;
    }

    const target = element;
    pendingDecision = 'none';
    pendingAnchorMessageId = undefined;
    clearScheduled();
    const token = ++settleToken;

    if (decision === 'follow-tail') {
      activeAnchorMessageId = undefined;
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

    if (decision === 'initial-anchor' && anchorMessageId) {
      activeAnchorMessageId = anchorMessageId;
      initialAnchorStartedAt = Date.now();
      initialSettleUntil = initialAnchorStartedAt + initialSettleResizeWindowMs;
      anchorStableFrames = 0;
      anchorResizeAttempts = 0;
      syncObservedContentChildren?.();

      alignAnchorNow(target, anchorMessageId);
      const raf1 = requestAnimationFrame(() => {
        if (token !== settleToken || element !== target || activeAnchorMessageId !== anchorMessageId) return;
        syncObservedContentChildren?.();
        alignAnchorNow(target, anchorMessageId);
        const raf2 = requestAnimationFrame(() => {
          if (token !== settleToken || element !== target || activeAnchorMessageId !== anchorMessageId) return;
          alignAnchorNow(target, anchorMessageId);
        });
        rafIds.push(raf2);
      });
      rafIds.push(raf1);

      for (const delay of [80, 180, 400]) {
        const tid = setTimeout(() => {
          if (token !== settleToken || element !== target || activeAnchorMessageId !== anchorMessageId) return;
          syncObservedContentChildren?.();
          alignAnchorNow(target, anchorMessageId, delay === 400);
        }, delay);
        timerIds.push(tid);
      }
      return;
    }

    // Initial settlement: jump immediately, keep ResizeObserver active across the
    // initial hydration window (images, Mermaid, virtualizer measurements, tail cards),
    // and run bounded frame/timer guards as `content-visibility: auto` resolves heights.
    activeAnchorMessageId = undefined;
    initialSettleUntil = Date.now() + initialSettleResizeWindowMs;
    syncObservedContentChildren?.();

    scrollToBottomNow(target);
    const raf1 = requestAnimationFrame(() => {
      if (token !== settleToken || element !== target || !state.isPinned()) return;
      syncObservedContentChildren?.();
      scrollToBottomNow(target);
      const raf2 = requestAnimationFrame(() => {
        if (token !== settleToken || element !== target || !state.isPinned()) return;
        scrollToBottomNow(target);
      });
      rafIds.push(raf2);
    });
    rafIds.push(raf1);

    for (const delay of [80, 180, 400]) {
      const tid = setTimeout(() => {
        if (token !== settleToken || element !== target || !state.isPinned()) return;
        syncObservedContentChildren?.();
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
    initialSettleUntil = 0;
    activeAnchorMessageId = undefined;
    pendingAnchorMessageId = undefined;
    state.onUserInterrupt();
    const distance = target.scrollHeight - target.scrollTop - target.clientHeight;
    state.onUserScrollPosition(distance, thresholdPx);
    notifyPinned();
  }

  return {
    attach(next) {
      if (next === element) return;
      const hadPreviousElement = element !== undefined;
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
        if (activeAnchorMessageId) {
          activeAnchorMessageId = undefined;
          initialSettleUntil = 0;
          settleToken += 1;
          clearScheduled();
          state.onUserInterrupt();
        } else if (!state.isPinned()) {
          initialSettleUntil = 0;
          settleToken += 1;
          clearScheduled();
          state.onUserInterrupt();
        }
        notifyPinned();
      };

      const onWheel = (event: WheelEvent) => {
        if (activeAnchorMessageId ? event.deltaY !== 0 : event.deltaY < 0) {
          cancelSettlementFromUser(next);
        }
      };

      const onPointerDown = (event: PointerEvent) => {
        if (isScrollbarPointerDown(next, event)) {
          cancelSettlementFromUser(next);
        }
      };

      const onTouchStart = () => {
        if (next.scrollHeight > next.clientHeight + 1) {
          cancelSettlementFromUser(next);
        }
      };

      const onKeyDown = (event: KeyboardEvent) => {
        if (
          event.key === 'ArrowUp' ||
          event.key === 'PageUp' ||
          event.key === 'Home' ||
          (activeAnchorMessageId &&
            (event.key === 'ArrowDown' || event.key === 'PageDown' || event.key === 'End' || event.key === ' '))
        ) {
          cancelSettlementFromUser(next);
        }
      };

      next.addEventListener('scroll', onScroll, { passive: true });
      next.addEventListener('wheel', onWheel, { passive: true });
      next.addEventListener('pointerdown', onPointerDown, { passive: true });
      next.addEventListener('touchstart', onTouchStart, { passive: true });
      next.addEventListener('keydown', onKeyDown, { passive: true });

      // Follow post-open height growth (images, Mermaid, virtualizer measurements,
      // tail cards) during the initial settle window, buffered streaming height growth,
      // and scroll-container viewport shrinking (e.g. inline approval cards or composer
      // expansion in `.entity-footer`) while pinned at bottom. Observe `next` itself plus
      // every direct element child so `.cold-start-banner` never hides `.transcript`.
      let resizeObserver: ResizeObserver | undefined;
      let lastViewportHeight = next.clientHeight;
      const observedChildren = new Set<Element>();
      const syncObservedChildren = () => {
        if (!resizeObserver) return;
        const currentChildren = new Set<Element>();
        for (let i = 0; i < next.children.length; i += 1) {
          const child = next.children[i];
          if (child) currentChildren.add(child);
        }
        for (const existing of observedChildren) {
          if (!currentChildren.has(existing)) {
            resizeObserver.unobserve(existing);
            observedChildren.delete(existing);
          }
        }
        for (const child of currentChildren) {
          if (!observedChildren.has(child)) {
            resizeObserver.observe(child);
            observedChildren.add(child);
          }
        }
      };
      if (typeof ResizeObserver === 'function') {
        resizeObserver = new ResizeObserver(() => {
          if (element !== next) return;
          const prevViewportHeight = lastViewportHeight;
          const nextViewportHeight = next.clientHeight;
          lastViewportHeight = nextViewportHeight;
          const now = Date.now();
          const inInitialSettle = now <= initialSettleUntil;
          if (activeAnchorMessageId) {
            if (inInitialSettle && anchorResizeAttempts < 24) {
              // Never mutate SolidJS signals (`pinMessageId`) or virtualizer scroll offsets synchronously
              // inside a ResizeObserver delivery turn, which triggers 120Hz ResizeObserver loop errors.
              if (anchorResizeRafId === undefined) {
                const expectedId = activeAnchorMessageId;
                const expectedToken = settleToken;
                anchorResizeRafId = requestAnimationFrame(() => {
                  anchorResizeRafId = undefined;
                  if (
                    element !== next ||
                    expectedToken !== settleToken ||
                    activeAnchorMessageId !== expectedId ||
                    Date.now() > initialSettleUntil
                  ) {
                    return;
                  }
                  const beforeTop = next.scrollTop;
                  anchorResizeAttempts += 1;
                  alignAnchorNow(next, expectedId);
                  if (Math.abs(next.scrollTop - beforeTop) <= 1.5 && Date.now() - initialAnchorStartedAt >= 220) {
                    anchorStableFrames += 1;
                    if (anchorStableFrames >= 2) {
                      activeAnchorMessageId = undefined;
                    }
                  } else {
                    anchorStableFrames = 0;
                  }
                });
              }
            } else {
              activeAnchorMessageId = undefined;
            }
            return;
          }
          if (!state.isPinned()) return;
          const viewportShrank = prevViewportHeight > 0 && nextViewportHeight < prevViewportHeight - 1;
          const inStreaming = now <= streamingActiveUntil;
          if (!viewportShrank && !inInitialSettle && !inStreaming) return;
          const remaining = Math.max(0, next.scrollHeight - next.clientHeight) - next.scrollTop;
          if (remaining <= 1.5) return;
          if (inInitialSettle || viewportShrank) {
            scrollToBottomNow(next);
          } else {
            runDecision('follow-tail', true);
          }
        });
        resizeObserver.observe(next);
        syncObservedContentChildren = syncObservedChildren;
        syncObservedChildren();
      }

      detachListeners = () => {
        cancelAnchorResizeRaf();
        next.removeEventListener('scroll', onScroll);
        next.removeEventListener('wheel', onWheel);
        next.removeEventListener('pointerdown', onPointerDown);
        next.removeEventListener('touchstart', onTouchStart);
        next.removeEventListener('keydown', onKeyDown);
        resizeObserver?.disconnect();
        observedChildren.clear();
        syncObservedContentChildren = undefined;
      };

      if (pendingDecision !== 'none') {
        runDecision(pendingDecision, false, pendingAnchorMessageId);
      } else if (hadPreviousElement && !state.isPendingInitial() && state.isPinned()) {
        // Re-settle when swapping scroll containers on an already-loaded pinned session
        // (for example, toggling split-pane view on Desktop); children may mount after `ref` runs.
        runDecision('initial-settle');
      }
    },

    update(snapshot) {
      if (snapshot.streaming) {
        streamingActiveUntil = Date.now() + 500;
      }
      syncObservedContentChildren?.();
      const decision = state.onUpdate(snapshot);
      notifyPinned();
      if (decision !== 'none') {
        runDecision(decision, Boolean(snapshot.streaming), state.getInitialAnchorMessageId());
      }
    },

    pinToBottom(scrollNow = true) {
      activeAnchorMessageId = undefined;
      pendingAnchorMessageId = undefined;
      initialSettleUntil = 0;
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
      initialSettleUntil = 0;
      activeAnchorMessageId = undefined;
      pendingAnchorMessageId = undefined;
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

    setVirtualOffsetResolver() {
      // Retained as a no-op for caller compatibility.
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
      initialSettleUntil = 0;
      activeAnchorMessageId = undefined;
      pendingAnchorMessageId = undefined;
      detachListeners?.();
      detachListeners = undefined;
      element = undefined;
    },
  };
}
