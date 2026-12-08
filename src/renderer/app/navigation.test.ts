import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeDesktopNavigationTarget, resolveDesktopSettingsPage } from './navigation';

test('normalizeDesktopNavigationTarget aliases legacy capabilities routes directly to settings/mcp', () => {
  assert.equal(normalizeDesktopNavigationTarget('capabilities'), 'settings/mcp');
  assert.equal(normalizeDesktopNavigationTarget('/capabilities'), 'settings/mcp');
  assert.equal(normalizeDesktopNavigationTarget('settings/capabilities'), 'settings/mcp');
  assert.equal(normalizeDesktopNavigationTarget('#/settings/capabilities'), 'settings/mcp');
  assert.equal(normalizeDesktopNavigationTarget('settings/capabilities?focus=srv-1'), 'settings/mcp?focus=srv-1');
  assert.equal(normalizeDesktopNavigationTarget('capabilities?target=mcp.root'), 'settings/mcp?target=mcp.root');

  // Disallowed query keys must still fail closed.
  assert.equal(normalizeDesktopNavigationTarget('settings/capabilities?unknown=1'), undefined);
  assert.equal(normalizeDesktopNavigationTarget('settings/capabilities/../models'), undefined);
  assert.equal(normalizeDesktopNavigationTarget('attention'), 'inbox');
});

test('resolveDesktopSettingsPage maps capabilities section to mcp and preserves standard sections', () => {
  assert.equal(resolveDesktopSettingsPage(['settings', 'capabilities']), 'mcp');
  assert.equal(resolveDesktopSettingsPage(['settings', 'mcp']), 'mcp');
  assert.equal(resolveDesktopSettingsPage(['settings', 'skills']), 'skills');
  assert.equal(resolveDesktopSettingsPage(['settings', 'models', 'routes']), 'routes');
  assert.equal(resolveDesktopSettingsPage(['settings', 'models', 'runtimes']), 'runtimes');
  assert.equal(resolveDesktopSettingsPage(['settings', 'overview']), 'overview');
  assert.equal(resolveDesktopSettingsPage(['settings', 'nonexistent']), 'overview');
});
