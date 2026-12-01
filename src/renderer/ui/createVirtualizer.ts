import { createEffect, createMemo, createSignal, onCleanup } from 'solid-js';

export interface VirtualRange {
  virtualized: boolean;
  startIndex: number;
  endIndex: number;
  topSpacerPx: number;
  bottomSpacerPx: number;
  totalHeightPx: number;
}

/**
 * Pure threshold-gated virtual window range calculator.
 * Short lists below `threshold` render directly without spacers.
 */
export function computeVirtualRange(params: {
  count: number;
  scrollTop: number;
  viewportHeight: number;
  estimateItemHeight: number;
  overscan?: number;
  threshold?: number;
}): VirtualRange {
  const { count, scrollTop, viewportHeight, estimateItemHeight } = params;
  const overscan = params.overscan ?? 10;
  const threshold = params.threshold ?? 80;
  const safeHeight = Math.max(12, estimateItemHeight);
  const totalHeightPx = count * safeHeight;

  if (count < threshold || viewportHeight <= 0) {
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: count,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      totalHeightPx,
    };
  }

  const rawStart = Math.floor(Math.max(0, scrollTop) / safeHeight) - overscan;
  const startIndex = Math.max(0, Math.min(count, rawStart));
  const visibleCount = Math.ceil(viewportHeight / safeHeight) + overscan * 2;
  const endIndex = Math.max(startIndex, Math.min(count, startIndex + visibleCount));

  return {
    virtualized: true,
    startIndex,
    endIndex,
    topSpacerPx: startIndex * safeHeight,
    bottomSpacerPx: Math.max(0, (count - endIndex) * safeHeight),
    totalHeightPx,
  };
}

/**
 * Lightweight SolidJS 2.0 virtual window hook for large uniform/near-uniform lists
 * (Diff lines, Live logs, etc.) using passive scroll + ResizeObserver.
 */
export function createVirtualWindow(options: {
  count: () => number;
  estimateItemHeight: number;
  overscan?: number;
  threshold?: number;
}) {
  const [scrollEl, setScrollEl] = createSignal<HTMLElement | undefined>(undefined);
  const [scrollTop, setScrollTop] = createSignal(0);
  const [viewportHeight, setViewportHeight] = createSignal(480);

  createEffect(
    () => scrollEl(),
    (el) => {
      if (!el) return;
      let rafId: number | undefined;
      const syncMetrics = () => {
        rafId = undefined;
        setScrollTop(el.scrollTop);
        if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
      };
      syncMetrics();

      const onScroll = () => {
        if (rafId === undefined) {
          rafId = requestAnimationFrame(syncMetrics);
        }
      };
      el.addEventListener('scroll', onScroll, { passive: true });

      const ro =
        typeof ResizeObserver !== 'undefined'
          ? new ResizeObserver(() => {
              if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
            })
          : undefined;
      ro?.observe(el);

      onCleanup(() => {
        el.removeEventListener('scroll', onScroll);
        ro?.disconnect();
        if (rafId !== undefined) cancelAnimationFrame(rafId);
      });
    },
  );

  const range = createMemo(() =>
    computeVirtualRange({
      count: options.count(),
      scrollTop: scrollTop(),
      viewportHeight: viewportHeight(),
      estimateItemHeight: options.estimateItemHeight,
      overscan: options.overscan,
      threshold: options.threshold,
    }),
  );

  const resetScroll = () => {
    const el = scrollEl();
    if (el) el.scrollTop = 0;
    setScrollTop(0);
  };

  return {
    bindScrollElement: (el: HTMLElement | undefined) => setScrollEl(el),
    resetScroll,
    range,
  };
}
