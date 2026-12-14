import assert from 'node:assert/strict';
import test from 'node:test';
import { computeAnchoredMenuPosition } from './anchored-menu-position';

test('computeAnchoredMenuPosition preserves default downward placement when space below fits', () => {
  const pos = computeAnchoredMenuPosition({
    anchorRect: { top: 200, bottom: 228, left: 100, right: 128 },
    menuWidth: 210,
    menuHeight: 120,
    viewportWidth: 1200,
    viewportHeight: 800,
    align: 'start',
  });
  assert.equal(pos.openUpward, false);
  assert.equal(pos.top, 232);
  assert.equal(pos.left, 100);
});

test('computeAnchoredMenuPosition prefers upward placement when preferPlacement is "up"', () => {
  const pos = computeAnchoredMenuPosition({
    anchorRect: { top: 300, bottom: 328, left: 120, right: 148 },
    menuWidth: 210,
    menuHeight: 120,
    viewportWidth: 1200,
    viewportHeight: 800,
    align: 'start',
    preferPlacement: 'up',
  });
  assert.equal(pos.openUpward, true);
  assert.equal(pos.top, 300 - 4 - 120);
  assert.equal(pos.left, 120);
});

test('computeAnchoredMenuPosition flips downward from preferPlacement="up" when near top edge', () => {
  const pos = computeAnchoredMenuPosition({
    anchorRect: { top: 40, bottom: 68, left: 120, right: 148 },
    menuWidth: 210,
    menuHeight: 140,
    viewportWidth: 1200,
    viewportHeight: 800,
    align: 'end',
    preferPlacement: 'up',
  });
  assert.equal(pos.openUpward, false);
  assert.equal(pos.top, 72);
  // Clamped to VIEWPORT_MARGIN (8) since 148 - 210 < 8
  assert.equal(pos.left, 8);
});

test('computeAnchoredMenuPosition respects maxHeight cap when deciding upward placement', () => {
  const pos = computeAnchoredMenuPosition({
    anchorRect: { top: 380, bottom: 408, left: 120, right: 148 },
    menuWidth: 210,
    menuHeight: 420,
    maxHeight: 360,
    viewportWidth: 1200,
    viewportHeight: 800,
    align: 'start',
    preferPlacement: 'up',
  });
  // spaceAbove = 368 >= desiredHeight (min(420, 360) = 360), so it opens upward cleanly.
  assert.equal(pos.openUpward, true);
  assert.equal(pos.maxHeight, 360);
  assert.equal(pos.top, 380 - 4 - 360);
});
