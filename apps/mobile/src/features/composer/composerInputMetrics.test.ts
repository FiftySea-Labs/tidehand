import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COMPOSER_CONTROL_HEIGHT,
  COMPOSER_MAX_FONT_SCALE,
  COMPOSER_MAX_VISIBLE_LINES,
  resolveComposerInputMetrics,
  resolveComposerMentionSegmentColors,
  resolveEffectiveComposerFontScale,
  resolveEffectiveMaxVisibleLines,
} from './composerInputMetrics';

test('resolveComposerInputMetrics aligns single-line height to 34pt controls across all font presets on iOS', () => {
  for (const base of [13, 14, 15, 16]) {
    const m = resolveComposerInputMetrics(base, 'ios');
    assert.equal(m.minHeight, COMPOSER_CONTROL_HEIGHT);
    assert.equal(m.fontSize, base + 1);
    assert.equal(m.lineHeight, Math.round((base + 1) * 1.4));
    assert.equal(m.paddingTop + m.lineHeight + m.paddingBottom, COMPOSER_CONTROL_HEIGHT);
    // Optical lift on iOS: paddingBottom - paddingTop is 2-3pt (1-1.5pt center lift) so glyphs never sag below icon centers.
    assert.ok(m.paddingBottom - m.paddingTop >= 2 && m.paddingBottom - m.paddingTop <= 3);
    assert.equal(m.maxHeight, m.lineHeight * COMPOSER_MAX_VISIBLE_LINES + m.paddingTop + m.paddingBottom);
    assert.equal(m.textAlignVertical, undefined);
  }
});

test('resolveComposerInputMetrics uses top alignment, disables font padding, and fits 6 lines on Android', () => {
  for (const base of [13, 14, 15, 16]) {
    const m = resolveComposerInputMetrics(base, 'android');
    assert.equal(m.minHeight, COMPOSER_CONTROL_HEIGHT);
    assert.equal(m.fontSize, base + 1);
    assert.equal(m.lineHeight, Math.round((base + 1) * 1.4));
    assert.equal(m.paddingTop + m.lineHeight + m.paddingBottom, COMPOSER_CONTROL_HEIGHT);
    assert.equal(m.maxHeight, m.lineHeight * COMPOSER_MAX_VISIBLE_LINES + m.paddingTop + m.paddingBottom);
    assert.equal(m.includeFontPadding, false);
    assert.equal(m.textAlignVertical, 'top');
  }
});

test('resolveComposerInputMetrics scales safely with OS fontScale and clamps to max multiplier', () => {
  assert.equal(resolveEffectiveComposerFontScale(0.85), 1);
  assert.equal(resolveEffectiveComposerFontScale(1.2), 1.2);
  assert.equal(resolveEffectiveComposerFontScale(2.0), COMPOSER_MAX_FONT_SCALE);

  const scaledAndroid = resolveComposerInputMetrics(14, 'android', { fontScale: 1.35 });
  const expectedLine = Math.ceil(21 * 1.35);
  assert.equal(scaledAndroid.minHeight, expectedLine + scaledAndroid.paddingTop + scaledAndroid.paddingBottom);
  assert.ok(scaledAndroid.minHeight > COMPOSER_CONTROL_HEIGHT);
  assert.equal(
    scaledAndroid.maxHeight,
    expectedLine * COMPOSER_MAX_VISIBLE_LINES + scaledAndroid.paddingTop + scaledAndroid.paddingBottom,
  );

  const stackedIos = resolveComposerInputMetrics(14, 'ios', { stacked: true, maxViewportHeight: 400 });
  assert.equal(stackedIos.paddingTop, 6);
  assert.equal(stackedIos.paddingBottom, 6);
  assert.equal(stackedIos.maxHeight, Math.round(400 * 0.28));

  // Landscape viewport (375pt) clamps maxHeight to 105pt (~4 lines), and effective visible lines reflects that.
  const landscapeMetrics = resolveComposerInputMetrics(14, 'android', { stacked: true, maxViewportHeight: 375 });
  assert.equal(landscapeMetrics.maxHeight, Math.round(375 * 0.28));
  assert.equal(resolveEffectiveMaxVisibleLines(landscapeMetrics, 1), 4);
  assert.equal(resolveEffectiveMaxVisibleLines(scaledAndroid, 1.35), COMPOSER_MAX_VISIBLE_LINES);
});

test('resolveComposerInputMetrics gracefully handles invalid or unusually large font sizes', () => {
  const fallback = resolveComposerInputMetrics(Number.NaN, 'ios');
  assert.equal(fallback.fontSize, 15);
  assert.equal(fallback.lineHeight, 21);
  assert.equal(fallback.paddingTop, 5);
  assert.equal(fallback.paddingBottom, 8);

  const huge = resolveComposerInputMetrics(26, 'ios');
  assert.ok(huge.paddingTop >= 4 && huge.paddingBottom >= 4);
  assert.ok(huge.minHeight >= COMPOSER_CONTROL_HEIGHT);
  assert.ok(huge.maxHeight >= huge.minHeight);
});

test('resolveComposerMentionSegmentColors maps every mention kind to its semantic theme token pair', () => {
  const mockTheme = {
    colors: {
      text: 'text',
      surfaceL2: 'surfaceL2',
      accent: 'accent',
      accentWash: 'accentWash',
    },
    avatarTones: {
      violet: { fg: 'violet-fg', bg: 'violet-bg' },
      amber: { fg: 'amber-fg', bg: 'amber-bg' },
      teal: { fg: 'teal-fg', bg: 'teal-bg' },
    },
  } as unknown as Parameters<typeof resolveComposerMentionSegmentColors>[1];

  assert.deepEqual(resolveComposerMentionSegmentColors('skill', mockTheme), {
    color: 'violet-fg',
    backgroundColor: 'violet-bg',
  });
  assert.deepEqual(resolveComposerMentionSegmentColors('flow', mockTheme), {
    color: 'amber-fg',
    backgroundColor: 'amber-bg',
  });
  assert.deepEqual(resolveComposerMentionSegmentColors('session', mockTheme), {
    color: 'teal-fg',
    backgroundColor: 'teal-bg',
  });
  for (const kind of ['file', 'dir', 'attachment'] as const) {
    assert.deepEqual(resolveComposerMentionSegmentColors(kind, mockTheme), {
      color: 'text',
      backgroundColor: 'surfaceL2',
    });
  }
  for (const kind of ['bot', 'all'] as const) {
    assert.deepEqual(resolveComposerMentionSegmentColors(kind, mockTheme), {
      color: 'accent',
      backgroundColor: 'accentWash',
    });
  }
});
