import assert from 'node:assert/strict';
import test from 'node:test';
import type { KeyValueStorage } from '@tidehand/remote-protocol';
import {
  bindMobileProjectDraftStorage,
  clearMobileProjectDrafts,
  computeSimpleLineDiff,
  deleteMobileProjectDraft,
  loadMobileProjectDraft,
  parseMobileDraftFrontmatter,
  patchMobileDraftFrontmatter,
  saveMobileProjectDraft,
} from './mobileDraftStore';

function createMemoryKv(): KeyValueStorage {
  const map = new Map<string, string>();
  return {
    getItem: async (k) => map.get(k) ?? null,
    setItem: async (k, v) => {
      map.set(k, v);
    },
    removeItem: async (k) => {
      map.delete(k);
    },
  };
}

test('mobileDraftStore isolates drafts by hostId, persists across reloads, and clears cleanly on host wipe', async () => {
  const kv = createMemoryKv();
  bindMobileProjectDraftStorage(kv);
  await clearMobileProjectDrafts();

  assert.equal(
    await saveMobileProjectDraft({
      hostId: 'host-a',
      projectId: 'prj-1',
      relPath: 'notes/plan.md',
      draft: '# Draft A',
      baseSha256: 'sha-1',
    }),
    true,
  );
  assert.equal(
    await saveMobileProjectDraft({
      hostId: 'host-b',
      projectId: 'prj-1',
      relPath: 'notes/plan.md',
      draft: '# Draft B',
      baseSha256: 'sha-2',
    }),
    true,
  );

  // Re-bind to force hydration from underlying KV storage.
  bindMobileProjectDraftStorage(kv);
  const loadedA = await loadMobileProjectDraft('host-a', 'prj-1', 'notes/plan.md');
  const loadedB = await loadMobileProjectDraft('host-b', 'prj-1', 'notes/plan.md');
  assert.equal(loadedA?.draft, '# Draft A');
  assert.equal(loadedB?.draft, '# Draft B');

  await clearMobileProjectDrafts('host-a');
  assert.equal(await loadMobileProjectDraft('host-a', 'prj-1', 'notes/plan.md'), null);
  assert.equal((await loadMobileProjectDraft('host-b', 'prj-1', 'notes/plan.md'))?.draft, '# Draft B');

  await deleteMobileProjectDraft('host-b', 'prj-1', 'notes/plan.md');
  assert.equal(await loadMobileProjectDraft('host-b', 'prj-1', 'notes/plan.md'), null);
});

test('computeSimpleLineDiff highlights context, removals, and additions accurately', () => {
  const hunks = computeSimpleLineDiff('line 1\nold line\nline 3', 'line 1\nnew line\nline 3');
  assert.deepEqual(hunks, [
    { kind: 'context', line: 'line 1' },
    { kind: 'removed', line: 'old line' },
    { kind: 'added', line: 'new line' },
    { kind: 'context', line: 'line 3' },
  ]);
});

test('patchMobileDraftFrontmatter and parseMobileDraftFrontmatter update dirty drafts in place', () => {
  const src = '---\ntitle: Q1\ntags: [ai]\n---\n# Unsaved Body\n';
  const next = patchMobileDraftFrontmatter(src, { status: 'holding', tags: ['ai', 'gpu'] });
  assert.ok(next.includes('# Unsaved Body'));
  assert.deepEqual(parseMobileDraftFrontmatter(next), {
    title: 'Q1',
    tags: ['ai', 'gpu'],
    status: 'holding',
  });
  const removed = patchMobileDraftFrontmatter(next, { title: null, tags: null, status: null });
  assert.equal(removed, '# Unsaved Body\n');
});
