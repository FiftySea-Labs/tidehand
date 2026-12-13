import { afterEach, describe, expect, it, vi } from 'vitest';
import { Sidebar } from '../../src/renderer/app/Sidebar';
import { resolveTileDropPlacement } from '../../src/renderer/app/sidebar-reorder';
import type { SidebarItemRef } from '../../src/renderer/features/groups/live-types';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function mockTileRect(el: Element, left: number, width = 80, top = 100, height = 84) {
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      top,
      bottom: top + height,
      left,
      right: left + width,
      width,
      height,
      x: left,
      y: top,
      toJSON: () => ({}),
    }),
  });
}

function dispatchDrag(
  el: Element,
  type: 'dragstart' | 'dragover' | 'drop' | 'dragend',
  coords: { clientX?: number; clientY?: number } = {},
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: coords.clientX ?? 0,
    clientY: coords.clientY ?? 0,
  });
  Object.defineProperty(event, 'dataTransfer', {
    value: {
      setData: vi.fn(),
      getData: vi.fn(() => ''),
    },
  });
  el.dispatchEvent(event);
  return event;
}

describe('Sidebar pinned companion dock, group filter pills, unread badges, and collapsed indicators', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    localStorage.clear();
  });

  it('resolves horizontal drop placement for dock tiles and falls back to vertical when clientX is outside', () => {
    const tileRect = { left: 100, width: 80, top: 80, height: 84 };
    expect(resolveTileDropPlacement({ clientX: 115, clientY: 150 }, tileRect)).toBe('before');
    expect(resolveTileDropPlacement({ clientX: 165, clientY: 90 }, tileRect)).toBe('after');
    // Synthetic vertical-only event (clientX=0 outside tileRect) falls back to clientY.
    expect(resolveTileDropPlacement({ clientX: 0, clientY: 150 }, tileRect)).toBe('after');
    expect(resolveTileDropPlacement({ clientX: 0, clientY: 90 }, tileRect)).toBe('before');
  });

  it('renders pinned BOTs in the 48px companion dock with unread badges, hover preview, and horizontal drag reorder', async () => {
    const onReorderPins = vi.fn();
    const pinOrder: SidebarItemRef[] = [
      { kind: 'bot', id: 'adou' },
      { kind: 'bot', id: 'chief' },
    ];

    view = renderWithProviders(() => (
      <Sidebar
        page="bots"
        kind="bots"
        desktop={true}
        examples={false}
        attentionCount={0}
        selectedBot="analyst"
        pinnedKeys={new Set(['bot:adou', 'bot:chief'])}
        pinOrder={pinOrder}
        bots={[
          {
            id: 'adou',
            name: 'Adou',
            title: 'Adou',
            lastMessagePreview: 'Morning health check alert sent',
            lastActivityAt: Date.now(),
            unreadCount: 3,
            updatedAt: 500,
          },
          {
            id: 'chief',
            name: 'Chief',
            title: 'Chief',
            lastActivityAt: Date.now(),
            unreadCount: 0,
            updatedAt: 400,
          },
          {
            id: 'analyst',
            name: 'Analyst',
            title: 'Analyst',
            groupId: 'invest',
            lastMessagePreview: 'Close price summary',
            lastActivityAt: Date.now(),
            unreadCount: 5,
            updatedAt: 300,
          },
          {
            id: 'news',
            name: 'News',
            title: 'News',
            groupId: 'invest',
            lastMessagePreview: 'Daily market digest',
            lastActivityAt: Date.now(),
            unreadCount: 2,
            updatedAt: 200,
          },
        ]}
        flows={[]}
        botGroups={[{ id: 'invest', version: 1, name: 'Investing', order: 0, createdAt: 1, updatedAt: 1 }]}
        onReorderPins={onReorderPins}
        onSetSortMode={() => {}}
        onKindChange={() => {}}
        onSearch={() => {}}
        onNew={() => {}}
        onToggleExamples={() => {}}
        onNavigate={() => {}}
      />
    ));
    await flushUi();

    // Pinned dock renders 2 large avatar tiles.
    const tiles = Array.from(view.container.querySelectorAll('.sidebar-pinned-tile'));
    expect(tiles.length).toBe(2);
    expect(tiles[0]?.querySelector('.sidebar-pinned-unread')?.textContent).toBe('3');
    expect(tiles[1]?.querySelector('.sidebar-pinned-unread')).toBeNull();

    // Hovering first tile reveals non-shifting floating preview with message snippet.
    tiles[0]!.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }));
    await flushUi();
    const preview = view.container.querySelector('.sidebar-pinned-preview');
    expect(preview?.textContent).toContain('Adou');
    expect(preview?.textContent).toContain('Morning health check alert sent');

    // Horizontal drag of first tile onto right half of second tile reorders pins.
    mockTileRect(tiles[0]!, 10, 80);
    mockTileRect(tiles[1]!, 96, 80);
    dispatchDrag(tiles[0]!, 'dragstart', { clientX: 50, clientY: 120 });
    await flushUi();
    dispatchDrag(tiles[1]!, 'dragover', { clientX: 160, clientY: 120 });
    await flushUi();
    expect(tiles[1]!.classList.contains('is-drop-after')).toBe(true);
    dispatchDrag(tiles[1]!, 'drop', { clientX: 160, clientY: 120 });
    await flushUi();
    expect(onReorderPins).toHaveBeenCalledWith([
      { kind: 'bot', id: 'chief' },
      { kind: 'bot', id: 'adou' },
    ]);

    // Selected row suppresses its own unread badge while unselected unread row renders its count.
    const listRows = Array.from(view.container.querySelectorAll('.sidebar-row'));
    expect(listRows.length).toBe(2);
    expect(listRows[0]?.getAttribute('aria-current')).toBe('page');
    expect(listRows[0]?.querySelector('.sidebar-row-unread')).toBeNull();
    expect(listRows[1]?.querySelector('.sidebar-row-unread-num')?.textContent).toBe('2');
  });

  it('filters by group pill (including pinned members of that group) and surfaces unread counts on collapsed folder headers', async () => {
    view = renderWithProviders(() => (
      <Sidebar
        page="bots"
        kind="bots"
        desktop={true}
        examples={false}
        attentionCount={0}
        pinnedKeys={new Set(['bot:adou'])}
        pinOrder={[{ kind: 'bot', id: 'adou' }]}
        bots={[
          { id: 'adou', name: 'Adou', title: 'Adou', groupId: 'invest', updatedAt: 500, unreadCount: 0 },
          { id: 'trader', name: 'Trader', title: 'Trader', groupId: 'invest', updatedAt: 400, unreadCount: 1 },
          { id: 'coach', name: 'Coach', title: 'Coach', groupId: 'health', updatedAt: 300, unreadCount: 2 },
        ]}
        flows={[]}
        botGroups={[
          { id: 'invest', version: 1, name: 'Investing', order: 0, createdAt: 1, updatedAt: 1 },
          { id: 'health', version: 1, name: 'Health', order: 1, createdAt: 1, updatedAt: 1 },
        ]}
        onSetSortMode={() => {}}
        onKindChange={() => {}}
        onSearch={() => {}}
        onNew={() => {}}
        onToggleExamples={() => {}}
        onNavigate={() => {}}
      />
    ));
    await flushUi();

    // Collapse Health folder and verify collapsed unread badge appears on its header.
    const folderToggles = Array.from(view.container.querySelectorAll<HTMLButtonElement>('.sidebar-folder-toggle'));
    expect(folderToggles.length).toBe(2);
    folderToggles[1]!.click();
    await flushUi();
    const healthHeader = view.container.querySelector('[data-group-id="health"] .sidebar-folder-header');
    expect(healthHeader?.classList.contains('has-collapsed-unread')).toBe(true);
    expect(healthHeader?.querySelector('.sidebar-folder-unread-meta')?.textContent).toContain('2');

    // Group filter pills show All + Investing + Health.
    const pills = Array.from(view.container.querySelectorAll<HTMLButtonElement>('.sidebar-filter-pill'));
    expect(pills.length).toBe(3);
    expect(pills[0]?.classList.contains('is-active')).toBe(true);

    // Clicking Investing focuses Investing members including pinned Adou.
    pills[1]!.click();
    await flushUi();
    expect(pills[1]?.classList.contains('is-active')).toBe(true);
    expect(view.container.querySelector('.sidebar-pinned-dock')).toBeNull();
    const focusedNames = Array.from(view.container.querySelectorAll('.sidebar-row strong')).map((el) => el.textContent);
    expect(focusedNames).toEqual(['Adou', 'Trader']);

    // Clicking Investing pill again resets to All view with pinned dock restored.
    pills[1]!.click();
    await flushUi();
    expect(pills[0]?.classList.contains('is-active')).toBe(true);
    expect(view.container.querySelector('.sidebar-pinned-dock')).not.toBeNull();
  });
});
