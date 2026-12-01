const MAX_RANDOM_CHUNK_BYTES = 65_536;

export interface MobileExpoCryptoLike {
  getRandomValues?: <T extends ArrayBufferView>(typedArray: T) => T;
  randomUUID?: () => string;
}

export interface MobilePolyfillGlobalTarget {
  crypto?: {
    getRandomValues?: <T extends ArrayBufferView>(arr: T) => T;
    randomUUID?: () => string;
  };
  TextEncoder?: typeof TextEncoder;
  TextDecoder?: typeof TextDecoder;
}

export interface InstallMobileCryptoPolyfillsOptions {
  target?: MobilePolyfillGlobalTarget;
  expoCrypto?: MobileExpoCryptoLike | null;
}

let cachedExpoCrypto: MobileExpoCryptoLike | null | undefined;

/**
 * Loads `expo-crypto` lazily so Metro always bundles the native module in iOS/Android
 * builds while pure Node.js unit test runners (without Expo native bindings) do not crash
 * when importing transport helpers.
 */
export function resolveExpoCrypto(): MobileExpoCryptoLike | null {
  if (cachedExpoCrypto !== undefined) return cachedExpoCrypto;
  try {
    // Static require string ensures Metro includes `expo-crypto` in the app bundle.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('expo-crypto') as MobileExpoCryptoLike;
    cachedExpoCrypto = mod && typeof mod.getRandomValues === 'function' ? mod : null;
  } catch {
    cachedExpoCrypto = null;
  }
  return cachedExpoCrypto;
}

function fillViewWithRandomValues<T extends ArrayBufferView>(
  arr: T,
  nativeGetRandomValues: <U extends ArrayBufferView>(typedArray: U) => U,
): T {
  if (!ArrayBuffer.isView(arr)) {
    throw new TypeError('crypto.getRandomValues expects an ArrayBufferView');
  }
  if (arr.byteLength === 0) return arr;

  // Fast path: fill a standalone Uint8Array in place when within WebCrypto's 64 KiB quota.
  if (arr instanceof Uint8Array && arr.byteOffset === 0 && arr.byteLength <= MAX_RANDOM_CHUNK_BYTES) {
    nativeGetRandomValues(arr);
    return arr;
  }

  // Safe path for DataView, non-Uint8Array TypedArrays, subarrays with non-zero byteOffset,
  // and buffers exceeding 64 KiB: fill temporary zero-offset Uint8Array chunks and copy back.
  const view = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  for (let offset = 0; offset < view.byteLength; offset += MAX_RANDOM_CHUNK_BYTES) {
    const chunkLen = Math.min(MAX_RANDOM_CHUNK_BYTES, view.byteLength - offset);
    const tmp = new Uint8Array(chunkLen);
    nativeGetRandomValues(tmp);
    view.set(tmp, offset);
    tmp.fill(0);
  }
  return arr;
}

function formatUuidV4FromRandomValues(getRandomValues: <T extends ArrayBufferView>(arr: T) => T): string {
  const bytes = new Uint8Array(16);
  getRandomValues(bytes);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  let hex = '';
  for (let i = 0; i < 16; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function ensureCryptoObject(target: MobilePolyfillGlobalTarget): NonNullable<MobilePolyfillGlobalTarget['crypto']> {
  if (target.crypto && typeof target.crypto === 'object') {
    return target.crypto;
  }
  const created: NonNullable<MobilePolyfillGlobalTarget['crypto']> = {};
  try {
    target.crypto = created;
  } catch {
    Object.defineProperty(target, 'crypto', {
      value: created,
      configurable: true,
      writable: true,
      enumerable: true,
    });
  }
  return target.crypto ?? created;
}

/**
 * Installs Hermes runtime polyfills for WebCrypto (`getRandomValues`, `randomUUID`) and
 * UTF-8 `TextEncoder`/`TextDecoder` required by `@noble/*` and `@tidehand/remote-protocol`.
 */
export function installMobileCryptoPolyfills(options: InstallMobileCryptoPolyfillsOptions = {}): void {
  const g = options.target ?? (globalThis as unknown as MobilePolyfillGlobalTarget);
  const expoCrypto = options.expoCrypto === undefined ? resolveExpoCrypto() : options.expoCrypto;

  if (typeof g.crypto?.getRandomValues !== 'function' && typeof expoCrypto?.getRandomValues === 'function') {
    const cryptoObj = ensureCryptoObject(g);
    const nativeGetRandomValues = expoCrypto.getRandomValues;
    cryptoObj.getRandomValues = <T extends ArrayBufferView>(arr: T): T =>
      fillViewWithRandomValues(arr, nativeGetRandomValues);
  }

  if (g.crypto && typeof g.crypto.randomUUID !== 'function') {
    if (typeof expoCrypto?.randomUUID === 'function') {
      const nativeRandomUuid = expoCrypto.randomUUID;
      g.crypto.randomUUID = () => nativeRandomUuid();
    } else if (typeof g.crypto.getRandomValues === 'function') {
      const getRandomValues = g.crypto.getRandomValues.bind(g.crypto);
      g.crypto.randomUUID = () => formatUuidV4FromRandomValues(getRandomValues);
    }
  }

  if (typeof g.TextEncoder !== 'function') {
    g.TextEncoder = class SimpleTextEncoder {
      encode(str = ''): Uint8Array {
        const utf8 = unescape(encodeURIComponent(str));
        const out = new Uint8Array(utf8.length);
        for (let i = 0; i < utf8.length; i++) out[i] = utf8.charCodeAt(i);
        return out;
      }
    } as unknown as typeof TextEncoder;
  }

  if (typeof g.TextDecoder !== 'function') {
    g.TextDecoder = class SimpleTextDecoder {
      decode(bytes?: BufferSource): string {
        if (!bytes) return '';
        const view =
          bytes instanceof Uint8Array
            ? bytes
            : ArrayBuffer.isView(bytes)
              ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
              : new Uint8Array(bytes);
        let raw = '';
        for (let i = 0; i < view.length; i++) raw += String.fromCharCode(view[i]!);
        return decodeURIComponent(escape(raw));
      }
    } as unknown as typeof TextDecoder;
  }
}

export function ensureMobileCryptoPolyfills(): void {
  installMobileCryptoPolyfills();
}

ensureMobileCryptoPolyfills();
