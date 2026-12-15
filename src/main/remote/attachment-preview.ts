import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { parseImageDimensions } from '../platform/image-dimensions';
import {
  getActiveImageEncoder,
  type EncodedPreviewImageOutput,
  type ImageEncoderAdapter,
} from '../platform/image-encoder';
import { getActiveVideoTranscoder, isVideoMimeOrExt, type VideoTranscoderAdapter } from '../platform/video-transcoder';

export const PREVIEW_INLINE_MAX_BYTES = 450 * 1024;
export const PREVIEW_SMALL_PASSTHROUGH_BYTES = 256 * 1024;
export const PREVIEW_EDGE_TIERS = [512, 1024, 1440] as const;
export type PreviewEdgeTier = (typeof PREVIEW_EDGE_TIERS)[number];
export const PREVIEW_DEFAULT_MAX_EDGE: PreviewEdgeTier = 1024;
export const PREVIEW_PASS1_JPEG_QUALITY = 82;
export const PREVIEW_PASS2_EDGE_CAP = 768;
export const PREVIEW_PASS2_JPEG_QUALITY = 70;
export const PREVIEW_MAX_SOURCE_BYTES = 48 * 1024 * 1024;
export const PREVIEW_MAX_SOURCE_PIXELS = 64_000_000;
export const PREVIEW_MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
export const PREVIEW_RENDER_TIMEOUT_MS = 5_000;
export const PREVIEW_MAX_CONCURRENT_ENCODES = 2;

export const PREVIEW_MEMORY_CACHE_MAX_ENTRIES = 32;
export const PREVIEW_MEMORY_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const PREVIEW_MEMORY_CACHE_TTL_MS = 5 * 60 * 1000;
export const PREVIEW_DISK_CACHE_MAX_BYTES = 256 * 1024 * 1024;
export const PREVIEW_DISK_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const DISK_PRUNE_EVERY_WRITES = 64;

const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.bmp': 'image/bmp',
};

const NON_TRANSCODABLE_IMAGE_MIMES = new Set(['image/svg+xml', 'image/gif', 'image/avif']);

export type RemoteAttachmentPreviewReason =
  | 'TRANSFER_REQUIRED'
  | 'UNSUPPORTED_FORMAT'
  | 'ENCODER_UNAVAILABLE'
  | 'SOURCE_TOO_LARGE';

export interface RemoteAttachmentPreviewResult {
  name: string;
  mimeType: string;
  bytes: number;
  originalBytes: number;
  width?: number;
  height?: number;
  originalWidth?: number;
  originalHeight?: number;
  preview: boolean;
  fullAvailable: boolean;
  mediaKind?: 'image' | 'video';
  durationMs?: number;
  base64?: string;
  reason?: RemoteAttachmentPreviewReason;
}

export interface AttachmentPreviewSource {
  name: string;
  mimeType?: string;
  bytes: Buffer;
  sha256?: string;
}

export interface AttachmentPreviewServiceOptions {
  /** Optional Host data root; when present, persists disk cache under `<dataRoot>/cache/attachment-previews`. */
  dataRoot?: string;
  resolveEncoder?: () => ImageEncoderAdapter;
  resolveVideoTranscoder?: () => VideoTranscoderAdapter | null;
  now?: () => number;
  renderTimeoutMs?: number;
  maxConcurrentEncodes?: number;
  memoryCacheMaxEntries?: number;
  memoryCacheMaxBytes?: number;
  memoryCacheTtlMs?: number;
  diskCacheMaxBytes?: number;
  diskCacheMaxAgeMs?: number;
}

interface CachedPreviewEntry {
  kind: 'preview' | 'source';
  bytes?: Buffer;
  mimeType?: 'image/jpeg' | 'image/png';
  width?: number;
  height?: number;
  durationMs?: number;
  createdAt: number;
}

/**
 * Quantizes an arbitrary client-requested `maxEdge` to one of three discrete
 * cache tiers (`512`, `1024`, `1440`), defaulting to `1024`.
 */
export function bucketPreviewMaxEdge(raw: unknown): PreviewEdgeTier {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return PREVIEW_DEFAULT_MAX_EDGE;
  }
  const rounded = Math.round(raw);
  if (rounded <= 512) return 512;
  if (rounded <= 1024) return 1024;
  return 1440;
}

/**
 * Inspects RIFF/WebP chunks to detect animated WebP files so preview rendering
 * never flattens an animation into a static frame.
 */
export function isAnimatedWebp(bytes: Buffer): boolean {
  if (bytes.byteLength < 16) return false;
  if (bytes.subarray(0, 4).toString('ascii') !== 'RIFF' || bytes.subarray(8, 12).toString('ascii') !== 'WEBP') {
    return false;
  }
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const fourcc = bytes.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = bytes.readUInt32LE(offset + 4);
    const dataOffset = offset + 8;
    if (fourcc === 'ANIM' || fourcc === 'ANMF') return true;
    if (fourcc === 'VP8X' && dataOffset < bytes.byteLength) {
      // Bit 1 (0x02) of the VP8X feature flags indicates an animated WebP.
      if ((bytes[dataOffset]! & 0x02) !== 0) return true;
    }
    const paddedSize = chunkSize + (chunkSize & 1);
    const next = dataOffset + paddedSize;
    if (next <= offset) break;
    offset = next;
  }
  return false;
}

function resolveImageMime(name: string, providedMime?: string): string | null {
  const cleaned = providedMime?.trim().toLowerCase().split(';')[0]?.trim();
  if (cleaned && cleaned.startsWith('image/')) return cleaned;
  const ext = extname(name).toLowerCase();
  return IMAGE_MIME_BY_EXT[ext] ?? null;
}

function withRenderTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0) return work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('PREVIEW_RENDER_TIMEOUT')), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function createSemaphore(maxConcurrent: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (active >= maxConcurrent) {
      await new Promise<void>((resolve) => queue.push(resolve));
    }
    active += 1;
    try {
      return await work();
    } finally {
      active -= 1;
      const next = queue.shift();
      next?.();
    }
  };
}

/**
 * Host-side on-demand lossy image preview service (`attachment-preview-v1`).
 *
 * Produces bounded (`<= 450 KiB`) inline derivatives for chat tiles, AI-generated
 * images, and Workspace Library cards while leaving authoritative originals untouched
 * for chunked full-quality downloads.
 */
export function createAttachmentPreviewService(options: AttachmentPreviewServiceOptions = {}) {
  const now = options.now ?? Date.now;
  const resolveEncoder = options.resolveEncoder ?? getActiveImageEncoder;
  const resolveVideoTranscoder = options.resolveVideoTranscoder ?? getActiveVideoTranscoder;
  const renderTimeoutMs = options.renderTimeoutMs ?? PREVIEW_RENDER_TIMEOUT_MS;
  const runEncodeSlot = createSemaphore(Math.max(1, options.maxConcurrentEncodes ?? PREVIEW_MAX_CONCURRENT_ENCODES));
  const memMaxEntries = options.memoryCacheMaxEntries ?? PREVIEW_MEMORY_CACHE_MAX_ENTRIES;
  const memMaxBytes = options.memoryCacheMaxBytes ?? PREVIEW_MEMORY_CACHE_MAX_BYTES;
  const memTtlMs = options.memoryCacheTtlMs ?? PREVIEW_MEMORY_CACHE_TTL_MS;
  const diskMaxBytes = options.diskCacheMaxBytes ?? PREVIEW_DISK_CACHE_MAX_BYTES;
  const diskMaxAgeMs = options.diskCacheMaxAgeMs ?? PREVIEW_DISK_CACHE_MAX_AGE_MS;

  const diskCacheDir = options.dataRoot ? join(options.dataRoot, 'cache', 'attachment-previews') : undefined;
  const memoryCache = new Map<string, CachedPreviewEntry>();
  const inflight = new Map<string, Promise<CachedPreviewEntry | null>>();
  let memoryBytes = 0;
  let diskWrites = 0;

  function deleteMemKey(key: string): void {
    const existing = memoryCache.get(key);
    if (!existing) return;
    memoryCache.delete(key);
    if (existing.bytes) {
      memoryBytes = Math.max(0, memoryBytes - existing.bytes.byteLength);
    }
  }

  function pruneMemExpired(): void {
    if (memoryCache.size === 0) return;
    const cutoff = now() - memTtlMs;
    for (const [key, entry] of [...memoryCache]) {
      if (entry.createdAt <= cutoff) deleteMemKey(key);
    }
  }

  function getMemory(key: string): CachedPreviewEntry | undefined {
    pruneMemExpired();
    const entry = memoryCache.get(key);
    if (!entry) return undefined;
    memoryCache.delete(key);
    memoryCache.set(key, entry);
    return entry;
  }

  function setMemory(key: string, entry: CachedPreviewEntry): void {
    pruneMemExpired();
    const entrySize = entry.bytes?.byteLength ?? 0;
    if (memMaxEntries <= 0 || entrySize > memMaxBytes) return;
    deleteMemKey(key);
    while (memoryCache.size >= memMaxEntries || memoryBytes + entrySize > memMaxBytes) {
      const oldest = memoryCache.keys().next().value;
      if (oldest === undefined) break;
      deleteMemKey(oldest);
    }
    if (memoryCache.size >= memMaxEntries || memoryBytes + entrySize > memMaxBytes) return;
    memoryCache.set(key, entry);
    memoryBytes += entrySize;
  }

  function diskFileStem(tier: PreviewEdgeTier, sha256: string): string | undefined {
    if (!diskCacheDir) return undefined;
    return join(diskCacheDir, `v1-${tier}-${sha256}`);
  }

  function readDiskCache(tier: PreviewEdgeTier, sha256: string): CachedPreviewEntry | undefined {
    const stem = diskFileStem(tier, sha256);
    if (!stem) return undefined;
    try {
      const candidates: Array<{ path: string; mimeType: 'image/jpeg' | 'image/png' }> = [
        { path: `${stem}.jpg`, mimeType: 'image/jpeg' },
        { path: `${stem}.png`, mimeType: 'image/png' },
      ];
      for (const candidate of candidates) {
        if (!existsSync(candidate.path)) continue;
        const bytes = readFileSync(candidate.path);
        if (bytes.byteLength > 0 && bytes.byteLength <= PREVIEW_INLINE_MAX_BYTES) {
          const dims = parseImageDimensions(bytes);
          return {
            kind: 'preview',
            bytes,
            mimeType: candidate.mimeType,
            width: dims?.width,
            height: dims?.height,
            createdAt: now(),
          };
        }
      }
      if (existsSync(`${stem}.src`)) {
        return { kind: 'source', createdAt: now() };
      }
    } catch {
      // Ignore corrupt or unreadable cache files and regenerate cleanly.
    }
    return undefined;
  }

  function pruneDiskCache(): void {
    if (!diskCacheDir || !existsSync(diskCacheDir)) return;
    try {
      const entries = readdirSync(diskCacheDir);
      const files: Array<{ path: string; size: number; mtimeMs: number }> = [];
      let total = 0;
      for (const name of entries) {
        if (name.startsWith('.')) continue;
        const full = join(diskCacheDir, name);
        try {
          const st = statSync(full);
          if (!st.isFile()) continue;
          files.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
          total += st.size;
        } catch {
          // Ignore disappeared entries.
        }
      }
      files.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const cutoff = now() - diskMaxAgeMs;
      for (const file of files) {
        if (total <= diskMaxBytes && file.mtimeMs >= cutoff) break;
        try {
          rmSync(file.path, { force: true });
          total -= file.size;
        } catch {
          // Best-effort eviction.
        }
      }
    } catch {
      // Best-effort pruning.
    }
  }

  function writeDiskCache(tier: PreviewEdgeTier, sha256: string, entry: CachedPreviewEntry): void {
    const stem = diskFileStem(tier, sha256);
    if (!stem || !diskCacheDir) return;
    try {
      mkdirSync(diskCacheDir, { recursive: true, mode: 0o700 });
      const target =
        entry.kind === 'preview' && entry.bytes && entry.mimeType
          ? `${stem}.${entry.mimeType === 'image/png' ? 'png' : 'jpg'}`
          : `${stem}.src`;
      const payload = entry.kind === 'preview' && entry.bytes ? entry.bytes : Buffer.alloc(0);
      const tmp = join(diskCacheDir, `.${randomUUID()}.tmp`);
      try {
        writeFileSync(tmp, payload, { mode: 0o600 });
        renameSync(tmp, target);
      } catch {
        try {
          rmSync(tmp, { force: true });
        } catch {
          // Ignore temp cleanup errors.
        }
        return;
      }
      diskWrites += 1;
      if (diskWrites % DISK_PRUNE_EVERY_WRITES === 0) {
        pruneDiskCache();
      }
    } catch {
      // Disk cache is best-effort; never fail preview delivery on cache IO errors.
    }
  }

  async function encodeCandidate(
    encoder: ImageEncoderAdapter,
    raw: Buffer,
    maxLongEdgePx: number,
    quality: number,
    preserveAlphaPng: boolean,
  ): Promise<EncodedPreviewImageOutput | null> {
    if (typeof encoder.encodePreview === 'function') {
      return encoder.encodePreview(raw, { maxLongEdgePx, quality, preserveAlphaPng });
    }
    const fallback = await encoder.resizeAndEncode(raw, { maxLongEdgePx, quality });
    if (!fallback) return null;
    const dims = parseImageDimensions(fallback.bytes);
    return {
      bytes: fallback.bytes,
      mimeType: fallback.mimeType,
      width: dims?.width,
      height: dims?.height,
    };
  }

  const videoPosterInflight = new Map<string, Promise<CachedPreviewEntry | null>>();

  async function buildVideoPosterForSource(
    source: AttachmentPreviewSource,
    rawMaxEdge?: unknown,
  ): Promise<RemoteAttachmentPreviewResult> {
    const originalBytes = source.bytes.byteLength;
    const fullAvailable = originalBytes > 0 && originalBytes <= PREVIEW_MAX_DOWNLOAD_BYTES;
    if (originalBytes === 0 || originalBytes > PREVIEW_MAX_DOWNLOAD_BYTES) {
      return {
        name: source.name,
        mimeType: source.mimeType || 'video/mp4',
        bytes: 0,
        originalBytes,
        preview: false,
        fullAvailable,
        mediaKind: 'video',
        reason: originalBytes > PREVIEW_MAX_DOWNLOAD_BYTES ? 'SOURCE_TOO_LARGE' : 'UNSUPPORTED_FORMAT',
      };
    }

    const transcoder = resolveVideoTranscoder();
    if (!transcoder) {
      return {
        name: source.name,
        mimeType: source.mimeType || 'video/mp4',
        bytes: 0,
        originalBytes,
        preview: false,
        fullAvailable,
        mediaKind: 'video',
        reason: 'ENCODER_UNAVAILABLE',
      };
    }

    const tier = bucketPreviewMaxEdge(rawMaxEdge);
    const sha256 =
      typeof source.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(source.sha256.trim())
        ? source.sha256.trim().toLowerCase()
        : createHash('sha256').update(source.bytes).digest('hex');
    const diskKey = `vp-${sha256}`;
    const cacheKey = `vidposter:${tier}:${sha256}`;

    const formatPosterEntry = (entry: CachedPreviewEntry): RemoteAttachmentPreviewResult => ({
      name: source.name,
      mimeType: entry.mimeType ?? 'image/jpeg',
      bytes: entry.bytes!.byteLength,
      originalBytes,
      ...(entry.width ? { width: entry.width } : {}),
      ...(entry.height ? { height: entry.height } : {}),
      preview: true,
      fullAvailable,
      mediaKind: 'video',
      ...(entry.durationMs ? { durationMs: entry.durationMs } : {}),
      base64: entry.bytes!.toString('base64'),
    });

    const cached = getMemory(cacheKey) ?? readDiskCache(tier, diskKey);
    if (cached && cached.kind === 'preview' && cached.bytes && cached.mimeType) {
      if (!memoryCache.has(cacheKey)) setMemory(cacheKey, cached);
      return formatPosterEntry(cached);
    }

    let work = videoPosterInflight.get(cacheKey);
    if (!work) {
      work = runEncodeSlot(async (): Promise<CachedPreviewEntry | null> => {
        try {
          let poster = await withRenderTimeout(
            transcoder.extractPoster({
              bytes: source.bytes,
              mimeType: source.mimeType || 'video/mp4',
              name: source.name,
              maxEdge: tier,
              quality: PREVIEW_PASS1_JPEG_QUALITY / 100,
            }),
            Math.max(renderTimeoutMs, 8_000),
          );
          // Pass-2 fallback if a 1024/1440px poster exceeds the 450 KiB inline ceiling.
          if (poster && poster.bytes.byteLength > PREVIEW_INLINE_MAX_BYTES) {
            poster = await withRenderTimeout(
              transcoder.extractPoster({
                bytes: source.bytes,
                mimeType: source.mimeType || 'video/mp4',
                name: source.name,
                maxEdge: Math.min(tier, 512),
                quality: PREVIEW_PASS2_JPEG_QUALITY / 100,
              }),
              Math.max(renderTimeoutMs, 8_000),
            );
          }
          if (!poster || poster.bytes.byteLength === 0 || poster.bytes.byteLength > PREVIEW_INLINE_MAX_BYTES) {
            return null;
          }
          const entry: CachedPreviewEntry = {
            kind: 'preview',
            bytes: poster.bytes,
            mimeType: 'image/jpeg',
            width: poster.width,
            height: poster.height,
            ...(poster.durationMs ? { durationMs: poster.durationMs } : {}),
            createdAt: now(),
          };
          setMemory(cacheKey, entry);
          writeDiskCache(tier, diskKey, entry);
          return entry;
        } catch {
          return null;
        }
      }).finally(() => {
        videoPosterInflight.delete(cacheKey);
      });
      videoPosterInflight.set(cacheKey, work);
    }

    const resolved = await work;
    if (!resolved || !resolved.bytes) {
      return {
        name: source.name,
        mimeType: source.mimeType || 'video/mp4',
        bytes: 0,
        originalBytes,
        preview: false,
        fullAvailable,
        mediaKind: 'video',
        reason: 'UNSUPPORTED_FORMAT',
      };
    }
    return formatPosterEntry(resolved);
  }

  async function buildPreviewForSource(
    source: AttachmentPreviewSource,
    rawMaxEdge?: unknown,
  ): Promise<RemoteAttachmentPreviewResult> {
    const originalBytes = source.bytes.byteLength;
    const fullAvailable = originalBytes > 0 && originalBytes <= PREVIEW_MAX_DOWNLOAD_BYTES;
    const mimeType = resolveImageMime(source.name, source.mimeType);
    if (!mimeType) {
      if (isVideoMimeOrExt(source.mimeType, source.name)) {
        return buildVideoPosterForSource(source, rawMaxEdge);
      }
      return {
        name: source.name,
        mimeType: source.mimeType || 'application/octet-stream',
        bytes: 0,
        originalBytes,
        preview: false,
        fullAvailable,
        reason: 'UNSUPPORTED_FORMAT',
      };
    }

    const origDims = parseImageDimensions(source.bytes);
    const baseDims = {
      ...(origDims ? { originalWidth: origDims.width, originalHeight: origDims.height } : {}),
    };

    if (NON_TRANSCODABLE_IMAGE_MIMES.has(mimeType) || (mimeType === 'image/webp' && isAnimatedWebp(source.bytes))) {
      if (originalBytes <= PREVIEW_INLINE_MAX_BYTES) {
        return {
          name: source.name,
          mimeType,
          bytes: originalBytes,
          originalBytes,
          ...(origDims ? { width: origDims.width, height: origDims.height } : {}),
          ...baseDims,
          preview: false,
          fullAvailable,
          base64: source.bytes.toString('base64'),
        };
      }
      return {
        name: source.name,
        mimeType,
        bytes: 0,
        originalBytes,
        ...baseDims,
        preview: false,
        fullAvailable,
        reason: 'TRANSFER_REQUIRED',
      };
    }

    if (
      originalBytes > PREVIEW_MAX_SOURCE_BYTES ||
      (origDims && origDims.width * origDims.height > PREVIEW_MAX_SOURCE_PIXELS)
    ) {
      return {
        name: source.name,
        mimeType,
        bytes: 0,
        originalBytes,
        ...baseDims,
        preview: false,
        fullAvailable,
        reason: 'SOURCE_TOO_LARGE',
      };
    }

    const tier = bucketPreviewMaxEdge(rawMaxEdge);

    // Small images that already fit the requested tier return verbatim without re-encoding.
    if (
      originalBytes <= PREVIEW_SMALL_PASSTHROUGH_BYTES &&
      origDims &&
      Math.max(origDims.width, origDims.height) <= tier
    ) {
      return {
        name: source.name,
        mimeType,
        bytes: originalBytes,
        originalBytes,
        width: origDims.width,
        height: origDims.height,
        ...baseDims,
        preview: false,
        fullAvailable,
        base64: source.bytes.toString('base64'),
      };
    }

    const sha256 =
      source.sha256 && /^[0-9a-f]{64}$/i.test(source.sha256)
        ? source.sha256.toLowerCase()
        : createHash('sha256').update(source.bytes).digest('hex');
    const cacheKey = `v1:${tier}:${sha256}`;

    const materializeFromEntry = (entry: CachedPreviewEntry | null): RemoteAttachmentPreviewResult => {
      if (entry && entry.kind === 'preview' && entry.bytes && entry.mimeType) {
        return {
          name: source.name,
          mimeType: entry.mimeType,
          bytes: entry.bytes.byteLength,
          originalBytes,
          ...(entry.width ? { width: entry.width } : {}),
          ...(entry.height ? { height: entry.height } : {}),
          ...baseDims,
          preview: true,
          fullAvailable,
          base64: entry.bytes.toString('base64'),
        };
      }
      if (originalBytes <= PREVIEW_INLINE_MAX_BYTES) {
        return {
          name: source.name,
          mimeType,
          bytes: originalBytes,
          originalBytes,
          ...(origDims ? { width: origDims.width, height: origDims.height } : {}),
          ...baseDims,
          preview: false,
          fullAvailable,
          base64: source.bytes.toString('base64'),
        };
      }
      return {
        name: source.name,
        mimeType,
        bytes: 0,
        originalBytes,
        ...baseDims,
        preview: false,
        fullAvailable,
        reason: entry === null ? 'ENCODER_UNAVAILABLE' : 'TRANSFER_REQUIRED',
      };
    };

    const memHit = getMemory(cacheKey);
    if (memHit) return materializeFromEntry(memHit);

    const diskHit = readDiskCache(tier, sha256);
    if (diskHit) {
      setMemory(cacheKey, diskHit);
      return materializeFromEntry(diskHit);
    }

    let pending = inflight.get(cacheKey);
    if (!pending) {
      pending = runEncodeSlot(async (): Promise<CachedPreviewEntry | null> => {
        const encoder = resolveEncoder();
        const preserveAlphaPng = mimeType === 'image/png' || mimeType === 'image/webp';
        try {
          const encoded = await withRenderTimeout(
            (async () => {
              const pass1 = await encodeCandidate(
                encoder,
                source.bytes,
                tier,
                PREVIEW_PASS1_JPEG_QUALITY,
                preserveAlphaPng,
              );
              if (
                pass1 &&
                pass1.bytes.byteLength > 0 &&
                pass1.bytes.byteLength < originalBytes &&
                pass1.bytes.byteLength <= PREVIEW_INLINE_MAX_BYTES
              ) {
                return pass1;
              }
              if (!pass1) return null;
              const pass2Edge = Math.min(tier, PREVIEW_PASS2_EDGE_CAP);
              const pass2 = await encodeCandidate(
                encoder,
                source.bytes,
                pass2Edge,
                PREVIEW_PASS2_JPEG_QUALITY,
                preserveAlphaPng,
              );
              if (
                pass2 &&
                pass2.bytes.byteLength > 0 &&
                pass2.bytes.byteLength < originalBytes &&
                pass2.bytes.byteLength <= PREVIEW_INLINE_MAX_BYTES
              ) {
                return pass2;
              }
              return undefined;
            })(),
            renderTimeoutMs,
          );

          if (encoded === null) {
            // Headless or unavailable encoder: do not cache a permanent source marker.
            return null;
          }
          if (encoded) {
            const dims =
              encoded.width && encoded.height
                ? { width: encoded.width, height: encoded.height }
                : parseImageDimensions(encoded.bytes);
            const entry: CachedPreviewEntry = {
              kind: 'preview',
              bytes: encoded.bytes,
              mimeType: encoded.mimeType,
              width: dims?.width,
              height: dims?.height,
              createdAt: now(),
            };
            setMemory(cacheKey, entry);
            writeDiskCache(tier, sha256, entry);
            return entry;
          }

          const sourceMarker: CachedPreviewEntry = { kind: 'source', createdAt: now() };
          setMemory(cacheKey, sourceMarker);
          writeDiskCache(tier, sha256, sourceMarker);
          return sourceMarker;
        } catch {
          return { kind: 'source', createdAt: now() };
        }
      }).finally(() => {
        if (inflight.get(cacheKey) === pending) {
          inflight.delete(cacheKey);
        }
      });
      inflight.set(cacheKey, pending);
    }

    const resultEntry = await pending;
    return materializeFromEntry(resultEntry);
  }

  return {
    buildPreviewForSource,
    clearMemoryCache(): void {
      memoryCache.clear();
      memoryBytes = 0;
    },
    memoryCacheStats(): { entries: number; bytes: number } {
      pruneMemExpired();
      return { entries: memoryCache.size, bytes: memoryBytes };
    },
  };
}

export type AttachmentPreviewService = ReturnType<typeof createAttachmentPreviewService>;
