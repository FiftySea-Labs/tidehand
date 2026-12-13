import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SidebarGroupFilterBar } from '../../src/renderer/app/SidebarGroupFilterBar';
import { SidebarGroupMenu } from '../../src/renderer/app/SidebarGroupMenu';
import type { SidebarSortMode } from '../../src/renderer/features/groups/live-types';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

describe('Desktop sidebar group menu and sort menu', () => {
  let view: RenderedView | undefined;
  afterEach(() => {
    view?.unmount();
    view = undefined;
  });

  it('renders SidebarGroupMenu using standard sidebar-context-popover and nav-link classes', async () => {
    const onRenameGroup = vi.fn();
    const onDeleteGroup = vi.fn();
    const onClose = vi.fn();
    const group = { id: 'grp-1', version: 1, name: '投资管理组', order: 0, createdAt: 1, updatedAt: 1 };

    view = renderWithProviders(
      () => (
        <SidebarGroupMenu
          menu={{ kind: 'bot_group', group, anchorPoint: { x: 180, y: 120 } }}
          onClose={onClose}
          onRenameGroup={onRenameGroup}
          onDeleteGroup={onDeleteGroup}
        />
      ),
      { language: 'zh-CN' },
    );
    await flushUi();

    const menuEl = document.querySelector<HTMLElement>('[data-anchored-menu-portal="true"]');
    expect(menuEl).not.toBeNull();
    expect(menuEl?.classList.contains('sidebar-context-popover')).toBe(true);
    expect(menuEl?.classList.contains('sidebar-group-menu')).toBe(true);
    expect(menuEl?.classList.contains('context-menu')).toBe(false);

    const items = Array.from(menuEl?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
    expect(items).toHaveLength(2);
    expect(items[0]?.classList.contains('nav-link')).toBe(true);
    expect(items[1]?.classList.contains('nav-link')).toBe(true);
    expect(items[1]?.classList.contains('danger-link')).toBe(true);

    items[0]?.click();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onRenameGroup).toHaveBeenCalledWith(group);
  });

  it('opens an explicit sort menu from SidebarGroupFilterBar with active checkmarks and manual indicator', async () => {
    const [sortMode, setSortMode] = createSignal<SidebarSortMode>('recent');
    const onSetSortMode = vi.fn((next: SidebarSortMode) => setSortMode(next));

    view = renderWithProviders(
      () => (
        <SidebarGroupFilterBar
          groups={[{ id: 'g1', name: '投资管理组', count: 4, unreadCount: 0, attentionTier: null }]}
          activeGroupId={null}
          onSelectGroup={() => {}}
          sortMode={sortMode()}
          showSortToggle
          onSetSortMode={onSetSortMode}
        />
      ),
      { language: 'zh-CN' },
    );
    await flushUi();

    const trigger = view.container.querySelector<HTMLButtonElement>('.sidebar-sort-icon-btn')!;
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(trigger.classList.contains('is-manual')).toBe(false);

    trigger.click();
    await flushUi();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    const menu = document.querySelector<HTMLElement>('.sidebar-sort-menu');
    expect(menu).not.toBeNull();
    const radios = Array.from(menu?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
    expect(radios).toHaveLength(2);
    expect(radios[0]?.getAttribute('aria-checked')).toBe('true');
    expect(radios[1]?.getAttribute('aria-checked')).toBe('false');

    radios[1]?.click();
    await flushUi();
    expect(onSetSortMode).toHaveBeenCalledWith('manual');
    expect(trigger.classList.contains('is-manual')).toBe(true);
    expect(trigger.querySelector('.sidebar-sort-active-dot')).not.toBeNull();
    expect(document.querySelector('.sidebar-sort-menu')).toBeNull();
  });
});
