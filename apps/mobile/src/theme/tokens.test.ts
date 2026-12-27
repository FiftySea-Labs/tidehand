import assert from 'node:assert/strict';
import test from 'node:test';
import {
  colorWithZeroAlpha,
  hexContrastRatio,
  MOBILE_BRAND_COLORS,
  MOBILE_GLASS_COLORS,
  MOBILE_OVERLAY_COLORS,
  MOBILE_PRESETS,
  MOBILE_SYNTAX_COLORS,
  resolveMobileTheme,
  type MobileThemePresetId,
} from './tokens';

test('resolveMobileTheme proseBody passes WCAG AAA contrast and snaps to text under high contrast', () => {
  const presets = Object.keys(MOBILE_PRESETS) as MobileThemePresetId[];
  for (const presetId of presets) {
    for (const scheme of ['light', 'dark'] as const) {
      const theme = resolveMobileTheme({
        mode: scheme,
        systemScheme: scheme,
        presetId,
        accent: 'theme',
        fontSize: 'default',
        density: 'standard',
      });
      const ratio = hexContrastRatio(theme.colors.proseBody, theme.colors.surface);
      assert.ok(ratio >= 10, `${presetId}/${scheme} proseBody contrast ${ratio.toFixed(2)} < 10`);
      if (presetId === 'high-contrast') {
        assert.equal(theme.colors.proseBody, theme.colors.text);
      } else {
        assert.notEqual(theme.colors.proseBody, theme.colors.text);
      }
      assert.ok(theme.colors.inlineCodeBg.startsWith('rgba('));
    }
  }
  const boosted = resolveMobileTheme({
    mode: 'light',
    systemScheme: 'light',
    presetId: 'stone',
    accent: 'theme',
    fontSize: 'default',
    density: 'standard',
    highContrastBoost: true,
  });
  assert.equal(boosted.colors.proseBody, boosted.colors.text);
});

test('resolveMobileTheme exposes dual-mode glass, syntax, and overlay semantic tokens', () => {
  const light = resolveMobileTheme({
    mode: 'light',
    systemScheme: 'light',
    presetId: 'stone',
    accent: 'theme',
    fontSize: 'default',
    density: 'standard',
  });
  const dark = resolveMobileTheme({
    mode: 'dark',
    systemScheme: 'dark',
    presetId: 'stone',
    accent: 'theme',
    fontSize: 'default',
    density: 'standard',
  });

  assert.deepEqual(light.glass, MOBILE_GLASS_COLORS.light);
  assert.deepEqual(dark.glass, MOBILE_GLASS_COLORS.dark);
  assert.notEqual(light.glass.tint, dark.glass.tint);

  assert.deepEqual(light.syntax, MOBILE_SYNTAX_COLORS.light);
  assert.deepEqual(dark.syntax, MOBILE_SYNTAX_COLORS.dark);
  assert.notEqual(light.syntax.keyword, dark.syntax.keyword);

  assert.equal(MOBILE_BRAND_COLORS.coral, '#E35A42');
  assert.ok(MOBILE_OVERLAY_COLORS.scrim.startsWith('rgba('));
});

test('colorWithZeroAlpha preserves RGB channels for crisp Dark Mode fade-in', () => {
  assert.equal(colorWithZeroAlpha('#F3EFEA'), 'rgba(243, 239, 234, 0)');
  assert.equal(colorWithZeroAlpha('#abc'), 'rgba(170, 187, 204, 0)');
  assert.equal(colorWithZeroAlpha('rgb(20, 30, 40)'), 'rgba(20, 30, 40, 0)');
  assert.equal(colorWithZeroAlpha('rgba(20, 30, 40, 0.9)'), 'rgba(20, 30, 40, 0)');
  assert.equal(colorWithZeroAlpha('currentColor'), 'transparent');
});
