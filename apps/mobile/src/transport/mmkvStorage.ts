import { encodeBase64Url, type KeyValueStorage, type RemoteCryptoProvider } from '@tidehand/remote-protocol';
import { TransientEncryptionUnavailableError } from './encryptedStorage';
import { mobileCryptoProvider } from './mobileCrypto';
import type { SecretStorageAdapter } from './secureStore';

interface LegacyFallbackStorage extends KeyValueStorage {
  getItemStrict?: (key: string) => Promise<string | null> | string | null;
}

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
/** Persistent sentinel written to MMKV once all owned legacy FileKV keys have been migrated or verified absent. */
export const MMKV_LEGACY_MIGRATED_SENTINEL_KEY = '__th_legacy_migrated_v1';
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
  legacyFallback?: LegacyFallbackStorage;
  /** Keep an in-memory mirror for plaintext preferences when native MMKV is unavailable. */
  useMemoryMirror?: boolean;
  /** Legacy key prefixes owned by other storage instances sharing the same `legacyFallback`. */
  preservedLegacyPrefixes?: readonly string[];
  /** Explicit legacy key prefixes owned exclusively by this storage instance. */
  ownedLegacyPrefixes?: readonly string[];
  onError?: MmkvErrorReporter;
}

/**
 * Shared migrating MMKV storage core uniting plaintext and encrypted adapters
 * with bounded diagnostic reporting, caller-supplied legacy prefix isolation,
 * fallback dirty-key recovery, and one-time migration tracking to avoid
 * repeated filesystem syscalls.
 */
function createMigratingMmkvStorage(config: MigratingMmkvAdapterConfig): MobileKeyValueStorage {
  const report = config.onError ?? createDefaultErrorReporter(config.id);
  const memoryMirror = config.useMemoryMirror ? new Map<string, string>() : null;
  const preservedPrefixes = config.preservedLegacyPrefixes ?? [];
  const ownedPrefixes = config.ownedLegacyPrefixes;
  const settledLegacyKeys = new Set<string>();
  const fallbackDirtyKeys = new Set<string>();
  const inFlightLegacyRemovals = new Set<string>();
  let sentinelConfirmed = false;
  let remainingLegacyKeys: Set<string> | null = null;
  let legacyProbeStarted = false;
  let globalMutationGen = 0;
  const keyMutationGen = new Map<string, number>();

  function bumpKeyMutation(key: string): void {
    keyMutationGen.set(key, (keyMutationGen.get(key) ?? 0) + 1);
  }

  function isOwnedLegacyKey(key: string): boolean {
    if (ownedPrefixes && ownedPrefixes.length > 0) {
      return ownedPrefixes.some((prefix) => key.startsWith(prefix));
    }
    return !preservedPrefixes.some((prefix) => key.startsWith(prefix));
  }

  function isLegacySentinelSet(mmkv: MmkvInstanceLike): boolean {
    if (fallbackDirtyKeys.size > 0) return false;
    if (sentinelConfirmed) return true;
    try {
      if (mmkv.getString(MMKV_LEGACY_MIGRATED_SENTINEL_KEY) === '1') {
        sentinelConfirmed = true;
        return true;
      }
    } catch (err) {
      report('sentinel.read', err);
    }
    return false;
  }

  function persistLegacySentinel(mmkv: MmkvInstanceLike): void {
    if (fallbackDirtyKeys.size > 0) return;
    sentinelConfirmed = true;
    remainingLegacyKeys = null;
    try {
      mmkv.set(MMKV_LEGACY_MIGRATED_SENTINEL_KEY, '1');
    } catch (err) {
      sentinelConfirmed = false;
      report('sentinel.write', err);
    }
  }

  function markLegacyKeySettled(key: string, mmkv?: MmkvInstanceLike | null): void {
    settledLegacyKeys.add(key);
    if (remainingLegacyKeys) {
      remainingLegacyKeys.delete(key);
      if (remainingLegacyKeys.size === 0 && mmkv) {
        persistLegacySentinel(mmkv);
      }
    }
  }

  function invalidateMmkvForLegacyFallback(mmkv: MmkvInstanceLike, key: string): void {
    fallbackDirtyKeys.add(key);
    settledLegacyKeys.delete(key);
    sentinelConfirmed = false;
    legacyProbeStarted = false;
    remainingLegacyKeys = null;
    try {
      mmkv.delete(key);
    } catch (delErr) {
      report('setItem.fallbackDeleteMmkv', delErr);
    }
    try {
      mmkv.delete(MMKV_LEGACY_MIGRATED_SENTINEL_KEY);
    } catch (sentinelErr) {
      report('setItem.fallbackDeleteSentinel', sentinelErr);
    }
  }

  function maybeProbeLegacyDirectory(mmkv: MmkvInstanceLike): void {
    const listLegacy = config.legacyFallback?.listKeys;
    if (!listLegacy || legacyProbeStarted || fallbackDirtyKeys.size > 0 || isLegacySentinelSet(mmkv)) return;
    legacyProbeStarted = true;
    const probeGlobalGen = globalMutationGen;
    void Promise.resolve(listLegacy())
      .then((keys) => {
        if (sentinelConfirmed || fallbackDirtyKeys.size > 0 || globalMutationGen !== probeGlobalGen) {
          legacyProbeStarted = false;
          return;
        }
        const remaining = keys.filter((k) => isOwnedLegacyKey(k) && !settledLegacyKeys.has(k));
        if (remaining.length === 0) {
          persistLegacySentinel(mmkv);
        } else {
          remainingLegacyKeys = new Set(remaining);
        }
      })
      .catch((err) => {
        legacyProbeStarted = false;
        report('sentinel.probeLegacy', err);
      });
  }

  function cleanupLegacyKeyOnWrite(mmkv: MmkvInstanceLike, key: string, wasFallbackDirty: boolean): void {
    if (!config.legacyFallback) return;
    if (!wasFallbackDirty && (isLegacySentinelSet(mmkv) || settledLegacyKeys.has(key))) return;
    if (inFlightLegacyRemovals.has(key)) return;
    inFlightLegacyRemovals.add(key);
    void Promise.resolve(config.legacyFallback.removeItem(key))
      .then(() => {
        inFlightLegacyRemovals.delete(key);
        if (fallbackDirtyKeys.has(key)) return;
        markLegacyKeySettled(key, mmkv);
        maybeProbeLegacyDirectory(mmkv);
      })
      .catch((err) => {
        inFlightLegacyRemovals.delete(key);
        report('setItem.removeLegacy', err);
      });
  }

  function readLegacyValue(key: string): Promise<string | null> | string | null {
    const legacy = config.legacyFallback!;
    return typeof legacy.getItemStrict === 'function' ? legacy.getItemStrict(key) : legacy.getItem(key);
  }

  function readAndMigrateLegacy(mmkv: MmkvInstanceLike, key: string): Promise<string | null> | null {
    if (!config.legacyFallback) return null;
    const isFallbackDirty = fallbackDirtyKeys.has(key);
    if (!isFallbackDirty && (isLegacySentinelSet(mmkv) || settledLegacyKeys.has(key))) return null;
    const startGlobalGen = globalMutationGen;
    const startKeyGen = keyMutationGen.get(key) ?? 0;
    return Promise.resolve()
      .then(() => readLegacyValue(key))
      .then((legacy) => {
        const mutatedConcurrently =
          globalMutationGen !== startGlobalGen || (keyMutationGen.get(key) ?? 0) !== startKeyGen;
        if (mutatedConcurrently) {
          // A concurrent setItem/removeItem/removeByPrefix/clearAll ran while this legacy
          // read was in flight; never overwrite MMKV with stale legacy data.
          if (!fallbackDirtyKeys.has(key)) {
            try {
              const current = mmkv.getString(key);
              return typeof current === 'string' ? current : null;
            } catch {
              return null;
            }
          }
          return null;
        }

        if (!isFallbackDirty) {
          if (settledLegacyKeys.has(key)) {
            try {
              const current = mmkv.getString(key);
              return typeof current === 'string' ? current : null;
            } catch {
              return null;
            }
          }
          try {
            const existingInMmkv = mmkv.getString(key);
            if (typeof existingInMmkv === 'string') return existingInMmkv;
          } catch {
            // Proceed with migration if MMKV probe failed.
          }
        }

        if (typeof legacy === 'string') {
          try {
            mmkv.set(key, legacy);
            fallbackDirtyKeys.delete(key);
          } catch (err) {
            report('migrate.setMmkv', err);
            return legacy;
          }
          if (!inFlightLegacyRemovals.has(key)) {
            inFlightLegacyRemovals.add(key);
            void Promise.resolve(config.legacyFallback?.removeItem(key))
              .then(() => {
                inFlightLegacyRemovals.delete(key);
                if (fallbackDirtyKeys.has(key)) return;
                markLegacyKeySettled(key, mmkv);
                maybeProbeLegacyDirectory(mmkv);
              })
              .catch((err) => {
                inFlightLegacyRemovals.delete(key);
                report('migrate.removeLegacy', err);
              });
          }
          return legacy;
        }
        fallbackDirtyKeys.delete(key);
        markLegacyKeySettled(key, mmkv);
        maybeProbeLegacyDirectory(mmkv);
        return null;
      })
      .catch((err) => {
        if (err instanceof TransientEncryptionUnavailableError) {
          // Keychain is transiently locked while ciphertext exists on disk: fail closed
          // without settling this key or writing the migration sentinel.
          report('getItem.legacyTransientLock', err);
          return null;
        }
        report('getItem.legacy', err);
        return null;
      });
  }

  return {
    isNativeMmkvActive(): boolean {
      return config.resolveSync() !== null;
    },

    getItemSync(key: string): string | null {
      if (fallbackDirtyKeys.has(key)) {
        return memoryMirror?.get(key) ?? null;
      }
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
        if (!fallbackDirtyKeys.has(key)) {
          try {
            const val = fast.getString(key);
            if (typeof val === 'string') return val;
          } catch (err) {
            report('getItem.sync', err);
          }
        }
        return readAndMigrateLegacy(fast, key);
      }

      return (async () => {
        const mmkv = await config.resolveAsync();
        if (mmkv) {
          if (!fallbackDirtyKeys.has(key)) {
            try {
              const val = mmkv.getString(key);
              if (typeof val === 'string') return val;
            } catch (err) {
              report('getItem.async', err);
            }
          }
          return await readAndMigrateLegacy(mmkv, key);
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
      bumpKeyMutation(key);
      memoryMirror?.set(key, value);
      const fast = config.resolveSync();
      if (fast) {
        try {
          fast.set(key, value);
          const wasFallbackDirty = fallbackDirtyKeys.delete(key);
          cleanupLegacyKeyOnWrite(fast, key, wasFallbackDirty);
          return;
        } catch (err) {
          report('setItem.sync', err);
          if (config.legacyFallback) {
            invalidateMmkvForLegacyFallback(fast, key);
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
            const wasFallbackDirty = fallbackDirtyKeys.delete(key);
            cleanupLegacyKeyOnWrite(mmkv, key, wasFallbackDirty);
            return;
          } catch (err) {
            report('setItem.async', err);
            if (config.legacyFallback) {
              invalidateMmkvForLegacyFallback(mmkv, key);
              await Promise.resolve(config.legacyFallback.setItem(key, value));
            }
            return;
          }
        }
        if (config.legacyFallback) {
          await Promise.resolve(config.legacyFallback.setItem(key, value));
        }
      })();
    },

    async removeItem(key: string): Promise<void> {
      bumpKeyMutation(key);
      memoryMirror?.delete(key);
      const mmkv = config.resolveSync() ?? (await config.resolveAsync());
      if (mmkv) {
        try {
          mmkv.delete(key);
        } catch (err) {
          report('removeItem.mmkv', err);
        }
      }
      const wasFallbackDirty = fallbackDirtyKeys.has(key);
      if (
        config.legacyFallback &&
        (!mmkv || wasFallbackDirty || (!isLegacySentinelSet(mmkv) && !settledLegacyKeys.has(key)))
      ) {
        let removedFromLegacy = false;
        await Promise.resolve(config.legacyFallback.removeItem(key))
          .then(() => {
            removedFromLegacy = true;
          })
          .catch((err) => report('removeItem.legacy', err));
        if (removedFromLegacy) {
          fallbackDirtyKeys.delete(key);
          if (mmkv) {
            markLegacyKeySettled(key, mmkv);
            maybeProbeLegacyDirectory(mmkv);
          }
        }
      } else {
        fallbackDirtyKeys.delete(key);
      }
    },

    async listKeys(): Promise<string[]> {
      const keys = new Set<string>(memoryMirror ? memoryMirror.keys() : []);
      for (const dirtyKey of fallbackDirtyKeys) {
        keys.add(dirtyKey);
      }
      const mmkv = config.resolveSync() ?? (await config.resolveAsync());
      if (mmkv) {
        try {
          for (const k of mmkv.getAllKeys()) {
            if (k !== MMKV_LEGACY_MIGRATED_SENTINEL_KEY) keys.add(k);
          }
        } catch (err) {
          report('listKeys.mmkv', err);
        }
      }
      if (config.legacyFallback?.listKeys && (!mmkv || !isLegacySentinelSet(mmkv))) {
        const legacy = await Promise.resolve(config.legacyFallback.listKeys()).catch((err) => {
          report('listKeys.legacy', err);
          return [];
        });
        for (const k of legacy) {
          if (isOwnedLegacyKey(k)) keys.add(k);
        }
      }
      return [...keys];
    },

    async removeByPrefix(prefix: string): Promise<void> {
      globalMutationGen += 1;
      if (memoryMirror) {
        for (const k of [...memoryMirror.keys()]) {
          if (k.startsWith(prefix)) memoryMirror.delete(k);
        }
      }
      const mmkv = config.resolveSync() ?? (await config.resolveAsync());
      if (mmkv) {
        try {
          for (const k of mmkv.getAllKeys()) {
            if (k !== MMKV_LEGACY_MIGRATED_SENTINEL_KEY && k.startsWith(prefix)) mmkv.delete(k);
          }
        } catch (err) {
          report('removeByPrefix.mmkv', err);
        }
      }
      if (config.legacyFallback) {
        if (config.legacyFallback.listKeys && (!mmkv || !isLegacySentinelSet(mmkv))) {
          const legacy = await Promise.resolve(config.legacyFallback.listKeys()).catch((err) => {
            report('removeByPrefix.listLegacy', err);
            return [];
          });
          const targets = new Set<string>(legacy.filter((k) => k.startsWith(prefix) && isOwnedLegacyKey(k)));
          for (const dirtyKey of fallbackDirtyKeys) {
            if (dirtyKey.startsWith(prefix) && isOwnedLegacyKey(dirtyKey)) targets.add(dirtyKey);
          }
          await Promise.all(
            [...targets].map((k) =>
              Promise.resolve(config.legacyFallback!.removeItem(k))
                .then(() => {
                  fallbackDirtyKeys.delete(k);
                  if (mmkv) markLegacyKeySettled(k, mmkv);
                })
                .catch((err) => report('removeByPrefix.removeLegacy', err)),
            ),
          );
        } else if (fallbackDirtyKeys.size > 0) {
          const dirtyTargets = [...fallbackDirtyKeys].filter((k) => k.startsWith(prefix) && isOwnedLegacyKey(k));
          await Promise.all(
            dirtyTargets.map((k) =>
              Promise.resolve(config.legacyFallback!.removeItem(k))
                .then(() => {
                  fallbackDirtyKeys.delete(k);
                  if (mmkv) markLegacyKeySettled(k, mmkv);
                })
                .catch((err) => report('removeByPrefix.removeLegacy', err)),
            ),
          );
        }
      }
    },

    async clearAll(): Promise<void> {
      globalMutationGen += 1;
      memoryMirror?.clear();
      const mmkv = config.resolveSync() ?? (await config.resolveAsync());
      const wasSentinelSet = mmkv ? isLegacySentinelSet(mmkv) : false;
      if (mmkv) {
        try {
          mmkv.clearAll();
        } catch (err) {
          report('clearAll.mmkv', err);
        }
      }
      let legacyClearSucceeded = wasSentinelSet;
      if (config.legacyFallback && !wasSentinelSet) {
        if (config.legacyFallback.listKeys) {
          let listOk = true;
          const legacy = await Promise.resolve(config.legacyFallback.listKeys()).catch((err) => {
            listOk = false;
            report('clearAll.listLegacy', err);
            return [];
          });
          const targets = new Set<string>(legacy.filter(isOwnedLegacyKey));
          for (const dirtyKey of fallbackDirtyKeys) {
            if (isOwnedLegacyKey(dirtyKey)) targets.add(dirtyKey);
          }
          let allRemoved = listOk;
          await Promise.all(
            [...targets].map((k) =>
              Promise.resolve(config.legacyFallback!.removeItem(k))
                .then(() => {
                  fallbackDirtyKeys.delete(k);
                })
                .catch((err) => {
                  allRemoved = false;
                  report('clearAll.removeLegacy', err);
                }),
            ),
          );
          legacyClearSucceeded = allRemoved;
        } else if (fallbackDirtyKeys.size > 0) {
          let allRemoved = true;
          await Promise.all(
            [...fallbackDirtyKeys].map((k) =>
              Promise.resolve(config.legacyFallback!.removeItem(k))
                .then(() => {
                  fallbackDirtyKeys.delete(k);
                })
                .catch((err) => {
                  allRemoved = false;
                  report('clearAll.removeLegacy', err);
                }),
            ),
          );
          legacyClearSucceeded = allRemoved;
        }
      }
      settledLegacyKeys.clear();
      inFlightLegacyRemovals.clear();
      remainingLegacyKeys = null;
      sentinelConfirmed = false;
      legacyProbeStarted = false;
      if (mmkv && config.legacyFallback && legacyClearSucceeded && fallbackDirtyKeys.size === 0) {
        persistLegacySentinel(mmkv);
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
  legacyFallback?: LegacyFallbackStorage;
  factory?: MmkvFactory;
  preservedLegacyPrefixes?: readonly string[];
  ownedLegacyPrefixes?: readonly string[];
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
    ownedLegacyPrefixes: options.ownedLegacyPrefixes,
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
  legacyFallback: LegacyFallbackStorage;
  factory?: MmkvFactory;
  crypto?: RemoteCryptoProvider;
  preservedLegacyPrefixes?: readonly string[];
  ownedLegacyPrefixes?: readonly string[];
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
    preservedLegacyPrefixes: options.preservedLegacyPrefixes,
    ownedLegacyPrefixes: options.ownedLegacyPrefixes,
    onError: report,
  });
}
