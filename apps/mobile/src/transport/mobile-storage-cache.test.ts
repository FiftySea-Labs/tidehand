import assert from 'node:assert/strict';
import test from 'node:test';
import type { KeyValueStorage } from '@tidehand/remote-protocol';
import { createEncryptedKeyValueStorage } from './encryptedStorage';
import {
  clearPersistentFileStorageMemoryCache,
  createBoundedFileKeyValueStorage,
  decodeKnownFileNameToKey,
  FILE_KV_MEMORY_CACHE_MAX_BYTES,
  FILE_KV_MEMORY_CACHE_MAX_ENTRIES,
  FILE_KV_MEMORY_CACHE_MAX_SINGLE_ENTRY_BYTES,
  getPersistentFileStorageMemoryStats,
  LEGACY_ENCRYPTED_CACHE_PREFIXES,
  LEGACY_ENCRYPTED_META_PREFIXES,
  safeFileKvName,
  type FileKeyValueFsAdapter,
} from './fileKeyValueStorage';
import {
  createEncryptedMmkvStorage,
  createPlainMmkvStorage,
  MMKV_LEGACY_MIGRATED_SENTINEL_KEY,
  type MmkvInstanceLike,
} from './mmkvStorage';
import type { SecretStorageAdapter } from './secureStore';

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeFileSystem(hooks?: {
  onWrite?: (uri: string, contents: string) => Promise<void> | void;
  onRead?: (uri: string) => Promise<void> | void;
}) {
  const files = new Map<string, string>();
  let readCalls = 0;
  let writeCalls = 0;
  let deleteCalls = 0;
  const fs: FileKeyValueFsAdapter = {
    documentDirectory: 'file:///sandbox/',
    async makeDirectoryAsync() {},
    async getInfoAsync(uri) {
      return { exists: files.has(uri) };
    },
    async readAsStringAsync(uri) {
      readCalls += 1;
      if (hooks?.onRead) await hooks.onRead(uri);
      const val = files.get(uri);
      if (val === undefined) throw new Error(`ENOENT: ${uri}`);
      return val;
    },
    async writeAsStringAsync(uri, contents) {
      writeCalls += 1;
      if (hooks?.onWrite) await hooks.onWrite(uri, contents);
      files.set(uri, contents);
    },
    async deleteAsync(uri) {
      deleteCalls += 1;
      files.delete(uri);
    },
    async moveAsync({ from, to }) {
      const val = files.get(from);
      if (val === undefined) throw new Error(`ENOENT move: ${from}`);
      files.delete(from);
      files.set(to, val);
    },
    async readDirectoryAsync(dir) {
      const names: string[] = [];
      for (const uri of files.keys()) {
        if (uri.startsWith(dir)) names.push(uri.slice(dir.length));
      }
      return names;
    },
  };
  return {
    fs,
    files,
    getCounts: () => ({ readCalls, writeCalls, deleteCalls }),
  };
}

function createFakeMmkvRegistry(options?: {
  shouldFailSet?: (id: string, key: string) => boolean;
  shouldFailDelete?: (id: string, key: string) => boolean;
}) {
  const stores = new Map<string, Map<string, string>>();
  const factory = (config: { id: string; encryptionKey?: string }): MmkvInstanceLike => {
    let map = stores.get(config.id);
    if (!map) {
      map = new Map<string, string>();
      stores.set(config.id, map);
    }
    return {
      getString: (k) => map!.get(k),
      set: (k, v) => {
        if (options?.shouldFailSet?.(config.id, k)) {
          throw new Error(`MMKV disk full on set(${k})`);
        }
        map!.set(k, v);
      },
      delete: (k) => {
        if (options?.shouldFailDelete?.(config.id, k)) {
          throw new Error(`MMKV error on delete(${k})`);
        }
        map!.delete(k);
      },
      getAllKeys: () => [...map!.keys()],
      clearAll: () => {
        map!.clear();
      },
      contains: (k) => map!.has(k),
    };
  };
  return { stores, factory };
}

function createMemorySecrets(options?: { isLocked?: () => boolean }): SecretStorageAdapter {
  const map = new Map<string, string>();
  return {
    getItemSync: (k) => {
      if (options?.isLocked?.()) return null;
      return map.get(k) ?? null;
    },
    async getItemAsync(k) {
      if (options?.isLocked?.()) {
        throw new Error('errSecInteractionNotAllowed: Keychain locked');
      }
      return map.get(k) ?? null;
    },
    async setItemAsync(k, v) {
      if (options?.isLocked?.()) {
        throw new Error('errSecInteractionNotAllowed: Keychain locked');
      }
      map.set(k, v);
    },
    async deleteItemAsync(k) {
      map.delete(k);
    },
  };
}

function createSpyLegacyKv(
  options: {
    withListKeys?: boolean;
    shouldFailRemove?: (key: string) => boolean;
    onGet?: (key: string) => Promise<void> | void;
  } = {},
) {
  const map = new Map<string, string>();
  let getCalls = 0;
  let setCalls = 0;
  let removeCalls = 0;
  let listCalls = 0;
  const kv: KeyValueStorage = {
    async getItem(key) {
      getCalls += 1;
      if (options.onGet) await options.onGet(key);
      return map.get(key) ?? null;
    },
    setItem(key, value) {
      setCalls += 1;
      map.set(key, value);
    },
    async removeItem(key) {
      removeCalls += 1;
      if (options.shouldFailRemove?.(key)) {
        throw new Error(`Disk delete error for ${key}`);
      }
      map.delete(key);
    },
    ...(options.withListKeys
      ? {
          listKeys() {
            listCalls += 1;
            return [...map.keys()];
          },
        }
      : {}),
  };
  return {
    kv,
    map,
    resetCounts() {
      getCalls = 0;
      setCalls = 0;
      removeCalls = 0;
      listCalls = 0;
    },
    counts: () => ({ getCalls, setCalls, removeCalls, listCalls }),
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test('createBoundedFileKeyValueStorage enforces disk-backed byte/entry LRU cap, skips >512 KiB blobs, clears memory without deleting disk files, and preserves all entries in pure memory mode', async () => {
  clearPersistentFileStorageMemoryCache();
  const fake = createFakeFileSystem();
  const storage = createBoundedFileKeyValueStorage({ fileSystem: fake.fs });

  try {
    // 50 x 100 KiB (UTF-16: 51,200 chars = 102,400 bytes each => 5 MiB total > 2 MiB cap).
    const hundredKiB = 'a'.repeat(51_200);
    for (let i = 0; i < 50; i += 1) {
      await storage.setItem(`tidehand:workspace-pages:v2:host-${i}`, `${i}:${hundredKiB}`);
    }

    // All 50 entries must be persisted to disk.
    assert.equal(fake.files.size, 50);

    // In-memory LRU cache must strictly obey both byte and entry bounds.
    const statsAfter50 = getPersistentFileStorageMemoryStats();
    assert.ok(
      statsAfter50.bytes <= FILE_KV_MEMORY_CACHE_MAX_BYTES,
      `Expected memory cache bytes (${statsAfter50.bytes}) <= ${FILE_KV_MEMORY_CACHE_MAX_BYTES}`,
    );
    assert.ok(
      statsAfter50.entries <= FILE_KV_MEMORY_CACHE_MAX_ENTRIES,
      `Expected memory cache entries (${statsAfter50.entries}) <= ${FILE_KV_MEMORY_CACHE_MAX_ENTRIES}`,
    );

    // Evicted early entries still read back cleanly from disk.
    const oldestVal = await storage.getItem('tidehand:workspace-pages:v2:host-0');
    assert.ok(oldestVal?.startsWith('0:'));

    // Clear memory cache on simulated OS memoryWarning: memory drops to 0 while disk files remain untouched.
    clearPersistentFileStorageMemoryCache();
    assert.deepEqual(getPersistentFileStorageMemoryStats(), { entries: 0, bytes: 0 });
    assert.equal(fake.files.size, 50);

    // Single oversized blob (> 512 KiB UTF-16) persists to disk without entering the JS-heap hot cache.
    const oversizedBlob = 'z'.repeat(FILE_KV_MEMORY_CACHE_MAX_SINGLE_ENTRY_BYTES / 2 + 1024);
    await storage.setItem('tidehand:workspace-pages:v2:giant', oversizedBlob);
    assert.deepEqual(getPersistentFileStorageMemoryStats(), { entries: 0, bytes: 0 });
    assert.equal(await storage.getItem('tidehand:workspace-pages:v2:giant'), oversizedBlob);
    assert.deepEqual(getPersistentFileStorageMemoryStats(), { entries: 0, bytes: 0 });

    // Pure memory mode (fileSystem: null) has no disk backing and must NEVER evict primary user data.
    const memoryOnly = createBoundedFileKeyValueStorage({ fileSystem: null });
    for (let i = 0; i < 40; i += 1) {
      await memoryOnly.setItem(`k-${i}`, `${i}:${hundredKiB}`);
    }
    const memoryKeys = await memoryOnly.listKeys!();
    assert.equal(memoryKeys.length, 40);
    assert.ok((await memoryOnly.getItem('k-0'))?.startsWith('0:'));
    assert.ok((await memoryOnly.getItem('k-39'))?.startsWith('39:'));
  } finally {
    storage.dispose();
  }
  assert.deepEqual(getPersistentFileStorageMemoryStats(), { entries: 0, bytes: 0 });
});

test('createBoundedFileKeyValueStorage serializes per-key writes, guards stale reads across clear/mutations, and decodes durable-read-queue and a2ui-dismissed filenames', async () => {
  clearPersistentFileStorageMemoryCache();
  const slowWriteGate = createDeferred<void>();
  const slowReadGate = createDeferred<void>();
  let holdFirstWrite = true;
  let holdRead = false;

  const fake = createFakeFileSystem({
    async onWrite(uri) {
      if (holdFirstWrite && uri.includes('race-key')) {
        holdFirstWrite = false;
        await slowWriteGate.promise;
      }
    },
    async onRead(uri) {
      if (holdRead && uri.includes('stale-read-key')) {
        holdRead = false;
        await slowReadGate.promise;
      }
    },
  });
  const storage = createBoundedFileKeyValueStorage({ fileSystem: fake.fs });

  try {
    // 1. Slow setItem followed by removeItem must NEVER resurrect the deleted key.
    const slowSet = storage.setItem('race-key', 'stale-value');
    const fastRemove = storage.removeItem('race-key');
    slowWriteGate.resolve();
    await Promise.all([slowSet, fastRemove]);
    assert.equal(await storage.getItem('race-key'), null);

    // 2. Slow read interrupted by clearPersistentFileStorageMemoryCache must NOT backfill hot cache.
    await storage.setItem('stale-read-key', 'v1');
    clearPersistentFileStorageMemoryCache();
    holdRead = true;
    const inflightRead = storage.getItem('stale-read-key');
    clearPersistentFileStorageMemoryCache();
    slowReadGate.resolve();
    assert.equal(await inflightRead, 'v1');
    assert.deepEqual(getPersistentFileStorageMemoryStats(), { entries: 0, bytes: 0 });

    // 3. decodeKnownFileNameToKey & listKeys decode durable-read-queue and a2ui-dismissed prefixes.
    const readQueueKey = 'tidehand:durable-read-queue:v1:host-alpha';
    const a2uiKey = 'tidehand.a2ui.dismissed.v1:msg-42_block-1';
    assert.equal(decodeKnownFileNameToKey(safeFileKvName('kv-', readQueueKey)), readQueueKey);
    assert.equal(decodeKnownFileNameToKey(safeFileKvName('kv-', a2uiKey)), a2uiKey);

    await storage.setItem(readQueueKey, '["read-1"]');
    await storage.setItem(a2uiKey, '1');
    clearPersistentFileStorageMemoryCache();
    const listed = await storage.listKeys!();
    assert.ok(listed.includes(readQueueKey));
    assert.ok(listed.includes(a2uiKey));
  } finally {
    storage.dispose();
  }
});

test('MMKV storage migrates legacy keys once, sets persistent sentinel, and performs zero legacy I/O on subsequent writes and misses', async () => {
  const registry = createFakeMmkvRegistry();
  const legacy = createSpyLegacyKv({ withListKeys: true });
  legacy.map.set('tidehand.theme.v1', 'dark');
  legacy.map.set('tidehand.lang.v1', 'en');

  const mmkv = createPlainMmkvStorage({
    id: 'tidehand.prefs.migration',
    legacyFallback: legacy.kv,
    factory: registry.factory,
  });

  // First read migrates key 1 from legacy and deletes legacy copy.
  assert.equal(await mmkv.getItem('tidehand.theme.v1'), 'dark');
  await flushMicrotasks();
  assert.equal(legacy.map.has('tidehand.theme.v1'), false);
  // Key 2 is still unmigrated, so the global sentinel must NOT be set yet.
  assert.equal(registry.stores.get('tidehand.prefs.migration')?.get(MMKV_LEGACY_MIGRATED_SENTINEL_KEY), undefined);

  // Repeated debounced writes to already-settled key 1 perform ZERO legacy removeItem calls.
  legacy.resetCounts();
  for (let i = 0; i < 10; i += 1) {
    await mmkv.setItem('tidehand.theme.v1', i % 2 === 0 ? 'light' : 'dark');
  }
  await flushMicrotasks();
  assert.equal(legacy.counts().removeCalls, 0);

  // Repeated misses on an absent key check legacy at most once, then 0 times.
  legacy.resetCounts();
  assert.equal(await mmkv.getItem('never.existed.key'), null);
  assert.equal(legacy.counts().getCalls, 1);
  for (let i = 0; i < 5; i += 1) {
    assert.equal(await mmkv.getItem('never.existed.key'), null);
  }
  assert.equal(legacy.counts().getCalls, 1);

  // Migrating final remaining legacy key completes migration and writes persistent sentinel.
  assert.equal(await mmkv.getItem('tidehand.lang.v1'), 'en');
  await flushMicrotasks();
  assert.equal(registry.stores.get('tidehand.prefs.migration')?.get(MMKV_LEGACY_MIGRATED_SENTINEL_KEY), '1');

  // listKeys must never expose the internal sentinel key.
  const listed = await mmkv.listKeys();
  assert.equal(listed.includes(MMKV_LEGACY_MIGRATED_SENTINEL_KEY), false);

  // Fresh cold-start instance sees sentinel immediately and performs ZERO legacy getItem/removeItem calls.
  legacy.resetCounts();
  const secondBoot = createPlainMmkvStorage({
    id: 'tidehand.prefs.migration',
    legacyFallback: legacy.kv,
    factory: registry.factory,
  });
  assert.equal(await secondBoot.getItem('brand.new.missing.key'), null);
  await secondBoot.setItem('brand.new.written.key', 'value-1');
  await secondBoot.setItem('brand.new.written.key', 'value-2');
  await flushMicrotasks();
  assert.deepEqual(legacy.counts(), { getCalls: 0, setCalls: 0, removeCalls: 0, listCalls: 0 });
});

test('MMKV fallback write after sentinel is set never loses data in-session or across restarts (even when MMKV delete also throws)', async () => {
  let failSet = false;
  let failDelete = false;
  const registry = createFakeMmkvRegistry({
    shouldFailSet: () => failSet,
    shouldFailDelete: () => failDelete,
  });
  const legacy = createSpyLegacyKv({ withListKeys: true });
  const secrets = createMemorySecrets();

  // First boot: settle storage so sentinel='1' is persisted and an old value exists in MMKV.
  const storage1 = createEncryptedMmkvStorage({
    id: 'tidehand.cache.fallback',
    secrets,
    legacyFallback: legacy.kv,
    factory: registry.factory,
  });
  await storage1.setItem('tidehand:drafts:v1:host-1', '{"draft":"old"}');
  await flushMicrotasks();
  assert.equal(registry.stores.get('tidehand.cache.fallback')?.get(MMKV_LEGACY_MIGRATED_SENTINEL_KEY), '1');

  // Scenario A: mmkv.set throws AND mmkv.delete ALSO throws (sentinel and stale value remain in MMKV).
  // Same-session getItem must still return the newly written value from legacyFallback via fallbackDirtyKeys!
  failSet = true;
  failDelete = true;
  await storage1.setItem('tidehand:drafts:v1:host-1', '{"draft":"fallback-same-session"}');
  assert.equal(await storage1.getItem('tidehand:drafts:v1:host-1'), '{"draft":"fallback-same-session"}');

  // Scenario B: mmkv.set throws while mmkv.delete succeeds -> sentinel & stale MMKV entry are deleted,
  // so BOTH same-session AND post-restart getItem return the written value!
  failDelete = false;
  await storage1.setItem('tidehand:drafts:v1:host-1', '{"draft":"fallback-post-restart"}');
  assert.equal(registry.stores.get('tidehand.cache.fallback')?.get(MMKV_LEGACY_MIGRATED_SENTINEL_KEY), undefined);
  assert.equal(registry.stores.get('tidehand.cache.fallback')?.get('tidehand:drafts:v1:host-1'), undefined);
  assert.equal(await storage1.getItem('tidehand:drafts:v1:host-1'), '{"draft":"fallback-post-restart"}');

  // Simulate app restart with MMKV healthy again: new instance migrates fallback value and returns it.
  failSet = false;
  const storageAfterRestart = createEncryptedMmkvStorage({
    id: 'tidehand.cache.fallback',
    secrets,
    legacyFallback: legacy.kv,
    factory: registry.factory,
  });
  assert.equal(await storageAfterRestart.getItem('tidehand:drafts:v1:host-1'), '{"draft":"fallback-post-restart"}');
  await flushMicrotasks();
  assert.equal(legacy.map.has('tidehand:drafts:v1:host-1'), false);
  assert.equal(registry.stores.get('tidehand.cache.fallback')?.get(MMKV_LEGACY_MIGRATED_SENTINEL_KEY), '1');
});

test('Transient Keychain lock fails closed without settling key or writing sentinel, then migrates cleanly after unlock', async () => {
  let keychainLocked = false;
  const secrets = createMemorySecrets({ isLocked: () => keychainLocked });
  const fake = createFakeFileSystem();
  const rawFileKv = createBoundedFileKeyValueStorage({ fileSystem: fake.fs });
  const legacyEncrypted = createEncryptedKeyValueStorage({ inner: rawFileKv, secrets });

  try {
    // Seed an encrypted legacy file while Keychain is unlocked.
    const metaKey = 'tidehand:workspace-meta:v2:host-locked';
    await legacyEncrypted.setItem(metaKey, '{"bots":["b1"]}');
    assert.equal(fake.files.size, 1);

    // Pre-seed MMKV encryption key in Keychain before locking Keychain (so MMKV opens synchronously,
    // while legacy FileKV masterKey decryption hits the transient Keychain lock).
    const registry = createFakeMmkvRegistry();
    const warmup = createEncryptedMmkvStorage({
      id: 'tidehand.cache.locked',
      secrets,
      legacyFallback: legacyEncrypted,
      factory: registry.factory,
      ownedLegacyPrefixes: LEGACY_ENCRYPTED_META_PREFIXES,
    });
    // Force MMKV key creation without reading metaKey.
    await warmup.setItem('tidehand:drafts:v1:warmup', '{}');
    await flushMicrotasks();

    // Fresh boot under locked Keychain (simulate background wake before unlock).
    const freshLegacyEncrypted = createEncryptedKeyValueStorage({ inner: rawFileKv, secrets });
    const encryptedMmkv = createEncryptedMmkvStorage({
      id: 'tidehand.cache.locked',
      secrets,
      legacyFallback: freshLegacyEncrypted,
      factory: registry.factory,
      ownedLegacyPrefixes: LEGACY_ENCRYPTED_META_PREFIXES,
    });
    // Open MMKV before locking Keychain so we specifically exercise the legacy FileKV Keychain lock path.
    assert.equal(await encryptedMmkv.getItem('tidehand:drafts:v1:warmup'), '{}');

    keychainLocked = true;
    // Direct encryptedStorage.getItem() stays backward-compatible (returns null without throwing).
    assert.equal(await freshLegacyEncrypted.getItem(metaKey), null);

    // Migrating MMKV read fails closed (returns null), preserves ciphertext on disk, and MUST NOT set sentinel '1'.
    assert.equal(await encryptedMmkv.getItem(metaKey), null);
    await flushMicrotasks();
    assert.equal(fake.files.size, 1);
    assert.equal(registry.stores.get('tidehand.cache.locked')?.get(MMKV_LEGACY_MIGRATED_SENTINEL_KEY), undefined);

    // Unlock Keychain: next read decrypts, migrates into MMKV, removes legacy file, and sets sentinel '1'.
    keychainLocked = false;
    assert.equal(await encryptedMmkv.getItem(metaKey), '{"bots":["b1"]}');
    await flushMicrotasks();
    assert.equal(fake.files.size, 0);
    assert.equal(registry.stores.get('tidehand.cache.locked')?.get(MMKV_LEGACY_MIGRATED_SENTINEL_KEY), '1');
  } finally {
    rawFileKv.dispose();
  }
});

test('encryptedMetaStorage prefix isolation preserves active FileKV page/project caches on clearAll and reaches sentinel even when page caches exist', async () => {
  const fake = createFakeFileSystem();
  const rawFileKv = createBoundedFileKeyValueStorage({ fileSystem: fake.fs });
  const secrets = createMemorySecrets();
  const legacyEncrypted = createEncryptedKeyValueStorage({ inner: rawFileKv, secrets });
  const registry = createFakeMmkvRegistry();

  try {
    // Seed active FileKV page/project caches plus legacy encrypted meta + durable-read-queue files.
    await legacyEncrypted.setItem('tidehand:workspace-pages:v2:host-1', '{"pages":true}');
    await legacyEncrypted.setItem('tidehand:project-cache:v1:host-1', '{"projects":true}');
    await legacyEncrypted.setItem('tidehand:workspace-meta:v2:host-1', '{"meta":true}');
    await legacyEncrypted.setItem('tidehand:durable-read-queue:v1:host-1', '["q1"]');

    const encryptedMetaStorage = createEncryptedMmkvStorage({
      id: 'tidehand.cache.isolation',
      secrets,
      legacyFallback: legacyEncrypted,
      factory: registry.factory,
      ownedLegacyPrefixes: LEGACY_ENCRYPTED_META_PREFIXES,
    });

    // Migrate owned meta & durable-read-queue keys -> sentinel MUST reach '1' despite page/project files on disk!
    assert.equal(await encryptedMetaStorage.getItem('tidehand:workspace-meta:v2:host-1'), '{"meta":true}');
    assert.equal(await encryptedMetaStorage.getItem('tidehand:durable-read-queue:v1:host-1'), '["q1"]');
    await flushMicrotasks();
    assert.equal(registry.stores.get('tidehand.cache.isolation')?.get(MMKV_LEGACY_MIGRATED_SENTINEL_KEY), '1');

    // Re-seed an owned meta key before testing clearAll() with an unmigrated instance.
    await legacyEncrypted.setItem('tidehand:drafts:v1:host-1', '{"d":1}');
    const unmigratedMeta = createEncryptedMmkvStorage({
      id: 'tidehand.cache.isolation.clear',
      secrets,
      legacyFallback: legacyEncrypted,
      factory: registry.factory,
      ownedLegacyPrefixes: LEGACY_ENCRYPTED_META_PREFIXES,
    });

    await unmigratedMeta.clearAll();
    // Owned draft file is removed, while active FileKV page & project cache files MUST remain intact!
    assert.equal(await legacyEncrypted.getItem('tidehand:drafts:v1:host-1'), null);
    assert.equal(await legacyEncrypted.getItem('tidehand:workspace-pages:v2:host-1'), '{"pages":true}');
    assert.equal(await legacyEncrypted.getItem('tidehand:project-cache:v1:host-1'), '{"projects":true}');

    // Plaintext prefs removeByPrefix('tidehand:') MUST preserve all encrypted prefixes (meta + pages + project-cache).
    const prefsStorage = createPlainMmkvStorage({
      id: 'tidehand.prefs.isolation',
      legacyFallback: rawFileKv,
      factory: registry.factory,
      preservedLegacyPrefixes: LEGACY_ENCRYPTED_CACHE_PREFIXES,
    });
    await rawFileKv.setItem('tidehand:plain-custom:1', 'delete-me');
    await prefsStorage.removeByPrefix('tidehand:');
    assert.equal(await rawFileKv.getItem('tidehand:plain-custom:1'), null);
    assert.equal(await legacyEncrypted.getItem('tidehand:workspace-pages:v2:host-1'), '{"pages":true}');
    assert.equal(await legacyEncrypted.getItem('tidehand:project-cache:v1:host-1'), '{"projects":true}');
  } finally {
    rawFileKv.dispose();
  }
});

test('MMKV migration guards concurrent mutations and only settles keys after legacy removal succeeds', async () => {
  const slowGetGate = createDeferred<void>();
  let holdSlowGet = true;
  let failRemove = true;
  const registry = createFakeMmkvRegistry();
  const legacy = createSpyLegacyKv({
    withListKeys: true,
    shouldFailRemove: () => failRemove,
    async onGet(key) {
      if (holdSlowGet && key === 'race.key') {
        holdSlowGet = false;
        await slowGetGate.promise;
      }
    },
  });
  legacy.map.set('race.key', 'legacy-old');
  legacy.map.set('retry.remove.key', 'legacy-val');

  const mmkv = createPlainMmkvStorage({
    id: 'tidehand.prefs.concurrency',
    legacyFallback: legacy.kv,
    factory: registry.factory,
  });

  // 1. Slow legacy migration read must NOT overwrite a newer concurrent setItem.
  const inflightGet = mmkv.getItem('race.key');
  await mmkv.setItem('race.key', 'fresh-new');
  slowGetGate.resolve();
  assert.equal(await inflightGet, 'fresh-new');
  assert.equal(await mmkv.getItem('race.key'), 'fresh-new');

  // 2. Failed legacy removeItem must NOT advance sentinel to '1'.
  assert.equal(await mmkv.getItem('retry.remove.key'), 'legacy-val');
  await flushMicrotasks();
  assert.equal(registry.stores.get('tidehand.prefs.concurrency')?.get(MMKV_LEGACY_MIGRATED_SENTINEL_KEY), undefined);

  // Once legacy removal succeeds, subsequent write/remove cleans up legacy and sets sentinel.
  failRemove = false;
  await mmkv.setItem('race.key', 'fresh-new-2');
  await mmkv.setItem('retry.remove.key', 'updated-val');
  await flushMicrotasks();
  assert.equal(legacy.map.size, 0);
  assert.equal(registry.stores.get('tidehand.prefs.concurrency')?.get(MMKV_LEGACY_MIGRATED_SENTINEL_KEY), '1');
});

test('Encrypted MMKV storage without legacy listKeys still suppresses duplicate legacy removeItem/getItem per key', async () => {
  const registry = createFakeMmkvRegistry();
  const secrets = createMemorySecrets();
  const legacy = createSpyLegacyKv({ withListKeys: false });
  legacy.map.set('tidehand:drafts:v1:host-1', '{"a":"legacy"}');

  const storage = createEncryptedMmkvStorage({
    id: 'tidehand.cache.nolist',
    secrets,
    legacyFallback: legacy.kv,
    factory: registry.factory,
  });

  // First read migrates legacy key.
  assert.equal(await storage.getItem('tidehand:drafts:v1:host-1'), '{"a":"legacy"}');
  await flushMicrotasks();
  assert.equal(legacy.counts().getCalls, 1);
  assert.equal(legacy.counts().removeCalls, 1);

  // Subsequent debounced writes to the same key perform 0 legacy removeItem calls.
  legacy.resetCounts();
  for (let i = 0; i < 8; i += 1) {
    await storage.setItem('tidehand:drafts:v1:host-1', `{"a":"v${i}"}`);
  }
  await flushMicrotasks();
  assert.equal(legacy.counts().removeCalls, 0);

  // First write to a new key cleans up legacy at most once; subsequent writes perform 0 removeItem calls.
  legacy.resetCounts();
  await storage.setItem('tidehand:drafts:v1:host-2', '{"b":"1"}');
  await flushMicrotasks();
  assert.equal(legacy.counts().removeCalls, 1);
  for (let i = 0; i < 5; i += 1) {
    await storage.setItem('tidehand:drafts:v1:host-2', `{"b":"${i}"}`);
  }
  await flushMicrotasks();
  assert.equal(legacy.counts().removeCalls, 1);
});
