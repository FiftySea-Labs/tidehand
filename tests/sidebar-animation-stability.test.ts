import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import type * as SolidJs from 'solid-js';
import { shouldRefreshForScopes, stabilizeQueryData } from '../src/renderer/app/query-stabilizer';

const REPO_ROOT = join(import.meta.dirname, '..');

test('AC-1a: App global liveRuns scope excludes high-frequency runs:delta while refreshing on runs/run_events', () => {
  const appScopes = ['runs', 'run_events', 'run_attempts'] as const;
  assert.equal(shouldRefreshForScopes(appScopes, { scopes: ['runs:delta'] }), false);
  assert.equal(shouldRefreshForScopes(appScopes, { scopes: ['runs'] }), true);
  assert.equal(shouldRefreshForScopes(appScopes, { scopes: ['run_events'] }), true);
  assert.equal(shouldRefreshForScopes(appScopes, { scopes: ['run_attempts'] }), true);
  assert.equal(shouldRefreshForScopes(appScopes, { hostContextChanged: true }), true);
});

test('AC-1b: stabilizeQueryData preserves exact flow summary row object identity across repeated status-unchanged refreshes', () => {
  const initial = [
    { id: 'flow-1', name: 'X Summary', title: 'Running', updatedAt: 1000 },
    { id: 'flow-2', name: 'Daily Digest', title: 'Succeeded', updatedAt: 900 },
  ];
  let current = initial;
  for (let i = 0; i < 20; i += 1) {
    const freshMapped = [
      { id: 'flow-1', name: 'X Summary', title: 'Running', updatedAt: 1000 },
      { id: 'flow-2', name: 'Daily Digest', title: 'Succeeded', updatedAt: 900 },
    ];
    const next = stabilizeQueryData(current, freshMapped);
    assert.equal(next, initial, `iteration ${i}: array identity must be preserved`);
    assert.equal(next[0], initial[0], `iteration ${i}: row 0 identity must be preserved`);
    assert.equal(next[1], initial[1], `iteration ${i}: row 1 identity must be preserved`);
    current = next;
  }

  // Only the changed row gets a new reference; unaffected sibling keeps exact reference.
  const settled = stabilizeQueryData(current, [
    { id: 'flow-1', name: 'X Summary', title: 'Succeeded', updatedAt: 1000 },
    { id: 'flow-2', name: 'Daily Digest', title: 'Succeeded', updatedAt: 900 },
  ]);
  assert.notEqual(settled[0], initial[0]);
  assert.equal(settled[1], initial[1]);
});

test('AC-1c & AC-2: Sidebar uses keyed <For> across all dynamic entity/folder lists and App excludes runs:delta; FlowCanvas ticks live duration', () => {
  const sidebarSrc = readFileSync(join(REPO_ROOT, 'src/renderer/app/Sidebar.tsx'), 'utf8');
  const pinnedDockSrc = readFileSync(join(REPO_ROOT, 'src/renderer/app/SidebarPinnedDock.tsx'), 'utf8');
  const filterBarSrc = readFileSync(join(REPO_ROOT, 'src/renderer/app/SidebarGroupFilterBar.tsx'), 'utf8');
  // Every dynamic flow/roster/section <For> must declare an explicit keyed selector to prevent DOM remounts.
  const requiredSidebarPatterns = [
    /<For\s+each=\{waitingFlows\(\)\}\s+keyed=\{\(flow\)\s*=>\s*flow\.id\}>/,
    /<For\s+each=\{regularFlows\(\)\}\s+keyed=\{\(flow\)\s*=>\s*flow\.id\}>/,
    /<For\s+each=\{groupedFlowSections\(\)\}\s+keyed=\{\(section\)\s*=>\s*section\.group\.id\}>/,
    /<For\s+each=\{section\(\)\.items\}\s+keyed=\{\(flow\)\s*=>\s*flow\.id\}>/,
    /<For\s+each=\{ungroupedFlows\(\)\}\s+keyed=\{\(flow\)\s*=>\s*flow\.id\}>/,
    /<For\s+each=\{waitingRoster\(\)\}\s+keyed=\{\(item\)\s*=>\s*`\$\{item\.kind\}:\$\{item\.id\}`\}>/,
    /<For\s+each=\{regularRoster\(\)\}\s+keyed=\{\(item\)\s*=>\s*`\$\{item\.kind\}:\$\{item\.id\}`\}>/,
    /<For\s+each=\{groupedSections\(\)\}\s+keyed=\{\(section\)\s*=>\s*section\.group\.id\}>/,
    /<For\s+each=\{section\(\)\.items\}\s+keyed=\{\(item\)\s*=>\s*`\$\{item\.kind\}:\$\{item\.id\}`\}>/,
    /<For\s+each=\{ungroupedItems\(\)\}\s+keyed=\{\(item\)\s*=>\s*`\$\{item\.kind\}:\$\{item\.id\}`\}>/,
    /<For\s+each=\{focused\(\)\.items\}\s+keyed=\{\(item\)\s*=>\s*`\$\{item\.kind\}:\$\{item\.id\}`\}>/,
    /<For\s+each=\{focused\(\)\.items\}\s+keyed=\{\(flow\)\s*=>\s*flow\.id\}>/,
  ];
  for (const pattern of requiredSidebarPatterns) {
    assert.match(sidebarSrc, pattern, `Expected keyed <For> in Sidebar.tsx matching ${pattern}`);
  }
  assert.match(pinnedDockSrc, /<For\s+each=\{props\.flows\s*\?\?\s*\[\]\}\s+keyed=\{\(flow\)\s*=>\s*flow\.id\}>/);
  assert.match(
    pinnedDockSrc,
    /<For\s+each=\{props\.rosterItems\s*\?\?\s*\[\]\}\s+keyed=\{\(item\)\s*=>\s*`\$\{item\.kind\}:\$\{item\.id\}`\}>/,
  );
  assert.match(filterBarSrc, /<For\s+each=\{props\.groups\}\s+keyed=\{\(group\)\s*=>\s*group\.id\}>/);

  const appSrc = readFileSync(join(REPO_ROOT, 'src/renderer/app/App.tsx'), 'utf8');
  assert.match(appSrc, /scopes:\s*\['runs',\s*'runs:step',\s*'run_events',\s*'run_attempts'\]/);
  assert.match(appSrc, /stabilizeQueryData\(prev,\s*buildFlowSummaries\(\)\)/);

  const canvasSrc = readFileSync(join(REPO_ROOT, 'src/renderer/features/flows/canvas/FlowCanvas.tsx'), 'utf8');
  assert.match(canvasSrc, /setInterval\(\(\)\s*=>\s*setLiveNow\(Date\.now\(\)\),\s*1000\)/);
  assert.match(canvasSrc, /return\s*\(\)\s*=>\s*clearInterval\(timer\)/);

  const selectMenuSrc = readFileSync(join(REPO_ROOT, 'src/renderer/ui/SelectMenu.tsx'), 'utf8');
  assert.match(selectMenuSrc, /<For\s+each=\{props\.options\}\s+keyed=\{\(item\)\s*=>\s*item\.value\}>/);
});

test('AC-1d: SolidJS 2.0 mapArray with keyed selector reuses row instances across fresh object allocations while unkeyed remounts every tick', async () => {
  // Load SolidJS 2.0 client reactive runtime explicitly (default Node export condition resolves to SSR stub).
  const req = createRequire(import.meta.url);
  const solidRoot = dirname(req.resolve('solid-js/package.json'));
  const solid = (await import(pathToFileURL(join(solidRoot, 'dist/solid.js')).href)) as typeof SolidJs;
  const { createRoot, createSignal, flush, mapArray } = solid;

  type Row = { id: string; title: string };
  let unkeyedMounts = 0;
  let keyedMounts = 0;

  createRoot((dispose) => {
    const [rows, setRows] = createSignal<Row[]>([
      { id: 'flow-1', title: 'Running 1' },
      { id: 'flow-2', title: 'Idle' },
    ]);

    const unkeyedMapped = mapArray(rows, (item) => {
      unkeyedMounts += 1;
      return { token: Symbol('unkeyed'), readTitle: () => item().title };
    });

    const keyedMapped = mapArray(
      rows,
      (item) => {
        keyedMounts += 1;
        return { token: Symbol('keyed'), readTitle: () => item().title };
      },
      { keyed: (item) => item.id },
    );

    const firstKeyedNodes = keyedMapped();
    const firstUnkeyedNodes = unkeyedMapped();
    assert.equal(keyedMounts, 2);
    assert.equal(unkeyedMounts, 2);

    for (let tick = 2; tick <= 21; tick += 1) {
      // Simulate fresh row objects emitted on each refresh with the same stable IDs.
      setRows([
        { id: 'flow-1', title: `Running ${tick}` },
        { id: 'flow-2', title: 'Idle' },
      ]);
      flush();

      const nextKeyedNodes = keyedMapped();
      assert.equal(nextKeyedNodes[0], firstKeyedNodes[0], `tick ${tick}: keyed row 0 must retain exact identity`);
      assert.equal(nextKeyedNodes[1], firstKeyedNodes[1], `tick ${tick}: keyed row 1 must retain exact identity`);
      assert.equal(nextKeyedNodes[0]!.readTitle(), `Running ${tick}`);

      const nextUnkeyedNodes = unkeyedMapped();
      assert.notEqual(nextUnkeyedNodes[0], firstUnkeyedNodes[0], `tick ${tick}: unkeyed remounts fresh object`);
    }

    assert.equal(keyedMounts, 2, 'keyed mapArray must never remount existing IDs');
    assert.ok(unkeyedMounts > 20, 'unkeyed mapArray remounts on every fresh object tick');
    dispose();
  });
});
