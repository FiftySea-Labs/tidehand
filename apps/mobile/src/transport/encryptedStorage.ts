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
const ENCRYPTED_CACHE_AAD = Uint8Array.from('tidehand-mobile-cache-v1', (ch) => ch.charCodeAt(0));

interface EncryptedCacheEnvelope {
  v: 1;
  enc: 'aes-256-gcm';
  iv: string;
  ct: string;
}

/**
 * Pure-TS AES-256-GCM encrypted KeyValueStorage wrapper backed by an OS
 * Keychain/Keystore master key. Legacy plaintext JSON values remain readable and are
 * seamlessly re-encrypted on next write.
 */
export function createEncryptedKeyValueStorage(options: {
  inner: KeyValueStorage;
  secrets: SecretStorageAdapter;
  crypto?: RemoteCryptoProvider;
}): KeyValueStorage {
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
    return cachedKeyPromise;
  }

  return {
    async getItem(key: string): Promise<string | null> {
      const raw = await Promise.resolve(options.inner.getItem(key));
      if (!raw) return null;
      try {
        const parsed = JSON.parse(raw) as Partial<EncryptedCacheEnvelope>;
        if (
          parsed?.v === 1 &&
          parsed.enc === 'aes-256-gcm' &&
          typeof parsed.iv === 'string' &&
          typeof parsed.ct === 'string'
        ) {
          const masterKey = await resolveMasterKey();
          const iv = decodeBase64Url(parsed.iv);
          const ct = decodeBase64Url(parsed.ct);
          if (!masterKey || !iv || !ct) return null;
          const plainBytes = crypto.aes256GcmDecrypt(masterKey, iv, ct, ENCRYPTED_CACHE_AAD);
          return new TextDecoder().decode(plainBytes);
        }
      } catch {
        // Not an encrypted envelope or decryption failed -> handle gracefully below.
      }
      if (raw.includes('"enc":"aes-256-gcm"')) return null;
      return raw;
    },

    async setItem(key: string, value: string): Promise<void> {
      const masterKey = await resolveMasterKey();
      if (!masterKey) {
        await Promise.resolve(options.inner.setItem(key, value));
        return;
      }
      const iv = crypto.randomBytes(12);
      const ct = crypto.aes256GcmEncrypt(masterKey, iv, new TextEncoder().encode(value), ENCRYPTED_CACHE_AAD);
      const envelope: EncryptedCacheEnvelope = {
        v: 1,
        enc: 'aes-256-gcm',
        iv: encodeBase64Url(iv),
        ct: encodeBase64Url(ct),
      };
      await Promise.resolve(options.inner.setItem(key, JSON.stringify(envelope)));
    },

    async removeItem(key: string): Promise<void> {
      await Promise.resolve(options.inner.removeItem(key));
    },
  };
}
