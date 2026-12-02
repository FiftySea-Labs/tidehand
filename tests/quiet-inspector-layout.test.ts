import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { APP_SHORTCUT_DEFINITIONS } from '../src/renderer/app/shortcuts';
import {
  clampInspectorWidth,
  INSPECTOR_DEFAULT_WIDTH,
  INSPECTOR_MAX_WIDTH,
  INSPECTOR_MIN_WIDTH,
} from '../src/renderer/app/workspace/useWorkspacePanels';

test('quiet inspector width clamping and Mod+I shortcut registration stay consistent', () => {
  assert.equal(INSPECTOR_DEFAULT_WIDTH, 320);
  assert.equal(INSPECTOR_MIN_WIDTH, 280);
  assert.equal(INSPECTOR_MAX_WIDTH, 480);
  assert.equal(clampInspectorWidth(120), 280);
  assert.equal(clampInspectorWidth(360.4), 360);
  assert.equal(clampInspectorWidth(900), 480);

  const toggleDef = APP_SHORTCUT_DEFINITIONS.find((def) => def.id === 'toggleInspector');
  assert.ok(toggleDef, 'toggleInspector shortcut must be registered');
  assert.equal(toggleDef.defaultChord, 'Mod+I');
});

test('quiet inspector CSS enforces borderless hairline groups, resize handle, sticky tabs, and zero-clip flex rows', async () => {
  const workspaceCss = await readFile(resolve('src/renderer/app/workspace/workspace.css'), 'utf8');
  assert.match(workspaceCss, /\.inspector-resizer\s*\{[\s\S]*cursor:\s*col-resize;/);
  assert.match(workspaceCss, /\.inspector-tabs\s*\{[\s\S]*position:\s*sticky;/);
  assert.match(workspaceCss, /\.inspector-group\s*\{[\s\S]*background:\s*transparent;[\s\S]*overflow:\s*visible;/);
  assert.match(workspaceCss, /\.inspector-group-label\s*\{[\s\S]*flex:\s*1 1 auto;[\s\S]*min-width:\s*0;/);
  assert.match(workspaceCss, /\.inspector-header\s*\{[^}]*-webkit-app-region:\s*drag;/);
});
