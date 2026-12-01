import { gcm } from '@noble/ciphers/aes';
import { ed25519, x25519 } from '@noble/curves/ed25519';
import { hkdf } from '@noble/hashes/hkdf';
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha2';
import { randomBytes as nobleRandomBytes } from '@noble/hashes/utils';
import type { RemoteCryptoProvider } from './types';

const MAX_WEBCRYPTO_RANDOM_CHUNK_BYTES = 65_536;

/**
 * Default CSPRNG for `@noble/*` provider.
 *
 * Reads `globalThis.crypto.getRandomValues` dynamically at call time so late-installed
 * WebCrypto polyfills (for example on React Native Hermes) still work even if
 * `@noble/hashes/crypto` was evaluated before the polyfill ran and cached `undefined`.
 * Falls back to `@noble/hashes/utils` `randomBytes` (which fails closed when no CSPRNG exists).
 */
function defaultRandomBytes(size: number): Uint8Array {
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new RangeError(`Expected a non-negative safe integer byte count, got ${size}`);
  }
  if (size === 0) return new Uint8Array(0);

  const webCrypto = typeof globalThis === 'object' ? (globalThis as { crypto?: Crypto }).crypto : undefined;
  if (webCrypto && typeof webCrypto.getRandomValues === 'function') {
    const out = new Uint8Array(size);
    // WebCrypto getRandomValues caps each call at 65,536 bytes.
    for (let offset = 0; offset < size; offset += MAX_WEBCRYPTO_RANDOM_CHUNK_BYTES) {
      webCrypto.getRandomValues(
        out.subarray(offset, Math.min(offset + MAX_WEBCRYPTO_RANDOM_CHUNK_BYTES, size)),
      );
    }
    return out;
  }

  return nobleRandomBytes(size);
}

/**
 * Pure JavaScript/TypeScript `@noble/*` implementation of RemoteCryptoProvider
 * designed for Expo React Native (Hermes) and cross-engine interop testing.
 * Callers on mobile should inject `expo-crypto`'s CSPRNG via `mobileCryptoProvider`.
 */
export function createNobleCryptoProvider(
  randomBytesImpl: (size: number) => Uint8Array = defaultRandomBytes,
): RemoteCryptoProvider {
  return {
    randomBytes(size) {
      return randomBytesImpl(size);
    },

    sha256(data) {
      return sha256(data);
    },

    hmacSha256(key, data) {
      return hmac(sha256, key, data);
    },

    hkdfSha256(ikm, salt, info, length) {
      return hkdf(sha256, ikm, salt, info, length);
    },

    ed25519PublicKey(seed) {
      if (seed.byteLength !== 32) throw new Error('Ed25519 seed must be 32 bytes');
      return ed25519.getPublicKey(seed);
    },

    ed25519Sign(seed, message) {
      if (seed.byteLength !== 32) throw new Error('Ed25519 seed must be 32 bytes');
      return ed25519.sign(message, seed);
    },

    ed25519Verify(publicKey, message, signature) {
      if (publicKey.byteLength !== 32 || signature.byteLength !== 64) return false;
      try {
        return ed25519.verify(signature, message, publicKey);
      } catch {
        return false;
      }
    },

    x25519PublicKey(privateKey) {
      if (privateKey.byteLength !== 32) throw new Error('X25519 private key must be 32 bytes');
      return x25519.getPublicKey(privateKey);
    },

    x25519SharedSecret(privateKey, peerPublicKey) {
      if (privateKey.byteLength !== 32 || peerPublicKey.byteLength !== 32) {
        throw new Error('X25519 keys must be 32 bytes');
      }
      return x25519.getSharedSecret(privateKey, peerPublicKey);
    },

    aes256GcmEncrypt(key, iv, plaintext, aad) {
      if (key.byteLength !== 32 || iv.byteLength !== 12) {
        throw new Error('AES-256-GCM requires a 32-byte key and 12-byte iv');
      }
      return gcm(key, iv, aad).encrypt(plaintext);
    },

    aes256GcmDecrypt(key, iv, ciphertextWithTag, aad) {
      if (key.byteLength !== 32 || iv.byteLength !== 12 || ciphertextWithTag.byteLength < 16) {
        throw new Error('Invalid AES-256-GCM decryption inputs');
      }
      return gcm(key, iv, aad).decrypt(ciphertextWithTag);
    },
  };
}

export const nobleCryptoProvider = createNobleCryptoProvider();
export { portableCompressionProvider } from './compression';
