import { encodeBase64Url, type KeyValueStorage, type RemoteCryptoProvider } from '@tidehand/remote-protocol';
import { mobileCryptoProvider } from './mobileCrypto';
import type { SecretStorageAdapter } from './secureStore';

/**
 * Minimal subset of `react-native-mmkv` v3 `MMKV` used by TideHand mobile.
 * Keeping this interface decoupled allows full unit testing in Node without
 * loading native TurboModules.
 */
export interface MmkvInstanceLike {
  getString(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): void;
  getAllKeys(): string[];
  clearAll(): void;
  contains?(key: string): boolean;
}

export type MmkvFactory = (config: { id: string; encryptionKey?: string }) => MmkvInstanceLike | null;

export interface MobileKeyValueStorage extends KeyValueStorage {
  /** Synchronous frame-0 read when backed by native MMKV; returns `null` when unavailable. */
  getItemSync(key: string): string | null;
  /** Lists all keys stored in this instance (used for orphan GC and cache clear). */
  listKeys(): Promise<string[]> | string[];
  /** Removes every key matching `prefix` from both primary MMKV and any legacy store. */
  removeByPrefix(prefix: string): Promise<void>;
  /** Clears all entries owned by this storage instance. */
  clearAll(): Promise<void>;
  /** True when native MMKV is active (false when running on fallback storage). */
  isNativeMmkvActive(): boolean;
}

const MMKV_ENCRYPTION_KEY_SECRET_ID = 'tidehand.mobile.mmkvKey.v1';
/** MMKV C++ AES-CFB accepts encryption keys up to 16 bytes; 12 random bytes in base64url = exact 16 ASCII bytes. */
const MMKV_KEY_RAW_BYTES = 12;
const MMKV_MAX_KEY_LEN = 16;

let cachedNativeFactory: MmkvFactory | null | undefined;

function defaultNativeMmkvFactory(config: { id: string; encryptionKey?: string }): MmkvInstanceLike | null {
  if (cachedNativeFactory !== undefined) {
    return cachedNativeFactory ? cachedNativeFactory(config) : null;
  }
  // Skip native TurboModule resolution in pure Node test environments where RN globals are absent.
  const isReactNativeRuntime =
    typeof navigator !== 'undefined' && (navigator as { product?: string }).product === 'ReactNative';
  if (!isReactNativeRuntime) {
    cachedNativeFactory = null;
    return null;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('react-native-mmkv') as {
      MMKV?: new (cfg: { id: string; encryptionKey?: string }) => MmkvInstanceLike;
    };
    if (typeof mod?.MMKV !== 'function') {
      cachedNativeFactory = null;
      return null;
    }
    const MmkvCtor = mod.MMKV;
    cachedNativeFactory = (cfg) => {
      try {
        return new MmkvCtor(cfg);
      } catch {
        return null;
      }
    };
    return cachedNativeFactory(config);
  } catch {
    cachedNativeFactory = null;
    return null;
  }
}

function normalizeMmkvEncryptionKey(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MMKV_MAX_KEY_LEN) return null;
  return trimmed;
}

/**
 * Plaintext JSI-synchronous MMKV storage for non-sensitive UI preferences
 * (theme, language, density, per-host collapsed groups, tablet layout).
 * Transparently migrates legacy file-backed keys on first read and falls back
 * gracefully to `legacyFallback` when native MMKV is unavailable.
 */
export function createPlainMmkvStorage(options: {
  id: string;
  legacyFallback?: KeyValueStorage;
  factory?: MmkvFactory;
}): MobileKeyValueStorage {
  const createInstance = options.factory ?? defaultNativeMmkvFactory;
  let instance: MmkvInstanceLike | null | undefined;
  const memoryMirror = new Map<string, string>();

  function getInstance(): MmkvInstanceLike | null {
    if (instance === undefined) {
      instance = createInstance({ id: options.id }) ?? null;
    }
    return instance;
  }

  return {
    isNativeMmkvActive(): boolean {
      return getInstance() !== null;
    },

    getItemSync(key: string): string | null {
      const mmkv = getInstance();
      if (mmkv) {
        try {
          const val = mmkv.getString(key);
          if (typeof val === 'string') return val;
        } catch {
          // Fall through.
        }
      }
      return memoryMirror.get(key) ?? null;
    },

    getItem(key: string): Promise<string | null> | string | null {
      const mmkv = getInstance();
      if (mmkv) {
        try {
          const val = mmkv.getString(key);
          if (typeof val === 'string') return val;
        } catch {
          // Fall through to legacy migration.
        }
        if (!options.legacyFallback) return null;
        return Promise.resolve(options.legacyFallback.getItem(key))
          .then((legacy) => {
            if (typeof legacy === 'string') {
              try {
                mmkv.set(key, legacy);
                void Promise.resolve(options.legacyFallback?.removeItem(key)).catch(() => {});
              } catch {
                // Keep legacy readable if MMKV write fails.
              }
              return legacy;
            }
            return null;
          })
          .catch(() => null);
      }
      if (options.legacyFallback) {
        return Promise.resolve(options.legacyFallback.getItem(key)).then((val) => {
          if (typeof val === 'string') memoryMirror.set(key, val);
          return val;
        });
      }
      return memoryMirror.get(key) ?? null;
    },

    setItem(key: string, value: string): Promise<void> | void {
      memoryMirror.set(key, value);
      const mmkv = getInstance();
      if (mmkv) {
        try {
          mmkv.set(key, value);
          if (options.legacyFallback) {
            void Promise.resolve(options.legacyFallback.removeItem(key)).catch(() => {});
          }
          return;
        } catch {
          // Fall back below.
        }
      }
      if (options.legacyFallback) {
        return options.legacyFallback.setItem(key, value);
      }
    },

    removeItem(key: string): Promise<void> | void {
      memoryMirror.delete(key);
      const mmkv = getInstance();
      if (mmkv) {
        try {
          mmkv.delete(key);
        } catch {
          // Best-effort.
        }
      }
      if (options.legacyFallback) {
        return options.legacyFallback.removeItem(key);
      }
    },

    async listKeys(): Promise<string[]> {
      const keys = new Set<string>(memoryMirror.keys());
      const mmkv = getInstance();
      if (mmkv) {
        try {
          for (const k of mmkv.getAllKeys()) keys.add(k);
        } catch {
          // Ignore.
        }
      }
      if (options.legacyFallback?.listKeys) {
        const legacy = await Promise.resolve(options.legacyFallback.listKeys()).catch(() => []);
        for (const k of legacy) keys.add(k);
      }
      return [...keys];
    },

    async removeByPrefix(prefix: string): Promise<void> {
      for (const k of [...memoryMirror.keys()]) {
        if (k.startsWith(prefix)) memoryMirror.delete(k);
      }
      const mmkv = getInstance();
      if (mmkv) {
        try {
          for (const k of mmkv.getAllKeys()) {
            if (k.startsWith(prefix)) mmkv.delete(k);
          }
        } catch {
          // Ignore.
        }
      }
      if (options.legacyFallback?.listKeys) {
        const legacy = await Promise.resolve(options.legacyFallback.listKeys()).catch(() => []);
        await Promise.all(
          legacy
            .filter((k) => k.startsWith(prefix))
            .map((k) => Promise.resolve(options.legacyFallback!.removeItem(k)).catch(() => {})),
        );
      }
    },

    async clearAll(): Promise<void> {
      memoryMirror.clear();
      const mmkv = getInstance();
      if (mmkv) {
        try {
          mmkv.clearAll();
        } catch {
          // Ignore.
        }
      }
      if (options.legacyFallback?.listKeys) {
        const legacy = await Promise.resolve(options.legacyFallback.listKeys()).catch(() => []);
        // Never touch encrypted offline cache files that may coexist in legacy `th-cache/`.
        const encryptedCachePrefixes = [
          'tidehand:workspace-meta:',
          'tidehand:workspace-pages:',
          'tidehand:workspace-frame:',
          'tidehand:host-ui-prefs:',
          'tidehand:drafts:',
        ];
        await Promise.all(
          legacy
            .filter((k) => !encryptedCachePrefixes.some((p) => k.startsWith(p)))
            .map((k) => Promise.resolve(options.legacyFallback!.removeItem(k)).catch(() => {})),
        );
      }
    },
  };
}

/**
 * Native-AES encrypted MMKV storage backed by a 16-byte Keychain/Keystore key.
 * - Resolves the MMKV instance synchronously on frame 0 whenever Keychain
 *   provides `getItemSync`, enabling <1ms cold-start workspace skeleton reads.
 * - Transparently migrates legacy encrypted file cache keys into MMKV on first read.
 * - Falls back cleanly to `legacyFallback` (AES-256-GCM FileKV) when running
 *   in Node tests or environments without the native MMKV TurboModule.
 */
export function createEncryptedMmkvStorage(options: {
  id: string;
  secrets: SecretStorageAdapter;
  legacyFallback: KeyValueStorage;
  factory?: MmkvFactory;
  crypto?: RemoteCryptoProvider;
}): MobileKeyValueStorage {
  const createInstance = options.factory ?? defaultNativeMmkvFactory;
  const crypto = options.crypto ?? mobileCryptoProvider;
  let syncInstance: MmkvInstanceLike | null = null;
  let instancePromise: Promise<MmkvInstanceLike | null> | null = null;

  function tryOpenSync(): MmkvInstanceLike | null {
    if (syncInstance) return syncInstance;
    if (!options.secrets.getItemSync) return null;
    try {
      const existingKey = normalizeMmkvEncryptionKey(options.secrets.getItemSync(MMKV_ENCRYPTION_KEY_SECRET_ID));
      if (!existingKey) return null;
      const opened = createInstance({ id: options.id, encryptionKey: existingKey });
      if (opened) syncInstance = opened;
      return syncInstance;
    } catch {
      return null;
    }
  }

  async function resolveInstance(): Promise<MmkvInstanceLike | null> {
    const fast = tryOpenSync();
    if (fast) return fast;
    if (!instancePromise) {
      instancePromise = (async () => {
        try {
          let key = normalizeMmkvEncryptionKey(await options.secrets.getItemAsync(MMKV_ENCRYPTION_KEY_SECRET_ID));
          if (!key) {
            key = encodeBase64Url(crypto.randomBytes(MMKV_KEY_RAW_BYTES)).slice(0, MMKV_MAX_KEY_LEN);
            await options.secrets.setItemAsync(MMKV_ENCRYPTION_KEY_SECRET_ID, key);
          }
          const opened = createInstance({ id: options.id, encryptionKey: key });
          if (opened) syncInstance = opened;
          return opened;
        } catch {
          return null;
        }
      })();
    }
    const resolved = await instancePromise;
    if (!resolved) instancePromise = null;
    return resolved;
  }

  return {
    isNativeMmkvActive(): boolean {
      return tryOpenSync() !== null;
    },

    getItemSync(key: string): string | null {
      const mmkv = tryOpenSync();
      if (!mmkv) return null;
      try {
        const val = mmkv.getString(key);
        return typeof val === 'string' ? val : null;
      } catch {
        return null;
      }
    },

    getItem(key: string): Promise<string | null> | string | null {
      const fast = tryOpenSync();
      if (fast) {
        try {
          const val = fast.getString(key);
          if (typeof val === 'string') return val;
        } catch {
          // Fall through to async migration.
        }
      }
      return (async () => {
        const mmkv = await resolveInstance();
        if (mmkv) {
          try {
            const val = mmkv.getString(key);
            if (typeof val === 'string') return val;
          } catch {
            // Fall through to legacy migration.
          }
          const legacy = await Promise.resolve(options.legacyFallback.getItem(key)).catch(() => null);
          if (typeof legacy === 'string') {
            try {
              mmkv.set(key, legacy);
              void Promise.resolve(options.legacyFallback.removeItem(key)).catch(() => {});
            } catch {
              // Preserve legacy copy if MMKV write fails.
            }
            return legacy;
          }
          return null;
        }
        return Promise.resolve(options.legacyFallback.getItem(key)).catch(() => null);
      })();
    },

    async setItem(key: string, value: string): Promise<void> {
      const mmkv = await resolveInstance();
      if (mmkv) {
        try {
          mmkv.set(key, value);
          void Promise.resolve(options.legacyFallback.removeItem(key)).catch(() => {});
          return;
        } catch {
          // Fall back to encrypted file storage if MMKV throws.
        }
      }
      await Promise.resolve(options.legacyFallback.setItem(key, value));
    },

    async removeItem(key: string): Promise<void> {
      const mmkv = await resolveInstance();
      if (mmkv) {
        try {
          mmkv.delete(key);
        } catch {
          // Best-effort.
        }
      }
      await Promise.resolve(options.legacyFallback.removeItem(key)).catch(() => {});
    },

    async listKeys(): Promise<string[]> {
      const keys = new Set<string>();
      const mmkv = await resolveInstance();
      if (mmkv) {
        try {
          for (const k of mmkv.getAllKeys()) keys.add(k);
        } catch {
          // Ignore.
        }
      }
      if (options.legacyFallback.listKeys) {
        const legacy = await Promise.resolve(options.legacyFallback.listKeys()).catch(() => []);
        for (const k of legacy) keys.add(k);
      }
      return [...keys];
    },

    async removeByPrefix(prefix: string): Promise<void> {
      const mmkv = await resolveInstance();
      if (mmkv) {
        try {
          for (const k of mmkv.getAllKeys()) {
            if (k.startsWith(prefix)) mmkv.delete(k);
          }
        } catch {
          // Ignore.
        }
      }
      if (options.legacyFallback.listKeys) {
        const legacy = await Promise.resolve(options.legacyFallback.listKeys()).catch(() => []);
        await Promise.all(
          legacy
            .filter((k) => k.startsWith(prefix))
            .map((k) => Promise.resolve(options.legacyFallback.removeItem(k)).catch(() => {})),
        );
      }
    },

    async clearAll(): Promise<void> {
      const mmkv = await resolveInstance();
      if (mmkv) {
        try {
          mmkv.clearAll();
        } catch {
          // Ignore.
        }
      }
      if (options.legacyFallback.listKeys) {
        const legacy = await Promise.resolve(options.legacyFallback.listKeys()).catch(() => []);
        await Promise.all(legacy.map((k) => Promise.resolve(options.legacyFallback.removeItem(k)).catch(() => {})));
      }
    },
  };
}
