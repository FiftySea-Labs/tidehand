import { createRoot, createSignal, flush, For, Show } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createChatScrollController } from '../../src/renderer/shared/execution/chat-scroll';
import { createVirtualConversationNavAdapter } from '../../src/renderer/shared/execution/conversation-nav-adapter';
import {
  createChatVirtualizer,
  estimateChatMessageHeight,
  mergeKeptRangeIndexes,
  VIRTUALIZATION_DISABLE_THRESHOLD,
  VIRTUALIZATION_ENABLE_THRESHOLD,
} from '../../src/renderer/shared/execution/createChatVirtualizer';
import {
  canReclaimOlderPages,
  OLDER_PAGES_RECLAIM_MIN_MESSAGES,
  OLDER_PAGES_RECLAIM_VIRTUALIZED_MIN_MESSAGES,
} from '../../src/renderer/features/bots/page/older-pages-reclaim';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

describe('Desktop long-conversation true virtualization (@tanstack/virtual-core)', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('enforces 100/90 hysteresis threshold to prevent flicker near boundary', () => {
    const [count, setCount] = createSignal(VIRTUALIZATION_ENABLE_THRESHOLD);
    const states: boolean[] = [];
    let v!: ReturnType<typeof createChatVirtualizer>;
    let disposeRoot!: () => void;

    createRoot((dispose) => {
      disposeRoot = dispose;
      const scroller = document.createElement('div');
      v = createChatVirtualizer({
        count,
        getScrollElement: () => scroller,
        estimateSize: () => 80,
        getItemKey: (idx) => `m-${idx}`,
      });
    });

    try {
      states.push(v.isVirtualized()); // 100 -> false
      setCount(VIRTUALIZATION_ENABLE_THRESHOLD + 1);
      flush();
      states.push(v.isVirtualized()); // 101 -> true
      setCount(VIRTUALIZATION_DISABLE_THRESHOLD + 5);
      flush();
      states.push(v.isVirtualized()); // 95 -> still true
      setCount(VIRTUALIZATION_DISABLE_THRESHOLD);
      flush();
      states.push(v.isVirtualized()); // 90 -> still true
      setCount(VIRTUALIZATION_DISABLE_THRESHOLD - 1);
      flush();
      states.push(v.isVirtualized()); // 89 -> false
      setCount(VIRTUALIZATION_ENABLE_THRESHOLD);
      flush();
      states.push(v.isVirtualized()); // 100 -> stays false until > 100
    } finally {
      disposeRoot();
    }

    expect(states).toEqual([false, true, true, true, false, false]);
  });

  it('merges turn-top-anchor, BotFindBar active match, TurnNavRail kept index, and cross-row selection range', () => {
    const indexes = mergeKeptRangeIndexes(
      { startIndex: 480, endIndex: 499, overscan: 2, count: 500 },
      [12, 240, 498, -1, 999],
      [100, 103],
    );

    expect(indexes).toContain(12); // BotFindBar match
    expect(indexes).toContain(240); // turn-top-anchor / nav keep
    expect(indexes).toContain(100); // cross-row selection start
    expect(indexes).toContain(101);
    expect(indexes).toContain(102);
    expect(indexes).toContain(103); // cross-row selection end
    expect(indexes).toContain(499); // visible tail
    expect(indexes).not.toContain(-1);
    expect(indexes).not.toContain(999);
    // Strictly sorted and deduplicated
    for (let i = 1; i < indexes.length; i += 1) {
      expect(indexes[i]!).toBeGreaterThan(indexes[i - 1]!);
    }
  });

  it('caps DOM rows on a 500-message transcript, preserves keyed store row identity, and routes scroll adjustments through ChatScrollController', async () => {
    const items = Array.from({ length: 500 }, (_, i) => ({
      id: `msg-${i}`,
      role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
      text: `Message body ${i} `.repeat(i % 5 === 0 ? 12 : 3),
    }));

    const [keptIds, setKeptIds] = createSignal<string[]>(['msg-15']);
    const mountCounts = new Map<string, number>();
    const scrollController = createChatScrollController();
    const adjustSpy = vi.spyOn(scrollController, 'adjustScrollTopProgrammatically');
    let scrollerEl!: HTMLDivElement;
    let virtualApi!: ReturnType<typeof createChatVirtualizer<HTMLDivElement, HTMLDivElement>>;

    view = renderWithProviders(() => {
      const idxById = new Map(items.map((m, idx) => [m.id, idx]));
      virtualApi = createChatVirtualizer<HTMLDivElement, HTMLDivElement>({
        count: () => items.length,
        getScrollElement: () => scrollerEl ?? null,
        estimateSize: (index) =>
          estimateChatMessageHeight({
            role: items[index]!.role,
            textLength: items[index]!.text.length,
          }),
        getItemKey: (index) => items[index]!.id,
        keptIndexes: () =>
          keptIds()
            .map((id) => idxById.get(id))
            .filter((idx): idx is number => idx !== undefined),
        adjustScrollTop: (fn) => scrollController.adjustScrollTopProgrammatically(fn),
      });

      return (
        <div
          ref={(el) => {
            scrollerEl = el;
            Object.defineProperty(el, 'clientHeight', { value: 640, configurable: true });
            Object.defineProperty(el, 'scrollHeight', { value: 60_000, configurable: true });
            scrollController.attach(el);
          }}
          class="entity-scroll"
          style={{ height: '640px', overflow: 'auto' }}
        >
          <div class="transcript">
            <Show when={virtualApi.isVirtualized()}>
              <div class="transcript-virtual-list" style={{ height: `${virtualApi.getTotalSize()}px` }}>
                <For each={virtualApi.getVirtualItems()} keyed={(vi) => vi.key}>
                  {(vItem) => {
                    const msg = () => items[vItem().index]!;
                    return (
                      <div
                        class="transcript-virtual-row"
                        data-index={vItem().index}
                        data-message-id={msg().id}
                        ref={(el) => {
                          mountCounts.set(msg().id, (mountCounts.get(msg().id) ?? 0) + 1);
                          virtualApi.measureElement(el);
                        }}
                        style={{ transform: `translateY(${vItem().start}px)` }}
                      >
                        {msg().text}
                      </div>
                    );
                  }}
                </For>
              </div>
            </Show>
          </div>
        </div>
      );
    });

    await flushUi(3);

    expect(virtualApi.isVirtualized()).toBe(true);
    const renderedRows = view.container.querySelectorAll('.transcript-virtual-row');
    // 500 items should mount only a small viewport window + overscan + pinned kept row (<< 60 rows)
    expect(renderedRows.length).toBeGreaterThan(0);
    expect(renderedRows.length).toBeLessThan(60);
    // Pinned kept index `msg-15` (e.g. BotFindBar active match or turn-top-anchor) is guaranteed mounted
    expect(view.container.querySelector('[data-message-id="msg-15"]')).not.toBeNull();

    // Capture a currently mounted visible row's reference and verify updating keptIds / scroll does NOT remount it.
    const keptRowNodeBefore = view.container.querySelector('[data-message-id="msg-15"]');
    const keptItemObjBefore = virtualApi.getVirtualItems().find((v) => v.key === 'msg-15');
    setKeptIds(['msg-15', 'msg-250']);
    await flushUi(3);

    expect(view.container.querySelector('[data-message-id="msg-250"]')).not.toBeNull();
    expect(view.container.querySelector('[data-message-id="msg-15"]')).toBe(keptRowNodeBefore);
    expect(virtualApi.getVirtualItems().find((v) => v.key === 'msg-15')).toBe(keptItemObjBefore);
    expect(mountCounts.get('msg-15')).toBe(1);

    // Programmatic scrollToIndex routes through ChatScrollController.adjustScrollTopProgrammatically
    virtualApi.scrollToIndex(250, { align: 'center', behavior: 'auto' });
    await flushUi(2);
    expect(adjustSpy).toHaveBeenCalled();

    scrollController.dispose();
  });

  it('integrates createVirtualConversationNavAdapter with messageId -> unifiedItemsIndex mapping', () => {
    const idToIndex = new Map<string, number>([
      ['u-0', 0],
      ['u-1', 2],
      ['u-2', 5],
    ]);
    const itemStarts = new Map<number, number>([
      [0, 0],
      [2, 420],
      [5, 1_380],
    ]);
    const scrolled: Array<{ index: number; align: string; behavior: string }> = [];
    const keptLog: Array<string | null> = [];

    const adapter = createVirtualConversationNavAdapter({
      resolveIndex: (messageId, fallback) => idToIndex.get(messageId) ?? fallback,
      getItemStart: (index) => itemStarts.get(index) ?? null,
      scrollToIndex: (index, opts) => scrolled.push({ index, ...opts }),
      onKeepMessageChange: (id) => keptLog.push(id),
    });

    const scroller = document.createElement('div');
    Object.defineProperty(scroller, 'scrollTop', { value: 200, writable: true });
    scroller.getBoundingClientRect = () =>
      ({
        top: 100,
        bottom: 700,
        left: 0,
        right: 800,
        width: 800,
        height: 600,
        x: 0,
        y: 100,
        toJSON: () => ({}),
      }) as DOMRect;

    // Unmounted off-screen item projects cleanly via resolved unified index (5 -> start 1380)
    const projectedTop = adapter.getAnchorTop(scroller, 'u-2', 2);
    expect(projectedTop).toBe(100 + 1_380 - 200);

    // Jumping to off-screen turn delegates to virtualizer.scrollToIndex with resolved index 5
    expect(adapter.scrollToMessageId?.(scroller, 'u-2', 2, 12)).toBe(true);
    expect(scrolled).toEqual([{ index: 5, align: 'start', behavior: 'auto' }]);

    // Layer 1 reading pin forwards to bridge
    adapter.keepMessageMounted?.('a-2');
    adapter.keepMessageMounted?.(null);
    expect(keptLog).toEqual(['a-2', null]);
  });

  it('relaxes older-pages-reclaim threshold from >150 to >400 when virtualized', () => {
    const base = {
      olderCount: 50,
      isPinnedAtBottom: true,
      hasActiveRun: false,
      loadingOlder: false,
      hasJumpOrSearchHighlight: false,
    };

    expect(
      canReclaimOlderPages({ ...base, totalMessageCount: OLDER_PAGES_RECLAIM_MIN_MESSAGES + 10, isVirtualized: false }),
    ).toBe(true);
    expect(canReclaimOlderPages({ ...base, totalMessageCount: 250, isVirtualized: true })).toBe(false);
    expect(
      canReclaimOlderPages({
        ...base,
        totalMessageCount: OLDER_PAGES_RECLAIM_VIRTUALIZED_MIN_MESSAGES,
        isVirtualized: true,
      }),
    ).toBe(false);
    expect(
      canReclaimOlderPages({
        ...base,
        totalMessageCount: OLDER_PAGES_RECLAIM_VIRTUALIZED_MIN_MESSAGES + 1,
        isVirtualized: true,
      }),
    ).toBe(true);
  });

  it('T1-P1-4 & P2-#3: releases unmounted row elements from elementsCache when stale keys leave viewport and stays stable across streaming updates', async () => {
    const items = Array.from({ length: 140 }, (_, i) => ({
      id: `msg-${i}`,
      role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
      text: `Row ${i}`,
    }));
    const [keptIds, setKeptIds] = createSignal<string[]>(['msg-120']);
    const [streamTick, setStreamTick] = createSignal(0);
    let scrollerEl!: HTMLDivElement;
    let virtualApi!: ReturnType<typeof createChatVirtualizer<HTMLDivElement, HTMLDivElement>>;
    let latestInstance: { elementsCache: Map<unknown, HTMLElement> } | undefined;

    view = renderWithProviders(() => {
      const idxById = new Map(items.map((m, idx) => [m.id, idx]));
      virtualApi = createChatVirtualizer<HTMLDivElement, HTMLDivElement>({
        count: () => {
          streamTick();
          return items.length;
        },
        getScrollElement: () => scrollerEl ?? null,
        estimateSize: () => 80,
        getItemKey: (index) => items[index]!.id,
        keptIndexes: () =>
          keptIds()
            .map((id) => idxById.get(id))
            .filter((idx): idx is number => idx !== undefined),
        onChange: (inst) => {
          latestInstance = inst as unknown as { elementsCache: Map<unknown, HTMLElement> };
        },
      });

      return (
        <div
          ref={(el) => {
            scrollerEl = el;
            Object.defineProperty(el, 'clientHeight', { value: 480, configurable: true });
            Object.defineProperty(el, 'scrollHeight', { value: 14_000, configurable: true });
          }}
          style={{ height: '480px', overflow: 'auto' }}
        >
          <Show when={virtualApi.isVirtualized()}>
            <div style={{ height: `${virtualApi.getTotalSize()}px` }}>
              <For each={virtualApi.getVirtualItems()} keyed={(vi) => vi.key}>
                {(vItem) => {
                  const msg = () => items[vItem().index]!;
                  return (
                    <div
                      class="transcript-virtual-row"
                      data-index={vItem().index}
                      data-message-id={msg().id}
                      ref={(el) => virtualApi.measureElement(el)}
                    >
                      {msg().text}
                    </div>
                  );
                }}
              </For>
            </div>
          </Show>
        </div>
      );
    });

    await flushUi(4);
    expect(view.container.querySelector('[data-message-id="msg-120"]')).not.toBeNull();
    expect(latestInstance?.elementsCache.has('msg-120')).toBe(true);

    // Streaming token updates with identical keys preserve mounted rows cleanly.
    const rowBefore = view.container.querySelector('[data-message-id="msg-120"]');
    setStreamTick((n) => n + 1);
    await flushUi(3);
    expect(view.container.querySelector('[data-message-id="msg-120"]')).toBe(rowBefore);

    // Removing off-screen msg-120 from keptIds unmounts it; virtualizer.measureElement(null) must evict it from elementsCache.
    setKeptIds([]);
    await flushUi(5);
    expect(view.container.querySelector('[data-message-id="msg-120"]')).toBeNull();
    expect(latestInstance?.elementsCache.has('msg-120')).toBe(false);
  });

  it('T1-CR2-P1-2: invokes measureElement(null) strictly AFTER SolidJS detaches stale DOM rows (including after reconcileAfterReclaim)', async () => {
    let items = Array.from({ length: 140 }, (_, i) => ({
      id: `msg-${i}`,
      role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
      text: `Row ${i}`,
    }));
    const [count, setCount] = createSignal(items.length);
    const [keptIds, setKeptIds] = createSignal<string[]>(['msg-120']);
    let scrollerEl!: HTMLDivElement;
    let virtualApi!: ReturnType<typeof createChatVirtualizer<HTMLDivElement, HTMLDivElement>>;
    let latestInstance:
      | {
          elementsCache: Map<unknown, HTMLElement>;
          measureElement: (el: HTMLDivElement | null) => void;
        }
      | undefined;

    view = renderWithProviders(() => {
      const idxById = () => new Map(items.map((m, idx) => [m.id, idx]));
      virtualApi = createChatVirtualizer<HTMLDivElement, HTMLDivElement>({
        count,
        getScrollElement: () => scrollerEl ?? null,
        estimateSize: () => 80,
        getItemKey: (index) => items[index]!.id,
        keptIndexes: () => {
          const map = idxById();
          return keptIds()
            .map((id) => map.get(id))
            .filter((idx): idx is number => idx !== undefined);
        },
        onChange: (inst) => {
          latestInstance = inst as unknown as {
            elementsCache: Map<unknown, HTMLElement>;
            measureElement: (el: HTMLDivElement | null) => void;
          };
        },
      });

      return (
        <div
          ref={(el) => {
            scrollerEl = el;
            Object.defineProperty(el, 'clientHeight', { value: 480, configurable: true });
            Object.defineProperty(el, 'scrollHeight', { value: 14_000, configurable: true });
          }}
          style={{ height: '480px', overflow: 'auto' }}
        >
          <Show when={virtualApi.isVirtualized()}>
            <div style={{ height: `${virtualApi.getTotalSize()}px` }}>
              <For each={virtualApi.getVirtualItems()} keyed={(vi) => vi.key}>
                {(vItem) => {
                  const msg = () => items[vItem().index]!;
                  return (
                    <div
                      class="transcript-virtual-row"
                      data-index={vItem().index}
                      data-message-id={msg().id}
                      ref={(el) => virtualApi.measureElement(el)}
                    >
                      {msg().text}
                    </div>
                  );
                }}
              </For>
            </div>
          </Show>
        </div>
      );
    });

    await flushUi(4);
    const pinnedNode = view.container.querySelector('[data-message-id="msg-120"]') as HTMLDivElement;
    expect(pinnedNode).not.toBeNull();
    expect(pinnedNode.isConnected).toBe(true);
    expect(latestInstance).toBeTruthy();

    // Spy on virtualizer.measureElement(null) to verify pinnedNode is ALREADY disconnected when dropDisconnected runs.
    const nullCallConnectedStates: boolean[] = [];
    const origMeasure = latestInstance!.measureElement.bind(latestInstance);
    latestInstance!.measureElement = (el: HTMLDivElement | null) => {
      if (el === null) {
        nullCallConnectedStates.push(pinnedNode.isConnected);
      }
      origMeasure(el);
    };

    setKeptIds([]);
    await flushUi(6);

    expect(pinnedNode.isConnected).toBe(false);
    expect(nullCallConnectedStates.length).toBeGreaterThanOrEqual(1);
    expect(nullCallConnectedStates.every((connected) => connected === false)).toBe(true);
    expect(latestInstance!.elementsCache.has('msg-120')).toBe(false);

    // Reclaim path: pin msg-115, then remove it via reconcileAfterReclaim -> measureElement(null) runs AFTER DOM detach.
    setKeptIds(['msg-115']);
    await flushUi(4);
    const reclaimNode = view.container.querySelector('[data-message-id="msg-115"]') as HTMLDivElement;
    expect(reclaimNode).not.toBeNull();
    expect(reclaimNode.isConnected).toBe(true);

    const reclaimNullConnectedStates: boolean[] = [];
    latestInstance!.measureElement = (el: HTMLDivElement | null) => {
      if (el === null) {
        reclaimNullConnectedStates.push(reclaimNode.isConnected);
      }
      origMeasure(el);
    };

    items = items.filter((item) => item.id !== 'msg-115');
    setKeptIds([]);
    setCount(items.length);
    virtualApi.reconcileAfterReclaim(new Set(items.map((item) => item.id)));
    await flushUi(6);

    expect(reclaimNode.isConnected).toBe(false);
    expect(reclaimNullConnectedStates.length).toBeGreaterThanOrEqual(1);
    expect(reclaimNullConnectedStates.every((connected) => connected === false)).toBe(true);
    expect(latestInstance!.elementsCache.has('msg-115')).toBe(false);
  });
});
