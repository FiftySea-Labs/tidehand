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

test('projectStudioStore isolates buckets by host/ACL/demo scope and purges on final release', () => {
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

  useProjectStudioStore.getState().acquireScope(scopeA);
  useProjectStudioStore.getState().acquireScope(scopeA); // workbench + file screen both mounted
  useProjectStudioStore.getState().cacheFile(scopeA, {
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

  // Consuming intent clears it once.
  useProjectStudioStore.getState().consumeIntent(scopeA, bucketA.pendingIntent!.seq);
  assert.equal(useProjectStudioStore.getState().buckets[scopeA]?.pendingIntent, null);

  // Releasing file screen keeps workbench bucket alive; releasing workbench purges scope completely.
  useProjectStudioStore.getState().releaseScope(scopeA);
  assert.equal(useProjectStudioStore.getState().buckets[scopeA]?.refCount, 1);
  assert.ok(useProjectStudioStore.getState().buckets[scopeA]?.filesByRelPath['risk-assessments/2026-12-26.md']);

  useProjectStudioStore.getState().releaseScope(scopeA);
  assert.equal(useProjectStudioStore.getState().buckets[scopeA], undefined);
});
