import assert from 'node:assert/strict';
import test from 'node:test';
import type { KeyValueStorage } from '@tidehand/remote-protocol';
import { createProjectOfflineCache } from './projectOfflineCache';
import { createProjectOfflineQueueStore, isVisibleProjectWrite } from './projectOfflineQueue';

function createMemoryStorage(): KeyValueStorage {
  const map = new Map<string, string>();
  return {
    async getItem(key) {
      return map.get(key) ?? null;
    },
    async setItem(key, value) {
      map.set(key, value);
    },
    async removeItem(key) {
      map.delete(key);
    },
    async listKeys() {
      return [...map.keys()];
    },
  };
}

test('projectOfflineQueue persists mutations, recovers syncing on reload, handles conflict/transient errors, and cleans up on clearHost', async () => {
  const storage = createMemoryStorage();
  const cleanedEntries: string[] = [];
  const cleanedHosts: string[] = [];

  const queue = createProjectOfflineQueueStore({
    storage,
    onCleanupEntryFiles: (entry) => {
      cleanedEntries.push(entry.id);
    },
    onCleanupHostFiles: (hostId) => {
      cleanedHosts.push(hostId);
    },
  });

  const e1 = await queue.enqueue({
    hostId: 'host-1',
    principalId: 'owner',
    aclVersion: 3,
    projectId: 'prj-1',
    kind: 'append_note',
    relPath: '01-Daily/2026/2026-12/2026-12-22.md',
    content: 'Offline journal thought',
    sectionHeading: '### 22:15',
  });

  const e2 = await queue.enqueue({
    hostId: 'host-1',
    principalId: 'owner',
    aclVersion: 3,
    projectId: 'prj-1',
    kind: 'edit_file',
    relPath: '04-Chapters/ch01.md',
    content: 'Offline chapter edit',
    baseSha256: 'abc123',
  });

  assert.equal(queue.countPendingForHost('host-1'), 2);

  // Flush: e1 succeeds, e2 returns FILE_CONFLICT -> marked conflict (never silently discarded).
  const executed: string[] = [];
  await queue.flushHost(
    'host-1',
    async (entry) => {
      executed.push(entry.id);
      if (entry.id === e1.id) return { ok: true };
      if (entry.id === e2.id) return { ok: false, conflict: true, errorCode: 'FILE_CONFLICT' };
      return { ok: true };
    },
    { principalId: 'owner', aclVersion: 3 },
  );

  assert.deepEqual(executed, [e1.id, e2.id]);
  assert.deepEqual(cleanedEntries, [e1.id]);
  const remaining = queue.listForHost('host-1');
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0]!.id, e2.id);
  assert.equal(remaining[0]!.status, 'conflict');

  // Host revocation clears persisted entries & calls host cleanup hook.
  await queue.clearHost('host-1');
  assert.equal(queue.listForHost('host-1').length, 0);
  assert.deepEqual(cleanedHosts, ['host-1']);

  // Fail-closed: null fence skips flush; mismatched aclVersion marks failed with ACL_FORBIDDEN.
  await queue.enqueue({
    hostId: 'host-2',
    principalId: 'owner',
    aclVersion: 1,
    projectId: 'prj-1',
    kind: 'create_note',
    fileName: 'note.md',
    content: 'hi',
  });
  let ranWithNullFence = false;
  await queue.flushHost(
    'host-2',
    async () => {
      ranWithNullFence = true;
      return { ok: true };
    },
    null,
  );
  assert.equal(ranWithNullFence, false);
  await queue.flushHost(
    'host-2',
    async () => {
      ranWithNullFence = true;
      return { ok: true };
    },
    { principalId: 'owner', aclVersion: 2 },
  );
  assert.equal(ranWithNullFence, false);
  assert.equal(queue.listForHost('host-2')[0]?.status, 'failed');
  assert.equal(queue.listForHost('host-2')[0]?.lastErrorCode, 'ACL_FORBIDDEN');
});

test('projectOfflineCache stores fenced PDF metadata and wipes it immediately on aclVersion change', async () => {
  const storage = createMemoryStorage();
  const wipedHosts: string[] = [];
  const cache = createProjectOfflineCache({
    storage,
    onWipeHost: (hostId) => {
      wipedHosts.push(hostId);
    },
  });

  const fenceV1 = { hostId: 'host-1', principalId: 'owner', aclVersion: 1 };
  const sha = 'a'.repeat(64);
  const saved = await cache.savePdfMeta(fenceV1, 'prj-1', {
    file: {
      relPath: '01-Papers/attention.pdf',
      name: 'attention.pdf',
      ext: '.pdf',
      size: 1024,
      mtimeMs: 1000,
      binary: true,
      mimeType: 'application/pdf',
      capability: { relPath: '01-Papers/attention.pdf', tier: 'view_only', editable: false, aiReadOnly: true },
    },
    sha256: sha,
    localUri: 'file:///cache/tidehand-project-pdfs/host-1/owner/v1/aaa.pdf',
    bytes: 1024,
  });
  assert.equal(saved, true);

  const hit = await cache.readPdfMeta(fenceV1, 'prj-1', '01-Papers/attention.pdf');
  assert.ok(hit);
  assert.equal(hit.sha256, sha);
  assert.equal(hit.file.sha256, sha);

  // Security fence bump (aclVersion 1 -> 2) wipes PDF metadata and invokes host cleanup.
  const fenceV2 = { hostId: 'host-1', principalId: 'owner', aclVersion: 2 };
  const afterBump = await cache.readPdfMeta(fenceV2, 'prj-1', '01-Papers/attention.pdf');
  assert.equal(afterBump, null);
  assert.equal(wipedHosts.includes('host-1'), true);
});

test('100 committed project rows survive overflow, failed storage, retry and restart', async () => {
  const storage = createMemoryStorage();
  const cleaned: string[] = [];
  const queue = createProjectOfflineQueueStore({
    storage,
    onCleanupEntryFiles: (e) => {
      cleaned.push(e.id);
    },
  });
  const scope = { hostId: 'host', aclVersion: 2, principalId: 'user' };
  const row = (n: number) => ({
    ...scope,
    projectId: 'p' + (n % 2),
    kind: 'append_note' as const,
    relPath: 'log.md',
    content: String(n),
  });
  await Promise.all(Array.from({ length: 99 }, (_, i) => queue.enqueue(row(i + 1))));
  assert.equal(queue.countPendingForHost('host'), 99);
  await queue.enqueue({ ...row(100), kind: 'edit_file' });
  await assert.rejects(queue.enqueue(row(101)), { code: 'OUTBOX_FULL' });
  assert.deepEqual(cleaned, []);
  const write = storage.setItem;
  storage.setItem = async () => {
    throw new Error('write failed');
  };
  await assert.rejects(queue.enqueue({ ...row(102), kind: 'edit_file' }), /write failed/);
  assert.equal(queue.listForHost('host').at(-1)?.content, '100');
  storage.setItem = write;
  await queue.enqueue({ ...row(104), kind: 'edit_file' });
  const reloaded = createProjectOfflineQueueStore({ storage });
  const rows = await reloaded.loadHost('host');
  assert.deepEqual(
    rows.map((e) => e.content),
    [...Array.from({ length: 99 }, (_, i) => String(i + 1)), '104'],
  );
  const sent: string[] = [];
  await reloaded.flushHost(
    'host',
    async (entry) => {
      if (entry.seq === 1) return { ok: false, errorCode: 'INVALID_INPUT' };
      sent.push(entry.id);
      return { ok: true };
    },
    scope,
  );
  assert.equal(reloaded.countPendingForHost('host'), 1);
  assert.equal(reloaded.listForHost('host')[0]?.status, 'failed');
  assert.equal(await reloaded.retryEntry('host', rows[0]!.id), true);
  await reloaded.flushHost(
    'host',
    async (entry) => {
      sent.push(entry.id);
      return { ok: true };
    },
    scope,
  );
  assert.equal(sent.length, 100);
  assert.equal(new Set(sent).size, 100);
  assert.equal(reloaded.countPendingForHost('host'), 0);
});

test('project recovery is identity-scoped and cannot remove an in-flight row', async () => {
  const storage = createMemoryStorage();
  const queue = createProjectOfflineQueueStore({ storage });
  const scope = { hostId: 'host', principalId: 'user', aclVersion: 3 };
  const row = await queue.enqueue({
    ...scope,
    projectId: 'p1',
    kind: 'create_note',
    fileName: 'note.md',
    content: 'draft',
  });
  assert.equal(isVisibleProjectWrite(row, scope, 'p1'), true);
  assert.equal(isVisibleProjectWrite(row, scope, 'p2'), false);
  for (const patch of [{ hostId: 'other' }, { principalId: 'other' }, { aclVersion: 4 }]) {
    assert.equal(isVisibleProjectWrite(row, { ...scope, ...patch }, 'p1'), false);
  }
  await queue.flushHost(
    'host',
    async (entry) => {
      assert.equal(await queue.removeEntry('host', entry.id), false);
      return { ok: false, errorCode: 'PROJECT_ACCESS_DENIED' };
    },
    scope,
  );
  assert.equal(isVisibleProjectWrite(queue.listForHost('host')[0]!, scope, 'p1'), false);
  await queue.clearHost('host');
  await queue.enqueue({ ...scope, aclVersion: 4, kind: 'append_note', projectId: 'p2', content: 'new' });
  assert.deepEqual(
    queue.listForHost('host').map((e) => e.content),
    ['new'],
  );
});

test('project flush never sends a queued row deleted while the previous RPC was pending', async () => {
  const queue = createProjectOfflineQueueStore({ storage: createMemoryStorage() });
  const base = { hostId: 'host', principalId: 'user', aclVersion: 1, projectId: 'p1', kind: 'append_note' as const };
  const first = await queue.enqueue({ ...base, content: 'keep' });
  const second = await queue.enqueue({ ...base, content: 'remove' });
  const seen: string[] = [];
  await queue.flushHost(
    'host',
    async (entry) => {
      seen.push(entry.id);
      await queue.removeEntry('host', second.id);
      return { ok: true };
    },
    base,
  );
  assert.deepEqual(seen, [first.id]);
});

test('anonymous cleanup releases only confirmed, permanently inaccessible writes under the current fence', async () => {
  const storage = createMemoryStorage();
  const cleaned: string[] = [];
  const scope = { hostId: 'h', principalId: 'p', aclVersion: 2 };
  const open = () =>
    createProjectOfflineQueueStore({
      storage,
      onCleanupEntryFiles: (entry) => {
        cleaned.push(entry.id);
      },
    });
  let queue = open();
  for (let i = 0; i < 100; i++)
    await queue.enqueue({
      ...scope,
      projectId: 'old',
      kind: 'share_drop',
      files: [
        {
          id: 'a',
          name: 'secret',
          mimeType: 'text/plain',
          persistedUri: 'file:///secret',
        },
      ],
    });
  await queue.flushHost(
    'h',
    async (e) => ({ ok: false, errorCode: e.seq % 2 ? 'PROJECT_ACCESS_DENIED' : 'SENSITIVE_PATH_BLOCKED' }),
    scope,
  );
  queue = open();
  await queue.loadHost('h');
  await assert.rejects(queue.ensureCapacity('h'), { code: 'OUTBOX_FULL' });
  assert.equal(queue.listForHost('h').filter((e) => isVisibleProjectWrite(e, scope, 'old')).length, 0);
  const ids = queue.inaccessibleIds(scope);
  assert.equal(ids.length, 100);
  assert.deepEqual(queue.inaccessibleIds({ ...scope, principalId: 'stranger' }), []);
  assert.deepEqual(queue.inaccessibleIds({ ...scope, aclVersion: 3 }), []);
  assert.equal(await queue.removeInaccessible(scope, ids, () => false), 0);
  assert.equal(await queue.removeInaccessible({ ...scope, aclVersion: 3 }, ids, () => true), 0);
  assert.equal(await queue.removeInaccessible(scope, ids.slice(1), () => true), 99);
  assert.equal(cleaned.length, 99);
  await queue.enqueue({ ...scope, projectId: 'new', kind: 'create_note', content: 'other' });
  await queue.flushHost('h', async () => ({ ok: false, errorCode: 'PROJECT_LOCKED' }), scope);
  assert.equal(await queue.removeInaccessible(scope, ids, () => true), 1);
  assert.equal(cleaned.length, 100);
  queue = open();
  await queue.loadHost('h');
  assert.deepEqual(queue.inaccessibleIds(scope), []);
  assert.deepEqual(
    queue.listForHost('h').map((e) => e.content),
    ['other'],
  );
});

const fence = { hostId: 'h1', principalId: 'member', aclVersion: 4 };
const createInput = {
  ...fence,
  projectId: 'p',
  kind: 'create_note' as const,
  fileName: 'first.md',
  parentRelDir: 'notes',
  content: 'a',
};

test('continued drafts retain one slot, rotate mutation IDs and resolve name conflicts without overwriting', async () => {
  const storage = createMemoryStorage();
  let queue = createProjectOfflineQueueStore({ storage });
  const first = await queue.enqueue(createInput);
  for (let n = 0; n < 99; n++) await queue.enqueue({ ...createInput, template: { id: 'daily', kind: 'md' } });
  await assert.rejects(
    queue.revise(first, { content: 'locked' }, () => false),
    /ACCESS_REVOKED/,
  );
  const second = await queue.revise(first, { content: 'b' }, () => true);
  assert.notEqual(first.clientMutationId, second.clientMutationId);
  assert.equal(second.id, first.id);
  queue = createProjectOfflineQueueStore({ storage });
  const rows = await queue.loadHost(fence.hostId);
  assert.equal(rows.length, 100);
  assert.equal(rows[0]?.content, 'b');
  await queue.flushHost(fence.hostId, async () => ({ ok: false, errorCode: 'FILE_ALREADY_EXISTS' }), fence);
  const collision = queue.listForHost(fence.hostId)[0]!;
  assert.equal(collision.status, 'conflict');
  assert.equal(await queue.retryEntry(fence.hostId, collision.id), false);
  const renamed = await queue.revise(collision, { name: 'other' }, () => true);
  assert.equal(renamed.fileName, 'other.md');
  assert.equal(renamed.content, 'b');
  await queue.flushHost(fence.hostId, async () => ({ ok: true, relPath: 'notes/other.md', sha256: 's' }), fence);
  assert.equal(queue.countPendingForHost(fence.hostId), 99);
  assert.deepEqual(
    queue.listRecent(fence, 'p').map((e) => e.relPath),
    ['notes/other.md'],
  );
  assert.deepEqual(queue.listRecent({ ...fence, principalId: 'other' }, 'p'), []);
  await queue.history(fence, 'p', { enabled: false }, () => true);
  await queue.history(fence, 'p', { record: { relPath: 'notes/x.md' } }, () => true);
  assert.deepEqual(queue.listRecent(fence, 'p'), []);
});

test('a lost acknowledgement can only query status, including after a second crash while updating the local index', async () => {
  const { projectReplayExecutor } = await import('./projectOfflineReplay');
  const storage = createMemoryStorage();
  let queue = createProjectOfflineQueueStore({ storage });
  const entry = await queue.enqueue(createInput);
  const calls: string[] = [];
  const rpc = {
    invoke: async (action: string, input: { clientMutationId: string }) => {
      calls.push(action);
      assert.equal(input.clientMutationId, entry.clientMutationId);
      if (action === 'projects.files.createEntry') throw Object.assign(new Error('timeout'), { code: 'RPC_TIMEOUT' });
      return { state: 'committed', relPath: 'notes/first.md', sha256: 'a' };
    },
  };
  const executor = projectReplayExecutor(rpc as never, ['projects-v1', 'project-write-receipts-v1'], async () => {
    throw new Error('Unexpected upload');
  });
  await queue.flushHost(fence.hostId, executor, fence);
  assert.equal(queue.listForHost('h1')[0]?.status, 'checking');
  const write = storage.setItem;
  storage.setItem = async (key, value) => {
    if (!JSON.parse(value).entries.length) throw new Error('Storage unavailable');
    return write(key, value);
  };
  await assert.rejects(queue.flushHost(fence.hostId, executor, fence), /Storage unavailable/);
  storage.setItem = write;
  queue = createProjectOfflineQueueStore({ storage });
  await queue.flushHost(fence.hostId, executor, fence);
  assert.deepEqual(calls, ['projects.files.createEntry', 'projects.operations.status', 'projects.operations.status']);
  assert.equal(queue.countPendingForHost(fence.hostId), 0);
  assert.equal(queue.listRecent(fence, 'p')[0]?.relPath, 'notes/first.md');
});

test('in-flight edits wait for the previous receipt and use the verified host version', async () => {
  const queue = createProjectOfflineQueueStore({ storage: createMemoryStorage() });
  const initial = await queue.enqueue(createInput);
  const firstId = initial.clientMutationId;
  let calls = 0;
  await queue.flushHost(
    fence.hostId,
    async (snapshot) => {
      if (!calls++) {
        await queue.revise(initial, { content: 'after' }, () => true);
        assert.equal(snapshot.content, 'a');
        return { ok: true, relPath: 'notes/first.md', sha256: 'one' };
      }
      assert.equal(snapshot.kind, 'edit_file');
      assert.equal(snapshot.content, 'after');
      assert.equal(snapshot.baseSha256, 'one');
      assert.notEqual(snapshot.clientMutationId, firstId);
      return { ok: true, relPath: 'notes/first.md', sha256: 'two' };
    },
    fence,
  );
  assert.equal(calls, 2);
  assert.equal(queue.countPendingForHost('h1'), 0);
  assert.equal(queue.listRecent(fence, 'p').length, 1);
  assert.equal(queue.listRecent(fence, 'p')[0]?.sha256, 'two');
});

test('an interrupted legacy append and partially uploaded share never replay automatically', async () => {
  const { projectReplayExecutor } = await import('./projectOfflineReplay');
  const storage = createMemoryStorage();
  let queue = createProjectOfflineQueueStore({ storage });
  await queue.enqueue({ ...createInput, kind: 'append_note', relPath: 'daily.md' });
  await queue.enqueue({
    ...createInput,
    kind: 'share_drop',
    files: [{ id: 'id', name: 'a', mimeType: 'audio/mp4', persistedUri: 'file:///a' }],
  });
  await queue.flushHost(
    'h1',
    async (entry, _, checkpoint) => {
      if (entry.kind === 'share_drop') await checkpoint(['a']);
      return { ok: false, checking: true };
    },
    fence,
  );
  queue = createProjectOfflineQueueStore({ storage });
  let calls = 0;
  const executor = projectReplayExecutor(
    { invoke: async () => calls++ } as never,
    ['projects-v1', 'projects-v5'],
    async () => {
      calls++;
      return { ok: true };
    },
  );
  await queue.flushHost('h1', executor, fence);
  assert.equal(calls, 0);
  assert.deepEqual(
    queue.listForHost('h1').map((e) => e.status),
    ['checking', 'checking'],
  );
  assert.deepEqual(queue.listForHost('h1')[1]?.uploadedPaths, ['a']);
});

test('a save after the editor opened and the original upload finished uses its matching receipt even with history disabled', async () => {
  const queue = createProjectOfflineQueueStore({ storage: createMemoryStorage() });
  await queue.history(fence, 'p', { enabled: false }, () => true);
  const edited = await queue.enqueue(createInput);
  await queue.flushHost('h1', async () => ({ ok: true, relPath: 'notes/first.md', sha256: 'version' }), fence);
  assert.deepEqual(queue.listRecent(fence, 'p'), []);
  assert.ok(queue.hasSettled(edited));
  const saved = await queue.revise(edited, { content: 'next' }, () => true);
  assert.equal(saved.kind, 'edit_file');
  assert.equal(saved.baseSha256, 'version');
  assert.equal(saved.content, 'next');
  assert.equal(queue.hasSettled(edited), false);
  await assert.rejects(queue.revise(edited, { content: 'stale' }, () => true));
});

test('template-backed notes wait for explicit confirmation, then use a fresh mutation id and never request append', async () => {
  const { projectReplayExecutor } = await import('./projectOfflineReplay');
  const queue = createProjectOfflineQueueStore({ storage: createMemoryStorage() });
  const draft = await queue.enqueue({ ...createInput, template: { id: 'weekly', kind: 'md' } });
  const rpc = {
    invoke: async (action: string, input: Record<string, unknown>) => {
      assert.equal(action, 'projects.files.createEntry');
      assert.equal(input.templateId, 'weekly');
      assert.equal(input.onExists, undefined);
      assert.notEqual(input.clientMutationId, draft.clientMutationId);
      return { operationId: input.clientMutationId, relPath: 'weekly.md', sha256: 'version' };
    },
  };
  const executor = projectReplayExecutor(rpc as never, ['projects-v1', 'project-write-receipts-v1'], async () => {
    throw new Error('Unexpected upload');
  });
  await queue.flushHost('h1', executor, fence);
  assert.equal(queue.listForHost('h1')[0]?.status, 'paused');
  assert.equal(await queue.retryEntry('h1', draft.id), false);
  await queue.revise(draft, { submitTemplate: true }, () => true);
  await queue.flushHost('h1', executor, fence);
  assert.equal(queue.listRecent(fence, 'p')[0]?.relPath, 'weekly.md');
});

test('expired attempted writes are checked instead of replayed even after manual retry', async () => {
  const { projectReplayExecutor } = await import('./projectOfflineReplay');
  let now = 1;
  const queue = createProjectOfflineQueueStore({ storage: createMemoryStorage(), now: () => now });
  const draft = await queue.enqueue({ ...createInput, kind: 'append_note', relPath: 'daily.md' });
  await queue.flushHost('h1', async () => ({ ok: false, errorCode: 'INVALID_FIELD' }), fence);
  now += 31 * 86400000;
  assert.equal(await queue.retryEntry('h1', draft.id), true);
  const calls: string[] = [];
  const executor = projectReplayExecutor(
    {
      invoke: async (action: string) => {
        calls.push(action);
        return { state: 'unknown' };
      },
    } as never,
    ['projects-v1', 'projects-v5', 'project-write-receipts-v1'],
    async () => {
      throw new Error('unexpected upload');
    },
  );
  await queue.flushHost('h1', executor, fence);
  assert.deepEqual(calls, ['projects.operations.status']);
  assert.equal(queue.listForHost('h1')[0]?.status, 'checking');
});
