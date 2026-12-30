import {
  LEGACY_FRAME_KEY_PREFIX,
  WORKSPACE_META_KEY_PREFIX,
  WORKSPACE_PAGES_KEY_PREFIX,
  type KeyValueStorage,
} from '@tidehand/remote-protocol';

export const FILE_KV_MEMORY_CACHE_MAX_BYTES = 2 * 1024 * 1024;
export const FILE_KV_MEMORY_CACHE_MAX_ENTRIES = 32;
export const FILE_KV_MEMORY_CACHE_MAX_SINGLE_ENTRY_BYTES = 512 * 1024;

export interface FileKeyValueFsAdapter {
  documentDirectory: string | null;
  makeDirectoryAsync(fileUri: string, options?: { intermediates?: boolean }): Promise<void>;
  getInfoAsync(fileUri: string): Promise<{ exists: boolean }>;
  readAsStringAsync(fileUri: string): Promise<string>;
  writeAsStringAsync(fileUri: string, contents: string): Promise<void>;
  deleteAsync(fileUri: string, options?: { idempotent?: boolean }): Promise<void>;
  moveAsync?(options: { from: string; to: string }): Promise<void>;
  readDirectoryAsync?(fileUri: string): Promise<string[]>;
}

export interface FileKeyValueStorageOptions {
  /** Override FileSystem adapter (primarily for deterministic unit tests). */
  fileSystem?: FileKeyValueFsAdapter;
  /** Maximum total UTF-16 bytes retained in the in-memory hot read cache (default 2 MiB). */
  maxMemoryBytes?: number;
  /** Maximum entries retained in the in-memory hot read cache (default 32). */
  maxMemoryEntries?: number;
  /** Single-entry UTF-16 byte threshold above which disk-persisted blobs skip JS-heap caching (default 512 KiB). */
  maxSingleEntryBytes?: number;
}

export interface BoundedFileKeyValueStorage extends KeyValueStorage {
  /** Clears the in-memory hot read cache and unregisters this instance from the global cache registry. */
  dispose(): void;
}

const SAFE_META_FILE_PREFIX = `kv-${WORKSPACE_META_KEY_PREFIX.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
const SAFE_PAGES_FILE_PREFIX = `kv-${WORKSPACE_PAGES_KEY_PREFIX.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
const SAFE_LEGACY_FILE_PREFIX = `kv-${LEGACY_FRAME_KEY_PREFIX.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
const HOST_UI_PREFS_KEY_PREFIX = 'tidehand:host-ui-prefs:v1:';
const COMPOSER_DRAFTS_KEY_PREFIX = 'tidehand:drafts:v1:';
const DURABLE_OUTBOX_KEY_PREFIX = 'tidehand:durable-outbox:v1:';
const DURABLE_READ_QUEUE_KEY_PREFIX = 'tidehand:durable-read-queue:v1:';
const INLINE_A2UI_DISMISSED_KEY_PREFIX = 'tidehand.a2ui.dismissed.v1:';
const PROJECT_CACHE_KEY_PREFIX = 'tidehand:project-cache:v1:';
const PROJECT_OUTBOX_KEY_PREFIX = 'tidehand:project-outbox:v1:';
const SAFE_ROSTER_PREFS_FILE_PREFIX = `kv-${HOST_UI_PREFS_KEY_PREFIX.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
const SAFE_DRAFTS_FILE_PREFIX = `kv-${COMPOSER_DRAFTS_KEY_PREFIX.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
const SAFE_DURABLE_OUTBOX_FILE_PREFIX = `kv-${DURABLE_OUTBOX_KEY_PREFIX.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
const SAFE_DURABLE_READ_QUEUE_FILE_PREFIX = `kv-${DURABLE_READ_QUEUE_KEY_PREFIX.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
const SAFE_A2UI_DISMISSED_FILE_PREFIX = `kv-${INLINE_A2UI_DISMISSED_KEY_PREFIX.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
const SAFE_PROJECT_CACHE_FILE_PREFIX = `kv-${PROJECT_CACHE_KEY_PREFIX.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
const SAFE_PROJECT_OUTBOX_FILE_PREFIX = `kv-${PROJECT_OUTBOX_KEY_PREFIX.replace(/[^a-zA-Z0-9._-]/g, '_')}`;

/**
 * Legacy encrypted key prefixes migrated from `th-cache/` into `encryptedMetaStorage` (MMKV).
 * Excludes active FileKV-backed page/project cache prefixes (`workspace-pages`, `project-cache`)
 * owned by `encryptedPagesStorage` so `encryptedMetaStorage` neither wipes them on `clearAll()`
 * nor blocks its migration sentinel on active page cache files.
 */
export const LEGACY_ENCRYPTED_META_PREFIXES: readonly string[] = [
  'tidehand:workspace-meta:',
  'tidehand:session-directory:',
  'tidehand:workspace-frame:',
  'tidehand:host-ui-prefs:',
  'tidehand:drafts:',
  'tidehand:durable-outbox:',
  'tidehand:durable-read-queue:v1:',
  'tidehand:project-outbox:',
];

/** Active FileKV-backed encrypted page/project cache prefixes owned by `encryptedPagesStorage`. */
export const LEGACY_ENCRYPTED_PAGES_PREFIXES: readonly string[] = [
  'tidehand:workspace-pages:',
  'tidehand:project-cache:',
];

/** All encrypted cache key prefixes sharing `th-cache/` that plaintext prefs `clearAll()` / `removeByPrefix()` must preserve. */
export const LEGACY_ENCRYPTED_CACHE_PREFIXES: readonly string[] = [
  ...LEGACY_ENCRYPTED_META_PREFIXES,
  ...LEGACY_ENCRYPTED_PAGES_PREFIXES,
];

interface FileStorageMemoryCacheHandle {
  clear: () => void;
  getStats: () => { entries: number; bytes: number };
}

type CacheRegistryEntry = WeakRef<FileStorageMemoryCacheHandle> | FileStorageMemoryCacheHandle;

const diskBackedFileStorageCaches = new Set<CacheRegistryEntry>();

function derefRegistryEntry(entry: CacheRegistryEntry): FileStorageMemoryCacheHandle | undefined {
  if (typeof WeakRef === 'function' && entry instanceof WeakRef) {
    const target = entry.deref();
    if (!target) {
      diskBackedFileStorageCaches.delete(entry);
      return undefined;
    }
    return target;
  }
  return entry as FileStorageMemoryCacheHandle;
}

function registerDiskBackedFileStorageCache(handle: FileStorageMemoryCacheHandle): CacheRegistryEntry {
  const entry: CacheRegistryEntry = typeof WeakRef === 'function' ? new WeakRef(handle) : handle;
  diskBackedFileStorageCaches.add(entry);
  return entry;
}

function unregisterDiskBackedFileStorageCache(entry: CacheRegistryEntry): void {
  diskBackedFileStorageCaches.delete(entry);
}

/**
 * Evicts all in-memory hot read caches held by disk-backed file KeyValueStorage
 * instances without deleting any persisted files on disk.
 * Wired to OS `memoryWarning` in `useOsAndPushLifecycle`.
 */
export function clearPersistentFileStorageMemoryCache(): void {
  for (const entry of [...diskBackedFileStorageCaches]) {
    derefRegistryEntry(entry)?.clear();
  }
}

/** Returns aggregate entry/byte counts across all disk-backed file storage hot caches. */
export function getPersistentFileStorageMemoryStats(): { entries: number; bytes: number } {
  let entries = 0;
  let bytes = 0;
  for (const entry of [...diskBackedFileStorageCaches]) {
    const handle = derefRegistryEntry(entry);
    if (!handle) continue;
    const stat = handle.getStats();
    entries += stat.entries;
    bytes += stat.bytes;
  }
  return { entries, bytes };
}

function utf16ByteLength(value: string): number {
  return value.length * 2;
}

export function safeFileKvName(prefix: string, key: string): string {
  return `${prefix}${key.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`;
}

export function decodeKnownFileNameToKey(fileName: string): string | null {
  if (!fileName.endsWith('.json') || fileName.includes('.tmp.')) return null;
  const stem = fileName.slice(0, -5);
  const directoryPrefix = 'kv-tidehand_session-directory_v1_';
  if (stem.startsWith(directoryPrefix)) return 'tidehand:session-directory:v1:' + stem.slice(directoryPrefix.length);
  if (stem.startsWith(SAFE_META_FILE_PREFIX)) {
    return `${WORKSPACE_META_KEY_PREFIX}${stem.slice(SAFE_META_FILE_PREFIX.length)}`;
  }
  if (stem.startsWith(SAFE_PAGES_FILE_PREFIX)) {
    return `${WORKSPACE_PAGES_KEY_PREFIX}${stem.slice(SAFE_PAGES_FILE_PREFIX.length)}`;
  }
  if (stem.startsWith(SAFE_LEGACY_FILE_PREFIX)) {
    return `${LEGACY_FRAME_KEY_PREFIX}${stem.slice(SAFE_LEGACY_FILE_PREFIX.length)}`;
  }
  if (stem.startsWith(SAFE_ROSTER_PREFS_FILE_PREFIX)) {
    return `${HOST_UI_PREFS_KEY_PREFIX}${stem.slice(SAFE_ROSTER_PREFS_FILE_PREFIX.length)}`;
  }
  if (stem.startsWith(SAFE_DRAFTS_FILE_PREFIX)) {
    return `${COMPOSER_DRAFTS_KEY_PREFIX}${stem.slice(SAFE_DRAFTS_FILE_PREFIX.length)}`;
  }
  if (stem.startsWith(SAFE_DURABLE_OUTBOX_FILE_PREFIX)) {
    return `${DURABLE_OUTBOX_KEY_PREFIX}${stem.slice(SAFE_DURABLE_OUTBOX_FILE_PREFIX.length)}`;
  }
  if (stem.startsWith(SAFE_DURABLE_READ_QUEUE_FILE_PREFIX)) {
    return `${DURABLE_READ_QUEUE_KEY_PREFIX}${stem.slice(SAFE_DURABLE_READ_QUEUE_FILE_PREFIX.length)}`;
  }
  if (stem.startsWith(SAFE_A2UI_DISMISSED_FILE_PREFIX)) {
    return `${INLINE_A2UI_DISMISSED_KEY_PREFIX}${stem.slice(SAFE_A2UI_DISMISSED_FILE_PREFIX.length)}`;
  }
  if (stem.startsWith(SAFE_PROJECT_CACHE_FILE_PREFIX)) {
    return `${PROJECT_CACHE_KEY_PREFIX}${stem.slice(SAFE_PROJECT_CACHE_FILE_PREFIX.length)}`;
  }
  if (stem.startsWith(SAFE_PROJECT_OUTBOX_FILE_PREFIX)) {
    return `${PROJECT_OUTBOX_KEY_PREFIX}${stem.slice(SAFE_PROJECT_OUTBOX_FILE_PREFIX.length)}`;
  }
  if (stem.startsWith('kv-') && stem.length > 3) {
    return stem.slice(3);
  }
  return null;
}

/**
 * Pure-TS atomic persistent KeyValueStorage core backed by a FileSystem adapter (`th-cache/`).
 * Writes through a temporary sibling file + `moveAsync`, serializes per-key mutations,
 * and bounds its disk-backed in-memory hot read cache with a strict UTF-16 byte + entry
 * LRU cap flushable on OS `memoryWarning`.
 * When `FileSystem` is unavailable (pure memory mode), primary data is never evicted by
 * the read-through hot cache LRU.
 */
export function createBoundedFileKeyValueStorage(
  options: Omit<FileKeyValueStorageOptions, 'fileSystem'> & { fileSystem: FileKeyValueFsAdapter | null },
): BoundedFileKeyValueStorage {
  const fs = options.fileSystem;
  const maxMemoryBytes = Math.max(0, options.maxMemoryBytes ?? FILE_KV_MEMORY_CACHE_MAX_BYTES);
  const maxMemoryEntries = Math.max(0, options.maxMemoryEntries ?? FILE_KV_MEMORY_CACHE_MAX_ENTRIES);
  const maxSingleEntryBytes = Math.max(0, options.maxSingleEntryBytes ?? FILE_KV_MEMORY_CACHE_MAX_SINGLE_ENTRY_BYTES);

  const hotCache = new Map<string, { value: string; bytes: number }>();
  let hotCacheBytes = 0;
  const baseDir = fs?.documentDirectory ? `${fs.documentDirectory}th-cache/` : null;
  let dirReady = false;
  let writeSeq = 0;
  let cacheClearEpoch = 0;
  const keyVersions = new Map<string, number>();
  const keyOpChains = new Map<string, Promise<void>>();

  function bumpKeyVersion(key: string): number {
    const next = (keyVersions.get(key) ?? 0) + 1;
    keyVersions.set(key, next);
    return next;
  }

  function enqueueKeyMutation(key: string, task: () => Promise<void>): Promise<void> {
    const prev = keyOpChains.get(key) ?? Promise.resolve();
    const run = prev.then(task, task);
    const settled = run.then(
      () => {
        if (keyOpChains.get(key) === settled) keyOpChains.delete(key);
      },
      () => {
        if (keyOpChains.get(key) === settled) keyOpChains.delete(key);
      },
    );
    keyOpChains.set(key, settled);
    return run;
  }

  function cacheDelete(key: string): void {
    const existing = hotCache.get(key);
    if (!existing) return;
    hotCache.delete(key);
    hotCacheBytes = Math.max(0, hotCacheBytes - existing.bytes);
  }

  function cacheClear(): void {
    cacheClearEpoch += 1;
    hotCache.clear();
    hotCacheBytes = 0;
  }

  function cacheTouch(key: string, entry: { value: string; bytes: number }): void {
    hotCache.delete(key);
    hotCache.set(key, entry);
  }

  function cacheSet(key: string, value: string, diskPersisted: boolean): void {
    cacheDelete(key);
    const bytes = utf16ByteLength(value);
    if (!baseDir) {
      // Pure memory mode has no disk backing: retain primary data without LRU eviction.
      hotCache.set(key, { value, bytes });
      hotCacheBytes += bytes;
      return;
    }
    if (maxMemoryEntries <= 0 || maxMemoryBytes <= 0) return;
    if (bytes > maxMemoryBytes) return;
    if (diskPersisted && bytes > maxSingleEntryBytes) return;
    while (hotCache.size > 0 && (hotCache.size >= maxMemoryEntries || hotCacheBytes + bytes > maxMemoryBytes)) {
      const oldestKey = hotCache.keys().next().value;
      if (oldestKey === undefined) break;
      cacheDelete(oldestKey);
    }
    hotCache.set(key, { value, bytes });
    hotCacheBytes += bytes;
  }

  const cacheHandle: FileStorageMemoryCacheHandle = {
    clear: cacheClear,
    getStats: () => ({ entries: hotCache.size, bytes: hotCacheBytes }),
  };
  let registeredCacheEntry: CacheRegistryEntry | null = null;
  if (baseDir) {
    registeredCacheEntry = registerDiskBackedFileStorageCache(cacheHandle);
  }

  async function ensureDir(): Promise<string | null> {
    if (!baseDir || !fs) return null;
    if (!dirReady) {
      await fs.makeDirectoryAsync(baseDir, { intermediates: true }).catch(() => {});
      dirReady = true;
    }
    return baseDir;
  }

  return {
    async getItem(key: string): Promise<string | null> {
      const pendingMutation = keyOpChains.get(key);
      if (pendingMutation) {
        await pendingMutation.catch(() => {});
      }
      const cached = hotCache.get(key);
      if (cached !== undefined) {
        cacheTouch(key, cached);
        return cached.value;
      }
      const readVersion = keyVersions.get(key) ?? 0;
      const readClearEpoch = cacheClearEpoch;
      const dir = await ensureDir();
      if (dir && fs) {
        const uri = `${dir}${safeFileKvName('kv-', key)}`;
        try {
          const info = await fs.getInfoAsync(uri);
          if (info.exists) {
            const value = await fs.readAsStringAsync(uri);
            if ((keyVersions.get(key) ?? 0) === readVersion && cacheClearEpoch === readClearEpoch) {
              cacheSet(key, value, true);
            }
            return value;
          }
          return null;
        } catch {
          // Fall through when filesystem reads transiently fail.
        }
      }
      return null;
    },

    async setItem(key: string, value: string): Promise<void> {
      const writeVersion = bumpKeyVersion(key);
      const startClearEpoch = cacheClearEpoch;
      if (!baseDir || !fs) {
        cacheSet(key, value, false);
        return;
      }
      await enqueueKeyMutation(key, async () => {
        if ((keyVersions.get(key) ?? 0) !== writeVersion) {
          // A newer write or removeItem superseded this write before it ran.
          return;
        }
        const dir = await ensureDir();
        if (!dir || !fs) {
          if ((keyVersions.get(key) ?? 0) === writeVersion) {
            cacheSet(key, value, false);
          }
          return;
        }
        const uri = `${dir}${safeFileKvName('kv-', key)}`;
        writeSeq += 1;
        const tmpUri = `${uri}.tmp.${writeSeq}`;
        let persistedToDisk = false;
        try {
          await fs.writeAsStringAsync(tmpUri, value);
          if ((keyVersions.get(key) ?? 0) !== writeVersion) {
            await fs.deleteAsync(tmpUri, { idempotent: true }).catch(() => {});
            return;
          }
          if (typeof fs.moveAsync === 'function') {
            await fs.deleteAsync(uri, { idempotent: true }).catch(() => {});
            await fs.moveAsync({ from: tmpUri, to: uri });
          } else {
            await fs.writeAsStringAsync(uri, value);
            await fs.deleteAsync(tmpUri, { idempotent: true }).catch(() => {});
          }
          persistedToDisk = true;
        } catch {
          await fs.deleteAsync(tmpUri, { idempotent: true }).catch(() => {});
          if ((keyVersions.get(key) ?? 0) !== writeVersion) {
            return;
          }
          try {
            await fs.writeAsStringAsync(uri, value);
            persistedToDisk = true;
          } catch {
            persistedToDisk = false;
          }
        }
        if ((keyVersions.get(key) ?? 0) === writeVersion && cacheClearEpoch === startClearEpoch) {
          cacheSet(key, value, persistedToDisk);
        }
      });
    },

    async removeItem(key: string): Promise<void> {
      bumpKeyVersion(key);
      cacheDelete(key);
      if (!baseDir || !fs) return;
      await enqueueKeyMutation(key, async () => {
        const dir = await ensureDir();
        if (!dir || !fs) return;
        const uri = `${dir}${safeFileKvName('kv-', key)}`;
        await fs.deleteAsync(uri, { idempotent: true }).catch(() => {});
      });
    },

    async listKeys(): Promise<string[]> {
      const keys = new Set<string>(hotCache.keys());
      const dir = await ensureDir();
      if (dir && fs && typeof fs.readDirectoryAsync === 'function') {
        try {
          const files = await fs.readDirectoryAsync(dir);
          for (const fileName of files) {
            const decoded = decodeKnownFileNameToKey(fileName);
            if (decoded) keys.add(decoded);
          }
        } catch {
          // Ignore directory read errors.
        }
      }
      return [...keys];
    },

    dispose(): void {
      cacheHandle.clear();
      if (registeredCacheEntry) {
        unregisterDiskBackedFileStorageCache(registeredCacheEntry);
        registeredCacheEntry = null;
      }
    },
  };
}
