import assert from 'node:assert/strict';
import test from 'node:test';
import { readLocalPage, loadProjectFolder, type DirectoryState } from './projectFolderLoad';
import { readingBlock } from './projectReadingAnchor';
import {
  refreshedDraftBase,
  persistMobileProjectEdit,
  deleteMobileProjectDraft,
  saveMobileProjectDraft,
  loadMobileProjectDraft,
} from './editor/mobileDraftStore';

const folder = { relDir: 'East', entries: [], pinnedEntries: [], truncated: false, aiReadOnlyDir: false };
const base = { relDir: 'East', online: true, current: () => true, network: async () => folder };
test('online navigation does not wait for the offline cache or replay old paths', async () => {
  const seen: DirectoryState[] = [];
  let loaded = false;
  await loadProjectFolder({
    ...base,
    cache: async () => {
      loaded = true;
      return null;
    },
    publish: (_, state) => seen.push(state),
  });
  assert.deepEqual(seen, ['loading', 'ready']);
  assert.equal(loaded, false);
  let current = true;
  await loadProjectFolder({
    ...base,
    current: () => current,
    network: async () => {
      current = false;
      return folder;
    },
    publish: (_, state) => seen.push(state),
  });
  assert.equal(seen.at(-1), 'loading');
});
test('empty folders, failures, revoked access and offline snapshots remain distinct', async () => {
  const seen: DirectoryState[] = [];
  const params = {
    ...base,
    publish: (_: unknown, state: DirectoryState) => seen.push(state),
    cache: async () => folder,
  };
  await loadProjectFolder({ ...params, online: false });
  await loadProjectFolder({ ...params, online: false, cache: async () => null });
  await loadProjectFolder({
    ...params,
    network: async () => {
      throw Object.assign(new Error('FORBIDDEN'), { code: 'FORBIDDEN' });
    },
  });
  await loadProjectFolder({ ...params, network: async () => ({ ...folder, relDir: 'West' }) });
  assert.deepEqual(
    seen.filter((s) => s !== 'loading'),
    ['cached', 'unavailable', 'failed', 'failed'],
  );
});
test('heading restore locates a repeated title by source line, ignoring code and frontmatter', () => {
  const body = '# Reports\n\n## Site\n\n16\n\n~~~\n## Site\n~~~\n\n## Site\n\n32';
  const raw = '---\nstatus: new\n---\n' + body;
  const a = readingBlock(body, raw, 6),
    b = readingBlock(body, raw, 14);
  assert.equal(a, 1);
  assert.equal(b, 4);
  assert.equal(readingBlock(body, raw, 0), undefined);
  assert.equal(readingBlock(body, raw, 11), a);
});
test('an old save finishing after a newer edit cannot remove the newer local draft', async () => {
  const draft = { hostId: 'host', projectId: 'visits', relPath: 'notes.md', baseSha256: 'one', draft: 'new edit' };
  const scope = [draft.hostId, draft.projectId, draft.relPath] as const;
  await saveMobileProjectDraft(draft);
  await deleteMobileProjectDraft(...scope, 'old edit');
  assert.equal((await loadMobileProjectDraft(...scope))?.draft, 'new edit');
  await deleteMobileProjectDraft(...scope, 'new edit');
  assert.equal(await loadMobileProjectDraft(...scope), null);
});

test('current folder remains usable offline during stalled cache reads, and unrelated folders stay hidden', async () => {
  const states: DirectoryState[] = [];
  const stalled = new Promise<null>(() => {});
  const params = {
    ...base,
    online: false,
    cache: () => readLocalPage(stalled, 5),
    lastSeen: folder,
    publish: (_: unknown, state: DirectoryState) => states.push(state),
  };
  await loadProjectFolder(params);
  assert.deepEqual(states, ['cached']);
  await loadProjectFolder({ ...params, relDir: 'West' });
  assert.equal(states.at(-1), 'unavailable');
});

test('a slow same-folder refresh never unmounts the last verified listing', async () => {
  const pending = Promise.withResolvers<typeof folder>();
  const states: Array<{ directory: unknown; state: DirectoryState }> = [];
  const request = loadProjectFolder({
    ...base,
    lastSeen: folder,
    network: () => pending.promise,
    publish: (directory, state) => states.push({ directory, state }),
  });
  assert.deepEqual(states, []);
  pending.resolve(folder);
  await request;
  assert.deepEqual(states, [{ directory: folder, state: 'ready' }]);
});

test('retain only a matching listing on transport loss and purge on denial', async () => {
  for (const code of ['TRANSPORT_CLOSED', 'ACL_FORBIDDEN']) {
    const states: Array<{ directory: unknown; state: DirectoryState }> = [];
    await loadProjectFolder({
      ...base,
      lastSeen: folder,
      network: async () => {
        throw Object.assign(new Error(code), { code });
      },
      publish: (directory, state) => states.push({ directory, state }),
    });
    assert.deepEqual(states, [
      code === 'TRANSPORT_CLOSED' ? { directory: folder, state: 'cached' } : { directory: null, state: 'failed' },
    ]);
  }
});

test('an incoming host edit must not advance the base of a dirty mobile draft', async () => {
  const first = { content: 'north', sha256: 'first' };
  const external = { content: 'north, updated', sha256: 'second' };
  const base = refreshedDraftBase(first, external, 'my edits', false);
  assert.equal(base.sha256, 'first');
  const key = ['device-1', 'canal', 'north/report.md'] as const;
  await persistMobileProjectEdit(...key, 'my edits', external.content, base.sha256);
  assert.equal((await loadMobileProjectDraft(...key))?.baseSha256, 'first');
  await persistMobileProjectEdit(...key, external.content, external.content, base.sha256);
  assert.equal(await loadMobileProjectDraft(...key), null);
  assert.equal(refreshedDraftBase(first, external, first.content, false), external);
  assert.equal(refreshedDraftBase(first, external, 'my edits', true), external);
  assert.equal(refreshedDraftBase(first, external, external.content, false), external);
});
