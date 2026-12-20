import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeTabletShellGeometry,
  resolveTabletRouteContext,
  TABLET_MASTER_DEFAULT_WIDTH,
} from '../features/navigation/tabletShell';
import { computeAdaptiveLayout } from './adaptiveLayout';
import {
  DEFAULT_FALLBACK_VIEWPORT,
  hasMeaningfulViewportDelta,
  isPositiveViewportSize,
  resolveReliableViewportSize,
} from './reliableViewport';

test('reliableViewport: shields iPad landscape layout from poisoned {0, 0} window dimensions after lock/unlock', () => {
  // 1. After root onLayout has measured the real iPad landscape bounds, a {0, 0} Dimensions event cannot downgrade it.
  const withMeasured = resolveReliableViewportSize({
    measuredRoot: { width: 1194, height: 834 },
    windowDims: { width: 0, height: 0 },
    lastValid: { width: 1194, height: 834 },
    preferMeasuredRoot: true,
  });
  assert.deepEqual(withMeasured, { width: 1194, height: 834 });

  const shell = computeTabletShellGeometry({
    windowWidth: withMeasured.width,
    leftInset: 0,
    requestedMasterWidth: TABLET_MASTER_DEFAULT_WIDTH,
    userCollapsed: false,
    autoCollapseCount: 0,
    userOverrideExpanded: false,
    routeContext: resolveTabletRouteContext('/(tabs)/projects'),
  });
  assert.equal(shell.sizeClass, 'expanded');
  assert.equal(shell.showRail, true);

  // 2. Even before the first onLayout fires, a transient {0, 0} preserves lastValid instead of collapsing to 390pt.
  const beforeLayout = resolveReliableViewportSize({
    measuredRoot: null,
    windowDims: { width: 0, height: 0 },
    lastValid: { width: 1366, height: 1024 },
    preferMeasuredRoot: true,
  });
  assert.deepEqual(beforeLayout, { width: 1366, height: 1024 });
  assert.equal(computeAdaptiveLayout(beforeLayout.width, beforeLayout.height).sizeClass, 'expanded');
});

test('reliableViewport: preserves genuine iPad Slide Over / Split View transitions and filters sub-pixel jitter', () => {
  // Entering Slide Over (320pt) updates measuredRoot and legitimately transitions to compact.
  const slideOver = resolveReliableViewportSize({
    measuredRoot: { width: 320, height: 834 },
    windowDims: { width: 1194, height: 834 },
    lastValid: { width: 1194, height: 834 },
    preferMeasuredRoot: true,
  });
  assert.deepEqual(slideOver, { width: 320, height: 834 });
  assert.equal(computeAdaptiveLayout(slideOver.width, slideOver.height).sizeClass, 'compact');

  // Expanding back to full screen updates measuredRoot immediately even if windowDims lags.
  const expanded = resolveReliableViewportSize({
    measuredRoot: { width: 1194, height: 834 },
    windowDims: { width: 320, height: 834 },
    lastValid: { width: 320, height: 834 },
    preferMeasuredRoot: true,
  });
  assert.deepEqual(expanded, { width: 1194, height: 834 });
  assert.equal(computeAdaptiveLayout(expanded.width, expanded.height).sizeClass, 'expanded');

  // Falls back cleanly to 390x844 only when no positive measurement has ever existed.
  assert.deepEqual(
    resolveReliableViewportSize({
      measuredRoot: { width: 0, height: 0 },
      windowDims: { width: Number.NaN, height: 0 },
      lastValid: null,
      preferMeasuredRoot: true,
    }),
    DEFAULT_FALLBACK_VIEWPORT,
  );

  assert.equal(isPositiveViewportSize({ width: 0, height: 834 }), false);
  assert.equal(isPositiveViewportSize({ width: 1194, height: -1 }), false);
  assert.equal(isPositiveViewportSize({ width: 1194, height: 834 }), true);

  assert.equal(hasMeaningfulViewportDelta({ width: 1194, height: 834 }, { width: 1194.2, height: 834.1 }), false);
  assert.equal(hasMeaningfulViewportDelta({ width: 1194, height: 834 }, { width: 834, height: 1194 }), true);
  assert.equal(hasMeaningfulViewportDelta(null, { width: 390, height: 844 }), true);
});

test('reliableViewport: on Android (preferMeasuredRoot=false), ignores adjustResize root height shrink while still guarding {0, 0}', () => {
  // When Android soft keyboard shrinks the Activity root view from 860dp to 480dp,
  // windowDims preserves the full window height so modal keyboard avoidance & composer caps stay accurate.
  const androidWithKeyboard = resolveReliableViewportSize({
    measuredRoot: { width: 412, height: 480 },
    windowDims: { width: 412, height: 860 },
    lastValid: { width: 412, height: 860 },
    preferMeasuredRoot: false,
  });
  assert.deepEqual(androidWithKeyboard, { width: 412, height: 860 });
  const androidMetrics = computeAdaptiveLayout(androidWithKeyboard.width, androidWithKeyboard.height);
  assert.equal(androidMetrics.isShortViewport, false);
  assert.equal(androidMetrics.isLandscape, false);

  // If Android windowDims ever momentarily drops to {0, 0}, fall back to positive measuredRoot / lastValid.
  const androidZeroGuard = resolveReliableViewportSize({
    measuredRoot: { width: 960, height: 600 },
    windowDims: { width: 0, height: 0 },
    lastValid: { width: 960, height: 600 },
    preferMeasuredRoot: false,
  });
  assert.deepEqual(androidZeroGuard, { width: 960, height: 600 });
});
