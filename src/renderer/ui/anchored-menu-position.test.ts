import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeAnchoredMenuPosition,
  isRectIntersectingBounds,
  resolveAnchoredPortalResizeAction,
  resolveAnchoredPortalScrollAction,
} from './anchored-menu-position';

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

test('resolveAnchoredPortalScrollAction ignores unrelated sibling scrolls (e.g. streaming chat transcript)', () => {
  // Dialog popover (AvatarPickerPopover) in inspector header while main chat transcript auto-scrolls -> ignore.
  assert.equal(
    resolveAnchoredPortalScrollAction({
      role: 'dialog',
      isInsideMenu: false,
      isRootScroll: false,
      hasAnchorEl: true,
      anchorInsideTarget: false,
    }),
    'ignore',
  );
  // Transient menu in sidebar while main chat transcript auto-scrolls -> ignore.
  assert.equal(
    resolveAnchoredPortalScrollAction({
      role: 'menu',
      isInsideMenu: false,
      isRootScroll: false,
      hasAnchorEl: true,
      anchorInsideTarget: false,
    }),
    'ignore',
  );
  // Scrolling inside the popover itself -> ignore.
  assert.equal(
    resolveAnchoredPortalScrollAction({
      role: 'dialog',
      isInsideMenu: true,
      isRootScroll: false,
      hasAnchorEl: true,
      anchorInsideTarget: false,
    }),
    'ignore',
  );
  // Ancestor scroll of a dialog popover -> reposition (never abruptly dismiss).
  assert.equal(
    resolveAnchoredPortalScrollAction({
      role: 'dialog',
      isInsideMenu: false,
      isRootScroll: false,
      hasAnchorEl: true,
      anchorInsideTarget: true,
    }),
    'reposition',
  );
  // Ancestor scroll of a transient dropdown menu -> close.
  assert.equal(
    resolveAnchoredPortalScrollAction({
      role: 'menu',
      isInsideMenu: false,
      isRootScroll: false,
      hasAnchorEl: true,
      anchorInsideTarget: true,
    }),
    'close',
  );
  // Point-anchored context menu ignores scrolls outside the pointer container and closes on container scroll.
  assert.equal(
    resolveAnchoredPortalScrollAction({
      role: 'menu',
      isInsideMenu: false,
      isRootScroll: false,
      hasAnchorEl: false,
      anchorInsideTarget: false,
      anchorPointInsideTarget: false,
    }),
    'ignore',
  );
  assert.equal(
    resolveAnchoredPortalScrollAction({
      role: 'menu',
      isInsideMenu: false,
      isRootScroll: false,
      hasAnchorEl: false,
      anchorInsideTarget: false,
      anchorPointInsideTarget: true,
    }),
    'close',
  );
});

test('resolveAnchoredPortalResizeAction and isRectIntersectingBounds keep dialog popovers open on resize while anchor is visible', () => {
  assert.equal(resolveAnchoredPortalResizeAction({ role: 'dialog', anchorConnected: true }), 'reposition');
  assert.equal(resolveAnchoredPortalResizeAction({ role: 'dialog', anchorConnected: false }), 'close');
  assert.equal(resolveAnchoredPortalResizeAction({ role: 'menu', anchorConnected: true }), 'close');

  const viewport = { top: 0, bottom: 800, left: 0, right: 1200 };
  assert.equal(isRectIntersectingBounds({ top: 10, bottom: 40, left: 900, right: 930 }, viewport), true);
  assert.equal(isRectIntersectingBounds({ top: -60, bottom: -10, left: 900, right: 930 }, viewport), false);
  assert.equal(isRectIntersectingBounds({ top: 820, bottom: 850, left: 900, right: 930 }, viewport), false);
  // Zero-area rects (e.g. collapsed 0px-wide inspector column) must not count as visible.
  assert.equal(isRectIntersectingBounds({ top: 10, bottom: 40, left: 900, right: 900 }, viewport), false);
  assert.equal(isRectIntersectingBounds({ top: 10, bottom: 10, left: 900, right: 930 }, viewport), false);
});
