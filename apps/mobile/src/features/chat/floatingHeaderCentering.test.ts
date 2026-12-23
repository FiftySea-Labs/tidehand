import assert from 'node:assert/strict';
import test from 'node:test';
import { computeFloatingHeaderCenterShift, hasMeaningfulHeaderMetricDelta } from './floatingHeaderCentering';

/** Helper that builds realistic header metrics for a given viewport, edge control widths, and pill width. */
function buildHeaderScenario(params: {
  viewportWidth: number;
  pillWidth: number;
  leadingWidth?: number;
  trailingWidth?: number;
  horizontalInset?: number;
  gap?: number;
  rtl?: boolean;
}) {
  const {
    viewportWidth,
    pillWidth,
    leadingWidth = 40,
    trailingWidth = 76.5,
    horizontalInset = 16,
    gap = 8,
    rtl = false,
  } = params;
  const headerWidth = viewportWidth - horizontalInset * 2;
  const leftWidth = rtl ? trailingWidth : leadingWidth;
  const rightWidth = rtl ? leadingWidth : trailingWidth;
  const slotX = leftWidth + gap;
  const slotWidth = headerWidth - leftWidth - rightWidth - gap * 2;
  const clampedPillWidth = Math.min(pillWidth, slotWidth);
  const shiftX = computeFloatingHeaderCenterShift({
    headerWidth,
    slotX,
    slotWidth,
    pillWidth: clampedPillWidth,
  });
  const visualCenterInScreen = horizontalInset + slotX + slotWidth / 2 + shiftX;
  const visualLeftInScreen = visualCenterInScreen - clampedPillWidth / 2;
  const visualRightInScreen = visualCenterInScreen + clampedPillWidth / 2;
  return {
    headerWidth,
    slotX,
    slotWidth,
    clampedPillWidth,
    shiftX,
    visualCenterInScreen,
    visualLeftInScreen,
    visualRightInScreen,
    minSafeLeftInScreen: horizontalInset + slotX,
    maxSafeRightInScreen: horizontalInset + slotX + slotWidth,
  };
}

test('centers short and medium titles at exact screen center on iPhone 16 Pro Max (440pt)', () => {
  const result = buildHeaderScenario({ viewportWidth: 440, pillWidth: 106, trailingWidth: 76.33 });
  assert.ok(Math.abs(result.visualCenterInScreen - 220) < 0.01);
  assert.ok(result.shiftX > 18 && result.shiftX < 18.5);
  assert.ok(result.visualLeftInScreen >= result.minSafeLeftInScreen);
  assert.ok(result.visualRightInScreen <= result.maxSafeRightInScreen);
});

test('centers short and medium titles on narrow iPhone SE/mini (375pt) without overlap', () => {
  const shortTitle = buildHeaderScenario({ viewportWidth: 375, pillWidth: 110 });
  assert.ok(Math.abs(shortTitle.visualCenterInScreen - 187.5) < 0.01);

  const exactSymmetricLimit = buildHeaderScenario({ viewportWidth: 375, pillWidth: 174 });
  assert.ok(Math.abs(exactSymmetricLimit.visualCenterInScreen - 187.5) < 0.01);
  assert.ok(Math.abs(exactSymmetricLimit.visualRightInScreen - exactSymmetricLimit.maxSafeRightInScreen) < 0.01);
});

test('smoothly slides long titles into leading margin before truncating on 375pt viewport', () => {
  // 196pt exceeds symmetric 174pt budget but still fits within the 210.5pt flex slot.
  const sliding = buildHeaderScenario({ viewportWidth: 375, pillWidth: 196 });
  assert.equal(sliding.clampedPillWidth, 196);
  assert.ok(Math.abs(sliding.visualRightInScreen - sliding.maxSafeRightInScreen) < 0.01);
  assert.ok(sliding.visualLeftInScreen > sliding.minSafeLeftInScreen);
  assert.ok(sliding.shiftX > 0 && sliding.shiftX < 18.25);
});

test('clamps overflow titles to the full safe slot (~211pt on 375pt) with zero shift and zero overlap', () => {
  const overflow = buildHeaderScenario({ viewportWidth: 375, pillWidth: 320 });
  assert.equal(overflow.shiftX, 0);
  assert.ok(overflow.slotWidth >= 210);
  assert.ok(Math.abs(overflow.visualLeftInScreen - overflow.minSafeLeftInScreen) < 0.01);
  assert.ok(Math.abs(overflow.visualRightInScreen - overflow.maxSafeRightInScreen) < 0.01);
});

test('centers cleanly across iPad Split View narrow (420pt) and wide detail panes (820pt)', () => {
  for (const paneWidth of [420, 680, 820, 1024]) {
    const result = buildHeaderScenario({ viewportWidth: paneWidth, pillWidth: 148 });
    assert.ok(Math.abs(result.visualCenterInScreen - paneWidth / 2) < 0.01);
  }
});

test('produces zero shift when trailing control collapses to symmetric 40pt circle (showQuickNew=false)', () => {
  const symmetric = buildHeaderScenario({ viewportWidth: 393, pillWidth: 120, trailingWidth: 40 });
  assert.equal(symmetric.shiftX, 0);
  assert.ok(Math.abs(symmetric.visualCenterInScreen - 393 / 2) < 0.01);
});

test('automatically mirrors shift direction for RTL layouts', () => {
  const rtlShort = buildHeaderScenario({ viewportWidth: 393, pillWidth: 112, rtl: true });
  assert.ok(rtlShort.shiftX < -18);
  assert.ok(Math.abs(rtlShort.visualCenterInScreen - 393 / 2) < 0.01);
  assert.ok(rtlShort.visualLeftInScreen >= rtlShort.minSafeLeftInScreen);
  assert.ok(rtlShort.visualRightInScreen <= rtlShort.maxSafeRightInScreen);
});

test('guards against invalid, unmeasured, and stale transient rotation metrics', () => {
  assert.equal(computeFloatingHeaderCenterShift({ headerWidth: 0, slotX: 48, slotWidth: 210, pillWidth: 100 }), 0);
  assert.equal(computeFloatingHeaderCenterShift({ headerWidth: 343, slotX: 48, slotWidth: 0, pillWidth: 100 }), 0);
  assert.equal(computeFloatingHeaderCenterShift({ headerWidth: 343, slotX: 48, slotWidth: 210, pillWidth: 0 }), 0);
  assert.equal(
    computeFloatingHeaderCenterShift({ headerWidth: Number.NaN, slotX: 48, slotWidth: 210, pillWidth: 100 }),
    0,
  );
  // Stale landscape slotWidth paired with already-shrunk portrait headerWidth
  assert.equal(computeFloatingHeaderCenterShift({ headerWidth: 343, slotX: 48, slotWidth: 680, pillWidth: 120 }), 0);
});

test('hasMeaningfulHeaderMetricDelta suppresses sub-0.5pt jitter and allows meaningful updates', () => {
  assert.equal(hasMeaningfulHeaderMetricDelta(100, 100.3), false);
  assert.equal(hasMeaningfulHeaderMetricDelta(100, 100.5), true);
  assert.equal(hasMeaningfulHeaderMetricDelta(0, 48), true);
  assert.equal(hasMeaningfulHeaderMetricDelta(100, Number.NaN), false);
});
