import assert from 'node:assert/strict';
import test from 'node:test';
import { computeAnchoredMenuPosition } from '../src/renderer/ui/anchored-menu-position';

test('computeAnchoredMenuPosition opens downward and right-aligned when space allows', () => {
  const pos = computeAnchoredMenuPosition({
    anchorRect: { top: 180, bottom: 208, left: 600, right: 628 },
    menuWidth: 200,
    menuHeight: 280,
    viewportWidth: 1280,
    viewportHeight: 800,
    align: 'end',
  });
  assert.equal(pos.openUpward, false);
  assert.equal(pos.top, 212);
  assert.equal(pos.left, 428);
  assert.equal(pos.maxHeight, 360);
});

test('computeAnchoredMenuPosition flips upward near viewport bottom and stays inside top margin', () => {
  const pos = computeAnchoredMenuPosition({
    anchorRect: { top: 680, bottom: 708, left: 500, right: 528 },
    menuWidth: 200,
    menuHeight: 280,
    viewportWidth: 1280,
    viewportHeight: 760,
    align: 'end',
  });
  assert.equal(pos.openUpward, true);
  assert.equal(pos.top, 680 - 4 - 280);
  assert.ok(pos.top >= 8);
  assert.ok(pos.top + pos.maxHeight <= 760);
});

test('computeAnchoredMenuPosition clamps horizontally and caps maxHeight on short viewports', () => {
  const pos = computeAnchoredMenuPosition({
    anchorRect: { top: 210, bottom: 238, left: 10, right: 38 },
    menuWidth: 220,
    menuHeight: 320,
    viewportWidth: 400,
    viewportHeight: 420,
    align: 'end',
  });
  // Left edge clamped to viewport margin (8px).
  assert.equal(pos.left, 8);
  // Bounded maxHeight enables internal scroll without clipping off-screen.
  assert.ok(pos.maxHeight >= 120 && pos.maxHeight < 320);
  assert.ok(pos.top >= 8);
  assert.ok(pos.top + Math.min(320, pos.maxHeight) <= 420 - 8);
});
