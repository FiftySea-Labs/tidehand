import * as FileSystem from 'expo-file-system';
import * as SecureStore from 'expo-secure-store';
import {
  LEGACY_FRAME_KEY_PREFIX,
  WORKSPACE_META_KEY_PREFIX,
  WORKSPACE_PAGES_KEY_PREFIX,
  type KeyValueStorage,
} from '@tidehand/remote-protocol';
import { createEncryptedKeyValueStorage } from './encryptedStorage';
import { createEncryptedMmkvStorage, createPlainMmkvStorage, type MobileKeyValueStorage } from './mmkvStorage';
import type { SecretStorageAdapter } from './secureStore';

export { createEncryptedKeyValueStorage } from './encryptedStorage';
export {
  createEncryptedMmkvStorage,
  createPlainMmkvStorage,
  type MmkvFactory,
  type MmkvInstanceLike,
  type MobileKeyValueStorage,
} from './mmkvStorage';

const SAFE_META_FILE_PREFIX = `kv-${WORKSPACE_META_KEY_PREFIX.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
const SAFE_PAGES_FILE_PREFIX = `kv-${WORKSPACE_PAGES_KEY_PREFIX.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
const SAFE_LEGACY_FILE_PREFIX = `kv-${LEGACY_FRAME_KEY_PREFIX.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
const HOST_UI_PREFS_KEY_PREFIX = 'tidehand:host-ui-prefs:v1:';
const COMPOSER_DRAFTS_KEY_PREFIX = 'tidehand:drafts:v1:';
const DURABLE_OUTBOX_KEY_PREFIX = 'tidehand:durable-outbox:v1:';
const PROJECT_CACHE_KEY_PREFIX = 'tidehand:project-cache:v1:';
const PROJECT_OUTBOX_KEY_PREFIX = 'tidehand:project-outbox:v1:';
const SAFE_ROSTER_PREFS_FILE_PREFIX = `kv-${HOST_UI_PREFS_KEY_PREFIX.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
const SAFE_DRAFTS_FILE_PREFIX = `kv-${COMPOSER_DRAFTS_KEY_PREFIX.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
const SAFE_DURABLE_OUTBOX_FILE_PREFIX = `kv-${DURABLE_OUTBOX_KEY_PREFIX.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
const SAFE_PROJECT_CACHE_FILE_PREFIX = `kv-${PROJECT_CACHE_KEY_PREFIX.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
const SAFE_PROJECT_OUTBOX_FILE_PREFIX = `kv-${PROJECT_OUTBOX_KEY_PREFIX.replace(/[^a-zA-Z0-9._-]/g, '_')}`;

function safeFileName(prefix: string, key: string): string {
  return `${prefix}${key.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`;
}

function decodeKnownFileNameToKey(fileName: string): string | null {
  if (!fileName.endsWith('.json') || fileName.includes('.tmp.')) return null;
  const stem = fileName.slice(0, -5);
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
  if (stem.startsWith(SAFE_PROJECT_CACHE_FILE_PREFIX)) {
    return `${PROJECT_CACHE_KEY_PREFIX}${stem.slice(SAFE_PROJECT_CACHE_FILE_PREFIX.length)}`;
  }
  if (stem.startsWith(SAFE_PROJECT_OUTBOX_FILE_PREFIX)) {
    return `${PROJECT_OUTBOX_KEY_PREFIX}${stem.slice(SAFE_PROJECT_OUTBOX_FILE_PREFIX.length)}`;
  }
  return null;
}

/**
 * Atomic persistent KeyValueStorage backed by app-sandbox JSON files (`th-cache/`).
 * Writes through a temporary sibling file + `moveAsync` so process kills mid-write
 * never truncate or corrupt cached payloads, and supports key enumeration for orphan GC.
 */
export function createFileKeyValueStorage(): KeyValueStorage {
  const memoryFallback = new Map<string, string>();
  const baseDir = FileSystem.documentDirectory ? `${FileSystem.documentDirectory}th-cache/` : null;
  let dirReady = false;
  let writeSeq = 0;

  async function ensureDir(): Promise<string | null> {
    if (!baseDir) return null;
    if (!dirReady) {
      await FileSystem.makeDirectoryAsync(baseDir, { intermediates: true }).catch(() => {});
      dirReady = true;
    }
    return baseDir;
  }

  return {
    async getItem(key: string): Promise<string | null> {
      const dir = await ensureDir();
      if (dir) {
        const uri = `${dir}${safeFileName('kv-', key)}`;
        try {
          const info = await FileSystem.getInfoAsync(uri);
          if (info.exists) return await FileSystem.readAsStringAsync(uri);
        } catch {
          // Fall through to in-memory cache.
        }
      }
      return memoryFallback.get(key) ?? null;
    },

    async setItem(key: string, value: string): Promise<void> {
      memoryFallback.set(key, value);
      const dir = await ensureDir();
      if (!dir) return;
      const uri = `${dir}${safeFileName('kv-', key)}`;
      writeSeq += 1;
      const tmpUri = `${uri}.tmp.${writeSeq}`;
      try {
        await FileSystem.writeAsStringAsync(tmpUri, value);
        if (typeof FileSystem.moveAsync === 'function') {
          await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
          await FileSystem.moveAsync({ from: tmpUri, to: uri });
        } else {
          await FileSystem.writeAsStringAsync(uri, value);
          await FileSystem.deleteAsync(tmpUri, { idempotent: true }).catch(() => {});
        }
      } catch {
        await FileSystem.deleteAsync(tmpUri, { idempotent: true }).catch(() => {});
        await FileSystem.writeAsStringAsync(uri, value).catch(() => {});
      }
    },

    async removeItem(key: string): Promise<void> {
      memoryFallback.delete(key);
      const dir = await ensureDir();
      if (!dir) return;
      const uri = `${dir}${safeFileName('kv-', key)}`;
      await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
    },

    async listKeys(): Promise<string[]> {
      const keys = new Set<string>(memoryFallback.keys());
      const dir = await ensureDir();
      if (dir && typeof FileSystem.readDirectoryAsync === 'function') {
        try {
          const files = await FileSystem.readDirectoryAsync(dir);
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
  };
}

/** Legacy encrypted cache key prefixes sharing `th-cache/` that plaintext prefs `clearAll()` must preserve. */
export const LEGACY_ENCRYPTED_CACHE_PREFIXES: readonly string[] = [
  'tidehand:workspace-meta:',
  'tidehand:workspace-pages:',
  'tidehand:workspace-frame:',
  'tidehand:host-ui-prefs:',
  'tidehand:drafts:',
  'tidehand:durable-outbox:',
  'tidehand:project-cache:',
  'tidehand:project-outbox:',
];

let sharedPrefsStorage: MobileKeyValueStorage | null = null;
let sharedEncryptedMetaStorage: MobileKeyValueStorage | null = null;

/**
 * Shared plaintext MMKV preference storage (`tidehand.prefs.v1`) with one-time
 * lazy migration from legacy `th-cache/` files and automatic Node fallback.
 */
export function getSharedMobilePrefsStorage(): MobileKeyValueStorage {
  if (!sharedPrefsStorage) {
    sharedPrefsStorage = createPlainMmkvStorage({
      id: 'tidehand.prefs.v1',
      legacyFallback: createFileKeyValueStorage(),
      preservedLegacyPrefixes: LEGACY_ENCRYPTED_CACHE_PREFIXES,
    });
  }
  return sharedPrefsStorage;
}

/**
 * Shared native-AES encrypted MMKV metadata storage (`tidehand.cache.v1`) with
 * one-time lazy migration from legacy encrypted `th-cache/` files.
 */
export function getSharedMobileEncryptedMetaStorage(secrets: SecretStorageAdapter): MobileKeyValueStorage {
  if (!sharedEncryptedMetaStorage) {
    const legacyEncryptedFiles = createEncryptedKeyValueStorage({
      inner: createFileKeyValueStorage(),
      secrets,
    });
    sharedEncryptedMetaStorage = createEncryptedMmkvStorage({
      id: 'tidehand.cache.v1',
      secrets,
      legacyFallback: legacyEncryptedFiles,
    });
  }
  return sharedEncryptedMetaStorage;
}

/**
 * OS Keychain / Keystore secret storage adapter (M05).
 *
 * Security invariant:
 * - Production builds strictly require OS SecureStore and never persist keys to
 *   plaintext files.
 * - Only `__DEV__` unsigned simulator builds (which lack iOS keychain
 *   entitlement `-34018`) fall back to an app-sandbox file.
 */
export function createMobileSecretStorage(
  allowDevSandboxFallback = typeof __DEV__ !== 'undefined' && __DEV__,
): SecretStorageAdapter {
  const devMemory = new Map<string, string>();

  function devFallbackUri(key: string): string | null {
    if (!allowDevSandboxFallback || !FileSystem.documentDirectory) return null;
    return `${FileSystem.documentDirectory}${safeFileName('.th-sec-', key)}`;
  }

  return {
    getItemSync(key: string): string | null {
      try {
        if (typeof SecureStore.getItem === 'function') {
          const val = SecureStore.getItem(key);
          if (val !== null) return val;
        }
      } catch {
        // Ignore sync read errors; async callers handle dev fallback / error policy.
      }
      return devMemory.get(key) ?? null;
    },
    async getItemAsync(key: string): Promise<string | null> {
      try {
        const val = await SecureStore.getItemAsync(key);
        if (val !== null) return val;
      } catch (err) {
        if (!allowDevSandboxFallback) throw err;
      }
      if (!allowDevSandboxFallback) return null;
      const uri = devFallbackUri(key);
      if (uri) {
        try {
          const info = await FileSystem.getInfoAsync(uri);
          if (info.exists) return await FileSystem.readAsStringAsync(uri);
        } catch {
          // Fall back to memory in unsigned dev builds.
        }
      }
      return devMemory.get(key) ?? null;
    },
    async setItemAsync(key: string, value: string): Promise<void> {
      try {
        await SecureStore.setItemAsync(key, value);
        return;
      } catch (err) {
        if (!allowDevSandboxFallback) throw err;
      }
      devMemory.set(key, value);
      const uri = devFallbackUri(key);
      if (uri) {
        await FileSystem.writeAsStringAsync(uri, value).catch(() => {});
      }
    },
    async deleteItemAsync(key: string): Promise<void> {
      try {
        await SecureStore.deleteItemAsync(key);
      } catch {
        // Ignore deletion error if key did not exist or simulator lacks entitlement.
      }
      devMemory.delete(key);
      const uri = devFallbackUri(key);
      if (uri) {
        await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
      }
    },
  };
}
