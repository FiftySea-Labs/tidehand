import { afterEach, describe, expect, it, vi } from 'vitest';
import { EntityActionMenu } from '../../src/renderer/app/EntityActionMenu';
import { EntityActionsProvider } from '../../src/renderer/app/EntityActionsContext';
import type { Bot } from '../../src/renderer/features/bots/live-types';
import type { BotGroup } from '../../src/renderer/features/groups/live-types';
import { renderWithProviders, type RenderedView } from './render-helper';

function makePointerEvent(type: string, clientX: number, clientY: number): MouseEvent {
  // jsdom does not provide PointerEvent consistently; MouseEvent with pointer event names
  // dispatches SolidJS `onPointer*` handlers with `clientX`/`clientY`.
  const bubbles = type === 'pointermove';
  return new MouseEvent(type, {
    bubbles,
    cancelable: true,
    clientX,
    clientY,
  });
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('EntityActionMenu submenu safety triangle integration', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    vi.useRealTimers();
    view?.unmount();
    view = undefined;
  });

  it('keeps the Move-to-group submenu open during diagonal pointer travel across siblings and closes outside the triangle', async () => {
    vi.useFakeTimers();

    const bots: Bot[] = [
      {
        id: 'bot-1',
        name: 'Research Bot',
        role: 'Research',
        summary: 'Research assistant',
        version: 1,
        archived: false,
        permissionPolicy: 'ask',
        allowWebSearch: true,
        allowShell: false,
      } as Bot,
    ];
    const botGroups: BotGroup[] = [
      { id: 'grp-1', version: 1, name: 'Engineering', order: 0, createdAt: 1000, updatedAt: 1000 },
      { id: 'grp-2', version: 1, name: 'Product', order: 1, createdAt: 1000, updatedAt: 1000 },
    ];

    const onClose = vi.fn();
    const onAssignBotGroup = vi.fn();

    view = renderWithProviders(() => (
      <EntityActionsProvider
        desktop
        canManage={() => true}
        pinnedKeys={() => new Set<string>()}
        botGroups={() => botGroups}
        flowGroups={() => []}
        bots={() => bots}
        flows={() => []}
        groupChats={() => []}
        onTogglePin={() => {}}
        onAssignBotGroup={onAssignBotGroup}
        onAssignFlowGroup={() => {}}
        onCreateGroup={() => {}}
      >
        <EntityActionMenu target={{ kind: 'bot', id: 'bot-1' }} anchor={{ x: 40, y: 40 }} onClose={onClose} />
      </EntityActionsProvider>
    ));
    await flushMicrotasks();

    const parentMenu = document.body.querySelector<HTMLDivElement>('.entity-action-menu');
    expect(parentMenu).not.toBeNull();
    vi.spyOn(parentMenu!, 'getBoundingClientRect').mockReturnValue({
      left: 40,
      top: 40,
      right: 268,
      bottom: 320,
      width: 228,
      height: 280,
      x: 40,
      y: 40,
      toJSON: () => ({}),
    });

    const trigger = parentMenu!.querySelector<HTMLButtonElement>('.entity-submenu-trigger');
    expect(trigger).not.toBeNull();
    vi.spyOn(trigger!, 'getBoundingClientRect').mockReturnValue({
      left: 40,
      top: 100,
      right: 268,
      bottom: 136,
      width: 228,
      height: 36,
      x: 40,
      y: 100,
      toJSON: () => ({}),
    });

    // 1. Fleeting hover shorter than openDelayMs (120ms) does not pop open the submenu.
    trigger!.dispatchEvent(makePointerEvent('pointerenter', 180, 118));
    vi.advanceTimersByTime(60);
    await flushMicrotasks();
    trigger!.dispatchEvent(makePointerEvent('pointerleave', 180, 140));
    vi.advanceTimersByTime(200);
    await flushMicrotasks();
    expect(document.body.querySelector('.entity-action-submenu')).toBeNull();

    // 2. Sustained hover over Move-to-group opens the submenu after openDelayMs (120ms).
    trigger!.dispatchEvent(makePointerEvent('pointerenter', 180, 118));
    vi.advanceTimersByTime(125);
    await flushMicrotasks();

    const submenu = document.body.querySelector<HTMLDivElement>('.entity-action-submenu');
    expect(submenu).not.toBeNull();
    expect(trigger!.getAttribute('aria-expanded')).toBe('true');

    // Mock right-opening submenu bounds facing parent menu edge at x = 272.
    vi.spyOn(submenu!, 'getBoundingClientRect').mockReturnValue({
      left: 272,
      top: 94,
      right: 488,
      bottom: 260,
      width: 216,
      height: 166,
      x: 272,
      y: 94,
      toJSON: () => ({}),
    });

    // Find a sibling menu item below the submenu trigger (e.g. Edit).
    const siblings = Array.from(parentMenu!.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')).filter(
      (btn) => btn !== trigger,
    );
    const editSibling = siblings.find((btn) => btn.textContent?.toLowerCase().includes('edit')) ?? siblings.at(-1)!;
    expect(editSibling).toBeDefined();

    // 3. Leave trigger at (180, 118) and pass diagonally over sibling inside the safety triangle:
    //    Triangle vertices: departure (180, 118), edgeTop (272, 94), edgeBottom (272, 260).
    //    Point (230, 155) lies strictly inside the triangle.
    trigger!.dispatchEvent(makePointerEvent('pointerleave', 180, 118));
    editSibling.dispatchEvent(makePointerEvent('pointerenter', 230, 155));
    parentMenu!.dispatchEvent(makePointerEvent('pointermove', 245, 165));

    // Advance past openDelayMs (120ms), still within closeDelayMs (260ms): submenu must stay open.
    vi.advanceTimersByTime(180);
    await flushMicrotasks();
    expect(document.body.querySelector('.entity-action-submenu')).not.toBeNull();

    // 4. Reaching the submenu cancels deferred sibling switching and preserves it open.
    submenu!.dispatchEvent(makePointerEvent('pointerenter', 280, 170));
    vi.advanceTimersByTime(500);
    await flushMicrotasks();
    expect(document.body.querySelector('.entity-action-submenu')).not.toBeNull();

    // 5. Moving directly outside the safety triangle onto a sibling closes the submenu after openDelayMs.
    //    Point (120, 220) is well outside the triangle toward the left/bottom.
    editSibling.dispatchEvent(makePointerEvent('pointerenter', 120, 220));
    vi.advanceTimersByTime(130);
    await flushMicrotasks();
    expect(document.body.querySelector('.entity-action-submenu')).toBeNull();
  });

  it('PoC 1A/1B/1C: handles 60Hz outside pointermove, fleeting re-hover after sibling close, and submenu-to-sibling return', async () => {
    vi.useFakeTimers();

    const bots: Bot[] = [{ id: 'bot-1', name: 'Bot', version: 1, archived: false } as Bot];
    const botGroups: BotGroup[] = [
      { id: 'grp-1', version: 1, name: 'Engineering', order: 0, createdAt: 1000, updatedAt: 1000 },
    ];

    view = renderWithProviders(() => (
      <EntityActionsProvider
        desktop
        canManage={() => true}
        pinnedKeys={() => new Set<string>()}
        botGroups={() => botGroups}
        flowGroups={() => []}
        bots={() => bots}
        flows={() => []}
        groupChats={() => []}
        onTogglePin={() => {}}
        onAssignBotGroup={() => {}}
        onAssignFlowGroup={() => {}}
        onCreateGroup={() => {}}
      >
        <EntityActionMenu target={{ kind: 'bot', id: 'bot-1' }} anchor={{ x: 40, y: 40 }} onClose={() => {}} />
      </EntityActionsProvider>
    ));
    await flushMicrotasks();

    const parentMenu = document.body.querySelector<HTMLDivElement>('.entity-action-menu')!;
    vi.spyOn(parentMenu, 'getBoundingClientRect').mockReturnValue({
      left: 40,
      top: 40,
      right: 268,
      bottom: 320,
      width: 228,
      height: 280,
      x: 40,
      y: 40,
      toJSON: () => ({}),
    });

    const trigger = parentMenu.querySelector<HTMLButtonElement>('.entity-submenu-trigger')!;
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      left: 40,
      top: 100,
      right: 268,
      bottom: 136,
      width: 228,
      height: 36,
      x: 40,
      y: 100,
      toJSON: () => ({}),
    });

    const siblings = Array.from(parentMenu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')).filter(
      (btn) => btn !== trigger,
    );
    const editSibling = siblings.find((btn) => btn.textContent?.toLowerCase().includes('edit')) ?? siblings.at(-1)!;

    const mockRightSubmenuRect = () => {
      const submenu = document.body.querySelector<HTMLDivElement>('.entity-action-submenu')!;
      vi.spyOn(submenu, 'getBoundingClientRect').mockReturnValue({
        left: 272,
        top: 94,
        right: 488,
        bottom: 260,
        width: 216,
        height: 166,
        x: 272,
        y: 94,
        toJSON: () => ({}),
      });
      return submenu;
    };

    // --- PoC 1A: Continuous 60Hz pointermove outside the triangle must close within 120ms ---
    trigger.dispatchEvent(makePointerEvent('pointerenter', 180, 118));
    vi.advanceTimersByTime(125);
    await flushMicrotasks();
    mockRightSubmenuRect();

    trigger.dispatchEvent(makePointerEvent('pointerleave', 180, 118));
    editSibling.dispatchEvent(makePointerEvent('pointerenter', 120, 220));
    for (let i = 0; i < 8; i++) {
      vi.advanceTimersByTime(16);
      parentMenu.dispatchEvent(makePointerEvent('pointermove', 122 + i, 222 + i));
    }
    await flushMicrotasks();
    expect(document.body.querySelector('.entity-action-submenu')).toBeNull();

    // --- PoC 1B: Fleeting <120ms hover over trigger after sibling close must NOT pop open ---
    trigger.dispatchEvent(makePointerEvent('pointerenter', 180, 118));
    vi.advanceTimersByTime(50);
    await flushMicrotasks();
    trigger.dispatchEvent(makePointerEvent('pointerleave', 180, 145));
    vi.advanceTimersByTime(250);
    await flushMicrotasks();
    expect(document.body.querySelector('.entity-action-submenu')).toBeNull();

    // --- PoC 1C: Submenu -> back to parent sibling inside old triangle closes cleanly within 120ms ---
    trigger.dispatchEvent(makePointerEvent('pointerenter', 180, 118));
    vi.advanceTimersByTime(125);
    await flushMicrotasks();
    const submenu = mockRightSubmenuRect();

    trigger.dispatchEvent(makePointerEvent('pointerleave', 180, 118));
    submenu.dispatchEvent(makePointerEvent('pointerenter', 280, 170));
    submenu.dispatchEvent(makePointerEvent('pointerleave', 260, 155));
    // Point (230, 155) lies inside the old departure triangle (180,118)-(272,94)-(272,260).
    editSibling.dispatchEvent(makePointerEvent('pointerenter', 230, 155));
    for (let i = 0; i < 8; i++) {
      vi.advanceTimersByTime(16);
      parentMenu.dispatchEvent(makePointerEvent('pointermove', 231 + i, 156));
    }
    await flushMicrotasks();
    expect(document.body.querySelector('.entity-action-submenu')).toBeNull();
  });

  it('supports left-opening submenu geometry when parent menu sits near the right viewport edge', async () => {
    vi.useFakeTimers();

    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { value: 1140, configurable: true });
    try {
      view = renderWithProviders(() => (
        <EntityActionsProvider
          desktop
          canManage={() => true}
          pinnedKeys={() => new Set<string>()}
          botGroups={() => [{ id: 'grp-1', version: 1, name: 'Work', order: 0, createdAt: 1000, updatedAt: 1000 }]}
          flowGroups={() => []}
          bots={() => [{ id: 'bot-1', name: 'Bot', version: 1, archived: false } as Bot]}
          flows={() => []}
          groupChats={() => []}
          onTogglePin={() => {}}
          onAssignBotGroup={() => {}}
          onAssignFlowGroup={() => {}}
          onCreateGroup={() => {}}
        >
          <EntityActionMenu target={{ kind: 'bot', id: 'bot-1' }} anchor={{ x: 900, y: 40 }} onClose={() => {}} />
        </EntityActionsProvider>
      ));
      await flushMicrotasks();

      const parentMenu = document.body.querySelector<HTMLDivElement>('.entity-action-menu')!;
      vi.spyOn(parentMenu, 'getBoundingClientRect').mockReturnValue({
        left: 900,
        top: 40,
        right: 1128,
        bottom: 320,
        width: 228,
        height: 280,
        x: 900,
        y: 40,
        toJSON: () => ({}),
      });

      const trigger = parentMenu.querySelector<HTMLButtonElement>('.entity-submenu-trigger')!;
      vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
        left: 900,
        top: 100,
        right: 1128,
        bottom: 136,
        width: 228,
        height: 36,
        x: 900,
        y: 100,
        toJSON: () => ({}),
      });

      trigger.dispatchEvent(makePointerEvent('pointerenter', 960, 118));
      vi.advanceTimersByTime(125);
      await flushMicrotasks();

      const submenu = document.body.querySelector<HTMLDivElement>('.entity-action-submenu')!;
      expect(submenu).not.toBeNull();
      // Submenu flipped to the left of parentMenu (left < 900).
      expect(parseFloat(submenu.style.left)).toBeLessThan(900);

      vi.spyOn(submenu, 'getBoundingClientRect').mockReturnValue({
        left: 680,
        top: 94,
        right: 896,
        bottom: 260,
        width: 216,
        height: 166,
        x: 680,
        y: 94,
        toJSON: () => ({}),
      });

      const siblings = Array.from(parentMenu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')).filter(
        (btn) => btn !== trigger,
      );
      const editSibling = siblings.find((btn) => btn.textContent?.toLowerCase().includes('edit')) ?? siblings.at(-1)!;

      // Diagonal leftward move inside triangle (960,118)-(896,94)-(896,260) stays open past 120ms.
      trigger.dispatchEvent(makePointerEvent('pointerleave', 960, 118));
      editSibling.dispatchEvent(makePointerEvent('pointerenter', 920, 155));
      parentMenu.dispatchEvent(makePointerEvent('pointermove', 910, 165));
      vi.advanceTimersByTime(180);
      await flushMicrotasks();
      expect(document.body.querySelector('.entity-action-submenu')).not.toBeNull();

      // Moving outside the triangle toward the right/bottom closes cleanly within 120ms.
      editSibling.dispatchEvent(makePointerEvent('pointerenter', 1050, 220));
      vi.advanceTimersByTime(125);
      await flushMicrotasks();
      expect(document.body.querySelector('.entity-action-submenu')).toBeNull();
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: originalInnerWidth, configurable: true });
    }
  });

  it('disposes submenu timers cleanly on unmount without throwing or leaking', () => {
    vi.useFakeTimers();

    view = renderWithProviders(() => (
      <EntityActionsProvider
        desktop
        canManage={() => true}
        pinnedKeys={() => new Set<string>()}
        botGroups={() => [{ id: 'grp-1', version: 1, name: 'Work', order: 0, createdAt: 1000, updatedAt: 1000 }]}
        flowGroups={() => []}
        bots={() => [{ id: 'bot-1', name: 'Bot', version: 1, archived: false } as Bot]}
        flows={() => []}
        groupChats={() => []}
        onTogglePin={() => {}}
        onAssignBotGroup={() => {}}
        onAssignFlowGroup={() => {}}
        onCreateGroup={() => {}}
      >
        <EntityActionMenu target={{ kind: 'bot', id: 'bot-1' }} anchor={{ x: 40, y: 40 }} onClose={() => {}} />
      </EntityActionsProvider>
    ));

    const trigger = document.body.querySelector<HTMLButtonElement>('.entity-submenu-trigger');
    expect(trigger).not.toBeNull();
    trigger!.dispatchEvent(makePointerEvent('pointerenter', 180, 118));

    view.unmount();
    view = undefined;

    expect(() => vi.advanceTimersByTime(500)).not.toThrow();
    expect(document.body.querySelector('.entity-action-submenu')).toBeNull();
  });
});
