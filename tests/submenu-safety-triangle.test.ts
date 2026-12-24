import assert from 'node:assert/strict';
import test from 'node:test';
import { isPointInSafetyTriangle } from '../src/renderer/app/submenu-safety-triangle';
import {
  createSubmenuSafetyController,
  resolveFacingSubmenuEdge,
  type RectBounds,
} from '../src/renderer/ui/menu-safety-triangle';

function createFakeScheduler() {
  let now = 0;
  let nextHandle = 1;
  const timers = new Map<number, { fireAt: number; fn: () => void }>();

  return {
    setTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
      const id = nextHandle++;
      timers.set(id, { fireAt: now + ms, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer(handle: ReturnType<typeof setTimeout>): void {
      timers.delete(handle as unknown as number);
    },
    advance(ms: number): void {
      const target = now + ms;
      while (true) {
        let earliestId: number | undefined;
        let earliestAt = Infinity;
        for (const [id, entry] of timers.entries()) {
          if (entry.fireAt <= target && entry.fireAt < earliestAt) {
            earliestAt = entry.fireAt;
            earliestId = id;
          }
        }
        if (earliestId === undefined) break;
        const entry = timers.get(earliestId)!;
        timers.delete(earliestId);
        now = entry.fireAt;
        entry.fn();
      }
      now = target;
    },
    pendingCount(): number {
      return timers.size;
    },
  };
}

test('isPointInSafetyTriangle keeps submenu open along diagonal trajectory toward submenu edge', () => {
  const departure = { x: 180, y: 100 };
  const subTop = { x: 220, y: 60 };
  const subBottom = { x: 220, y: 200 };

  // Point on direct diagonal toward lower submenu item stays inside the triangle.
  assert.equal(isPointInSafetyTriangle({ x: 200, y: 130 }, departure, subTop, subBottom), true);
  // Point on direct diagonal toward upper submenu item stays inside the triangle.
  assert.equal(isPointInSafetyTriangle({ x: 205, y: 85 }, departure, subTop, subBottom), true);
  // Point moving straight down onto a sibling item outside the triangle exits cleanly.
  assert.equal(isPointInSafetyTriangle({ x: 180, y: 145 }, departure, subTop, subBottom), false);
  // Point moving backward away from submenu exits cleanly.
  assert.equal(isPointInSafetyTriangle({ x: 150, y: 100 }, departure, subTop, subBottom), false);
});

test('isPointInSafetyTriangle works symmetrically when submenu flips to the left side', () => {
  const departure = { x: 220, y: 100 };
  const subTop = { x: 180, y: 60 };
  const subBottom = { x: 180, y: 200 };

  assert.equal(isPointInSafetyTriangle({ x: 195, y: 135 }, departure, subTop, subBottom), true);
  assert.equal(isPointInSafetyTriangle({ x: 220, y: 160 }, departure, subTop, subBottom), false);
});

test('PoC 1A: continuous 60Hz pointermove outside safety triangle closes within openDelayMs (120ms)', () => {
  const clock = createFakeScheduler();
  const activations: Array<string | null> = [];
  const controller = createSubmenuSafetyController({
    openDelayMs: 120,
    closeDelayMs: 260,
    onActivate: (id) => activations.push(id),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  const rightSubmenuRect: RectBounds = { left: 272, top: 94, right: 488, bottom: 260 };

  // Open trigger submenu and leave trigger at (180, 118).
  controller.activateNow('move-to-group');
  controller.onPointerLeaveParent({ x: 180, y: 118 }, rightSubmenuRect);

  // First enter sibling inside triangle (defers switch), then exit outside triangle and move at 60Hz.
  controller.onPointerEnterParent('sibling', { x: 230, y: 155 }, rightSubmenuRect);
  clock.advance(40);
  assert.equal(controller.getActiveId(), 'move-to-group');

  // Move outside the safety triangle and keep firing 60Hz (16ms) pointermove events for 128ms.
  for (let i = 0; i < 8; i++) {
    controller.onPointerMove({ x: 120 + i, y: 210 + i }, rightSubmenuRect);
    clock.advance(16);
  }
  assert.equal(controller.getActiveId(), 'sibling');

  // Also test entering sibling directly outside the triangle followed by continuous 60Hz pointermove.
  controller.activateNow('move-to-group');
  controller.onPointerLeaveParent({ x: 180, y: 118 }, rightSubmenuRect);
  controller.onPointerEnterParent('sibling', { x: 120, y: 210 }, rightSubmenuRect);
  for (let i = 0; i < 8; i++) {
    clock.advance(16);
    controller.onPointerMove({ x: 122 + i, y: 212 + i }, rightSubmenuRect);
  }
  assert.equal(controller.getActiveId(), 'sibling');
  assert.ok(activations.includes('sibling'));
  controller.dispose();
});

test('PoC 1B: fleeting hover over trigger after sibling close does not spuriously pop open submenu', () => {
  const clock = createFakeScheduler();
  const activations: Array<string | null> = [];
  const controller = createSubmenuSafetyController({
    openDelayMs: 120,
    closeDelayMs: 260,
    onActivate: (id) => activations.push(id),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  const rightSubmenuRect: RectBounds = { left: 272, top: 94, right: 488, bottom: 260 };

  // Open trigger, then switch to a non-submenu sibling (submenu rect is now null).
  controller.activateNow('move-to-group');
  controller.onPointerEnterParent('sibling', { x: 120, y: 220 }, rightSubmenuRect);
  clock.advance(120);
  assert.equal(controller.getActiveId(), 'sibling');

  // Fleeting 50ms hover over trigger while no submenu is open (activeSubmenuRect is null).
  controller.onPointerEnterParent('move-to-group', { x: 180, y: 118 }, null);
  clock.advance(50);
  controller.onPointerLeaveParent({ x: 180, y: 150 }, null);
  clock.advance(250);

  // Pending open timer must have been cancelled; trigger must NOT spuriously activate.
  assert.equal(controller.getActiveId(), 'sibling');
  assert.equal(clock.pendingCount(), 0);
  assert.equal(activations.filter((id) => id === 'move-to-group').length, 1);
  controller.dispose();
});

test('PoC 1C: entering submenu clears stale departure so moving back to a parent sibling closes promptly', () => {
  const clock = createFakeScheduler();
  const controller = createSubmenuSafetyController({
    openDelayMs: 120,
    closeDelayMs: 260,
    onActivate: () => {},
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  const rightSubmenuRect: RectBounds = { left: 272, top: 94, right: 488, bottom: 260 };

  // Leave trigger at (180, 118) and enter submenu.
  controller.activateNow('move-to-group');
  controller.onPointerLeaveParent({ x: 180, y: 118 }, rightSubmenuRect);
  controller.onPointerEnterSubmenu();

  // Move out of submenu back onto a parent sibling at (230, 155) — coordinates that lay inside
  // the OLD departure triangle (180,118)-(272,94)-(272,260). Must NOT defer by closeDelayMs!
  controller.onPointerLeaveMenu();
  controller.onPointerEnterParent('sibling', { x: 230, y: 155 }, rightSubmenuRect);
  for (let i = 0; i < 8; i++) {
    clock.advance(16);
    controller.onPointerMove({ x: 231 + i, y: 156 }, rightSubmenuRect);
  }
  assert.equal(controller.getActiveId(), 'sibling');
  controller.dispose();
});

test('left-opening submenu geometry protects diagonal leftward travel and closes outside triangle', () => {
  const clock = createFakeScheduler();
  const controller = createSubmenuSafetyController({
    openDelayMs: 120,
    closeDelayMs: 260,
    onActivate: () => {},
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  // Parent menu sits on the right (x: 900..1128); submenu opens to the left (x: 680..896).
  const leftSubmenuRect: RectBounds = { left: 680, top: 94, right: 896, bottom: 260 };
  const departure = { x: 960, y: 118 };

  const facing = resolveFacingSubmenuEdge(departure, leftSubmenuRect);
  assert.equal(facing.edgeTop.x, 896);
  assert.equal(facing.edgeBottom.x, 896);

  controller.activateNow('move-to-group');
  controller.onPointerLeaveParent(departure, leftSubmenuRect);

  // Diagonal leftward move inside triangle (960,118)-(896,94)-(896,260) stays protected past openDelayMs.
  controller.onPointerEnterParent('sibling', { x: 920, y: 155 }, leftSubmenuRect);
  controller.onPointerMove({ x: 910, y: 165 }, leftSubmenuRect);
  clock.advance(180);
  assert.equal(controller.getActiveId(), 'move-to-group');

  // Reaching the left-opening submenu cancels pending timers and keeps it open.
  controller.onPointerEnterSubmenu();
  clock.advance(300);
  assert.equal(controller.getActiveId(), 'move-to-group');

  // Moving rightward/downward onto a sibling outside the triangle closes cleanly within 120ms.
  controller.onPointerLeaveMenu();
  controller.onPointerEnterParent('sibling', { x: 1050, y: 220 }, leftSubmenuRect);
  clock.advance(120);
  assert.equal(controller.getActiveId(), 'sibling');
  controller.dispose();
});
