import { sha256 } from '@noble/hashes/sha2';
import { RemoteProtocolError } from '@tidehand/remote-protocol';
import { uint8ArrayToBase64 } from './binaryUtils';

export const MOBILE_SHA256_CHUNK_BYTES = 256 * 1024;

const IOS_UNSUPPORTED_VIDEO_EXT_RE = /\.(webm|mkv|avi|ogv|mpeg|mpg|flv|wmv)$/i;
const IOS_UNSUPPORTED_VIDEO_MIMES = new Set([
  'video/webm',
  'video/x-matroska',
  'video/mkv',
  'video/x-msvideo',
  'video/ogg',
  'video/mpeg',
  'video/x-flv',
  'video/x-ms-wmv',
]);

interface ExpoCryptoDigestModule {
  digest?: (algorithm: string, data: Uint8Array) => Promise<ArrayBuffer>;
  CryptoDigestAlgorithm?: { SHA256?: string };
}

interface ExpoNextFileSystemModule {
  File?: new (
    uri: string,
  ) => {
    write?: (content: Uint8Array | string) => void | Promise<void>;
    bytes?: () => Uint8Array | Promise<Uint8Array>;
    size?: number | null;
  };
}

interface ExpoLegacyFileSystemModule {
  EncodingType?: { Base64?: string };
  readAsStringAsync?: (uri: string, options?: { encoding?: string }) => Promise<string>;
  writeAsStringAsync?: (uri: string, content: string, options?: { encoding?: string }) => Promise<void>;
  moveAsync?: (options: { from: string; to: string }) => Promise<void>;
  deleteAsync?: (uri: string, options?: { idempotent?: boolean }) => Promise<void>;
  getInfoAsync?: (uri: string) => Promise<{ exists: boolean; isDirectory?: boolean; size?: number }>;
}

const B64_LOOKUP = (() => {
  const table = new Uint8Array(128).fill(255);
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < chars.length; i++) table[chars.charCodeAt(i)] = i;
  return table;
})();

/**
 * Fast base64 decoder using a lookup table without intermediate binary strings.
 * Yields periodically on multi-MB payloads so iOS/Android UI animations stay responsive.
 */
export async function decodeBase64ToBytesAsync(raw: string): Promise<Uint8Array> {
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(raw, 'base64'));
  const clean = raw.replace(/[\r\n\s]/g, '');
  const len = clean.length;
  let padding = 0;
  if (len >= 2 && clean.charCodeAt(len - 1) === 61) padding++;
  if (len >= 2 && clean.charCodeAt(len - 2) === 61) padding++;
  const outLen = Math.max(0, ((len * 3) >> 2) - padding);
  const out = new Uint8Array(outLen);
  let outIdx = 0;
  const YIELD_STEP = 262_144; // ~192 KiB decoded per micro-slice
  for (let i = 0; i < len; i += 4) {
    if (i > 0 && i % YIELD_STEP === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    const c0 = B64_LOOKUP[clean.charCodeAt(i)] ?? 0;
    const c1 = B64_LOOKUP[clean.charCodeAt(i + 1)] ?? 0;
    const c2 = B64_LOOKUP[clean.charCodeAt(i + 2)] ?? 0;
    const c3 = B64_LOOKUP[clean.charCodeAt(i + 3)] ?? 0;
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (outIdx < outLen) out[outIdx++] = (triple >> 16) & 0xff;
    if (outIdx < outLen) out[outIdx++] = (triple >> 8) & 0xff;
    if (outIdx < outLen) out[outIdx++] = triple & 0xff;
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, '0');
  return out;
}

function throwIfHashAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new RemoteProtocolError('TRANSFER_CANCELLED');
  }
}

/**
 * Pure-JS incremental SHA-256 hashing over `<= 256 KiB` chunks that yields to the
 * event loop (`setTimeout(0)`) between chunks and checks `AbortSignal` before each
 * slice and immediately after each yield so UI frames and cancellations stay responsive.
 */
export async function sha256BytesChunked(
  bytes: Uint8Array,
  options?: {
    signal?: AbortSignal;
    onChunk?: (offset: number, length: number) => void;
    yieldChunk?: () => Promise<void>;
  },
): Promise<string> {
  throwIfHashAborted(options?.signal);
  const hash = sha256.create();
  if (bytes.byteLength === 0) {
    return bytesToHex(hash.digest());
  }
  const yieldToLoop = options?.yieldChunk ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  for (let offset = 0; offset < bytes.byteLength; offset += MOBILE_SHA256_CHUNK_BYTES) {
    throwIfHashAborted(options?.signal);
    const end = Math.min(offset + MOBILE_SHA256_CHUNK_BYTES, bytes.byteLength);
    const slice = bytes.subarray(offset, end);
    options?.onChunk?.(offset, slice.byteLength);
    hash.update(slice);
    if (end < bytes.byteLength) {
      await yieldToLoop();
      throwIfHashAborted(options?.signal);
    }
  }
  return bytesToHex(hash.digest());
}

/**
 * Computes lowercase hex SHA-256 using native platform primitives whenever available
 * (`expo-crypto` native digest -> WebCrypto `SubtleCrypto` -> chunked 256 KiB
 * event-loop-yielding `@noble/hashes/sha2` fallback) so multi-megabyte media
 * transfers never block the Hermes JS thread and honor `AbortSignal` cancellation.
 */
export async function computeMobileSha256Hex(bytes: Uint8Array, options?: { signal?: AbortSignal }): Promise<string> {
  throwIfHashAborted(options?.signal);
  try {
    // Static require keeps Metro bundling `expo-crypto` while avoiding TS pulling RN types into root typecheck.
    const expoCrypto = require('expo-crypto') as ExpoCryptoDigestModule;
    const sha256Algo = expoCrypto?.CryptoDigestAlgorithm?.SHA256 ?? 'SHA-256';
    if (typeof expoCrypto?.digest === 'function') {
      const digestBuf = await expoCrypto.digest(sha256Algo, bytes);
      throwIfHashAborted(options?.signal);
      return bytesToHex(new Uint8Array(digestBuf));
    }
  } catch (err) {
    if (err instanceof RemoteProtocolError && err.code === 'TRANSFER_CANCELLED') throw err;
    // Fall through to SubtleCrypto / chunked noble fallback.
  }

  try {
    const subtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;
    if (subtle && typeof subtle.digest === 'function') {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const digestBuf = await subtle.digest('SHA-256', copy.buffer);
      throwIfHashAborted(options?.signal);
      return bytesToHex(new Uint8Array(digestBuf));
    }
  } catch (err) {
    if (err instanceof RemoteProtocolError && err.code === 'TRANSFER_CANCELLED') throw err;
    // Fall through to chunked pure-JS noble SHA-256.
  }

  return sha256BytesChunked(bytes, options);
}

/**
 * Atomically writes raw binary bytes to a local file URI via a sibling `.tmp` file
 * followed by `moveAsync`, preferring `expo-file-system/next`'s direct native `Uint8Array`
 * write (zero JS Base64 encoding) with fallback to legacy `FileSystem.writeAsStringAsync`.
 *
 * Returns `true` only when the final target file was committed cleanly; cleans up `.tmp`
 * on any failure so interrupted writes can never poison the disk cache.
 */
export async function writeBytesToLocalFile(targetUri: string, bytes: Uint8Array): Promise<boolean> {
  const legacyFs = (() => {
    try {
      return require('expo-file-system') as ExpoLegacyFileSystemModule;
    } catch {
      return null;
    }
  })();

  const tmpUri = `${targetUri}.${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.tmp`;
  const writeToPath = async (uri: string): Promise<boolean> => {
    try {
      const nextFs = require('expo-file-system/next') as ExpoNextFileSystemModule;
      if (typeof nextFs?.File === 'function') {
        const file = new nextFs.File(uri);
        if (typeof file.write === 'function') {
          await file.write(bytes);
          return true;
        }
      }
    } catch {
      // Fall back cleanly to legacy Base64 FileSystem API.
    }
    if (typeof legacyFs?.writeAsStringAsync === 'function') {
      await legacyFs.writeAsStringAsync(uri, uint8ArrayToBase64(bytes), {
        encoding: legacyFs.EncodingType?.Base64 ?? 'base64',
      });
      return true;
    }
    return false;
  };

  if (typeof legacyFs?.moveAsync === 'function') {
    try {
      const wrote = await writeToPath(tmpUri);
      if (!wrote) return false;
      if (typeof legacyFs.deleteAsync === 'function') {
        await legacyFs.deleteAsync(targetUri, { idempotent: true }).catch(() => {});
      }
      await legacyFs.moveAsync({ from: tmpUri, to: targetUri });
      return true;
    } catch {
      if (typeof legacyFs.deleteAsync === 'function') {
        await legacyFs.deleteAsync(tmpUri, { idempotent: true }).catch(() => {});
      }
      return false;
    }
  }

  try {
    return await writeToPath(targetUri);
  } catch {
    return false;
  }
}

/**
 * Infers an image MIME type from a filename extension for cached original image hits.
 */
export function inferImageMimeFromName(name?: string): string {
  const lower = (name ?? '').trim().toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.heic') || lower.endsWith('.heif')) return 'image/heic';
  if (lower.endsWith('.avif')) return 'image/avif';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  return 'image/jpeg';
}

/**
 * Checks whether a local cached file exists and is non-empty on disk.
 */
export async function readExistingCachedFileInfo(targetUri: string): Promise<{ uri: string; size: number } | null> {
  try {
    const legacyFs = require('expo-file-system') as ExpoLegacyFileSystemModule;
    if (typeof legacyFs?.getInfoAsync !== 'function') return null;
    const info = await legacyFs.getInfoAsync(targetUri);
    if (!info.exists || info.isDirectory) return null;
    const size = typeof info.size === 'number' ? info.size : 0;
    if (size <= 0) return null;
    return { uri: targetUri, size };
  } catch {
    return null;
  }
}

/**
 * Returns the local file byte size without reading file contents into JS memory.
 * Prefers `expo-file-system/next` `File.size` and falls back to legacy `FileSystem.getInfoAsync`.
 */
export async function getLocalFileSize(uri: string): Promise<number | null> {
  try {
    const nextFs = require('expo-file-system/next') as ExpoNextFileSystemModule;
    if (typeof nextFs?.File === 'function') {
      const file = new nextFs.File(uri);
      if (typeof file.size === 'number' && Number.isFinite(file.size) && file.size >= 0) {
        return file.size;
      }
    }
  } catch {
    // Fall back to legacy FileSystem.getInfoAsync.
  }

  try {
    const legacyFs = require('expo-file-system') as ExpoLegacyFileSystemModule;
    if (typeof legacyFs?.getInfoAsync === 'function') {
      const info = await legacyFs.getInfoAsync(uri);
      if (info.exists && !info.isDirectory && typeof info.size === 'number' && Number.isFinite(info.size)) {
        return info.size;
      }
    }
  } catch {
    // Best-effort stat only.
  }
  return null;
}

/**
 * Reads a local file into a `Uint8Array`, preferring `expo-file-system/next`'s direct native
 * `File.bytes()` (avoiding intermediate Base64 strings on large videos) and falling back to
 * legacy `FileSystem.readAsStringAsync(..., Base64)`.
 */
export async function readLocalFileBytes(uri: string): Promise<Uint8Array> {
  try {
    const nextFs = require('expo-file-system/next') as ExpoNextFileSystemModule;
    if (typeof nextFs?.File === 'function') {
      const file = new nextFs.File(uri);
      if (typeof file.bytes === 'function') {
        const direct = await file.bytes();
        if (direct instanceof Uint8Array) {
          return direct;
        }
      }
    }
  } catch {
    // Fall back cleanly to legacy Base64 FileSystem read (e.g. content:// URIs or older runtimes).
  }

  const legacyFs = require('expo-file-system') as ExpoLegacyFileSystemModule;
  if (typeof legacyFs?.readAsStringAsync !== 'function') {
    throw new Error('FILE_READ_UNAVAILABLE');
  }
  const b64 = await legacyFs.readAsStringAsync(uri, {
    encoding: legacyFs.EncodingType?.Base64 ?? 'base64',
  });
  return decodeBase64ToBytesAsync(b64);
}

/**
 * Returns true when a video container/MIME is known not to play natively in iOS AVPlayer.
 */
export function isIosUnsupportedVideoFormat(name?: string, mimeType?: string): boolean {
  const cleanedMime = (mimeType ?? '').trim().toLowerCase().split(';')[0]?.trim() ?? '';
  if (IOS_UNSUPPORTED_VIDEO_MIMES.has(cleanedMime)) return true;
  return IOS_UNSUPPORTED_VIDEO_EXT_RE.test((name ?? '').trim());
}
