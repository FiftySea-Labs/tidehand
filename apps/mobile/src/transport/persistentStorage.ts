import * as FileSystem from 'expo-file-system';
import * as SecureStore from 'expo-secure-store';
import type { KeyValueStorage } from '@tidehand/remote-protocol';
import { createEncryptedKeyValueStorage } from './encryptedStorage';
import {
  createBoundedFileKeyValueStorage,
  LEGACY_ENCRYPTED_CACHE_PREFIXES,
  LEGACY_ENCRYPTED_META_PREFIXES,
  safeFileKvName,
  type FileKeyValueStorageOptions,
} from './fileKeyValueStorage';
import { createEncryptedMmkvStorage, createPlainMmkvStorage, type MobileKeyValueStorage } from './mmkvStorage';
import type { SecretStorageAdapter } from './secureStore';

export {
  createEncryptedKeyValueStorage,
  TransientEncryptionUnavailableError,
  type EncryptedKeyValueStorage,
} from './encryptedStorage';
export {
  clearPersistentFileStorageMemoryCache,
  createBoundedFileKeyValueStorage,
  decodeKnownFileNameToKey,
  FILE_KV_MEMORY_CACHE_MAX_BYTES,
  FILE_KV_MEMORY_CACHE_MAX_ENTRIES,
  FILE_KV_MEMORY_CACHE_MAX_SINGLE_ENTRY_BYTES,
  getPersistentFileStorageMemoryStats,
  LEGACY_ENCRYPTED_CACHE_PREFIXES,
  LEGACY_ENCRYPTED_META_PREFIXES,
  LEGACY_ENCRYPTED_PAGES_PREFIXES,
  type BoundedFileKeyValueStorage,
  type FileKeyValueFsAdapter,
  type FileKeyValueStorageOptions,
} from './fileKeyValueStorage';
export {
  createEncryptedMmkvStorage,
  createPlainMmkvStorage,
  MMKV_LEGACY_MIGRATED_SENTINEL_KEY,
  type MmkvFactory,
  type MmkvInstanceLike,
  type MobileKeyValueStorage,
} from './mmkvStorage';

/**
 * Atomic persistent KeyValueStorage backed by app-sandbox JSON files (`th-cache/`).
 * Uses a strictly bounded LRU hot read cache flushable via `clearPersistentFileStorageMemoryCache()`.
 */
export function createFileKeyValueStorage(options: FileKeyValueStorageOptions = {}): KeyValueStorage {
  return createBoundedFileKeyValueStorage({
    ...options,
    fileSystem: options.fileSystem ?? FileSystem,
  });
}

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
      ownedLegacyPrefixes: LEGACY_ENCRYPTED_META_PREFIXES,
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
    return `${FileSystem.documentDirectory}${safeFileKvName('.th-sec-', key)}`;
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
