import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { getActiveImageEncoder, type ImageEncoderAdapter } from '../platform/image-encoder';

export const DEFAULT_MAX_SINGLE_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Synchronously reads width and height from a PNG IHDR header (first 24 bytes).
 * Returns `null` when the buffer is not a valid PNG header or has zero dimensions.
 */
export function readPngDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (bytes.readUInt32BE(8) !== 13) return null;
  if (bytes.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width === 0 || height === 0) return null;
  return { width, height };
}
const MAX_SOURCE_READ_BYTES = 32 * 1024 * 1024;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 128;
const MAX_CONCURRENT_ENCODES = 2;
const MAX_QUEUED_ENCODES = 32;

const DOWNSCALE_STEPS: ReadonlyArray<{ readonly maxLongEdgePx: number; readonly quality: number }> = [
  { maxLongEdgePx: 2048, quality: 85 },
  { maxLongEdgePx: 1568, quality: 72 },
  { maxLongEdgePx: 1024, quality: 60 },
  { maxLongEdgePx: 768, quality: 55 },
];

export type PreparedInlineImageResult =
  | {
      readonly base64: string;
      readonly mimeType: string;
      readonly byteLength: number;
      readonly downscaled: boolean;
    }
  | {
      readonly omittedNotice: string;
    };

interface CachedPreparedImage {
  readonly base64: string;
  readonly mimeType: string;
  readonly byteLength: number;
}

export interface InlineImagePreprocessor {
  prepareFromPath(params: {
    path: string;
    name: string;
    mimeType: string;
    maxBytes?: number;
    signal?: AbortSignal;
  }): Promise<PreparedInlineImageResult>;
  prepareBuffer(params: {
    raw: Buffer;
    path: string;
    name: string;
    mimeType: string;
    maxBytes?: number;
    signal?: AbortSignal;
  }): Promise<PreparedInlineImageResult>;
  clearCache(): void;
}

/**
 * Creates a bounded, prefix-cache-safe inline image preprocessor:
 * - Images `<= maxBytes` pass through byte-for-byte untouched to preserve KV prompt cache prefixes.
 * - Oversized images (or 413-tightened budgets) step down via the active `ImageEncoderAdapter`
 *   with single-flight deduplication, bounded concurrency, and an in-memory LRU cache.
 */
export function createInlineImagePreprocessor(
  resolveEncoder: () => ImageEncoderAdapter = getActiveImageEncoder,
): InlineImagePreprocessor {
  const cache = new Map<string, CachedPreparedImage | null>();
  const pending = new Map<string, Promise<CachedPreparedImage | null>>();
  let cachedBytes = 0;
  let activeEncodes = 0;
  const waiters: Array<() => void> = [];

  const rememberCache = (key: string, entry: CachedPreparedImage | null): void => {
    const prev = cache.get(key);
    if (prev) {
      cachedBytes -= prev.base64.length;
      cache.delete(key);
    }
    cache.set(key, entry);
    if (entry) cachedBytes += entry.base64.length;
    while (cachedBytes > MAX_CACHE_BYTES || cache.size > MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      const removed = cache.get(oldest);
      if (removed) cachedBytes -= removed.base64.length;
      cache.delete(oldest);
    }
  };

  async function encodeDownscaled(
    raw: Buffer,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<CachedPreparedImage | null> {
    if (signal?.aborted) return null;
    const digest = createHash('sha256').update(raw).digest('hex');
    const cacheKey = `${digest}:${maxBytes}`;
    if (cache.has(cacheKey)) {
      const hit = cache.get(cacheKey) ?? null;
      if (hit) {
        cache.delete(cacheKey);
        cache.set(cacheKey, hit);
      }
      return hit;
    }

    let work = pending.get(cacheKey);
    if (!work) {
      if (activeEncodes >= MAX_CONCURRENT_ENCODES && waiters.length >= MAX_QUEUED_ENCODES) {
        return null;
      }
      // Single-flight work runs independently of any individual caller's AbortSignal so one
      // cancelled request never aborts a concurrent caller sharing the same image encode.
      work = (async () => {
        if (activeEncodes >= MAX_CONCURRENT_ENCODES) {
          await new Promise<void>((resolve) => waiters.push(resolve));
        } else {
          activeEncodes += 1;
        }
        try {
          const encoder = resolveEncoder();
          for (const step of DOWNSCALE_STEPS) {
            const out = await encoder.resizeAndEncode(raw, step);
            if (!out) return null;
            if (out.bytes.byteLength > 0 && out.bytes.byteLength <= maxBytes) {
              const entry: CachedPreparedImage = {
                base64: out.bytes.toString('base64'),
                mimeType: out.mimeType,
                byteLength: out.bytes.byteLength,
              };
              rememberCache(cacheKey, entry);
              return entry;
            }
          }
          rememberCache(cacheKey, null);
          return null;
        } catch {
          return null;
        } finally {
          const next = waiters.shift();
          if (next) next();
          else activeEncodes = Math.max(0, activeEncodes - 1);
        }
      })();
      pending.set(cacheKey, work);
      void work.finally(() => {
        if (pending.get(cacheKey) === work) pending.delete(cacheKey);
      });
    }

    if (!signal) return work;
    return new Promise<CachedPreparedImage | null>((resolve) => {
      const onAbort = () => {
        signal.removeEventListener('abort', onAbort);
        resolve(null);
      };
      if (signal.aborted) {
        resolve(null);
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      void work!.then(
        (res) => {
          signal.removeEventListener('abort', onAbort);
          resolve(signal.aborted ? null : res);
        },
        () => {
          signal.removeEventListener('abort', onAbort);
          resolve(null);
        },
      );
    });
  }

  async function prepareBuffer(params: {
    raw: Buffer;
    path: string;
    name: string;
    mimeType: string;
    maxBytes?: number;
    signal?: AbortSignal;
  }): Promise<PreparedInlineImageResult> {
    if (params.raw.byteLength === 0) {
      return {
        omittedNotice: `[Image unreadable (${params.name}): empty file ${JSON.stringify(params.path)}]`,
      };
    }
    const maxBytes = Math.max(16 * 1024, params.maxBytes ?? DEFAULT_MAX_SINGLE_INLINE_IMAGE_BYTES);
    // Preserve exact original bytes whenever already within budget so KV prompt caches never churn.
    if (params.raw.byteLength <= maxBytes) {
      return {
        base64: params.raw.toString('base64'),
        mimeType: params.mimeType,
        byteLength: params.raw.byteLength,
        downscaled: false,
      };
    }
    const downscaled = await encodeDownscaled(params.raw, maxBytes, params.signal);
    if (downscaled) {
      return {
        base64: downscaled.base64,
        mimeType: downscaled.mimeType,
        byteLength: downscaled.byteLength,
        downscaled: true,
      };
    }
    return {
      omittedNotice: `[Image omitted: ${params.name} (${Math.round(params.raw.byteLength / 1024)} KB) exceeds single-image inline limit. Read local path on demand: ${JSON.stringify(params.path)}]`,
    };
  }

  return {
    async prepareFromPath(params) {
      const maxBytes = Math.max(16 * 1024, params.maxBytes ?? DEFAULT_MAX_SINGLE_INLINE_IMAGE_BYTES);
      try {
        const size = (await stat(params.path)).size;
        if (size === 0) {
          return {
            omittedNotice: `[Image unreadable (${params.name}): empty file ${JSON.stringify(params.path)}]`,
          };
        }
        if (size > MAX_SOURCE_READ_BYTES) {
          return {
            omittedNotice: `[Image omitted: ${params.name} (${Math.round(size / 1024)} KB) exceeds single-image inline limit. Read local path on demand: ${JSON.stringify(params.path)}]`,
          };
        }
        const raw = await readFile(params.path);
        return await prepareBuffer({ ...params, raw, maxBytes });
      } catch {
        return {
          omittedNotice: `[Image unreadable (${params.name}): ${JSON.stringify(params.path)}]`,
        };
      }
    },
    prepareBuffer,
    clearCache() {
      cache.clear();
      cachedBytes = 0;
    },
  };
}

export const defaultInlineImagePreprocessor = createInlineImagePreprocessor();
