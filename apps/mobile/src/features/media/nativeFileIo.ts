import { mobileCryptoProvider } from '../../transport/mobileCrypto';
import { uint8ArrayToBase64 } from './binaryUtils';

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
  File?: new (uri: string) => { write?: (content: Uint8Array | string) => void | Promise<void> };
}

interface ExpoLegacyFileSystemModule {
  EncodingType?: { Base64?: string };
  writeAsStringAsync?: (uri: string, content: string, options?: { encoding?: string }) => Promise<void>;
  moveAsync?: (options: { from: string; to: string }) => Promise<void>;
  deleteAsync?: (uri: string, options?: { idempotent?: boolean }) => Promise<void>;
  getInfoAsync?: (uri: string) => Promise<{ exists: boolean; isDirectory?: boolean; size?: number }>;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, '0');
  return out;
}

/**
 * Computes lowercase hex SHA-256 using native platform primitives whenever available
 * (`expo-crypto` native digest -> WebCrypto `SubtleCrypto` -> pure-JS `@noble/hashes` fallback)
 * so multi-megabyte video downloads never block the Hermes JS thread.
 */
export async function computeMobileSha256Hex(bytes: Uint8Array): Promise<string> {
  try {
    // Static require keeps Metro bundling `expo-crypto` while avoiding TS pulling RN types into root typecheck.
    const expoCrypto = require('expo-crypto') as ExpoCryptoDigestModule;
    const sha256Algo = expoCrypto?.CryptoDigestAlgorithm?.SHA256 ?? 'SHA-256';
    if (typeof expoCrypto?.digest === 'function') {
      const digestBuf = await expoCrypto.digest(sha256Algo, bytes);
      return bytesToHex(new Uint8Array(digestBuf));
    }
  } catch {
    // Fall through to SubtleCrypto / noble fallback.
  }

  try {
    const subtle = (globalThis as { crypto?: { subtle?: SubtleCrypto } }).crypto?.subtle;
    if (subtle && typeof subtle.digest === 'function') {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const digestBuf = await subtle.digest('SHA-256', copy.buffer);
      return bytesToHex(new Uint8Array(digestBuf));
    }
  } catch {
    // Fall through to pure-JS noble SHA-256.
  }

  return bytesToHex(mobileCryptoProvider.sha256(bytes));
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
 * Returns true when a video container/MIME is known not to play natively in iOS AVPlayer.
 */
export function isIosUnsupportedVideoFormat(name?: string, mimeType?: string): boolean {
  const cleanedMime = (mimeType ?? '').trim().toLowerCase().split(';')[0]?.trim() ?? '';
  if (IOS_UNSUPPORTED_VIDEO_MIMES.has(cleanedMime)) return true;
  return IOS_UNSUPPORTED_VIDEO_EXT_RE.test((name ?? '').trim());
}
