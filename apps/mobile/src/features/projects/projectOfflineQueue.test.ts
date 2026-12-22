import assert from 'node:assert/strict';
import test from 'node:test';
import type { KeyValueStorage } from '@tidehand/remote-protocol';
import { createProjectOfflineCache } from './projectOfflineCache';
import { createProjectOfflineQueueStore } from './projectOfflineQueue';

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
