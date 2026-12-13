import type { EntityAttentionEntry } from '@tidehand/remote-protocol';
import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Sidebar } from '../../src/renderer/app/Sidebar';
import { resolveTileDropPlacement } from '../../src/renderer/app/sidebar-reorder';
import type { SidebarEntityRow } from '../../src/renderer/app/sidebar-types';
import type { BotGroup, SidebarItemRef } from '../../src/renderer/features/groups/live-types';
import { renderWithProviders, type RenderedView } from './render-helper';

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

describe('Sidebar pinned companion dock, group filter pills, unread badges, and reactive focus mode', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    vi.useRealTimers();
    view?.unmount();
    view = undefined;
    localStorage.clear();
  });

  it('resolves horizontal drop placement by tile aspect ratio (including wide 2-col tiles) and falls back cleanly for list rows', () => {
    const standardTile = { left: 100, width: 80, top: 80, height: 84 };
    expect(resolveTileDropPlacement({ clientX: 115, clientY: 150 }, standardTile)).toBe('before');
    expect(resolveTileDropPlacement({ clientX: 165, clientY: 90 }, standardTile)).toBe('after');

    // Wide 2-column tile (>= 150px wide but still square-ish) must stay horizontal.
    const wideTile = { left: 10, width: 160, top: 80, height: 96 };
    expect(resolveTileDropPlacement({ clientX: 40, clientY: 160 }, wideTile)).toBe('before');
    expect(resolveTileDropPlacement({ clientX: 140, clientY: 90 }, wideTile)).toBe('after');

    // Synthetic vertical-only event (clientX=0 outside tileRect) falls back to clientY.
    expect(resolveTileDropPlacement({ clientX: 0, clientY: 150 }, standardTile)).toBe('after');
    expect(resolveTileDropPlacement({ clientX: 0, clientY: 90 }, standardTile)).toBe('before');

    // Wide list row (240x40 = 6:1 aspect) falls back to vertical midpoint.
    const listRow = { left: 0, width: 240, top: 100, height: 40 };
    expect(resolveTileDropPlacement({ clientX: 20, clientY: 135 }, listRow)).toBe('after');
  });

  it('renders pinned BOTs with reactive delayed tooltip preview, clears on click, preserves DOM nodes on refresh, and supports horizontal drag reorder', async () => {
    vi.useFakeTimers();
    const tick = async (ms = 0) => {
      await vi.advanceTimersByTimeAsync(ms);
    };
    const onReorderPins = vi.fn();
    const pinOrder: SidebarItemRef[] = [
      { kind: 'bot', id: 'adou' },
      { kind: 'bot', id: 'chief' },
    ];

    const [bots, setBots] = createSignal<SidebarEntityRow[]>([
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
    ]);
    const [groups, setGroups] = createSignal<BotGroup[]>([
      { id: 'invest', version: 1, name: 'Investing', order: 0, createdAt: 1, updatedAt: 1 },
    ]);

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
        bots={bots()}
        flows={[]}
        botGroups={groups()}
        onReorderPins={onReorderPins}
        onSetSortMode={() => {}}
        onKindChange={() => {}}
        onSearch={() => {}}
        onNew={() => {}}
        onToggleExamples={() => {}}
        onNavigate={() => {}}
      />
    ));
    await tick(0);

    const tiles = Array.from(view.container.querySelectorAll('.sidebar-pinned-tile'));
    expect(tiles.length).toBe(2);
    expect(tiles[0]?.querySelector('.sidebar-pinned-unread')?.textContent).toBe('3');
    expect(tiles[0]?.querySelector('a')?.hasAttribute('title')).toBe(false);
    expect(tiles[0]?.querySelector('.sr-only')?.textContent).toContain('3');
    expect(tiles[1]?.querySelector('.sidebar-pinned-unread')).toBeNull();

    // Hover preview uses short anti-flicker delay, updates reactively with fresh props, and clears on click.
    tiles[0]!.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }));
    await tick(0);
    expect(view.container.querySelector('.sidebar-pinned-preview')).toBeNull();

    await tick(280);
    const preview = view.container.querySelector('.sidebar-pinned-preview');
    expect(preview?.getAttribute('role')).toBe('tooltip');
    expect(preview?.textContent).toContain('Adou');
    expect(preview?.textContent).toContain('Morning health check alert sent');

    // Fresh object array update must reuse exact DOM tile & filter pill nodes (keyed <For>) AND update preview live.
    const firstTileBefore = view.container.querySelector('.sidebar-pinned-tile');
    const firstGroupPillBefore = view.container.querySelectorAll('.sidebar-filter-pill')[1];
    setBots(
      bots().map((b) => (b.id === 'adou' ? { ...b, lastMessagePreview: 'Updated live alert summary' } : { ...b })),
    );
    setGroups(groups().map((g) => ({ ...g })));
    await tick(0);

    expect(view.container.querySelector('.sidebar-pinned-tile')).toBe(firstTileBefore);
    expect(view.container.querySelectorAll('.sidebar-filter-pill')[1]).toBe(firstGroupPillBefore);
    expect(view.container.querySelector('.sidebar-pinned-preview')?.textContent).toContain(
      'Updated live alert summary',
    );

    // Clicking the pinned tile clears the tooltip so it never lingers.
    tiles[0]!.querySelector('a')!.click();
    await tick(0);
    expect(view.container.querySelector('.sidebar-pinned-preview')).toBeNull();

    // Horizontal drag of first tile onto right half of second tile reorders pins.
    mockTileRect(tiles[0]!, 10, 80);
    mockTileRect(tiles[1]!, 96, 80);
    dispatchDrag(tiles[0]!, 'dragstart', { clientX: 50, clientY: 120 });
    await tick(0);
    dispatchDrag(tiles[1]!, 'dragover', { clientX: 160, clientY: 120 });
    await tick(0);
    expect(tiles[1]!.classList.contains('is-drop-after')).toBe(true);
    dispatchDrag(tiles[1]!, 'drop', { clientX: 160, clientY: 120 });
    await tick(0);
    expect(onReorderPins).toHaveBeenCalledWith([
      { kind: 'bot', id: 'chief' },
      { kind: 'bot', id: 'adou' },
    ]);

    // Selected row suppresses its own unread badge while unselected unread row renders its count + sr-only label.
    const listRows = Array.from(view.container.querySelectorAll('.sidebar-row'));
    expect(listRows.length).toBe(2);
    expect(listRows[0]?.getAttribute('aria-current')).toBe('page');
    expect(listRows[0]?.querySelector('.sidebar-row-unread')).toBeNull();
    expect(listRows[1]?.querySelector('.sidebar-row-unread-num')?.textContent).toBe('2');
    expect(listRows[1]?.querySelector('.sr-only')?.textContent).toContain('2');
  });

  it('tracks attention reactively in focused group view, marks pinned rows non-draggable, uses role="group"+aria-pressed, and surfaces collapsed unread counts', async () => {
    vi.useFakeTimers();
    const tick = async (ms = 0) => {
      await vi.advanceTimersByTimeAsync(ms);
    };
    const [attentionMap, setAttentionMap] = createSignal<ReadonlyMap<string, EntityAttentionEntry>>(new Map());

    view = renderWithProviders(() => (
      <Sidebar
        page="bots"
        kind="bots"
        desktop={true}
        examples={false}
        attentionCount={attentionMap().size}
        attentionMap={attentionMap()}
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
        onReorderPins={() => {}}
        onReorderItems={() => {}}
        onSetSortMode={() => {}}
        onKindChange={() => {}}
        onSearch={() => {}}
        onNew={() => {}}
        onToggleExamples={() => {}}
        onNavigate={() => {}}
      />
    ));
    await tick(0);

    // Verify WAI-ARIA role="group" + aria-pressed semantics on filter pills.
    const pillGroup = view.container.querySelector('.sidebar-filter-pills');
    expect(pillGroup?.getAttribute('role')).toBe('group');
    const pills = Array.from(view.container.querySelectorAll<HTMLButtonElement>('.sidebar-filter-pill'));
    expect(pills.length).toBe(3);
    expect(pills[0]?.getAttribute('aria-pressed')).toBe('true');

    // Collapse Health folder and verify collapsed unread badge appears on its header.
    const folderToggles = Array.from(view.container.querySelectorAll<HTMLButtonElement>('.sidebar-folder-toggle'));
    expect(folderToggles.length).toBe(2);
    folderToggles[1]!.click();
    await tick(0);
    const healthHeader = view.container.querySelector('[data-group-id="health"] .sidebar-folder-header');
    expect(healthHeader?.classList.contains('has-collapsed-unread')).toBe(true);
    expect(healthHeader?.querySelector('.sidebar-folder-unread-text')?.textContent).toContain('2');

    // Clicking Investing focuses Investing members: pinned Adou shows pin mark & is non-draggable in focused mode.
    pills[1]!.click();
    await tick(0);
    expect(pills[1]?.getAttribute('aria-pressed')).toBe('true');
    expect(view.container.querySelector('.sidebar-pinned-dock')).toBeNull();
    const focusedWraps = Array.from(view.container.querySelectorAll('.sidebar-row-wrap'));
    expect(focusedWraps.map((w) => w.querySelector('strong')?.textContent)).toEqual(['Adou', 'Trader']);
    expect(focusedWraps[0]?.querySelector('.sidebar-pinned-mark')).not.toBeNull();
    expect(focusedWraps[0]?.getAttribute('draggable')).toBe('false');
    expect(focusedWraps[1]?.getAttribute('draggable')).toBe('true');

    // Dynamically add an attention entry for Trader while staying in focused view -> WaitChip appears and promotes Trader to top.
    setAttentionMap(
      new Map([
        [
          'bot:trader',
          {
            entityKey: 'bot:trader',
            entityKind: 'bot',
            entityId: 'trader',
            tier: 'decide',
            chipKind: 'approval',
            count: 1,
            decideCount: 1,
            fixCount: 0,
            title: 'Approve order execution',
            summary: 'Approve order execution',
            createdAt: 100,
            updatedAt: 100,
          },
        ],
      ]),
    );
    await tick(0);

    const wrapsWithAttention = Array.from(view.container.querySelectorAll('.sidebar-row-wrap'));
    expect(wrapsWithAttention.map((w) => w.querySelector('strong')?.textContent)).toEqual(['Trader', 'Adou']);
    expect(wrapsWithAttention[0]?.querySelector('.sidebar-wait-chip')).not.toBeNull();

    // Resolve attention -> transitions through 900ms settled grace then clears cleanly.
    setAttentionMap(new Map());
    await tick(0);
    expect(view.container.querySelector('.sidebar-wait-chip.is-handled')).not.toBeNull();
    await tick(950);
    expect(view.container.querySelector('.sidebar-wait-chip')).toBeNull();

    // Clicking Investing pill again resets to All view with pinned dock restored.
    pills[1]!.click();
    await tick(0);
    expect(pills[0]?.getAttribute('aria-pressed')).toBe('true');
    expect(view.container.querySelector('.sidebar-pinned-dock')).not.toBeNull();
  });
});
