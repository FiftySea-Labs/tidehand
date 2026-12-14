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

test('WorkspaceFrameCache persists syncRevision, syncAclVersion, and syncEpoch across cold restarts and clears them on wipeHost', async () => {
  const kv = createMemoryKv();
  const cache = new WorkspaceFrameCache(kv, () => 1_760_000_000_000);

  const patch: WorkspaceMetaPatch = {
    bots: [{ id: 'bot-1', name: 'Helper' }],
    flows: [],
    syncRevision: 42,
    syncAclVersion: 7,
    syncEpoch: 'epoch-host-a-1',
  };

  const saved = await cache.saveSkeleton('host-a', patch);
  assert.ok(saved, 'saveSkeleton should return saved snapshot');
  assert.equal(saved.syncRevision, 42);
  assert.equal(saved.syncAclVersion, 7);
  assert.equal(saved.syncEpoch, 'epoch-host-a-1');

  // Fresh cache instance reading from the same backing store simulates cold launch.
  const coldCache = new WorkspaceFrameCache(kv, () => 1_760_000_001_000);
  const syncRead = coldCache.readSkeletonFastSync('host-a');
  assert.ok(syncRead);
  assert.equal(syncRead.syncRevision, 42);
  assert.equal(syncRead.syncAclVersion, 7);
  assert.equal(syncRead.syncEpoch, 'epoch-host-a-1');

  // Updating other metadata fields without specifying sync cursor preserves the persisted cursor + epoch.
  await coldCache.saveSkeleton('host-a', { bots: [{ id: 'bot-1', name: 'Helper Updated' }] });
  const afterPartial = await coldCache.readSkeletonFast('host-a');
  assert.ok(afterPartial);
  assert.equal(afterPartial.syncRevision, 42);
  assert.equal(afterPartial.syncAclVersion, 7);
  assert.equal(afterPartial.syncEpoch, 'epoch-host-a-1');

  // Saving a newer syncRevision without syncEpoch (e.g. legacy host without epoch support) must drop stale syncEpoch.
  await coldCache.saveSkeleton('host-a', { syncRevision: 43, syncAclVersion: 7 });
  const afterLegacy = await coldCache.readSkeletonFast('host-a');
  assert.ok(afterLegacy);
  assert.equal(afterLegacy.syncRevision, 43);
  assert.equal(afterLegacy.syncEpoch, undefined);

  // Wiping host clears persisted cursor completely.
  await coldCache.wipeHost('host-a');
  const afterWipe = await coldCache.readSkeletonFast('host-a');
  assert.equal(afterWipe, null);
});
