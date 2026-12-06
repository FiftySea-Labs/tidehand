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

export type MmkvErrorReporter = (op: string, error: unknown) => void;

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
const ERROR_LOG_THROTTLE_MS = 30_000;

let cachedNativeFactory: MmkvFactory | null | undefined;
const lastErrorLogByKey = new Map<string, number>();

function isReactNativeRuntime(): boolean {
  return typeof navigator !== 'undefined' && (navigator as { product?: string }).product === 'ReactNative';
}

function createDefaultErrorReporter(storageId: string): MmkvErrorReporter {
  return (op, error) => {
    if (!isReactNativeRuntime()) return;
    const throttleKey = `${storageId}:${op}`;
    const now = Date.now();
    const prev = lastErrorLogByKey.get(throttleKey) ?? 0;
    if (now - prev < ERROR_LOG_THROTTLE_MS) return;
    lastErrorLogByKey.set(throttleKey, now);
    const msg = error instanceof Error ? error.message : String(error ?? 'unknown');
    console.warn(`[mmkv:${storageId}] ${op} failed:`, msg);
  };
}

function defaultNativeMmkvFactory(config: { id: string; encryptionKey?: string }): MmkvInstanceLike | null {
  if (cachedNativeFactory !== undefined) {
    return cachedNativeFactory ? cachedNativeFactory(config) : null;
  }
  // Skip native TurboModule resolution in pure Node test environments where RN globals are absent.
  if (!isReactNativeRuntime()) {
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
      } catch (err) {
        createDefaultErrorReporter(cfg.id)('open', err);
        return null;
      }
    };
    return cachedNativeFactory(config);
  } catch (err) {
    createDefaultErrorReporter(config.id)('loadModule', err);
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

interface MigratingMmkvAdapterConfig {
  id: string;
  resolveSync: () => MmkvInstanceLike | null;
  resolveAsync: () => Promise<MmkvInstanceLike | null>;
  legacyFallback?: KeyValueStorage;
  /** Keep an in-memory mirror for plaintext preferences when native MMKV is unavailable. */
  useMemoryMirror?: boolean;
  /** Legacy key prefixes owned by other storage instances sharing the same `legacyFallback`. */
  preservedLegacyPrefixes?: readonly string[];
  onError?: MmkvErrorReporter;
}

/**
 * Shared migrating MMKV storage core uniting plaintext and encrypted adapters
 * with bounded diagnostic reporting and caller-supplied legacy prefix isolation.
 */
function createMigratingMmkvStorage(config: MigratingMmkvAdapterConfig): MobileKeyValueStorage {
  const report = config.onError ?? createDefaultErrorReporter(config.id);
  const memoryMirror = config.useMemoryMirror ? new Map<string, string>() : null;
  const preservedPrefixes = config.preservedLegacyPrefixes ?? [];

  function shouldDeleteLegacyKey(key: string): boolean {
    return !preservedPrefixes.some((prefix) => key.startsWith(prefix));
  }

  return {
    isNativeMmkvActive(): boolean {
      return config.resolveSync() !== null;
    },

    getItemSync(key: string): string | null {
      const mmkv = config.resolveSync();
      if (mmkv) {
        try {
          const val = mmkv.getString(key);
          if (typeof val === 'string') return val;
        } catch (err) {
          report('getItemSync', err);
        }
      }
      return memoryMirror?.get(key) ?? null;
    },

    getItem(key: string): Promise<string | null> | string | null {
      const fast = config.resolveSync();
      if (fast) {
        try {
          const val = fast.getString(key);
          if (typeof val === 'string') return val;
        } catch (err) {
          report('getItem.sync', err);
        }
        if (!config.legacyFallback) return null;
        return Promise.resolve(config.legacyFallback.getItem(key))
          .then((legacy) => {
            if (typeof legacy === 'string') {
              try {
                fast.set(key, legacy);
                void Promise.resolve(config.legacyFallback?.removeItem(key)).catch((err) =>
                  report('migrate.removeLegacy', err),
                );
              } catch (err) {
                report('migrate.setMmkv', err);
              }
              return legacy;
            }
            return null;
          })
          .catch((err) => {
            report('getItem.legacy', err);
            return null;
          });
      }

      return (async () => {
        const mmkv = await config.resolveAsync();
        if (mmkv) {
          try {
            const val = mmkv.getString(key);
            if (typeof val === 'string') return val;
          } catch (err) {
            report('getItem.async', err);
          }
          if (!config.legacyFallback) return null;
          const legacy = await Promise.resolve(config.legacyFallback.getItem(key)).catch((err) => {
            report('getItem.legacy', err);
            return null;
          });
          if (typeof legacy === 'string') {
            try {
              mmkv.set(key, legacy);
              void Promise.resolve(config.legacyFallback.removeItem(key)).catch((err) =>
                report('migrate.removeLegacy', err),
              );
            } catch (err) {
              report('migrate.setMmkv', err);
            }
            return legacy;
          }
          return null;
        }
        if (config.legacyFallback) {
          return Promise.resolve(config.legacyFallback.getItem(key))
            .then((val) => {
              if (memoryMirror && typeof val === 'string') memoryMirror.set(key, val);
              return val;
            })
            .catch((err) => {
              report('getItem.fallback', err);
              return null;
            });
        }
        return memoryMirror?.get(key) ?? null;
      })();
    },

    setItem(key: string, value: string): Promise<void> | void {
      memoryMirror?.set(key, value);
      const fast = config.resolveSync();
      if (fast) {
        try {
          fast.set(key, value);
          if (config.legacyFallback) {
            void Promise.resolve(config.legacyFallback.removeItem(key)).catch((err) =>
              report('setItem.removeLegacy', err),
            );
          }
          return;
        } catch (err) {
          report('setItem.sync', err);
          if (config.legacyFallback) {
            return config.legacyFallback.setItem(key, value);
          }
          return;
        }
      }
      return (async () => {
        const mmkv = await config.resolveAsync();
        if (mmkv) {
          try {
            mmkv.set(key, value);
            if (config.legacyFallback) {
              void Promise.resolve(config.legacyFallback.removeItem(key)).catch((err) =>
                report('setItem.removeLegacy', err),
              );
            }
            return;
          } catch (err) {
            report('setItem.async', err);
          }
        }
        if (config.legacyFallback) {
          await Promise.resolve(config.legacyFallback.setItem(key, value));
        }
      })();
    },

    async removeItem(key: string): Promise<void> {
      memoryMirror?.delete(key);
      const mmkv = config.resolveSync() ?? (await config.resolveAsync());
      if (mmkv) {
        try {
          mmkv.delete(key);
        } catch (err) {
          report('removeItem.mmkv', err);
        }
      }
      if (config.legacyFallback) {
        await Promise.resolve(config.legacyFallback.removeItem(key)).catch((err) => report('removeItem.legacy', err));
      }
    },

    async listKeys(): Promise<string[]> {
      const keys = new Set<string>(memoryMirror ? memoryMirror.keys() : []);
      const mmkv = config.resolveSync() ?? (await config.resolveAsync());
      if (mmkv) {
        try {
          for (const k of mmkv.getAllKeys()) keys.add(k);
        } catch (err) {
          report('listKeys.mmkv', err);
        }
      }
      if (config.legacyFallback?.listKeys) {
        const legacy = await Promise.resolve(config.legacyFallback.listKeys()).catch((err) => {
          report('listKeys.legacy', err);
          return [];
        });
        for (const k of legacy) keys.add(k);
      }
      return [...keys];
    },

    async removeByPrefix(prefix: string): Promise<void> {
      if (memoryMirror) {
        for (const k of [...memoryMirror.keys()]) {
          if (k.startsWith(prefix)) memoryMirror.delete(k);
        }
      }
      const mmkv = config.resolveSync() ?? (await config.resolveAsync());
      if (mmkv) {
        try {
          for (const k of mmkv.getAllKeys()) {
            if (k.startsWith(prefix)) mmkv.delete(k);
          }
        } catch (err) {
          report('removeByPrefix.mmkv', err);
        }
      }
      if (config.legacyFallback?.listKeys) {
        const legacy = await Promise.resolve(config.legacyFallback.listKeys()).catch((err) => {
          report('removeByPrefix.listLegacy', err);
          return [];
        });
        await Promise.all(
          legacy
            .filter((k) => k.startsWith(prefix))
            .map((k) =>
              Promise.resolve(config.legacyFallback!.removeItem(k)).catch((err) =>
                report('removeByPrefix.removeLegacy', err),
              ),
            ),
        );
      }
    },

    async clearAll(): Promise<void> {
      memoryMirror?.clear();
      const mmkv = config.resolveSync() ?? (await config.resolveAsync());
      if (mmkv) {
        try {
          mmkv.clearAll();
        } catch (err) {
          report('clearAll.mmkv', err);
        }
      }
      if (config.legacyFallback?.listKeys) {
        const legacy = await Promise.resolve(config.legacyFallback.listKeys()).catch((err) => {
          report('clearAll.listLegacy', err);
          return [];
        });
        await Promise.all(
          legacy
            .filter(shouldDeleteLegacyKey)
            .map((k) =>
              Promise.resolve(config.legacyFallback!.removeItem(k)).catch((err) =>
                report('clearAll.removeLegacy', err),
              ),
            ),
        );
      }
    },
  };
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
  preservedLegacyPrefixes?: readonly string[];
  onError?: MmkvErrorReporter;
}): MobileKeyValueStorage {
  const createInstance = options.factory ?? defaultNativeMmkvFactory;
  let instance: MmkvInstanceLike | null | undefined;

  function getInstance(): MmkvInstanceLike | null {
    if (instance === undefined) {
      instance = createInstance({ id: options.id }) ?? null;
    }
    return instance;
  }

  return createMigratingMmkvStorage({
    id: options.id,
    resolveSync: getInstance,
    resolveAsync: async () => getInstance(),
    legacyFallback: options.legacyFallback,
    useMemoryMirror: true,
    preservedLegacyPrefixes: options.preservedLegacyPrefixes,
    onError: options.onError,
  });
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
  onError?: MmkvErrorReporter;
}): MobileKeyValueStorage {
  const createInstance = options.factory ?? defaultNativeMmkvFactory;
  const crypto = options.crypto ?? mobileCryptoProvider;
  const report = options.onError ?? createDefaultErrorReporter(options.id);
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
    } catch (err) {
      report('openEncrypted.sync', err);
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
        } catch (err) {
          report('openEncrypted.async', err);
          return null;
        }
      })();
    }
    const resolved = await instancePromise;
    if (!resolved) instancePromise = null;
    return resolved;
  }

  return createMigratingMmkvStorage({
    id: options.id,
    resolveSync: tryOpenSync,
    resolveAsync: resolveInstance,
    legacyFallback: options.legacyFallback,
    useMemoryMirror: false,
    onError: report,
  });
}
