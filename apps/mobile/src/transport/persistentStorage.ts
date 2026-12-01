import * as FileSystem from 'expo-file-system';
import * as SecureStore from 'expo-secure-store';
import type { KeyValueStorage } from '@tidehand/remote-protocol';
import type { SecretStorageAdapter } from './secureStore';
export { createEncryptedKeyValueStorage } from './encryptedStorage';

function safeFileName(prefix: string, key: string): string {
  return `${prefix}${key.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`;
}

/**
 * Persistent KeyValueStorage for offline sanitized WorkspaceFrameCache (M15).
 * Stores each host skeleton in an isolated app-sandbox file so `wipeHost`
 * deletes it atomically with zero residue (`AC-M15-4`).
 */
export function createFileKeyValueStorage(): KeyValueStorage {
  const memoryFallback = new Map<string, string>();
  const baseDir = FileSystem.documentDirectory ? `${FileSystem.documentDirectory}th-cache/` : null;
  let dirReady = false;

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
      await FileSystem.writeAsStringAsync(uri, value).catch(() => {});
    },
    async removeItem(key: string): Promise<void> {
      memoryFallback.delete(key);
      const dir = await ensureDir();
      if (!dir) return;
      const uri = `${dir}${safeFileName('kv-', key)}`;
      await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
    },
  };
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
