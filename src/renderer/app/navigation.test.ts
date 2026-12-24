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

test('normalizeDesktopNavigationTarget accepts long percent-encoded Chinese project file paths while enforcing decoded 512-char cap', () => {
  // 85 Chinese chars -> >760 percent-encoded characters (exceeded legacy 560 limit) while decoded length <= 512.
  const longChineseRelPath = `项目文档/${'中文目录名称测试'.repeat(10)}/设计说明.md`;
  assert.ok(longChineseRelPath.length <= 512);
  const encoded = encodeURIComponent(longChineseRelPath);
  const route = `projects/proj-cn?file=${encoded}`;
  assert.ok(route.length > 560 && route.length <= 2048);
  assert.equal(normalizeDesktopNavigationTarget(route), route);

  // Decoded path exceeding 512 characters must still be rejected.
  const overDecoded = `docs/${'a'.repeat(510)}.md`;
  assert.equal(normalizeDesktopNavigationTarget(`projects/proj-cn?file=${encodeURIComponent(overDecoded)}`), undefined);

  // Over-2048 encoded route path must still be rejected.
  const overEncoded = `docs/${'中'.repeat(230)}.md`;
  assert.equal(normalizeDesktopNavigationTarget(`projects/proj-cn?file=${encodeURIComponent(overEncoded)}`), undefined);
});
