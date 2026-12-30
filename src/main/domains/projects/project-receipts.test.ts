import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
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
    const domain = createProjectsDomain(store, { dataRoot });
    return { domain, store };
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
