/**
 * Shared message-jump coordinator and virtualizer DOM hygiene utilities for desktop chat transcripts.
 *
 * Allows `BotFindBar`, `SpeechTtsBar`, and Library jumps to jump reliably to off-screen
 * messages that are currently unmounted by `@tanstack/virtual-core`:
 * 1. Pin the target message ID in `keptIndexes`;
 * 2. Call `virtualizer.scrollToIndex(idx, { align: 'center', behavior: 'auto' })`;
 * 3. Run a 4-rAF post-settle remeasurement pass when live item heights drifted during scroll;
 * 4. Detach unmounted row refs via `measureElement(null)` and anchor `scrollTop` when an
 *    inline approval/question card is actively focused or hovered.
 */

export const POST_JUMP_REMEASURE_FRAMES = 4;

const DEFAULT_DECISION_CARD_SELECTOR =
  '[data-inline-attention-active="true"], .sem-attention-card, .a2ui-card:not(.is-submitted)';

export interface ChatMessageJumpOptions {
  highlight?: boolean;
  behavior?: 'auto' | 'smooth';
}

export type ActiveChatJumpHandler = (messageId: string, options?: ChatMessageJumpOptions) => boolean;

const activeHandlers = new Set<ActiveChatJumpHandler>();

export function registerActiveChatJumpHandler(handler: ActiveChatJumpHandler): () => void {
  activeHandlers.add(handler);
  return () => {
    activeHandlers.delete(handler);
  };
}

export function tryActiveChatJump(messageId: string, options?: ChatMessageJumpOptions): boolean {
  for (const handler of activeHandlers) {
    if (handler(messageId, options)) return true;
  }
  return false;
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

export function highlightMessageElement(node: Element): void {
  node.classList.remove('library-jump-highlight');
  node.classList.add('library-jump-highlight');
  setTimeout(() => node.classList.remove('library-jump-highlight'), 1700);
}

export interface VirtualRowMeasureController<TElement extends HTMLElement> {
  readonly ref: (element: TElement | null) => void;
  readonly registerRowCleanup: (registerCleanup: (cleanup: () => void) => void) => void;
}

/**
 * Coordinates virtual row `ref` measurement and row-scope `onCleanup` detachment so
 * unmounting a SolidJS 2 virtual row schedules a coalesced post-DOM-detachment
 * `measureElement(null)` sweep without ever calling `onCleanup` inside a `ref` callback.
 */
export function createVirtualRowMeasureRef<TElement extends HTMLElement>(
  measureElement: (element: TElement | null) => void,
): VirtualRowMeasureController<TElement> {
  let detachQueued = false;
  const queueDetachSweep = () => {
    if (detachQueued) return;
    detachQueued = true;
    queueMicrotask(() => {
      detachQueued = false;
      measureElement(null);
    });
  };
  return {
    ref(element: TElement | null) {
      if (!element) {
        measureElement(null);
        return;
      }
      measureElement(element);
    },
    registerRowCleanup(registerCleanup: (cleanup: () => void) => void) {
      registerCleanup(queueDetachSweep);
    },
  };
}

export interface PostJumpRemeasureOptions {
  scroller: HTMLElement | undefined | null;
  measureElement?: (element: HTMLDivElement | null) => void;
  measure?: () => void;
  getExpectedSize?: (index: number) => number | undefined;
  frames?: number;
  raf?: (callback: FrameRequestCallback) => number;
  cancelRaf?: (handle: number) => void;
}

/**
 * Schedules a 4-frame post-scroll remeasurement pass after programmatic `scrollToIndex`.
 * Re-measures mounted `.transcript-virtual-row[data-index]` nodes whose live height drifted
 * from cached virtualizer measurements (e.g. tall code blocks, tables, or async layout),
 * preventing virtualized row overlap.
 */
export function schedulePostJumpRemeasure(options: PostJumpRemeasureOptions): () => void {
  const { scroller, measureElement, measure, getExpectedSize } = options;
  const totalFrames = Math.max(1, options.frames ?? POST_JUMP_REMEASURE_FRAMES);
  const scheduleFrame =
    options.raf ??
    (typeof requestAnimationFrame === 'function' ? (cb: FrameRequestCallback) => requestAnimationFrame(cb) : undefined);
  const cancelFrame =
    options.cancelRaf ??
    (typeof cancelAnimationFrame === 'function' ? (id: number) => cancelAnimationFrame(id) : undefined);

  if (!scroller || !scheduleFrame || (!measureElement && !measure)) {
    return () => {};
  }

  let cancelled = false;
  let remaining = totalFrames;
  let activeHandle: number | undefined;
  const observedSizes = new Map<number, number>();
  let trackedElements: HTMLDivElement[] = [];

  const step: FrameRequestCallback = () => {
    if (cancelled) return;
    const rows = Array.from(scroller.querySelectorAll<HTMLDivElement>('.transcript-virtual-row[data-index]'));
    const hadDisconnected = trackedElements.some((prevEl) => !prevEl.isConnected);
    trackedElements = rows;

    const driftedRows: HTMLDivElement[] = [];
    for (const row of rows) {
      const rawIdx = row.getAttribute('data-index');
      const idx = rawIdx !== null ? Number.parseInt(rawIdx, 10) : Number.NaN;
      if (!Number.isFinite(idx) || idx < 0) continue;
      const rectHeight = typeof row.getBoundingClientRect === 'function' ? row.getBoundingClientRect().height : 0;
      const liveHeight = rectHeight > 0 ? rectHeight : row.offsetHeight;
      if (liveHeight <= 0) continue;
      const expected = observedSizes.get(idx) ?? getExpectedSize?.(idx);
      if (expected === undefined || Math.abs(liveHeight - expected) > 0.5) {
        observedSizes.set(idx, liveHeight);
        driftedRows.push(row);
      }
    }

    if (hadDisconnected) {
      measureElement?.(null);
    }
    if (driftedRows.length > 0) {
      measure?.();
      if (measureElement) {
        for (const row of driftedRows) {
          measureElement(row);
        }
      }
    }

    remaining -= 1;
    if (remaining > 0 && !cancelled) {
      activeHandle = scheduleFrame(step);
    }
  };

  activeHandle = scheduleFrame(step);

  return () => {
    cancelled = true;
    if (activeHandle !== undefined && cancelFrame) {
      cancelFrame(activeHandle);
      activeHandle = undefined;
    }
  };
}

export function jumpToVirtualizedMessage(params: {
  scroller: HTMLElement | undefined | null;
  messageId: string;
  index: number;
  isVirtualized: boolean;
  pinMessageId: (id: string | undefined) => void;
  scrollToIndex: (
    index: number,
    options?: { align?: 'start' | 'center' | 'end' | 'auto'; behavior?: 'auto' | 'smooth' },
  ) => void;
  measureElement?: (element: HTMLDivElement | null) => void;
  measure?: () => void;
  getExpectedSize?: (index: number) => number | undefined;
  onScheduleCancel?: (cancel: () => void) => void;
  unpinForNavigation?: () => void;
  highlight?: boolean;
  behavior?: 'auto' | 'smooth';
}): boolean {
  const { scroller, messageId, index, isVirtualized, pinMessageId, scrollToIndex, unpinForNavigation } = params;
  if (!scroller || index < 0) return false;

  unpinForNavigation?.();

  if (!isVirtualized) {
    const existing = scroller.querySelector(`[data-message-id="${escapeAttrValue(messageId)}"]`);
    if (!existing) return false;
    existing.scrollIntoView({ behavior: params.behavior ?? 'smooth', block: 'center' });
    if (params.highlight) highlightMessageElement(existing);
    return true;
  }

  // Pin the target ID first so rangeExtractor keeps it mounted through the instant virtual jump.
  pinMessageId(messageId);
  scrollToIndex(index, { align: 'center', behavior: 'auto' });

  const cancelRemeasure = schedulePostJumpRemeasure({
    scroller,
    measureElement: params.measureElement,
    measure: params.measure,
    getExpectedSize: params.getExpectedSize,
  });
  params.onScheduleCancel?.(cancelRemeasure);

  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      const node = scroller.querySelector(`[data-message-id="${escapeAttrValue(messageId)}"]`);
      if (node) {
        node.scrollIntoView({ behavior: 'auto', block: 'center' });
        if (params.highlight) highlightMessageElement(node);
      }
    });
  }
  return true;
}

/**
 * Aligns a message (and its optional preceding `[data-unread-anchor]` divider)
 * to the top edge of the desktop scroll container with breathing clearance below
 * the top scroll fade mask.
 */
export function alignVirtualizedMessageToTop(params: {
  scroller: HTMLElement | undefined | null;
  messageId: string;
  index: number;
  isVirtualized: boolean;
  pinMessageId?: (id: string | undefined) => void;
  scrollToIndex: (
    index: number,
    options?: { align?: 'start' | 'center' | 'end' | 'auto'; behavior?: 'auto' | 'smooth' },
  ) => void;
  measureElement?: (element: HTMLDivElement | null) => void;
  measure?: () => void;
  getExpectedSize?: (index: number) => number | undefined;
  onScheduleCancel?: (cancel: () => void) => void;
  adjustScrollTop?: (computeNextTop: (target: HTMLElement) => number) => void;
  topOffsetPx?: number;
}): boolean {
  const { scroller, messageId, index, isVirtualized, pinMessageId, scrollToIndex, adjustScrollTop } = params;
  const topOffsetPx = params.topOffsetPx ?? 16;
  if (!scroller || index < 0) return false;

  const escaped = escapeAttrValue(messageId);
  const anchorNode =
    scroller.querySelector(`[data-unread-anchor="${escaped}"]`) ??
    scroller.querySelector(`[data-message-id="${escaped}"]`);

  if (anchorNode) {
    const targetRect = scroller.getBoundingClientRect();
    const nodeRect = anchorNode.getBoundingClientRect();
    const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const rawTop = scroller.scrollTop + (nodeRect.top - targetRect.top) - topOffsetPx;
    const nextTop = Math.min(maxTop, Math.max(0, Math.round(rawTop)));
    // Deadzone guard: avoid redundant scrollTop writes when already aligned within 1.5px,
    // breaking synchronous ResizeObserver -> virtualizer scroll feedback loops.
    if (Math.abs(nextTop - scroller.scrollTop) <= 1.5) {
      return true;
    }
    if (adjustScrollTop) {
      adjustScrollTop(() => nextTop);
    } else {
      scroller.scrollTop = nextTop;
    }
    return true;
  }

  if (!isVirtualized) return false;

  pinMessageId?.(messageId);
  scrollToIndex(index, { align: 'start', behavior: 'auto' });
  const cancelRemeasure = schedulePostJumpRemeasure({
    scroller,
    measureElement: params.measureElement,
    measure: params.measure,
    getExpectedSize: params.getExpectedSize,
  });
  params.onScheduleCancel?.(cancelRemeasure);
  return true;
}

export interface OpenAttentionScrollAnchorOptions {
  getScrollElement: () => HTMLElement | undefined | null;
  adjustScrollTop?: (computeNextTop: (target: HTMLElement) => number) => void;
  cardSelector?: string;
}

export interface OpenAttentionScrollAnchor {
  attach: (scroller: HTMLElement | undefined | null) => void;
  captureSnapshot: () => boolean;
  reconcileAfterUpstreamGrowth: () => number;
  dispose: () => void;
}

/**
 * Anchors `scrollTop` whenever an inline approval or question card at the bottom of the
 * viewport is actively hovered or focused and an upstream message insertion / height expansion
 * grows layout above it, keeping action buttons stationary under the cursor.
 */
export function createOpenAttentionScrollAnchor(options: OpenAttentionScrollAnchorOptions): OpenAttentionScrollAnchor {
  const selector = options.cardSelector ?? DEFAULT_DECISION_CARD_SELECTOR;
  let attachedScroller: HTMLElement | null = null;
  let hoveredNode: Node | null = null;
  let snapshot: { card: HTMLElement; viewportTop: number } | null = null;
  let compensating = false;

  function findActiveDecisionCard(scroller: HTMLElement): HTMLElement | null {
    const candidates = Array.from(scroller.querySelectorAll<HTMLElement>(selector));
    if (candidates.length === 0) return null;
    const scrollerRect = scroller.getBoundingClientRect();
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;

    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const card = candidates[i]!;
      const hasFocus = Boolean(activeEl && card.contains(activeEl));
      const hasPointer = Boolean(hoveredNode && card.contains(hoveredNode));
      let hasCssHover = false;
      if (!hasFocus && !hasPointer && typeof card.matches === 'function') {
        try {
          hasCssHover = card.matches(':hover');
        } catch {
          // Ignore environments without :hover pseudo-class support.
          hasCssHover = false;
        }
      }
      if (!hasFocus && !hasPointer && !hasCssHover) continue;

      const cardRect = card.getBoundingClientRect();
      const visibleInViewport = cardRect.bottom > scrollerRect.top && cardRect.top < scrollerRect.bottom;
      if (!visibleInViewport) continue;
      return card;
    }
    return null;
  }

  function captureSnapshot(): boolean {
    const scroller = attachedScroller ?? options.getScrollElement() ?? null;
    if (!scroller) {
      snapshot = null;
      return false;
    }
    const card = findActiveDecisionCard(scroller);
    if (!card) {
      snapshot = null;
      return false;
    }
    const viewportTop = card.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    snapshot = { card, viewportTop };
    return true;
  }

  const onPointerOver = (event: Event) => {
    hoveredNode = event.target instanceof Node ? event.target : null;
    captureSnapshot();
  };

  const onPointerOut = (event: Event) => {
    const related = (event as PointerEvent).relatedTarget;
    hoveredNode = related instanceof Node && attachedScroller?.contains(related) ? related : null;
    captureSnapshot();
  };

  const onFocusChange = () => {
    queueMicrotask(captureSnapshot);
  };

  const onScroll = () => {
    if (compensating) return;
    captureSnapshot();
  };

  function detachListeners(): void {
    if (!attachedScroller) return;
    attachedScroller.removeEventListener('pointerover', onPointerOver);
    attachedScroller.removeEventListener('pointerout', onPointerOut);
    attachedScroller.removeEventListener('focusin', onFocusChange);
    attachedScroller.removeEventListener('focusout', onFocusChange);
    attachedScroller.removeEventListener('scroll', onScroll);
    attachedScroller = null;
  }

  return {
    attach(scroller) {
      if (attachedScroller === (scroller ?? null)) return;
      detachListeners();
      if (!scroller) {
        snapshot = null;
        hoveredNode = null;
        return;
      }
      attachedScroller = scroller;
      scroller.addEventListener('pointerover', onPointerOver, { passive: true });
      scroller.addEventListener('pointerout', onPointerOut, { passive: true });
      scroller.addEventListener('focusin', onFocusChange);
      scroller.addEventListener('focusout', onFocusChange);
      scroller.addEventListener('scroll', onScroll, { passive: true });
      captureSnapshot();
    },
    captureSnapshot,
    reconcileAfterUpstreamGrowth(): number {
      const scroller = attachedScroller ?? options.getScrollElement() ?? null;
      if (!scroller) return 0;
      const activeCard = findActiveDecisionCard(scroller);
      if (!activeCard) {
        snapshot = null;
        return 0;
      }
      if (!snapshot || snapshot.card !== activeCard || !snapshot.card.isConnected) {
        const viewportTop = activeCard.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        snapshot = { card: activeCard, viewportTop };
        return 0;
      }

      const currentViewportTop = activeCard.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      const drift = currentViewportTop - snapshot.viewportTop;
      if (drift <= 1) {
        snapshot = { card: activeCard, viewportTop: currentViewportTop };
        return 0;
      }

      const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const nextScrollTop = Math.min(maxScrollTop, Math.max(0, Math.round(scroller.scrollTop + drift)));
      const applied = nextScrollTop - scroller.scrollTop;
      if (Math.abs(applied) <= 0.5) {
        return 0;
      }

      compensating = true;
      try {
        if (options.adjustScrollTop) {
          options.adjustScrollTop(() => nextScrollTop);
        } else {
          scroller.scrollTop = nextScrollTop;
        }
      } finally {
        compensating = false;
      }
      const settledViewportTop = activeCard.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      snapshot = { card: activeCard, viewportTop: settledViewportTop };
      return applied;
    },
    dispose() {
      detachListeners();
      hoveredNode = null;
      snapshot = null;
    },
  };
}
