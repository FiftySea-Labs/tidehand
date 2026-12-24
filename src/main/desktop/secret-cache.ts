import { HostError, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';

export interface SecretBackend {
  isAvailable(): Promise<boolean>;
  encrypt(plaintext: string): Promise<Buffer>;
  decrypt(ciphertext: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
}

export interface SecretHooks {
  onSecret?(id: string, value: string): void;
  onRemove?(id: string): void;
}

interface CacheEntry {
  ciphertext: string;
  plaintext: string;
}

/**
 * Wraps an OS keychain/encryption backend with ciphertext-keyed in-memory
 * caching and single-flight decryption deduplication so repeated or concurrent
 * secret reads (such as MCP OAuth proxy requests) do not repeatedly hit the OS
 * Keychain within a single host process lifetime.
 */
export function createCachedSecrets(store: Store, backend: SecretBackend, hooks?: SecretHooks) {
  const cache = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<string | undefined>>();

  async function ensureAvailable() {
    if (!(await backend.isAvailable())) throw new HostError('KEYCHAIN_UNAVAILABLE');
  }

  return {
    isAvailable(): Promise<boolean> {
      return backend.isAvailable();
    },

    async get(id: string): Promise<string | undefined> {
      const record = store.get(STORE_TABLES.secret_material, id);
      if (!record || typeof record.value !== 'string') {
        cache.delete(id);
        return undefined;
      }
      const ciphertext = record.value;
      const cached = cache.get(id);
      if (cached && cached.ciphertext === ciphertext) {
        return cached.plaintext;
      }

      const flightKey = `${id}\0${ciphertext}`;
      const pending = inflight.get(flightKey);
      if (pending) return pending;

      const work = (async () => {
        await ensureAvailable();
        try {
          const { result, shouldReEncrypt } = await backend.decrypt(Buffer.from(ciphertext, 'base64'));
          hooks?.onSecret?.(id, result);
          let activeCiphertext = ciphertext;
          if (shouldReEncrypt) {
            const replacement = (await backend.encrypt(result)).toString('base64');
            if (store.get(STORE_TABLES.secret_material, id)?.value === ciphertext) {
              store.put(STORE_TABLES.secret_material, { id, value: replacement });
              activeCiphertext = replacement;
            }
          }
          // Only cache if the underlying record was not concurrently replaced or removed.
          if (store.get(STORE_TABLES.secret_material, id)?.value === activeCiphertext) {
            cache.set(id, { ciphertext: activeCiphertext, plaintext: result });
          }
          return result;
        } catch (error) {
          if (error instanceof HostError) throw error;
          throw new HostError('KEYCHAIN_UNAVAILABLE');
        }
      })();

      inflight.set(flightKey, work);
      try {
        return await work;
      } finally {
        if (inflight.get(flightKey) === work) inflight.delete(flightKey);
      }
    },

    async set(id: string, value: string): Promise<void> {
      await ensureAvailable();
      try {
        const encoded = (await backend.encrypt(value)).toString('base64');
        store.put(STORE_TABLES.secret_material, { id, value: encoded });
        cache.set(id, { ciphertext: encoded, plaintext: value });
        hooks?.onSecret?.(id, value);
      } catch (error) {
        if (error instanceof HostError) throw error;
        throw new HostError('KEYCHAIN_UNAVAILABLE');
      }
    },

    async remove(id: string): Promise<void> {
      cache.delete(id);
      store.remove(STORE_TABLES.secret_material, id);
      hooks?.onRemove?.(id);
    },

    clearCache(): void {
      cache.clear();
      inflight.clear();
    },
  };
}
