import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { readCssBundle } from './helpers/read-css';

test('desktop shell places drag strip first and sidebar toggle after workspace content', async () => {
  const appSource = await readFile(resolve('src/renderer/app/App.tsx'), 'utf8');
  const dragStripIndex = appSource.indexOf('class="window-drag-strip"');
  const sidebarIndex = appSource.search(/<Sidebar\b/);
  const workspaceContentIndex = appSource.indexOf('class="workspace-content"');
  const toggleIndex = appSource.indexOf('workspace-sidebar-toggle');

  assert.ok(dragStripIndex > 0, 'window-drag-strip must exist in App.tsx');
  assert.ok(sidebarIndex > dragStripIndex, 'window-drag-strip must precede Sidebar in DOM pre-order');
  assert.ok(workspaceContentIndex > sidebarIndex, 'workspace-content must follow Sidebar');
  assert.ok(
    toggleIndex > workspaceContentIndex,
    'workspace-sidebar-toggle must come after workspace-content so no drag header overrides its no-drag hit area',
  );
});

test('sidebar toggle animates layout coordinates without transform and aligns horizontally beside traffic lights when collapsed', async () => {
  const [mainSource, workspaceCss] = await Promise.all([
    readFile(resolve('src/main/index.ts'), 'utf8'),
    readFile(resolve('src/renderer/app/workspace/workspace.css'), 'utf8'),
  ]);
  const appCss = readCssBundle(resolve('src/renderer/app/app.css'));

  assert.match(mainSource, /trafficLightPosition:\s*\{\s*x:\s*14,\s*y:\s*19\s*\}/);
  assert.match(appCss, /\.window-drag-strip\s*\{[\s\S]*pointer-events:\s*none;[\s\S]*-webkit-app-region:\s*drag;/);
  assert.match(
    appCss,
    /\.workspace-sidebar-toggle\s*\{[\s\S]*-webkit-app-region:\s*no-drag;[\s\S]*transition:[^;]*left\s+\d+ms[^;]*top\s+\d+ms/,
  );
  assert.doesNotMatch(appCss, /\.workspace-sidebar-toggle\s*\{[^}]*transform:/);
  assert.match(
    appCss,
    /\.app-shell\.is-desktop:not\(\.has-window-controls\)\.sidebar-collapsed\s+\.workspace-sidebar-toggle\s*\{[^}]*top:\s*23px;[^}]*left:\s*82px;/,
  );
  assert.doesNotMatch(
    appCss,
    /\.collapsed-host-switcher\s*\{[^}]*(?:transform:|popoverFloatIn)/,
    'collapsed-host-switcher must never use transform or popoverFloatIn so Electron no-drag hit-testing stays exact',
  );
  assert.match(
    workspaceCss,
    /@media\s*\(max-width:\s*720px\)\s*\{[\s\S]*\.app-shell\.has-collapsed-remote-chip\s+\.entity-header[\s\S]*padding-top:\s*64px;/,
    'compact viewports (<= 720px) must drop entity-header below the floating toggle/remote chip row',
  );
  assert.match(workspaceCss, /\.inspector-header\s*\{[^}]*-webkit-app-region:\s*drag;/);
});
