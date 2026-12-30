import { createRemoteAclStore } from '../../remote/acl';
import { writeProjectManifest } from './manifest';
import assert from 'node:assert/strict';
import { mkdirSync, existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { STORE_TABLES } from '../../../shared/store-tables';
import { openWorkspace } from '../../storage/sqlite';
import { createProjectsDomain } from './index';

async function fixture(t: TestContext) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'receipts-db-'));
  const folder = mkdtempSync(join(tmpdir(), 'receipts-files-'));
  function start() {
    const store = openWorkspace(dataRoot);
    const aclStore = createRemoteAclStore(store);
    const domain = createProjectsDomain(store, { dataRoot, aclStore });
    return { domain, store, aclStore };
  }
  let host = start();
  function close() {
    host.domain.closeWatchers();
    host.store.close();
  }
  t.after(() => {
    close();
    for (const p of [folder, dataRoot]) rmSync(p, { recursive: true, force: true });
  });
  host.store.put(STORE_TABLES.bots, { id: 'bot', name: 'test', archived: false });
  const created = (await host.domain.handlers['projects.create']!({
    name: 'test',
    rootPath: folder,
    leadBotId: 'bot',
  })) as { project: { id: string } };
  async function call(action: string, args: Record<string, unknown> = {}) {
    return (await host.domain.handlers['projects.' + action]!({ projectId: created.project.id, ...args })) as Record<
      string,
      unknown
    >;
  }
  return {
    call,
    projectId: created.project.id,
    aclStore: host.aclStore,
    folder,
    restart() {
      close();
      host = start();
    },
  };
}

test('a committed creation and append survive restart, cannot be rebound and undo exactly once', async (t) => {
  const f = await fixture(t);
  const note = { kind: 'md', name: 'a.md', initialContent: '# Alpha\n\n## Next\n', clientMutationId: 'new-a' };
  const path = join(f.folder, note.name);
  const created = await f.call('files.createEntry', note);
  const change = {
    relPath: 'a.md',
    expectedSha256: created.sha256,
    content: '  text 📝',
    exactMarkdown: true,
    insertAt: 9,
    clientMutationId: 'insert',
  };
  const result = await f.call('files.append', change);
  assert.equal(readFileSync(path, 'utf8'), '# Alpha\n\n  text 📝\n\n## Next\n');
  f.restart();
  assert.equal((await f.call('files.createEntry', note)).replayed, true);
  assert.equal((await f.call('files.append', change)).deduplicated, true);
  assert.equal((await f.call('operations.status', { clientMutationId: 'insert' })).state, 'committed');
  await assert.rejects(f.call('files.append', { ...change, content: 'other' }), /FILE_CONFLICT/);
  const undo = { operationId: 'insert', expectedAfterVersion: result.sha256 };
  await assert.rejects(f.call('operations.undo', { ...undo, canWrite: false }), /FORBIDDEN/);
  await f.call('operations.undo', undo);
  assert.equal((await f.call('operations.undo', undo)).replayed, true);
  assert.equal(readFileSync(path, 'utf8'), note.initialContent);
});
test('a newer edit stops undo, and protected content never appears in history', async (t) => {
  const f = await fixture(t);
  const input = { relPath: 'b.md', content: 'private paragraph', clientMutationId: 'second' };
  const result = await f.call('files.append', input);
  const history = await f.call('operations.list');
  assert.ok(!JSON.stringify(history).includes(input.content));
  const path = join(f.folder, 'b.md');
  writeFileSync(path, 'new');
  await assert.rejects(
    f.call('operations.undo', { operationId: 'second', expectedAfterVersion: result.sha256 }),
    /FILE_CONFLICT/,
  );
  assert.equal(readFileSync(path, 'utf8'), 'new');
});

test('undo rechecks both the moved file and each rewritten link, preserving any external edit', async (t) => {
  const f = await fixture(t);
  mkdirSync(join(f.folder, 'Dest'));
  writeFileSync(join(f.folder, 'a.md'), '# Article');
  writeFileSync(join(f.folder, 'source.md'), '[Article](a.md)');
  const result = await f.call('files.move', {
    relPath: 'a.md',
    targetParentRelDir: 'Dest',
    targetName: 'Copy.md',
    batchId: 'batch',
  });
  assert.equal(result.newRelPath, 'Dest/Copy.md');
  assert.ok(result.undoUntil);
  const changes = readFileSync(join(f.folder, 'source.md'), 'utf8');
  assert.ok(changes.includes('Dest/Copy.md'));
  const undo = { operationId: result.operationId, expectedAfterVersion: result.sha256 };
  writeFileSync(join(f.folder, 'source.md'), changes + ' new edition');
  await assert.rejects(f.call('operations.undo', undo), /FILE_CONFLICT/);
  assert.ok(existsSync(join(f.folder, 'Dest', 'Copy.md')));
  writeFileSync(join(f.folder, 'source.md'), changes);
  await f.call('operations.undo', undo);
  assert.equal(readFileSync(join(f.folder, 'a.md'), 'utf8'), '# Article');
  assert.equal(readFileSync(join(f.folder, 'source.md'), 'utf8'), '[Article](a.md)');
  assert.equal((await f.call('operations.undo', undo)).replayed, true);
});
test('a changed subtree or reused name cannot be reverted over new work', async (t) => {
  const f = await fixture(t);
  mkdirSync(join(f.folder, 'interviews'));
  writeFileSync(join(f.folder, 'interviews', 'one.md'), 'original');
  const result = await f.call('files.rename', { relPath: 'interviews', newName: 'docs' });
  assert.ok(result.undoUntil);
  const undo = { operationId: result.operationId, expectedAfterVersion: result.sha256 };
  writeFileSync(join(f.folder, 'interviews'), 'new');
  await assert.rejects(f.call('operations.undo', undo), /FILE_ALREADY_EXISTS/);
  assert.equal(readFileSync(join(f.folder, 'interviews'), 'utf8'), 'new');
  writeFileSync(join(f.folder, 'docs', 'one.md'), 'edited');
  await assert.rejects(f.call('operations.undo', undo), /FILE_CONFLICT/);
});

test('templates replay the confirmed path, while a different request never silently reuses an existing file', async (t) => {
  const f = await fixture(t);
  writeProjectManifest(f.folder, {
    name: 'Writing',
    documentTemplates: [
      {
        id: 'note',
        label: 'Note',
        fileNameTemplate: '{{title}}.md',
        defaultDir: 'Notes',
        bodyTemplate: '# {{title}}',
        onExists: 'open_or_append',
      },
    ],
  });
  const params = { clientMutationId: 'offline-new', kind: 'md', templateId: 'note', name: 'Team' };
  const result = await f.call('files.createEntry', params);
  assert.equal(result.relPath, 'Notes/Team.md');
  f.restart();
  assert.equal((await f.call('files.createEntry', params)).replayed, true);
  await assert.rejects(f.call('files.createEntry', { ...params, clientMutationId: 'another' }), /FILE_ALREADY_EXISTS/);
  await assert.rejects(f.call('files.createEntry', { ...params, templateBody: 'Changed' }), /FILE_CONFLICT/);
});

test('receipt access tracks the authorization that created the operation', async (t) => {
  const f = await fixture(t);
  const save = (mode: 'view_only' | 'collaborate', id?: string) =>
    f.aclStore.savePrincipal({
      id,
      displayName: 'Reader',
      preset: 'family',
      projects: { grants: { [f.projectId]: mode } },
    });
  const user = save('collaborate');
  const origin = { source: 'remote', principalId: user.id };
  const input = { origin, clientMutationId: 'first' };
  const result = await f.call('files.append', { ...input, content: 'A', relPath: 'log.md' });
  assert.equal((await f.call('operations.status', input)).state, 'committed');
  assert.equal((await f.call('operations.status', { clientMutationId: 'first' })).state, 'unknown');
  save('view_only', user.id);
  await assert.rejects(f.call('operations.status', input), /FORBIDDEN/);
  await assert.rejects(f.call('operations.list', { origin }), /FORBIDDEN/);
  save('collaborate', user.id);
  assert.equal((await f.call('operations.status', input)).state, 'unknown');
  await assert.rejects(
    f.call('operations.undo', { origin, operationId: 'first', expectedAfterVersion: result.sha256 }),
    /FILE_CONFLICT/,
  );
});

test('moving Markdown never exposes a destructive single-sided undo in activity or RPC', async (t) => {
  const f = await fixture(t);
  const file = await f.call('files.createEntry', { kind: 'md', name: 'notes.md', initialContent: '## Topic\n' });
  const input = {
    expectedSha256: file.sha256,
    relPath: 'notes.md',
    exactMarkdown: true,
    insertAt: 9,
    content: 'Only copy',
    clientMutationId: 'move-text',
    moveIntent: true,
  };
  const result = await f.call('files.append', input);
  assert.equal(result.moveAccepted, true);
  assert.equal(result.undoUntil, undefined);
  const list = await f.call('operations.list');
  assert.equal((list.operations as Array<{ undoUntil?: number }>)[0]?.undoUntil, undefined);
  await assert.rejects(
    f.call('operations.undo', { operationId: result.operationId, expectedAfterVersion: result.sha256 }),
    /FILE_CONFLICT/,
  );
  await assert.rejects(f.call('files.append', { ...input, moveIntent: false }), /FILE_CONFLICT/);
  assert.ok(readFileSync(join(f.folder, 'notes.md'), 'utf8').includes('Only copy'));
});

test('a failed version comparison is definite and never returns an unwritten version', async (t) => {
  const f = await fixture(t);
  writeFileSync(join(f.folder, 'report.md'), 'changed');
  const clientMutationId = 'stale-version';
  await assert.rejects(
    f.call('files.write', { clientMutationId, relPath: 'report.md', expectedSha256: 'expired', content: 'wrong' }),
    /FILE_CONFLICT/,
  );
  assert.deepEqual(await f.call('operations.status', { clientMutationId }), { state: 'conflict' });
  assert.equal(readFileSync(join(f.folder, 'report.md'), 'utf8'), 'changed');
});

test('undoing a linked batch accepts only its own verified content restoration', async (t) => {
  const f = await fixture(t);
  const path = (file: string) => join(f.folder, file);
  mkdirSync(path('east'));
  const original = '[Link](./draft.md)\n';
  writeFileSync(path('article.md'), original);
  writeFileSync(path('draft.md'), 'Original draft');
  writeFileSync(path('east/draft.md'), 'Keep this');
  const move = (relPath: string, targetName?: string) =>
    f.call('files.move', { relPath, targetName, targetParentRelDir: 'east', batchId: 'selected' });
  const undo = (result: Record<string, unknown>) =>
    f.call('operations.undo', { operationId: result.operationId, expectedAfterVersion: result.sha256 });
  const one = await move('article.md');
  const two = await move('draft.md', 'draft (2).md');
  await undo(two);
  await undo(one);
  assert.equal(readFileSync(path('article.md'), 'utf8'), original);
  assert.equal(readFileSync(path('draft.md'), 'utf8'), 'Original draft');
  assert.equal(readFileSync(path('east/draft.md'), 'utf8'), 'Keep this');
  const again = await move('article.md');
  writeFileSync(path('east/article.md'), 'external change');
  await assert.rejects(undo(again), /FILE_CONFLICT/);
});
