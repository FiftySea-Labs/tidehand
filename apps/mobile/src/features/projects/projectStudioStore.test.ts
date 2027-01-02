import assert from 'node:assert/strict';
import test from 'node:test';
import type { MobileProjectFileReadResult } from './projectClient';
import { buildProjectStudioScopeKey, useProjectStudioStore } from './projectStudioStore';

function makeFile(relPath: string): MobileProjectFileReadResult {
  const name = relPath.split('/').pop() ?? relPath;
  return {
    relPath,
    name,
    ext: '.md',
    size: 128,
    mtimeMs: 1700000000000,
    sha256: 'abc123',
    content: '# Hello',
    capability: { relPath, tier: 'editable', editable: true, aiReadOnly: false },
  };
}

test('projectStudioStore isolates buckets by scope, consumes preloaded handoffs once, refuses orphan writes, and purges on release/clearAll', () => {
  useProjectStudioStore.getState().clearAll();

  const scopeA = buildProjectStudioScopeKey({
    demoMode: false,
    hostId: 'host-a',
    principalId: 'owner',
    aclVersion: 1,
    projectId: 'proj-1',
  });
  const scopeB = buildProjectStudioScopeKey({
    demoMode: false,
    hostId: 'host-b',
    principalId: 'member-1',
    aclVersion: 2,
    projectId: 'proj-1',
  });
  assert.notEqual(scopeA, scopeB);

  // Writes to an unacquired scope must not create refCount=0 orphan buckets.
  useProjectStudioStore.getState().cacheFile(scopeA, {
    file: makeFile('orphan.md'),
    offline: false,
    relatedConvs: [],
    backlinks: [],
  });
  useProjectStudioStore.getState().emitIntent(scopeA, { kind: 'open_folder', relDir: 'docs' });
  assert.equal(useProjectStudioStore.getState().buckets[scopeA], undefined);

  useProjectStudioStore.getState().acquireScope(scopeA);
  useProjectStudioStore.getState().acquireScope(scopeA); // workbench + file screen both mounted
  useProjectStudioStore.getState().cachePreloadedFile(scopeA, {
    file: makeFile('risk-assessments/2026-12-26.md'),
    offline: false,
    relatedConvs: [],
    backlinks: [],
  });
  useProjectStudioStore.getState().emitIntent(scopeA, { kind: 'ask_ai', prompt: 'Summarize risk' });

  const bucketA = useProjectStudioStore.getState().buckets[scopeA];
  assert.ok(bucketA);
  assert.equal(bucketA.refCount, 2);
  assert.equal(bucketA.pendingIntent?.kind, 'ask_ai');
  assert.equal(useProjectStudioStore.getState().buckets[scopeB], undefined);

  // One-shot preloaded handoff is consumed once, while optimistic display cache remains.
  const firstConsume = useProjectStudioStore.getState().consumePreloadedFile(scopeA, 'risk-assessments/2026-12-26.md');
  assert.equal(firstConsume?.file.relPath, 'risk-assessments/2026-12-26.md');
  assert.equal(useProjectStudioStore.getState().consumePreloadedFile(scopeA, 'risk-assessments/2026-12-26.md'), null);
  assert.ok(useProjectStudioStore.getState().buckets[scopeA]?.filesByRelPath['risk-assessments/2026-12-26.md']);

  // Consuming intent clears it once.
  useProjectStudioStore.getState().consumeIntent(scopeA, bucketA.pendingIntent!.seq);
  assert.equal(useProjectStudioStore.getState().buckets[scopeA]?.pendingIntent, null);

  // Releasing file screen keeps workbench bucket alive; releasing workbench purges scope completely.
  useProjectStudioStore.getState().releaseScope(scopeA);
  assert.equal(useProjectStudioStore.getState().buckets[scopeA]?.refCount, 1);

  useProjectStudioStore.getState().releaseScope(scopeA);
  assert.equal(useProjectStudioStore.getState().buckets[scopeA], undefined);

  // Post-release late async write must not resurrect an orphan bucket.
  useProjectStudioStore.getState().bumpRefreshDir(scopeA);
  assert.equal(useProjectStudioStore.getState().buckets[scopeA], undefined);
});
