import { afterEach, describe, expect, it, vi } from 'vitest';
import { EntityActionMenu } from '../../src/renderer/app/EntityActionMenu';
import { EntityActionsProvider } from '../../src/renderer/app/EntityActionsContext';
import { createSidebarScrollAnchor } from '../../src/renderer/app/sidebar-scroll-anchor';
import {
  beginManualMarkUnreadSuppression,
  isAutoMarkReadSuppressed,
  registerActiveViewedSession,
  resetUnreadSuppressionState,
  resolveSessionLatestReadActivityAt,
  resolveSessionUnreadFlag,
} from '../../src/renderer/app/unread-suppression';
import {
  canReclaimOlderPages,
  reclaimOlderPagesWithoutJump,
} from '../../src/renderer/features/bots/page/older-pages-reclaim';
import { UnifiedSearchModal } from '../../src/renderer/features/search/UnifiedSearchModal';
import { createChatScrollController, createChatScrollState } from '../../src/renderer/shared/execution/chat-scroll';
import { HtmlArtifactFrame } from '../../src/renderer/shared/execution/HtmlArtifactFrame';
import {
  cleanupOrphanMermaidErrorNode,
  computeClampedMermaidPngCanvas,
} from '../../src/renderer/shared/execution/MarkdownContent';
import { DEFAULT_APPEARANCE_PREFERENCE, listAllThemeSummaries } from '../../src/shared/appearance';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

describe('P1-20a: chat-scroll always stays bottom-anchored unless the user scrolls up', () => {
  it('stays in follow-tail when a streaming reply exceeds viewport height and yields on user scroll-up', () => {
    const state = createChatScrollState(144);
    expect(state.onUpdate({ sessionKey: 'b1:s1', count: 2, tailKey: 'm2:2:0:' })).toBe('initial-settle');

    // Tall streaming reply stays calmly pinned to the bottom instead of jumping to prompt top.
    const decision = state.onUpdate({
      sessionKey: 'b1:s1',
      count: 3,
      tailKey: 'm2:2:1200:run1',
      streaming: true,
      turnId: 'm2',
      replyExceedsViewport: true,
    });
    expect(decision).toBe('follow-tail');
    expect(state.isTurnTopAnchored()).toBe(false);
    expect(state.getTurnAnchorId()).toBeUndefined();

    // User scrolls up to read earlier content -> immediately unpins without fighting the reader.
    state.onUserScrollPosition(360, 144);
    expect(state.isPinned()).toBe(false);
    expect(
      state.onUpdate({
        sessionKey: 'b1:s1',
        count: 3,
        tailKey: 'm2:2:1600:run1',
        streaming: true,
        turnId: 'm2',
        replyExceedsViewport: true,
      }),
    ).toBe('none');

    // User returns to bottom -> restores follow-tail cleanly.
    state.onUserScrollPosition(0, 144);
    expect(
      state.onUpdate({
        sessionKey: 'b1:s1',
        count: 3,
        tailKey: 'm2:2:2000:run1',
        streaming: true,
        turnId: 'm2',
        replyExceedsViewport: true,
      }),
    ).toBe('follow-tail');
  });

  it('keeps ResizeObserver active across initial settle (even with a cold-start banner), ignores non-scrollbar clicks, and re-settles on split-view container swap', () => {
    const observed = new Set<Element>();
    let roCallback: (() => void) | undefined;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) {
          roCallback = cb;
        }
        observe(el: Element) {
          observed.add(el);
        }
        unobserve(el: Element) {
          observed.delete(el);
        }
        disconnect() {
          observed.clear();
        }
      },
    );
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(performance.now());
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});

    const makeScroller = (initialScrollHeight: number) => {
      const scroller = document.createElement('div');
      let scrollHeightVal = initialScrollHeight;
      let clientHeightVal = 600;
      let scrollTopVal = 0;
      Object.defineProperty(scroller, 'clientHeight', {
        get: () => clientHeightVal,
        configurable: true,
      });
      Object.defineProperty(scroller, 'scrollHeight', {
        get: () => scrollHeightVal,
        set: (v: number) => {
          scrollHeightVal = v;
        },
        configurable: true,
      });
      Object.defineProperty(scroller, 'scrollTop', {
        get: () => scrollTopVal,
        set: (v: number) => {
          scrollTopVal = v;
        },
        configurable: true,
      });
      scroller.getBoundingClientRect = () =>
        ({
          top: 0,
          left: 0,
          right: 800,
          bottom: clientHeightVal,
          width: 800,
          height: clientHeightVal,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;
      return {
        scroller,
        setScrollHeight: (h: number) => {
          scrollHeightVal = h;
        },
        setClientHeight: (h: number) => {
          clientHeightVal = h;
        },
      };
    };

    const { scroller, setScrollHeight, setClientHeight } = makeScroller(0);
    const banner = document.createElement('div');
    banner.className = 'cold-start-banner';
    const transcript = document.createElement('div');
    transcript.className = 'transcript';
    scroller.appendChild(banner);
    scroller.appendChild(transcript);

    const controller = createChatScrollController({ initialSettleResizeWindowMs: 2000 });
    controller.attach(scroller);

    // Session selected while still loading (0 items): clicking inside empty transcript must NOT cancel pendingInitial.
    controller.update({ sessionKey: 'b1:s1', count: 0, tailKey: 'interim:0:' });
    transcript.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 200 }));
    scroller.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 200 }));

    // Messages arrive asynchronously -> settles to bottom and observes both `scroller` and `.transcript`.
    setScrollHeight(1800);
    controller.update({ sessionKey: 'b1:s1', count: 15, tailKey: 'm15:15:0:' });
    expect(scroller.scrollTop).toBe(1800);
    expect(observed.has(scroller)).toBe(true);
    expect(observed.has(transcript)).toBe(true);

    // Async image / Mermaid / tail card expands `.transcript` height after mount (non-streaming).
    setScrollHeight(2450);
    roCallback?.();
    expect(scroller.scrollTop).toBe(2450);

    // Footer approval card / composer growth shrinks scroller viewport height -> stays bottom-pinned.
    scroller.scrollTop = 1850;
    setClientHeight(420);
    roCallback?.();
    expect(scroller.scrollTop).toBe(2450);

    // Toggling split view swaps to a freshly mounted scroll container starting at scrollTop = 0 -> re-settles to bottom.
    const splitPane = makeScroller(2450);
    controller.attach(splitPane.scroller);
    expect(splitPane.scroller.scrollTop).toBe(2450);

    // Dragging the scrollbar gutter cancels further automatic re-settling.
    splitPane.scroller.scrollTop = 900;
    splitPane.scroller.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 792 }));
    expect(controller.isPinned()).toBe(false);
    splitPane.setScrollHeight(3100);
    roCallback?.();
    expect(splitPane.scroller.scrollTop).toBe(900);

    controller.dispose();
    vi.unstubAllGlobals();
  });
});

describe('P1-20b: BotPage older-page reclaim eligibility helper', () => {
  it('only reclaims older pages when pinned at bottom >= 1.5s, >150 msgs, idle, and without highlights', async () => {
    const helperPath = '../../src/renderer/features/bots/page/' + 'older-pages-reclaim';
    const mod = await import(/* @vite-ignore */ helperPath).catch(() => null);
    expect(mod, 'expected older-pages-reclaim helper module to exist').not.toBeNull();
    expect(
      mod!.canReclaimOlderPages({
        olderCount: 40,
        totalMessageCount: 180,
        isPinnedAtBottom: true,
        hasActiveRun: false,
        loadingOlder: false,
        hasJumpOrSearchHighlight: false,
      }),
    ).toBe(true);
    expect(
      mod!.canReclaimOlderPages({
        olderCount: 40,
        totalMessageCount: 120,
        isPinnedAtBottom: true,
        hasActiveRun: false,
        loadingOlder: false,
        hasJumpOrSearchHighlight: false,
      }),
    ).toBe(false);
    expect(
      mod!.canReclaimOlderPages({
        olderCount: 40,
        totalMessageCount: 180,
        isPinnedAtBottom: true,
        hasActiveRun: true,
        loadingOlder: false,
        hasJumpOrSearchHighlight: false,
      }),
    ).toBe(false);
  });
});

describe('P1-20d: HtmlArtifactFrame light inner canvas for non-theme-aware static SVGs in dark mode', () => {
  let view: RenderedView | undefined;
  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('adds light-canvas wrapper class for non-theme-aware static SVG in dark mode', async () => {
    const darkStrokeSvg = '<svg viewBox="0 0 100 100"><path d="M0 0L100 100" stroke="#111" fill="none"/></svg>';
    view = renderWithProviders(() => <HtmlArtifactFrame title="Diagram" lang="svg" html={darkStrokeSvg} />, {
      language: 'en',
      handlers: {
        'appearance.get': () => ({
          preference: { ...DEFAULT_APPEARANCE_PREFERENCE, version: 1, mode: 'dark' },
          themes: listAllThemeSummaries([]),
          customThemes: [],
          supportsVibrancy: false,
          fonts: { interfaceFonts: ['Geist'], codeFonts: ['Menlo'] },
          system: { dark: true, highContrast: false, reduceMotion: false },
        }),
      },
    });
    await flushUi();
    const stage = view.container.querySelector('.artifact-static-svg-stage');
    expect(stage).toBeTruthy();
    expect(stage?.classList.contains('is-light-canvas')).toBe(true);
  });
});

describe('P1-21a: Sidebar visible-row scroll anchor helper', () => {
  it('computes scroll delta to keep visible anchor row steady and skips at top, during drag, or search', async () => {
    const helperPath = '../../src/renderer/app/' + 'sidebar-scroll-anchor';
    const mod = await import(/* @vite-ignore */ helperPath).catch(() => null);
    expect(mod, 'expected sidebar-scroll-anchor helper module to exist').not.toBeNull();
    expect(mod!.shouldAnchorSidebarScroll({ scrollTop: 0, dragging: false, searching: false })).toBe(false);
    expect(mod!.shouldAnchorSidebarScroll({ scrollTop: 120, dragging: true, searching: false })).toBe(false);
    expect(mod!.shouldAnchorSidebarScroll({ scrollTop: 120, dragging: false, searching: true })).toBe(false);
    expect(mod!.shouldAnchorSidebarScroll({ scrollTop: 120, dragging: false, searching: false })).toBe(true);
    expect(mod!.computeAnchoredScrollTop(120, 48, 84)).toBe(156);
  });
});

describe('P1-21b & P1-21c: UnifiedSearchModal archive filter tabs and EntityActionMenu Mark as unread', () => {
  let view: RenderedView | undefined;
  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('routes Markdown commands only to the selected project', async () => {
    const received: string[] = [];
    const capture = (event: Event) => received.push((event as CustomEvent).detail.projectId);
    window.addEventListener('tidehand:project-command', capture);
    try {
      view = renderWithProviders(
        () => (
          <UnifiedSearchModal
            currentPage="projects/book"
            initialQuery="projectDuplicate"
            bots={[]}
            flows={[]}
            onClose={() => {}}
          />
        ),
        { handlers: { 'search.global': () => ({ items: [] }) } },
      );
      const button = () =>
        [...view!.container.querySelectorAll<HTMLElement>('[role=option],button')].find((item) =>
          item.textContent?.includes('Copy current document'),
        );
      await vi.waitFor(() => expect(button()).toBeTruthy());
      button()!.click();
      expect(received).toEqual(['book']);
    } finally {
      window.removeEventListener('tidehand:project-command', capture);
    }
  });

  it('renders Active / Archived / All archive filter tabs in UnifiedSearchModal', () => {
    view = renderWithProviders(() => <UnifiedSearchModal bots={[]} flows={[]} onClose={() => {}} />, {
      language: 'en',
    });
    const tabs = [...view.container.querySelectorAll('[data-archive-filter]')];
    expect(tabs.length, 'expected Active / Archived / All filter tabs').toBe(3);
  });

  it('shows Mark as unread in EntityActionMenu for a settled read BOT without pending decisions', () => {
    const onMarkUnread = vi.fn();
    view = renderWithProviders(
      () => (
        <EntityActionsProvider
          desktop={true}
          canManage={() => true}
          pinnedKeys={() => new Set()}
          botGroups={() => []}
          flowGroups={() => []}
          bots={() => [
            {
              id: 'bot-settled',
              version: 1,
              name: 'Settled Bot',
              title: 'Helper',
              unreadCount: 0,
              lastActivityAt: 1000,
              lastMessagePreview: 'All done',
              archived: false,
            } as never,
          ]}
          flows={() => []}
          groupChats={() => []}
          onTogglePin={() => {}}
          onAssignBotGroup={() => {}}
          onAssignFlowGroup={() => {}}
          onCreateGroup={() => {}}
          {...({ onMarkUnread } as Record<string, unknown>)}
        >
          <EntityActionMenu
            target={{ kind: 'bot', id: 'bot-settled', archived: false }}
            anchor={{ x: 40, y: 40 }}
            onClose={() => {}}
          />
        </EntityActionsProvider>
      ),
      { language: 'en' },
    );
    const items = [...document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')];
    const unreadBtn = items.find((el) => /mark as unread|标为未读/i.test(el.textContent ?? ''));
    expect(unreadBtn, 'expected Mark as unread menu item').toBeTruthy();
    unreadBtn?.click();
    expect(onMarkUnread).toHaveBeenCalledTimes(1);
  });

  it('CR Blocking 2: hides Mark as unread in inspector menu when waitingKeys indicates a pending decision', () => {
    view = renderWithProviders(
      () => (
        <EntityActionsProvider
          desktop={true}
          canManage={() => true}
          pinnedKeys={() => new Set()}
          waitingKeys={() => new Set(['bot:bot-waiting'])}
          botGroups={() => []}
          flowGroups={() => []}
          bots={() => [
            {
              id: 'bot-waiting',
              version: 1,
              name: 'Waiting Bot',
              title: 'Helper',
              unreadCount: 0,
              lastActivityAt: 1000,
              lastMessagePreview: 'Needs approval',
              archived: false,
            } as never,
          ]}
          flows={() => []}
          groupChats={() => []}
          onTogglePin={() => {}}
          onAssignBotGroup={() => {}}
          onAssignFlowGroup={() => {}}
          onCreateGroup={() => {}}
        >
          <EntityActionMenu
            target={{ kind: 'bot', id: 'bot-waiting', archived: false }}
            anchor={{ x: 40, y: 40 }}
            onClose={() => {}}
          />
        </EntityActionsProvider>
      ),
      { language: 'en' },
    );
    const items = [...document.body.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')];
    const unreadBtn = items.find((el) => /mark as unread|标为未读/i.test(el.textContent ?? ''));
    expect(unreadBtn, 'Mark as unread must be hidden when waitingKeys marks a pending decision').toBeUndefined();
  });
});

describe('CR Blocking 2, M4 & Minor #5: unread suppression latch, older-page reclaim guards, Mermaid cleanup/clamping, and sidebar anchor dispose', () => {
  afterEach(() => {
    resetUnreadSuppressionState();
  });

  it('suppresses auto-markRead for manually marked-unread open session until navigation or newer reply', () => {
    const unregister = registerActiveViewedSession('bot', 'b1', 's1');
    const latch = beginManualMarkUnreadSuppression('bot', 'b1', 's1');
    latch.confirm('s1', 5000);

    // Same reply timestamp remains suppressed while staying on s1
    expect(isAutoMarkReadSuppressed('bot', 'b1', 's1', 5000)).toBe(true);
    // Newer reply clears suppression immediately
    expect(isAutoMarkReadSuppressed('bot', 'b1', 's1', 6000)).toBe(false);

    // Re-suppress and navigate away -> clears latch so returning marks read
    const latch2 = beginManualMarkUnreadSuppression('bot', 'b1', 's1');
    latch2.confirm('s1', 6000);
    expect(isAutoMarkReadSuppressed('bot', 'b1', 's1', 6000)).toBe(true);
    unregister();
    expect(isAutoMarkReadSuppressed('bot', 'b1', 's1', 6000)).toBe(false);

    // Non-open session is never suppressed when marked unread from Sidebar
    const latchOther = beginManualMarkUnreadSuppression('bot', 'b2', 's9');
    latchOther.confirm('s9', 1000);
    expect(isAutoMarkReadSuppressed('bot', 'b2', 's9', 1000)).toBe(false);
  });

  it('blocks older-page reclaim during reply quote, share select, or text selection and routes scrollTop via adjustScrollTop', () => {
    const base = {
      olderCount: 20,
      totalMessageCount: 180,
      isPinnedAtBottom: true,
      hasActiveRun: false,
      loadingOlder: false,
      hasJumpOrSearchHighlight: false,
    };
    expect(canReclaimOlderPages({ ...base, hasReplyQuote: true })).toBe(false);
    expect(canReclaimOlderPages({ ...base, shareSelectMode: true })).toBe(false);
    expect(canReclaimOlderPages({ ...base, hasActiveTextSelection: true })).toBe(false);

    const fakeEl = { scrollHeight: 2000, scrollTop: 1500, clientHeight: 500 } as unknown as HTMLElement;
    let adjustedViaController = false;
    const origRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    }) as typeof requestAnimationFrame;
    try {
      reclaimOlderPagesWithoutJump(
        () => fakeEl,
        () => {
          (fakeEl as unknown as { scrollHeight: number }).scrollHeight = 1200;
        },
        (computeNextTop) => {
          adjustedViaController = true;
          fakeEl.scrollTop = computeNextTop(fakeEl);
        },
      );
      expect(adjustedViaController).toBe(true);
      expect(fakeEl.scrollTop).toBe(700);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
    }
  });

  it('cleans up Mermaid v10/v11 #d<renderId> orphan error node and clamps huge PNG export dimensions', () => {
    const orphan = document.createElement('div');
    orphan.id = 'dtidehand-mmd-42';
    document.body.appendChild(orphan);
    cleanupOrphanMermaidErrorNode('tidehand-mmd-42');
    expect(document.getElementById('dtidehand-mmd-42')).toBeNull();

    const clamped = computeClampedMermaidPngCanvas(20_000, 10_000, 24, 2);
    expect(clamped.canvasWidth).toBeLessThanOrEqual(8192);
    expect(clamped.canvasHeight).toBeLessThanOrEqual(8192);
    expect(clamped.canvasWidth * clamped.canvasHeight).toBeLessThanOrEqual(32_000_000);
  });

  it('escapes dynamic IDs in sidebar scroll anchor and cancels pending RAF on dispose()', () => {
    const cancelSpy = vi.spyOn(globalThis, 'cancelAnimationFrame');
    const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(777);
    const container = document.createElement('div');
    Object.defineProperty(container, 'scrollTop', { value: 120, writable: true });
    container.getBoundingClientRect = () => ({ top: 0, bottom: 500, height: 500 }) as DOMRect;
    const row = document.createElement('div');
    row.setAttribute('data-sidebar-row-key', 'bot:weird"id\\1');
    row.getBoundingClientRect = () => ({ top: 40, bottom: 80, height: 40 }) as DOMRect;
    container.appendChild(row);

    const anchor = createSidebarScrollAnchor();
    anchor.capture(container, { dragging: false, searching: false });
    anchor.restore(container);
    anchor.dispose();
    expect(cancelSpy).toHaveBeenCalledWith(777);
    rafSpy.mockRestore();
    cancelSpy.mockRestore();
  });

  it('auto-marks viewed error sessions read even when hasUnreadMessage is false and tracks lastErrorAt', () => {
    const errorOnlySession = {
      lastReadAt: 5_000,
      runtimeSummary: {
        state: 'error',
        unreadDone: false,
        hasUnreadMessage: false,
        lastErrorAt: 9_000,
      },
    };
    expect(resolveSessionUnreadFlag(errorOnlySession, 4_000)).toBe(true);
    expect(resolveSessionLatestReadActivityAt(errorOnlySession, 4_000)).toBe(9_000);
    expect(
      resolveSessionUnreadFlag(
        { lastReadAt: 5_000, runtimeSummary: { state: 'idle', unreadDone: false, hasUnreadMessage: false } },
        4_000,
      ),
    ).toBe(false);

    // Manual "Mark as unread" suppression must hold when lastErrorAt > lastAssistantMessageAt
    // once confirmed with the host's latestActivityAt, and release only on strictly newer activity.
    resetUnreadSuppressionState();
    const unregister = registerActiveViewedSession('bot', 'bot-err', 'sess-err');
    try {
      const latch = beginManualMarkUnreadSuppression('bot', 'bot-err', 'sess-err');
      latch.confirm('sess-err', Math.max(10_000, 20_000));
      const latestActivity = resolveSessionLatestReadActivityAt({ runtimeSummary: { lastErrorAt: 20_000 } }, 10_000);
      expect(latestActivity).toBe(20_000);
      expect(isAutoMarkReadSuppressed('bot', 'bot-err', 'sess-err', latestActivity)).toBe(true);
      expect(isAutoMarkReadSuppressed('bot', 'bot-err', 'sess-err', 20_001)).toBe(false);
    } finally {
      unregister();
      resetUnreadSuppressionState();
    }
  });
});
