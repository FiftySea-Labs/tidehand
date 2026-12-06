import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COMPOSER_CONTROL_HEIGHT,
  resolveComposerInputMetrics,
  resolveComposerMentionSegmentColors,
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
    assert.equal(m.textAlignVertical, undefined);
  }
});

test('resolveComposerInputMetrics balances vertical padding and disables font padding on Android', () => {
  for (const base of [13, 14, 15, 16]) {
    const m = resolveComposerInputMetrics(base, 'android');
    assert.equal(m.minHeight, COMPOSER_CONTROL_HEIGHT);
    assert.equal(m.fontSize, base + 1);
    assert.equal(m.lineHeight, Math.round((base + 1) * 1.4));
    assert.equal(m.paddingTop + m.lineHeight + m.paddingBottom, COMPOSER_CONTROL_HEIGHT);
    assert.equal(m.includeFontPadding, false);
    assert.equal(m.textAlignVertical, 'center');
  }
});

test('resolveComposerInputMetrics gracefully handles invalid or unusually large font sizes', () => {
  const fallback = resolveComposerInputMetrics(Number.NaN, 'ios');
  assert.equal(fallback.fontSize, 15);
  assert.equal(fallback.lineHeight, 21);
  assert.equal(fallback.paddingTop, 5);
  assert.equal(fallback.paddingBottom, 8);

  const huge = resolveComposerInputMetrics(26, 'ios');
  assert.ok(huge.paddingTop >= 4 && huge.paddingBottom >= 4);
  assert.equal(huge.minHeight, COMPOSER_CONTROL_HEIGHT);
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
