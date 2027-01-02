import {
  defaultRangeExtractor,
  elementScroll,
  measureElement as measureRowElement,
  observeElementOffset,
  observeElementRect,
  type Range,
  type VirtualItem,
  Virtualizer,
} from '@tanstack/virtual-core';
import { createEffect, createMemo, createSignal, createStore, onCleanup, onSettled, untrack } from 'solid-js';

/** Row count above which true window virtualization activates. */
export const VIRTUALIZATION_ENABLE_THRESHOLD = 36;
/** Row count below which an already-virtualized list returns to static DOM flow (hysteresis). */
export const VIRTUALIZATION_DISABLE_THRESHOLD = 28;

const DEFAULT_OVERSCAN = 5;
const DEFAULT_GAP_PX = 14;
const SCROLL_END_THRESHOLD_PX = 80;

export interface ChatRowHeightHint {
  role: 'user' | 'assistant' | 'system' | 'compaction';
  textLength: number;
  attachmentCount?: number;
  uiBlockCount?: number;
  hasSteps?: boolean;
}

/**
 * Cheap deterministic row height estimator used before ResizeObserver measures a mounted row.
 */
export function estimateChatMessageHeight(hint: ChatRowHeightHint): number {
  if (hint.role === 'system' || hint.role === 'compaction') {
    return 44;
  }
  const attachments = hint.attachmentCount ?? 0;
  const uiBlocks = hint.uiBlockCount ?? 0;
  if (hint.role === 'user') {
    return 80 + Math.min(240, Math.round(hint.textLength / 6)) + attachments * 68;
  }
  return (
    120 + Math.min(600, Math.round(hint.textLength / 4)) + attachments * 96 + uiBlocks * 220 + (hint.hasSteps ? 44 : 0)
  );
}

export interface ChatVirtualizerOptions<
  TScrollElement extends HTMLElement = HTMLElement,
  TItemElement extends HTMLElement = HTMLElement,
> {
  count: () => number;
  getScrollElement: () => TScrollElement | null;
  estimateSize: (index: number) => number;
  getItemKey: (index: number) => string | number;
  scrollMargin?: () => number;
  gap?: number;
  overscan?: number;
  /** Additional item indexes that must stay mounted (e.g. turn-top-anchor, search match, active L3 card). */
  keptIndexes?: () => readonly number[];
  /** Optional session identity key; changing it synchronously resets stale row size caches before first render. */
  sessionKey?: () => string | undefined;
  /** Optional target row index (e.g. first unread message) to pre-position on initial virtualized session entry. */
  initialTargetIndex?: () => number | undefined;
  /** Whether the scroller is currently pinned to the bottom edge. */
  stickToLatest?: () => boolean;
  /** Routes programmatic scrollTop writes through ChatScrollController so dynamic sizing never unpins. */
  adjustScrollTop?: (computeNextTop: (target: HTMLElement) => number) => void;
  onChange?: (virtualizer: Virtualizer<TScrollElement, TItemElement>) => void;
}

export interface ChatVirtualizer<TItemElement extends HTMLElement = HTMLElement> {
  getVirtualItems: () => VirtualItem[];
  getTotalSize: () => number;
  isVirtualized: () => boolean;
  measureElement: (element: TItemElement | null) => void;
  scrollMargin: () => number;
  itemStart: (index: number) => number | undefined;
  scrollToIndex: (
    index: number,
    options?: { align?: 'start' | 'center' | 'end' | 'auto'; behavior?: 'auto' | 'smooth' },
  ) => void;
  scrollToOffset: (
    offset: number,
    options?: { align?: 'start' | 'center' | 'end' | 'auto'; behavior?: 'auto' | 'smooth' },
  ) => void;
  /** Reconciles cached item sizes and store entries after older history pages are reclaimed. */
  reconcileAfterReclaim: (validKeys?: ReadonlySet<VirtualItem['key']>) => void;
  /** Notifies the virtualizer when the scroll element swaps (e.g. split-pane toggle). */
  notifyScrollElementChanged: () => void;
}

type SelectedRows = readonly [first: number, last: number];

/**
 * Pure helper exposed for unit testing: merges default visible range with pinned page indexes
 * and any cross-row selection span `[first..last]`.
 */
export function mergeKeptRangeIndexes(
  range: Range,
  keptIndexes: readonly number[],
  selectedRows?: SelectedRows,
): number[] {
  const base = defaultRangeExtractor(range);
  let hasExtra = false;
  if (selectedRows) {
    hasExtra = true;
  } else {
    for (let i = 0; i < keptIndexes.length; i += 1) {
      const idx = keptIndexes[i]!;
      if (idx >= 0 && idx < range.count && !base.includes(idx)) {
        hasExtra = true;
        break;
      }
    }
  }
  if (!hasExtra) return base;

  const merged = new Set<number>(base);
  if (selectedRows) {
    const start = Math.max(0, selectedRows[0]);
    const end = Math.min(selectedRows[1], range.count - 1);
    for (let idx = start; idx <= end; idx += 1) {
      merged.add(idx);
    }
  }
  for (let i = 0; i < keptIndexes.length; i += 1) {
    const idx = keptIndexes[i]!;
    if (idx >= 0 && idx < range.count) {
      merged.add(idx);
    }
  }
  return [...merged].sort((left, right) => left - right);
}

/**
 * Computes the scroll margin (vertical offset of the virtualized list root inside its scroll container).
 */
export function calculateChatScrollMargin(
  scrollElement: HTMLElement | undefined | null,
  virtualRoot: HTMLElement | undefined | null,
): number {
  if (!scrollElement || !virtualRoot) return 0;
  return Math.max(
    0,
    Math.round(
      virtualRoot.getBoundingClientRect().top - scrollElement.getBoundingClientRect().top + scrollElement.scrollTop,
    ),
  );
}

function virtualItemsEqual(left: VirtualItem, right: VirtualItem): boolean {
  return (
    left.key === right.key &&
    left.index === right.index &&
    left.start === right.start &&
    left.end === right.end &&
    left.size === right.size &&
    left.lane === right.lane
  );
}

function buildFallbackItems(
  count: number,
  estimateSize: (index: number) => number,
  getItemKey: (index: number) => string | number,
  scrollMargin: number,
  gap: number,
): VirtualItem[] {
  const items: VirtualItem[] = [];
  let cursor = scrollMargin;
  for (let index = 0; index < count; index += 1) {
    const size = estimateSize(index);
    const start = cursor;
    const end = start + size;
    items.push({ key: getItemKey(index), index, start, end, size, lane: 0 });
    cursor = end + gap;
  }
  return items;
}

/**
 * SolidJS 2 wrapper around `@tanstack/virtual-core` tailored for long desktop chat transcripts:
 * - Hysteresis threshold (`> 36` enables, `< 28` disables) prevents flicker near the boundary;
 * - Keyed `createStore` per `message.id` keeps `<MessageItem>` instances mounted across offset updates;
 * - Microtask-batched `ResizeObserver` row measurement avoids layout thrash;
 * - Preserves `keptIndexes` (turn-top-anchor, search match, nav reading target, active L3 card)
 *   and cross-row `selectionchange` ranges;
 * - Routes programmatic scroll adjustments through `ChatScrollController` so dynamic heights never unpin.
 */
export function createChatVirtualizer<
  TScrollElement extends HTMLElement = HTMLElement,
  TItemElement extends HTMLElement = HTMLElement,
>(options: ChatVirtualizerOptions<TScrollElement, TItemElement>): ChatVirtualizer<TItemElement> {
  const gap = options.gap ?? DEFAULT_GAP_PX;
  const overscan = options.overscan ?? DEFAULT_OVERSCAN;
  const readScrollMargin = () => options.scrollMargin?.() ?? 0;

  const [scrollElementTick, setScrollElementTick] = createSignal(0);
  let lastHysteresisSessionKey = untrack(() => options.sessionKey?.());
  const virtualized = createMemo((previous?: boolean) => {
    const count = options.count();
    const currentKey = options.sessionKey?.();
    const sameSession = currentKey === lastHysteresisSessionKey;
    lastHysteresisSessionKey = currentKey;
    return sameSession && previous
      ? count >= VIRTUALIZATION_DISABLE_THRESHOLD
      : count > VIRTUALIZATION_ENABLE_THRESHOLD;
  });

  const initialCount = untrack(options.count);
  const initialFallback = untrack(() =>
    buildFallbackItems(initialCount, options.estimateSize, options.getItemKey, readScrollMargin(), gap),
  );
  const [virtualItems, setVirtualItems] = createSignal<VirtualItem[]>(initialFallback);
  const [totalSize, setTotalSize] = createSignal(
    initialFallback.length > 0 ? Math.max(0, initialFallback[initialFallback.length - 1]!.end - readScrollMargin()) : 0,
  );

  // Keyed stores ensure visible `<MessageItem>` rows keep identical object identity when `start`/`size` updates.
  const stableItems = new Map<VirtualItem['key'], { item: VirtualItem; update: (next: VirtualItem) => void }>();
  let keptSelectedRows: SelectedRows | undefined;
  let keptSelectedKeys: readonly [VirtualItem['key'], VirtualItem['key']] | undefined;
  let keptPageIndexes: readonly number[] = [];
  let lastKeys: Array<string | number> = [];
  let keysVersion = 0;
  let appliedKeysVersion = 0;
  let lastObservedSessionKey = untrack(() => options.sessionKey?.());
  let pendingSessionPreposition = lastObservedSessionKey !== undefined;
  let currentKeyExtractor = options.getItemKey;
  let refreshQueued = false;
  let pendingDropDisconnected = false;
  let dropDisconnectedQueued = false;
  let disposed = false;

  const unmeasuredRows = new Set<TItemElement>();
  let measureQueued = false;

  const syncScrollEndThreshold = (instance: Virtualizer<TScrollElement, TItemElement>): void => {
    instance.options.scrollEndThreshold = options.stickToLatest?.() === false ? -1 : SCROLL_END_THRESHOLD_PX;
  };

  const rangeExtractor = (range: Range): number[] => mergeKeptRangeIndexes(range, keptPageIndexes, keptSelectedRows);

  const virtualizer = new Virtualizer<TScrollElement, TItemElement>({
    count: 0,
    getScrollElement: options.getScrollElement,
    estimateSize: options.estimateSize,
    getItemKey: (index) => currentKeyExtractor(index),
    observeElementRect,
    observeElementOffset,
    measureElement: (element, entry, instance) => {
      syncScrollEndThreshold(instance);
      const measured = measureRowElement(element, entry, instance);
      if (measured > 0) return measured;
      const index = instance.indexFromElement(element);
      const key = instance.options.getItemKey(index);
      return (
        instance.itemSizeCache.get(key) ??
        instance.measurementsCache[index]?.size ??
        instance.options.estimateSize(index)
      );
    },
    scrollToFn: (offset, scrollOpts, instance) => {
      const element = instance.scrollElement;
      if (!element) return;
      const adjusted = offset + (scrollOpts.adjustments ?? 0);
      if (options.adjustScrollTop && scrollOpts.behavior !== 'smooth') {
        options.adjustScrollTop(() => adjusted);
        return;
      }
      elementScroll(offset, scrollOpts, instance);
    },
    gap,
    overscan,
    anchorTo: 'end',
    followOnAppend: 'auto',
    scrollEndThreshold: SCROLL_END_THRESHOLD_PX,
    initialRect: { width: 800, height: 640 },
    rangeExtractor,
  });

  const flushMeasurements = (): void => {
    measureQueued = false;
    if (disposed) {
      unmeasuredRows.clear();
      return;
    }
    for (const element of unmeasuredRows) {
      if (element.isConnected) {
        virtualizer.measureElement(element);
      }
    }
    unmeasuredRows.clear();
  };

  const scheduleDropDisconnected = (): void => {
    if (dropDisconnectedQueued || disposed) return;
    dropDisconnectedQueued = true;
    // Defer dropDisconnected() to a post-flush microtask so SolidJS 2 commits DOM removals
    // before @tanstack/virtual-core checks element.isConnected inside elementsCache.
    queueMicrotask(() => {
      dropDisconnectedQueued = false;
      if (disposed) return;
      virtualizer.measureElement(null);
    });
  };

  const refresh = (): void => {
    if (disposed) return;
    const count = untrack(options.count);
    const isVirt = untrack(virtualized);
    const margin = untrack(readScrollMargin);
    const measured = isVirt ? [...virtualizer.getVirtualItems()] : [];
    const items =
      !isVirt || measured.length === 0
        ? buildFallbackItems(count, options.estimateSize, options.getItemKey, margin, gap)
        : measured;

    const activeKeys = new Set<VirtualItem['key']>();
    const nextItems = items.map((item) => {
      activeKeys.add(item.key);
      const existing = stableItems.get(item.key);
      if (existing) {
        const changed = untrack(() => !virtualItemsEqual(existing.item, item));
        if (changed) {
          existing.update(item);
        }
        return existing.item;
      }
      const [stored, setStored] = createStore<VirtualItem>({ ...item });
      stableItems.set(item.key, {
        item: stored,
        update: (next) => setStored(() => next),
      });
      return stored;
    });

    let removedStale = false;
    for (const key of stableItems.keys()) {
      if (!activeKeys.has(key)) {
        stableItems.delete(key);
        removedStale = true;
      }
    }
    const shouldDropDisconnected = removedStale || pendingDropDisconnected;
    pendingDropDisconnected = false;

    setVirtualItems((current) =>
      current.length === nextItems.length && current.every((item, idx) => item === nextItems[idx])
        ? current
        : nextItems,
    );

    const measuredTotal = isVirt ? virtualizer.getTotalSize() : 0;
    const fallbackTotal =
      items.length > 0 ? Math.max(0, items[items.length - 1]!.end - margin) : count * options.estimateSize(0);
    setTotalSize(measuredTotal > 0 ? measuredTotal : fallbackTotal);

    if (shouldDropDisconnected) {
      // Trigger @tanstack/virtual-core's dropDisconnected() AFTER setVirtualItems(...) so
      // unmounted DOM subtrees are released from elementsCache and ResizeObserver.
      scheduleDropDisconnected();
    }
  };

  const scheduleRefresh = (): void => {
    if (refreshQueued || disposed) return;
    refreshQueued = true;
    queueMicrotask(() => {
      refreshQueued = false;
      refresh();
    });
  };

  const keepSelectionRows = (rows: SelectedRows | undefined): void => {
    if (rows?.[0] === keptSelectedRows?.[0] && rows?.[1] === keptSelectedRows?.[1]) return;
    keptSelectedRows = rows;
    keptSelectedKeys = rows ? [options.getItemKey(rows[0]), options.getItemKey(rows[1])] : undefined;
    virtualizer.setOptions({
      ...virtualizer.options,
      rangeExtractor: (range) => mergeKeptRangeIndexes(range, keptPageIndexes, keptSelectedRows),
    });
    scheduleRefresh();
  };

  const readSelectedRows = (): SelectedRows | undefined => {
    if (typeof document === 'undefined' || typeof document.getSelection !== 'function') return undefined;
    if (!untrack(virtualized)) return undefined;
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return undefined;
    const range = selection.getRangeAt(0);
    let first = Number.POSITIVE_INFINITY;
    let last = -1;
    for (const element of virtualizer.elementsCache.values()) {
      if (!element.isConnected) continue;
      let intersects = false;
      try {
        intersects = range.intersectsNode(element);
      } catch {
        // Ignore detached-node range intersection errors in JSDOM or mid-reconciliation.
        intersects = false;
      }
      if (!intersects) continue;
      const index = virtualizer.indexFromElement(element);
      if (index < 0) continue;
      first = Math.min(first, index);
      last = Math.max(last, index);
    }
    return last < 0 ? undefined : [first, last];
  };

  const resolveSelectedKeysToRows = (
    keys: readonly [VirtualItem['key'], VirtualItem['key']],
    count: number,
  ): SelectedRows | undefined => {
    let first = -1;
    let last = -1;
    for (let index = 0; index < count; index += 1) {
      const key = options.getItemKey(index);
      if (key === keys[0]) first = index;
      if (key === keys[1]) last = index;
    }
    return first < 0 || last < first ? undefined : [first, last];
  };

  function computeEstimatedInitialScrollTop(
    count: number,
    margin: number,
    targetIndex: number | undefined,
    viewportHeight: number,
  ): number {
    if (count <= 0) return 0;
    const clampedTarget =
      typeof targetIndex === 'number' && Number.isFinite(targetIndex)
        ? Math.max(0, Math.min(count - 1, Math.floor(targetIndex)))
        : undefined;
    let cursor = margin;
    if (clampedTarget !== undefined) {
      for (let i = 0; i < clampedTarget; i += 1) {
        cursor += options.estimateSize(i) + gap;
      }
      return Math.max(0, Math.round(cursor - 16));
    }
    for (let i = 0; i < count; i += 1) {
      cursor += options.estimateSize(i) + (i < count - 1 ? gap : 0);
    }
    return Math.max(0, Math.round(cursor - Math.max(320, viewportHeight)));
  }

  createEffect(
    () => {
      const sessionKey = options.sessionKey?.();
      const count = options.count();
      const isVirt = virtualized();
      const scrollMargin = readScrollMargin();
      const kept = options.keptIndexes?.() ?? [];
      const initialTargetIdx = options.initialTargetIndex?.();
      const _tick = scrollElementTick();
      const sessionChanged = sessionKey !== lastObservedSessionKey;
      if (sessionChanged) {
        lastObservedSessionKey = sessionKey;
        pendingSessionPreposition = true;
      }
      let keysChanged = sessionChanged || count !== lastKeys.length;
      if (!keysChanged) {
        for (let index = 0; index < count; index += 1) {
          if (options.getItemKey(index) !== lastKeys[index]) {
            keysChanged = true;
            break;
          }
        }
      }
      if (keysChanged) {
        lastKeys = new Array<string | number>(count);
        for (let index = 0; index < count; index += 1) {
          lastKeys[index] = options.getItemKey(index);
        }
        keysVersion += 1;
      }
      return { sessionChanged, count, isVirt, scrollMargin, kept, initialTargetIdx, keysVersion, _tick };
    },
    ({ sessionChanged, count, isVirt, scrollMargin, kept, initialTargetIdx, keysVersion: nextKeysVersion }) => {
      untrack(() => {
        if (sessionChanged) {
          virtualizer.itemSizeCache.clear();
          virtualizer.measurementsCache = [];
          virtualizer.options.initialOffset = 0;
          stableItems.clear();
          unmeasuredRows.clear();
          keptSelectedRows = undefined;
          keptSelectedKeys = undefined;
          pendingDropDisconnected = true;
        }
        keptPageIndexes = kept;
        if (nextKeysVersion !== appliedKeysVersion) {
          appliedKeysVersion = nextKeysVersion;
          currentKeyExtractor = (index) => options.getItemKey(index);
        }
        if (keptSelectedKeys) {
          keepSelectionRows(resolveSelectedKeysToRows(keptSelectedKeys, count));
        }
        let nextInitialOffset = virtualizer.options.initialOffset;
        if (pendingSessionPreposition && count > 0) {
          if (isVirt) {
            pendingSessionPreposition = false;
            if (options.sessionKey !== undefined) {
              const scroller = options.getScrollElement();
              const viewportH = scroller && scroller.clientHeight > 0 ? scroller.clientHeight : 640;
              const targetTop = computeEstimatedInitialScrollTop(count, scrollMargin, initialTargetIdx, viewportH);
              nextInitialOffset = targetTop;
              if (scroller) {
                if (options.adjustScrollTop) {
                  options.adjustScrollTop(() => targetTop);
                } else {
                  scroller.scrollTop = targetTop;
                }
              }
            }
          } else if (count >= 4) {
            // Persisted history hydrated as a genuinely short non-virtualized conversation;
            // keep `pendingSessionPreposition` armed only across 1–3 item optimistic/streaming
            // stubs before `conversations.page` lands with a >36-message page.
            pendingSessionPreposition = false;
          }
        }
        syncScrollEndThreshold(virtualizer);
        virtualizer.setOptions({
          ...virtualizer.options,
          enabled: isVirt,
          count,
          getScrollElement: options.getScrollElement,
          estimateSize: options.estimateSize,
          getItemKey: currentKeyExtractor,
          scrollMargin,
          initialOffset: nextInitialOffset,
          gap,
          overscan,
          followOnAppend: options.stickToLatest?.() === false ? false : 'auto',
          rangeExtractor: (range) => mergeKeptRangeIndexes(range, keptPageIndexes, keptSelectedRows),
          onChange: (instance) => {
            scheduleRefresh();
            untrack(() => options.onChange?.(instance));
          },
        });
        virtualizer._willUpdate();
        refresh();
      });
    },
  );

  let mountCleanup: (() => void) | undefined;

  onSettled(() => {
    mountCleanup = virtualizer._didMount();
    virtualizer._willUpdate();
    refresh();
    const onSelectionChange = () => keepSelectionRows(readSelectedRows());
    if (typeof document !== 'undefined') {
      document.addEventListener('selectionchange', onSelectionChange);
    }
    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('selectionchange', onSelectionChange);
      }
      mountCleanup?.();
      mountCleanup = undefined;
    };
  });

  onCleanup(() => {
    disposed = true;
    unmeasuredRows.clear();
    stableItems.clear();
    mountCleanup?.();
    mountCleanup = undefined;
  });

  return {
    getVirtualItems: () => virtualItems(),
    getTotalSize: () => totalSize(),
    isVirtualized: () => virtualized(),
    measureElement: (element) => {
      if (!element) {
        virtualizer.measureElement(null);
        return;
      }
      unmeasuredRows.add(element);
      if (measureQueued) return;
      measureQueued = true;
      queueMicrotask(flushMeasurements);
    },
    scrollMargin: readScrollMargin,
    itemStart: (index) => {
      const cached = virtualizer.measurementsCache[index]?.start;
      if (typeof cached === 'number' && Number.isFinite(cached)) return cached;
      const items = untrack(virtualItems);
      const found = items.find((item) => item.index === index);
      return found?.start;
    },
    scrollToIndex: (index, scrollOpts) => {
      const count = untrack(options.count);
      if (index < 0 || index >= count) return;
      virtualizer.scrollToIndex(index, {
        align: scrollOpts?.align ?? 'start',
        behavior: scrollOpts?.behavior ?? 'auto',
      });
      scheduleRefresh();
    },
    scrollToOffset: (offset, scrollOpts) => {
      virtualizer.scrollToOffset(offset, {
        align: scrollOpts?.align ?? 'start',
        behavior: scrollOpts?.behavior ?? 'auto',
      });
      scheduleRefresh();
    },
    reconcileAfterReclaim: (validKeys) => {
      if (validKeys) {
        for (const key of virtualizer.itemSizeCache.keys()) {
          if (!validKeys.has(key)) {
            virtualizer.itemSizeCache.delete(key);
          }
        }
        for (const key of stableItems.keys()) {
          if (!validKeys.has(key)) {
            stableItems.delete(key);
            pendingDropDisconnected = true;
          }
        }
      } else {
        pendingDropDisconnected = true;
      }
      virtualizer._willUpdate();
      scheduleRefresh();
    },
    notifyScrollElementChanged: () => {
      setScrollElementTick((n) => n + 1);
      virtualizer._willUpdate();
      scheduleRefresh();
    },
  };
}
