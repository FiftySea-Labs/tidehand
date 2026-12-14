import assert from 'node:assert/strict';
import test from 'node:test';
import { type KeyValueStorage, WorkspaceFrameCache, type WorkspaceMetaPatch } from './workspace-cache';

function createMemoryKv(): KeyValueStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
    listKeys: () => [...map.keys()],
  };
}

test('WorkspaceFrameCache persists syncRevision and syncAclVersion across cold restarts and clears them on wipeHost', async () => {
  const kv = createMemoryKv();
  const cache = new WorkspaceFrameCache(kv, () => 1_760_000_000_000);

  const patch = {
    bots: [{ id: 'bot-1', name: 'Helper' }],
    flows: [],
    syncRevision: 42,
    syncAclVersion: 7,
  } as WorkspaceMetaPatch & { syncRevision?: number; syncAclVersion?: number };

  const saved = (await cache.saveSkeleton('host-a', patch)) as
    | (Awaited<ReturnType<WorkspaceFrameCache['saveSkeleton']>> & {
        syncRevision?: number;
        syncAclVersion?: number;
      })
    | null;
  assert.ok(saved, 'saveSkeleton should return saved snapshot');
  assert.equal(saved.syncRevision, 42);
  assert.equal(saved.syncAclVersion, 7);

  // Fresh cache instance reading from the same backing store simulates cold launch.
  const coldCache = new WorkspaceFrameCache(kv, () => 1_760_000_001_000);
  const syncRead = coldCache.readSkeletonFastSync('host-a') as
    | (ReturnType<WorkspaceFrameCache['readSkeletonFastSync']> & {
        syncRevision?: number;
        syncAclVersion?: number;
      })
    | null;
  assert.ok(syncRead);
  assert.equal(syncRead.syncRevision, 42);
  assert.equal(syncRead.syncAclVersion, 7);

  // Updating other metadata fields without specifying sync cursor preserves the persisted cursor.
  await coldCache.saveSkeleton('host-a', { bots: [{ id: 'bot-1', name: 'Helper Updated' }] });
  const afterPartial = (await coldCache.readSkeletonFast('host-a')) as
    | (Awaited<ReturnType<WorkspaceFrameCache['readSkeletonFast']>> & {
        syncRevision?: number;
        syncAclVersion?: number;
      })
    | null;
  assert.ok(afterPartial);
  assert.equal(afterPartial.syncRevision, 42);
  assert.equal(afterPartial.syncAclVersion, 7);

  // Wiping host clears persisted cursor completely.
  await coldCache.wipeHost('host-a');
  const afterWipe = await coldCache.readSkeletonFast('host-a');
  assert.equal(afterWipe, null);
});
