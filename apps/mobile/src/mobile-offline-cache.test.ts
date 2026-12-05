import assert from 'node:assert/strict';
import test from 'node:test';
import {
  UNIFIED_INBOX_SCHEMA_VERSION,
  WorkspaceFrameCache,
  type KeyValueStorage,
  type UnifiedInboxSnapshot,
} from '@tidehand/remote-protocol';
import {
  buildWorkspaceMetaPatch,
  createDebouncedMetaPersister,
  projectMetaSnapshotToMobileState,
} from './features/cache/workspaceCacheBridge';
import { createMobileDraftStore, makeBotDraftKey, makeGroupDraftKey } from './features/composer/draftStore';
import { partitionMobileRoster } from './features/groups/rosterLayout';
import { useRosterPrefsStore } from './features/groups/rosterPrefsStore';
import { createEncryptedKeyValueStorage } from './transport/encryptedStorage';
import { createEncryptedMmkvStorage, createPlainMmkvStorage, type MmkvInstanceLike } from './transport/mmkvStorage';
import type { SecretStorageAdapter } from './transport/secureStore';

function createFakeMmkvRegistry() {
  const stores = new Map<string, { encryptionKey?: string; data: Map<string, string> }>();
  const factory = (config: { id: string; encryptionKey?: string }): MmkvInstanceLike => {
    let entry = stores.get(config.id);
    if (!entry) {
      entry = { encryptionKey: config.encryptionKey, data: new Map<string, string>() };
      stores.set(config.id, entry);
    } else if (entry.encryptionKey !== config.encryptionKey) {
      throw new Error('MMKV encryption key mismatch');
    }
    const map = entry.data;
    return {
      getString: (k) => map.get(k),
      set: (k, v) => {
        map.set(k, v);
      },
      delete: (k) => {
        map.delete(k);
      },
      getAllKeys: () => [...map.keys()],
      clearAll: () => {
        map.clear();
      },
      contains: (k) => map.has(k),
    };
  };
  return { stores, factory };
}

function createMemoryKv(): KeyValueStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
    listKeys: () => [...map.keys()],
  };
}

function createMemorySecrets(): SecretStorageAdapter & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItemSync: (k) => map.get(k) ?? null,
    async getItemAsync(k) {
      return map.get(k) ?? null;
    },
    async setItemAsync(k, v) {
      map.set(k, v);
    },
    async deleteItemAsync(k) {
      map.delete(k);
    },
  };
}

test('MMKV encrypted storage enforces <=16-byte key, migrates legacy FileKV, and enables sync frame-0 reads', async () => {
  const registry = createFakeMmkvRegistry();
  const secrets = createMemorySecrets();
  const legacyRaw = createMemoryKv();
  const legacyEncrypted = createEncryptedKeyValueStorage({ inner: legacyRaw, secrets });

  // Seed legacy encrypted file entry before MMKV exists.
  await legacyEncrypted.setItem('tidehand:workspace-meta:v2:host-1', JSON.stringify({ hello: 'legacy' }));
  assert.equal(legacyRaw.map.has('tidehand:workspace-meta:v2:host-1'), true);

  const mmkvStorage = createEncryptedMmkvStorage({
    id: 'tidehand.cache.v1',
    secrets,
    legacyFallback: legacyEncrypted,
    factory: registry.factory,
  });

  // First async read migrates legacy key into encrypted MMKV and deletes legacy copy.
  const migrated = await mmkvStorage.getItem('tidehand:workspace-meta:v2:host-1');
  assert.equal(migrated, JSON.stringify({ hello: 'legacy' }));
  assert.equal(legacyRaw.map.has('tidehand:workspace-meta:v2:host-1'), false);

  // Verify MMKV key stored in Keychain obeys MMKV C++ 16-byte limit.
  const storedKey = secrets.map.get('tidehand.mobile.mmkvKey.v1');
  assert.ok(storedKey);
  assert.ok(storedKey.length > 0 && storedKey.length <= 16);

  // Subsequent cold-start reads via a fresh wrapper succeed synchronously on frame 0.
  const secondBoot = createEncryptedMmkvStorage({
    id: 'tidehand.cache.v1',
    secrets,
    legacyFallback: legacyEncrypted,
    factory: registry.factory,
  });
  assert.equal(secondBoot.getItemSync('tidehand:workspace-meta:v2:host-1'), JSON.stringify({ hello: 'legacy' }));
});

test('EncryptedKeyValueStorage v2 binds AAD to key and self-heals tampered/transplanted ciphertext', async () => {
  const raw = createMemoryKv();
  const secrets = createMemorySecrets();
  const enc = createEncryptedKeyValueStorage({ inner: raw, secrets });

  await enc.setItem('tidehand:workspace-pages:v2:host-a', '{"ok":true}');
  const rawEnvelope = raw.map.get('tidehand:workspace-pages:v2:host-a')!;
  assert.equal(JSON.parse(rawEnvelope).v, 2);

  // Transplant host-a ciphertext onto host-b key -> AAD mismatch must reject and self-heal delete.
  raw.map.set('tidehand:workspace-pages:v2:host-b', rawEnvelope);
  assert.equal(await enc.getItem('tidehand:workspace-pages:v2:host-b'), null);
  assert.equal(raw.map.has('tidehand:workspace-pages:v2:host-b'), false);

  // Original host-a entry remains intact and decryptable.
  assert.equal(await enc.getItem('tidehand:workspace-pages:v2:host-a'), '{"ok":true}');
});

test('Offline cold-start hydration restores BOT groups, pins, group chats, Flow groups, ACL, and collapsed state before Relay connects', async () => {
  const registry = createFakeMmkvRegistry();
  const secrets = createMemorySecrets();
  const legacyFiles = createMemoryKv();
  const metaStorage = createEncryptedMmkvStorage({
    id: 'tidehand.cache.v1',
    secrets,
    legacyFallback: createEncryptedKeyValueStorage({ inner: legacyFiles, secrets }),
    factory: registry.factory,
  });
  const pagesStorage = createEncryptedKeyValueStorage({ inner: createMemoryKv(), secrets });
  const cache = new WorkspaceFrameCache(metaStorage, () => 1_760_000_000_000, pagesStorage);

  const inbox: UnifiedInboxSnapshot = {
    schemaVersion: UNIFIED_INBOX_SCHEMA_VERSION,
    revision: 2,
    generatedAt: 1_760_000_000_000,
    counts: { decide: 1, fix: 1, suggest: 0, actionable: 2, totalPending: 2, unread: 1 },
    items: [],
    unreadConversations: [],
    resolved: [],
  };

  const patch = buildWorkspaceMetaPatch({
    bots: [
      { id: 'b-1', name: 'Architect', groupId: 'g-work', updatedAt: 500 },
      { id: 'b-2', name: 'PinnedHelper', groupId: 'g-work', updatedAt: 400 },
      { id: 'b-3', name: 'Personal', updatedAt: 300 },
    ],
    botGroups: [{ id: 'g-work', version: 1, name: 'Work', order: 0 }],
    flowGroups: [{ id: 'fg-1', version: 1, name: 'Reports', order: 0, createdAt: 100, updatedAt: 100 }],
    sidebarPrefs: {
      id: 'default',
      version: 2,
      sortMode: 'recent',
      pins: [{ kind: 'bot', id: 'b-2' }],
      itemOrder: [],
    },
    groupChats: [
      {
        id: 'gc-1',
        version: 1,
        name: 'Design Review',
        groupId: 'g-work',
        memberBotIds: ['b-1', 'b-2'],
        leadBotId: 'b-1',
        defaultResponder: 'lead',
        lastActivityAt: 600,
      },
    ],
    flows: [
      {
        id: 'f-1',
        version: 1,
        name: 'Weekly Digest',
        groupId: 'fg-1',
        steps: [{ id: 's1', instruction: 'collect' }],
        latestRunStatus: 'succeeded',
      },
    ],
    schedules: [
      {
        id: 'sch-1',
        version: 1,
        name: 'Weekly Digest',
        mode: 'flow',
        targetId: 'f-1',
        enabled: true,
        frequency: 'daily',
        time: '09:00',
      },
    ],
    effectiveAcl: {
      aclVersion: 3,
      preset: 'family',
      isOwner: false,
      principalId: 'guest-1',
      displayName: 'Family Member',
      botModes: { 'b-1': 'chat_shared' },
      flowModes: {},
      capabilities: {
        canApproveTools: 'none',
        workspaceBrowseAndDiff: false,
        workspaceApplyUndo: false,
        artifactDownload: false,
        attachmentUpload: false,
        canSelectBotModel: false,
        canToggleSchedules: false,
      },
    },
    hostCapabilities: new Set(['sync-v1', 'bot-groups-v1', 'flow-groups-v1']),
    hostSummary: { botCount: 3, flowCount: 1, hostVersion: '0.1.0', platform: 'darwin' },
    inboxSnapshot: inbox,
    language: 'zh-CN',
  });

  await cache.saveSkeleton('host-mac', patch);

  // Cold-start synchronous read BEFORE any Relay connection exists.
  const coldMeta = cache.readSkeletonFastSync('host-mac');
  assert.ok(coldMeta);
  const hydrated = projectMetaSnapshotToMobileState(coldMeta);

  // Verify roster partitioning immediately renders groups, pins, and group chats offline.
  const roster = partitionMobileRoster({
    bots: hydrated.bots,
    groupChats: hydrated.groupChats,
    botGroups: hydrated.botGroups,
    sidebarPrefs: hydrated.sidebarPrefs,
    ownerAccess: false,
  });
  assert.equal(roster.hasGroups, true);
  assert.equal(roster.pinnedEntries.length, 1);
  assert.equal(roster.pinnedEntries[0]?.id, 'b-2');
  assert.equal(roster.groupedSections.length, 1);
  assert.equal(roster.groupedSections[0]?.group.name, 'Work');
  assert.equal(roster.groupedSections[0]?.items.length, 2); // gc-1 + b-1
  assert.equal(roster.ungroupedEntries.length, 1);
  assert.equal(roster.ungroupedEntries[0]?.id, 'b-3');
  assert.equal(hydrated.flowGroups[0]?.name, 'Reports');
  assert.equal(hydrated.flows[0]?.cachedStepCount, 1);
  assert.equal(hydrated.effectiveAcl?.isOwner, false);
  assert.equal(hydrated.hostSummary?.activeRunCount, 0);
  assert.equal(hydrated.inboxSnapshot?.counts.actionable, 2);
});

test('RosterPrefsStore isolates collapsed groups per host, persists in MMKV, and prunes deleted groups', async () => {
  const registry = createFakeMmkvRegistry();
  const prefsStorage = createPlainMmkvStorage({ id: 'tidehand.prefs.v1', factory: registry.factory });

  await useRosterPrefsStore.getState().hydrateHost('host-1', prefsStorage);
  useRosterPrefsStore.getState().toggleBotGroupCollapsed('g-keep', prefsStorage);
  useRosterPrefsStore.getState().toggleBotGroupCollapsed('g-deleted', prefsStorage);
  useRosterPrefsStore.getState().toggleFlowGroupCollapsed('fg-1', prefsStorage);

  // Switching to host-2 starts clean without leaking host-1 collapse state.
  await useRosterPrefsStore.getState().hydrateHost('host-2', prefsStorage);
  assert.deepEqual(useRosterPrefsStore.getState().collapsedBotGroupIds, {});

  // Switching back to host-1 restores synchronously via MMKV.
  assert.equal(useRosterPrefsStore.getState().hydrateHostSync('host-1', prefsStorage), true);
  assert.equal(useRosterPrefsStore.getState().collapsedBotGroupIds['g-keep'], true);
  assert.equal(useRosterPrefsStore.getState().collapsedBotGroupIds['g-deleted'], true);
  assert.equal(useRosterPrefsStore.getState().collapsedFlowGroupIds['fg-1'], true);

  // Pruning removes deleted groups while retaining active ones.
  useRosterPrefsStore.getState().pruneGroups('host-1', ['g-keep'], ['fg-1'], prefsStorage);
  assert.equal(useRosterPrefsStore.getState().collapsedBotGroupIds['g-keep'], true);
  assert.equal(useRosterPrefsStore.getState().collapsedBotGroupIds['g-deleted'], undefined);

  await useRosterPrefsStore.getState().clearAll(prefsStorage);
  assert.deepEqual(useRosterPrefsStore.getState().collapsedBotGroupIds, {});
});

test('DraftStore & DebouncedMetaPersister deduplicate writes, flush immediately, and cancel cleanly on host wipe', async () => {
  const registry = createFakeMmkvRegistry();
  const secrets = createMemorySecrets();
  const encryptedMmkv = createEncryptedMmkvStorage({
    id: 'tidehand.cache.v1',
    secrets,
    legacyFallback: createMemoryKv(),
    factory: registry.factory,
  });

  const drafts = createMobileDraftStore(() => encryptedMmkv);
  const botKey = makeBotDraftKey('b-1', 's-1');
  const groupKey = makeGroupDraftKey('gc-1', 'gs-1');
  drafts.setDraft('host-1', botKey, 'hello draft');
  drafts.setDraft('host-1', groupKey, 'group draft');
  await drafts.flushAll();

  const draftsReloaded = createMobileDraftStore(() => encryptedMmkv);
  await draftsReloaded.hydrateHost('host-1');
  assert.equal(draftsReloaded.getDraft('host-1', botKey), 'hello draft');
  assert.equal(draftsReloaded.getDraft('host-1', groupKey), 'group draft');
  assert.equal(draftsReloaded.getDraft('host-2', botKey), '');

  await draftsReloaded.wipeHost('host-1');
  assert.equal(draftsReloaded.getDraft('host-1', botKey), '');

  // Debounced persister deduplicates identical patches and cancels on host removal.
  let saveCalls = 0;
  const kv = createMemoryKv();
  const countedKv: KeyValueStorage = {
    getItem: (k) => kv.getItem(k),
    setItem: (k, v) => {
      saveCalls += 1;
      return kv.setItem(k, v);
    },
    removeItem: (k) => kv.removeItem(k),
  };
  const cache = new WorkspaceFrameCache(countedKv, () => 1_760_000_000_000);
  const persister = createDebouncedMetaPersister(cache, 50);

  persister.schedule('host-1', () => ({ bots: [{ id: 'b1', name: 'A' }], botGroups: [] }));
  await persister.flushHost('host-1');
  assert.equal(saveCalls, 1);

  // Identical payload must be skipped via content signature deduplication.
  persister.schedule('host-1', () => ({ bots: [{ id: 'b1', name: 'A' }], botGroups: [] }));
  await persister.flushHost('host-1');
  assert.equal(saveCalls, 1);

  // Canceling before flush prevents write.
  persister.schedule('host-1', () => ({ bots: [{ id: 'b1', name: 'B' }], botGroups: [] }));
  persister.cancelHost('host-1');
  await persister.flushAll();
  assert.equal(saveCalls, 1);
});
