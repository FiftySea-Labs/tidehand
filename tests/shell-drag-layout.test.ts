import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { readCssBundle } from './helpers/read-css';

test('desktop shell places drag strip first followed by ActivityRail, Sidebar, and workspace content', async () => {
  const appSource = await readFile(resolve('src/renderer/app/App.tsx'), 'utf8');
  const dragStripIndex = appSource.indexOf('class="window-drag-strip"');
  const railIndex = appSource.search(/<ActivityRail\b/);
  const sidebarIndex = appSource.search(/<(?:Sidebar|WorkspaceContextList)\b/);
  const workspaceContentIndex = appSource.indexOf('class="workspace-content"');

  assert.ok(dragStripIndex > 0, 'window-drag-strip must exist in App.tsx');
  assert.ok(railIndex > dragStripIndex, 'window-drag-strip must precede ActivityRail in DOM pre-order');
  assert.ok(sidebarIndex > railIndex, 'Sidebar must follow ActivityRail');
  assert.ok(workspaceContentIndex > sidebarIndex, 'workspace-content must follow Sidebar');
});

test('desktop dual-column shell centers macOS traffic lights inside the 72px Activity Rail and preserves drag regions', async () => {
  const [mainSource, workspaceCss] = await Promise.all([
    readFile(resolve('src/main/index.ts'), 'utf8'),
    readFile(resolve('src/renderer/app/workspace/workspace.css'), 'utf8'),
  ]);
  const appCss = readCssBundle(resolve('src/renderer/app/app.css'));

  assert.match(mainSource, /trafficLightPosition:\s*\{\s*x:\s*10,\s*y:\s*18\s*\}/);
  assert.match(appCss, /\.window-drag-strip\s*\{[\s\S]*pointer-events:\s*none;[\s\S]*-webkit-app-region:\s*drag;/);
  assert.match(appCss, /\.app-shell\.is-desktop:not\(\.has-window-controls\)\s*\{[^}]*--rail-width:\s*72px;/);
  assert.match(appCss, /\.rail-item\s*\{[\s\S]*-webkit-app-region:\s*no-drag;/);
  assert.match(appCss, /\.rail-drag-zone\s*\{[\s\S]*-webkit-app-region:\s*drag;/);
  assert.match(workspaceCss, /\.inspector-header\s*\{[^}]*-webkit-app-region:\s*drag;/);
});
