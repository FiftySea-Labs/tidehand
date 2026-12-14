import assert from 'node:assert/strict';
import test from 'node:test';
import {
  resolveDesktopShareThemeColors,
  toggleDesktopShareId,
  toggleDesktopShareSelectAll,
} from './conversationShareExport';

test('desktop share selection helpers toggle single ids and select-all / clear', () => {
  assert.deepEqual(toggleDesktopShareId(['m1'], 'm2'), ['m1', 'm2']);
  assert.deepEqual(toggleDesktopShareId(['m1', 'm2'], 'm1'), ['m2']);

  const all = ['m1', 'm2', 'm3'];
  assert.deepEqual(toggleDesktopShareSelectAll(['m1'], all), ['m1', 'm2', 'm3']);
  assert.deepEqual(toggleDesktopShareSelectAll(['m1', 'm2', 'm3'], all), []);
  assert.deepEqual(toggleDesktopShareSelectAll([], all), ['m1', 'm2', 'm3']);
});

test('resolveDesktopShareThemeColors derives distinct light and dark token palettes', () => {
  const light = resolveDesktopShareThemeColors('light');
  const dark = resolveDesktopShareThemeColors('dark');

  assert.equal(light.isDark, false);
  assert.equal(dark.isDark, true);
  assert.ok(light.background.length > 0);
  assert.ok(dark.background.length > 0);
  assert.notEqual(light.background, dark.background);
  assert.notEqual(light.text, dark.text);
  assert.ok(light.surfaceL2.length > 0);
  assert.ok(dark.codeBg.length > 0);
});
