import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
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
  // Every dynamic flow/roster/section <For> must declare an explicit keyed selector to prevent DOM remounts.
  const requiredKeyedPatterns = [
    /<For\s+each=\{waitingFlows\(\)\}\s+keyed=\{\(flow\)\s*=>\s*flow\.id\}>/,
    /<For\s+each=\{pinnedFlows\(\)\}\s+keyed=\{\(flow\)\s*=>\s*flow\.id\}>/,
    /<For\s+each=\{regularFlows\(\)\}\s+keyed=\{\(flow\)\s*=>\s*flow\.id\}>/,
    /<For\s+each=\{groupedFlowSections\(\)\}\s+keyed=\{\(section\)\s*=>\s*section\.group\.id\}>/,
    /<For\s+each=\{section\(\)\.items\}\s+keyed=\{\(flow\)\s*=>\s*flow\.id\}>/,
    /<For\s+each=\{ungroupedFlows\(\)\}\s+keyed=\{\(flow\)\s*=>\s*flow\.id\}>/,
    /<For\s+each=\{waitingRoster\(\)\}\s+keyed=\{\(item\)\s*=>\s*`\$\{item\.kind\}:\$\{item\.id\}`\}>/,
    /<For\s+each=\{pinnedRoster\(\)\}\s+keyed=\{\(item\)\s*=>\s*`\$\{item\.kind\}:\$\{item\.id\}`\}>/,
    /<For\s+each=\{regularRoster\(\)\}\s+keyed=\{\(item\)\s*=>\s*`\$\{item\.kind\}:\$\{item\.id\}`\}>/,
    /<For\s+each=\{groupedSections\(\)\}\s+keyed=\{\(section\)\s*=>\s*section\.group\.id\}>/,
    /<For\s+each=\{section\(\)\.items\}\s+keyed=\{\(item\)\s*=>\s*`\$\{item\.kind\}:\$\{item\.id\}`\}>/,
    /<For\s+each=\{ungroupedItems\(\)\}\s+keyed=\{\(item\)\s*=>\s*`\$\{item\.kind\}:\$\{item\.id\}`\}>/,
  ];
  for (const pattern of requiredKeyedPatterns) {
    assert.match(sidebarSrc, pattern, `Expected keyed <For> matching ${pattern}`);
  }

  const appSrc = readFileSync(join(REPO_ROOT, 'src/renderer/app/App.tsx'), 'utf8');
  assert.match(appSrc, /scopes:\s*\['runs',\s*'run_events',\s*'run_attempts'\]/);
  assert.match(appSrc, /stabilizeQueryData\(prev,\s*buildFlowSummaries\(\)\)/);

  const canvasSrc = readFileSync(join(REPO_ROOT, 'src/renderer/features/flows/canvas/FlowCanvas.tsx'), 'utf8');
  assert.match(canvasSrc, /setInterval\(\(\)\s*=>\s*setLiveNow\(Date\.now\(\)\),\s*1000\)/);
  assert.match(canvasSrc, /onCleanup\(\(\)\s*=>\s*clearInterval\(timer\)\)/);
});
