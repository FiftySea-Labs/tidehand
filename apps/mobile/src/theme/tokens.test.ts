import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MOBILE_BRAND_COLORS,
  MOBILE_GLASS_COLORS,
  MOBILE_OVERLAY_COLORS,
  MOBILE_SYNTAX_COLORS,
  resolveMobileTheme,
} from './tokens';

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
