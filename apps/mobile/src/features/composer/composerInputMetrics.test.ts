import assert from 'node:assert/strict';
import test from 'node:test';
import { COMPOSER_CONTROL_HEIGHT, resolveComposerInputMetrics } from './composerInputMetrics';

test('resolveComposerInputMetrics aligns single-line height to 34pt controls across all font presets on iOS', () => {
  for (const base of [13, 14, 15, 16]) {
    const m = resolveComposerInputMetrics(base, 'ios');
    assert.equal(m.minHeight, COMPOSER_CONTROL_HEIGHT);
    assert.equal(m.fontSize, base + 1);
    assert.equal(m.paddingTop + m.lineHeight + m.paddingBottom, COMPOSER_CONTROL_HEIGHT);
    // Optical lift on iOS: paddingTop is strictly smaller than paddingBottom so glyphs never sag below icon centers.
    assert.ok(m.paddingTop < m.paddingBottom, `expected iOS paddingTop < paddingBottom for base=${base}`);
    assert.equal(m.textAlignVertical, undefined);
  }
});

test('resolveComposerInputMetrics balances vertical padding and disables font padding on Android', () => {
  for (const base of [13, 14, 15, 16]) {
    const m = resolveComposerInputMetrics(base, 'android');
    assert.equal(m.minHeight, COMPOSER_CONTROL_HEIGHT);
    assert.equal(m.fontSize, base + 1);
    assert.equal(m.paddingTop + m.lineHeight + m.paddingBottom, COMPOSER_CONTROL_HEIGHT);
    assert.equal(m.includeFontPadding, false);
    assert.equal(m.textAlignVertical, 'center');
  }
});

test('resolveComposerInputMetrics gracefully handles invalid or unusually large font sizes', () => {
  const fallback = resolveComposerInputMetrics(Number.NaN, 'ios');
  assert.equal(fallback.fontSize, 15);
  assert.equal(fallback.paddingTop, 6);
  assert.equal(fallback.paddingBottom, 8);

  const huge = resolveComposerInputMetrics(26, 'ios');
  assert.ok(huge.paddingTop >= 4 && huge.paddingBottom >= 4);
  assert.equal(huge.minHeight, COMPOSER_CONTROL_HEIGHT);
});
