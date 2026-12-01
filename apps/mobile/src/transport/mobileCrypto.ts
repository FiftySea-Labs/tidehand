import { createNobleCryptoProvider } from '@tidehand/remote-protocol/noble';
import type { RemoteCryptoProvider } from '@tidehand/remote-protocol';
import {
  ensureMobileCryptoPolyfills,
  resolveExpoCrypto,
  type MobileExpoCryptoLike,
} from './polyfills';

const MAX_RANDOM_CHUNK_BYTES = 65_536;

export interface CreateMobileRandomBytesOptions {
  expoCrypto?: MobileExpoCryptoLike | null;
  getGlobalCrypto?: () => { getRandomValues?: (arr: Uint8Array) => ArrayBufferView } | undefined;
}

/**
 * Builds a fail-closed CSPRNG function for TideHand Mobile.
 *
 * Uses native `expo-crypto` `getRandomValues` directly (iOS `SecRandomCopyBytes` /
 * Android `SecureRandom`, with no 1024-byte `getRandomBytes` cap) so mobile E2EE
 * pairing, handshake, encrypted cache, and push-seal key generation never depend on
 * `@noble/hashes/crypto`'s module-evaluation snapshot.
 *
 * Falls back to `globalThis.crypto.getRandomValues` in non-RN runtimes (e.g. Node tests)
 * and throws explicitly if no cryptographic random source is available.
 */
export function createMobileRandomBytes(
  options: CreateMobileRandomBytesOptions = {},
): (size: number) => Uint8Array {
  const getGlobalCrypto =
    options.getGlobalCrypto ??
    (() =>
      typeof globalThis === 'object'
        ? (globalThis as { crypto?: { getRandomValues?: (arr: Uint8Array) => ArrayBufferView } }).crypto
        : undefined);

  return function mobileRandomBytes(size: number): Uint8Array {
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new RangeError(`Expected a non-negative safe integer byte count, got ${size}`);
    }
    if (size === 0) return new Uint8Array(0);

    const expoCrypto = options.expoCrypto === undefined ? resolveExpoCrypto() : options.expoCrypto;
    const out = new Uint8Array(size);

    if (typeof expoCrypto?.getRandomValues === 'function') {
      for (let offset = 0; offset < size; offset += MAX_RANDOM_CHUNK_BYTES) {
        const chunkLen = Math.min(MAX_RANDOM_CHUNK_BYTES, size - offset);
        if (offset === 0 && chunkLen === size) {
          expoCrypto.getRandomValues(out);
        } else {
          const tmp = new Uint8Array(chunkLen);
          expoCrypto.getRandomValues(tmp);
          out.set(tmp, offset);
          tmp.fill(0);
        }
      }
      return out;
    }

    const webCrypto = getGlobalCrypto();
    if (webCrypto && typeof webCrypto.getRandomValues === 'function') {
      for (let offset = 0; offset < size; offset += MAX_RANDOM_CHUNK_BYTES) {
        webCrypto.getRandomValues(out.subarray(offset, Math.min(offset + MAX_RANDOM_CHUNK_BYTES, size)));
      }
      return out;
    }

    throw new Error('Secure random source unavailable: expo-crypto and crypto.getRandomValues are undefined');
  };
}

ensureMobileCryptoPolyfills();

export const getMobileRandomBytes = createMobileRandomBytes();

/**
 * Mobile-wide RemoteCryptoProvider backed by `@noble/*` primitives and native
 * `expo-crypto` CSPRNG (M05 §7).
 */
export const mobileCryptoProvider: RemoteCryptoProvider = createNobleCryptoProvider(getMobileRandomBytes);
