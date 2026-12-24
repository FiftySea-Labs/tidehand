import {
  decodeBase64Url,
  encodeBase64Url,
  type KeyValueStorage,
  type RemoteCryptoProvider,
} from '@tidehand/remote-protocol';
import { mobileCryptoProvider } from './mobileCrypto';
import type { SecretStorageAdapter } from './secureStore';

const CACHE_KEY_SECRET_ID = 'tidehand.mobile.cacheKey.v1';
// Avoid invoking global TextEncoder at module evaluation time on Hermes.
const ENCRYPTED_CACHE_AAD_V1 = Uint8Array.from('tidehand-mobile-cache-v1', (ch) => ch.charCodeAt(0));

function buildKeyBoundAadV2(key: string): Uint8Array {
  return new TextEncoder().encode(`tidehand-mobile-cache-v2:${key}`);
}

interface EncryptedCacheEnvelope {
  v: 1 | 2;
  enc: 'aes-256-gcm';
  iv: string;
  ct: string;
}

/**
 * Thrown by `EncryptedKeyValueStorage.getItemStrict` when valid ciphertext exists
 * on disk while the OS Keychain/Keystore master key is transiently unavailable
 * (e.g. iOS background wake under `errSecInteractionNotAllowed`).
 * Callers such as migrating MMKV adapters must treat this as transient failure
 * rather than an absent legacy key.
 */
export class TransientEncryptionUnavailableError extends Error {
  readonly code = 'TRANSIENT_ENCRYPTION_UNAVAILABLE';

  constructor(key: string) {
    super(`Encryption master key transiently unavailable while reading "${key}"`);
    this.name = 'TransientEncryptionUnavailableError';
  }
}

export interface EncryptedKeyValueStorage extends KeyValueStorage {
  /**
   * Strict read variant that distinguishes a genuinely absent key (`null`) from
   * intact ciphertext blocked by a transient Keychain/Keystore lock (throws
   * `TransientEncryptionUnavailableError`).
   */
  getItemStrict(key: string): Promise<string | null>;
}

/**
 * Pure-TS AES-256-GCM encrypted KeyValueStorage wrapper backed by an OS
 * Keychain/Keystore master key.
 * - v2 envelopes cryptographically bind `key` into AES-GCM AAD so ciphertext
 *   cannot be transplanted across host files.
 * - Legacy v1 envelopes and plaintext JSON values remain readable and are
 *   seamlessly upgraded to v2 on next write.
 * - Unrecoverable corrupt encrypted envelopes are self-healed by deleting the
 *   damaged key and returning `null`.
 */
export function createEncryptedKeyValueStorage(options: {
  inner: KeyValueStorage;
  secrets: SecretStorageAdapter;
  crypto?: RemoteCryptoProvider;
}): EncryptedKeyValueStorage {
  const crypto = options.crypto ?? mobileCryptoProvider;
  let cachedKeyPromise: Promise<Uint8Array | null> | null = null;

  async function resolveMasterKey(): Promise<Uint8Array | null> {
    if (!cachedKeyPromise) {
      cachedKeyPromise = (async () => {
        try {
          const existing = await options.secrets.getItemAsync(CACHE_KEY_SECRET_ID);
          if (existing) {
            const decoded = decodeBase64Url(existing);
            if (decoded && decoded.byteLength === 32) return decoded;
          }
          const fresh = crypto.randomBytes(32);
          await options.secrets.setItemAsync(CACHE_KEY_SECRET_ID, encodeBase64Url(fresh));
          return fresh;
        } catch {
          return null;
        }
      })();
    }
    const key = await cachedKeyPromise;
    if (!key) cachedKeyPromise = null;
    return key;
  }

  async function readItemInternal(key: string, throwOnTransientLock: boolean): Promise<string | null> {
    const raw = await Promise.resolve(options.inner.getItem(key));
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<EncryptedCacheEnvelope>;
      if (
        (parsed?.v === 1 || parsed?.v === 2) &&
        parsed.enc === 'aes-256-gcm' &&
        typeof parsed.iv === 'string' &&
        typeof parsed.ct === 'string'
      ) {
        const masterKey = await resolveMasterKey();
        if (!masterKey) {
          // Transient Keychain lock (e.g. background wake with errSecInteractionNotAllowed):
          // keep intact ciphertext on disk and fail closed instead of deleting it.
          if (throwOnTransientLock) {
            throw new TransientEncryptionUnavailableError(key);
          }
          return null;
        }
        const iv = decodeBase64Url(parsed.iv);
        const ct = decodeBase64Url(parsed.ct);
        if (!iv || !ct) {
          await Promise.resolve(options.inner.removeItem(key)).catch(() => {});
          return null;
        }
        const aad = parsed.v === 2 ? buildKeyBoundAadV2(key) : ENCRYPTED_CACHE_AAD_V1;
        const plainBytes = crypto.aes256GcmDecrypt(masterKey, iv, ct, aad);
        return new TextDecoder().decode(plainBytes);
      }
    } catch (err) {
      if (err instanceof TransientEncryptionUnavailableError) {
        throw err;
      }
      // Corrupt or key-mismatched encrypted envelope: self-heal below.
    }
    if (raw.includes('"enc":"aes-256-gcm"')) {
      await Promise.resolve(options.inner.removeItem(key)).catch(() => {});
      return null;
    }
    return raw;
  }

  return {
    getItem(key: string): Promise<string | null> {
      return readItemInternal(key, false);
    },

    getItemStrict(key: string): Promise<string | null> {
      return readItemInternal(key, true);
    },

    async setItem(key: string, value: string): Promise<void> {
      const masterKey = await resolveMasterKey();
      if (!masterKey) {
        // Fail closed: never persist sensitive offline cache payloads in plaintext.
        return;
      }
      const iv = crypto.randomBytes(12);
      const ct = crypto.aes256GcmEncrypt(masterKey, iv, new TextEncoder().encode(value), buildKeyBoundAadV2(key));
      const envelope: EncryptedCacheEnvelope = {
        v: 2,
        enc: 'aes-256-gcm',
        iv: encodeBase64Url(iv),
        ct: encodeBase64Url(ct),
      };
      await Promise.resolve(options.inner.setItem(key, JSON.stringify(envelope)));
    },

    async removeItem(key: string): Promise<void> {
      await Promise.resolve(options.inner.removeItem(key));
    },

    ...(options.inner.listKeys
      ? {
          async listKeys(): Promise<string[]> {
            return Promise.resolve(options.inner.listKeys!());
          },
        }
      : {}),
  };
}
