import { afterEach, describe, expect, it, vi } from 'vitest';
import { EntityActionMenu } from '../../src/renderer/app/EntityActionMenu';
import { EntityActionsProvider } from '../../src/renderer/app/EntityActionsContext';
import { UnifiedSearchModal } from '../../src/renderer/features/search/UnifiedSearchModal';
import { createChatScrollState } from '../../src/renderer/shared/execution/chat-scroll';
import { HtmlArtifactFrame } from '../../src/renderer/shared/execution/HtmlArtifactFrame';
import { DEFAULT_APPEARANCE_PREFERENCE, listAllThemeSummaries } from '../../src/shared/appearance';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

describe('P1-20a: chat-scroll turn-top-anchor mode for tall streaming replies', () => {
  it('switches to turn-top-anchor when a streaming reply exceeds viewport height and restores follow-tail at bottom', () => {
    const state = createChatScrollState(144);
    expect(state.onUpdate({ sessionKey: 'b1:s1', count: 2, tailKey: 'm2:2:0:' })).toBe('initial-settle');

    const updateWithViewport = state.onUpdate as unknown as (snap: {
      sessionKey: string;
      count: number;
      tailKey: string;
      streaming?: boolean;
      turnId?: string;
      replyExceedsViewport?: boolean;
    }) => string;

    // Streaming reply grows taller than the readable viewport -> anchor to originating prompt top
    const decision = updateWithViewport({
      sessionKey: 'b1:s1',
      count: 3,
      tailKey: 'm2:2:1200:run1',
      streaming: true,
      turnId: 'm2',
      replyExceedsViewport: true,
    });
    expect(decision).toBe('turn-top-anchor');

    // User scrolls back to bottom -> restores follow-tail
    state.onUserScrollPosition(0, 144);
    const resumed = updateWithViewport({
      sessionKey: 'b1:s1',
      count: 3,
      tailKey: 'm2:2:1600:run1',
      streaming: true,
      turnId: 'm2',
      replyExceedsViewport: true,
    });
    expect(resumed).toBe('follow-tail');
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
});
