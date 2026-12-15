import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  getActiveVideoTranscoder,
  isIosIncompatibleVideoFormat,
  isMp4WithIosNativeVideoCodec,
  isVideoMimeOrExt,
  replaceFileExtWithMp4,
  type VideoTranscoderAdapter,
} from '../platform/video-transcoder';

export const VIDEO_PREVIEW_PROFILE_ID = 'mobile-720p-h264-v1';
export const VIDEO_PREVIEW_MAX_SOURCE_BYTES = 50 * 1024 * 1024;
export const VIDEO_PREVIEW_MAX_OUTPUT_BYTES = 50 * 1024 * 1024;
export const VIDEO_PREVIEW_NATIVE_PASSTHROUGH_BYTES = 3 * 1024 * 1024;
export const VIDEO_PREVIEW_SIZE_WIN_RATIO = 0.85;
export const VIDEO_PREVIEW_DEFAULT_MAX_LONG_EDGE = 1280;
export const VIDEO_PREVIEW_DEFAULT_MAX_SHORT_EDGE = 720;
export const VIDEO_PREVIEW_DEFAULT_VIDEO_BITRATE = 1_500_000;
export const VIDEO_PREVIEW_DEFAULT_AUDIO_BITRATE = 96_000;
export const VIDEO_PREVIEW_TIMEOUT_MS = 45_000;
export const VIDEO_PREVIEW_DISK_CAP_BYTES = 512 * 1024 * 1024;
export const VIDEO_PREVIEW_DISK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const VIDEO_PREVIEW_MAX_CONCURRENT_TRANSCODES = 1;

export interface PreparePlayableVideoInput {
  bytes: Buffer;
  name: string;
  mimeType: string;
}

export interface PreparePlayableVideoResult {
  bytes: Buffer;
  name: string;
  mimeType: string;
  originalBytes: number;
  transcoded: boolean;
}

export interface VideoPreviewService {
  isAvailable(): boolean;
  preparePlayableMp4(input: PreparePlayableVideoInput): Promise<PreparePlayableVideoResult>;
}

export interface CreateVideoPreviewServiceOptions {
  cacheDir?: string;
  getTranscoder?: () => VideoTranscoderAdapter | null;
  now?: () => number;
  maxSourceBytes?: number;
  nativePassthroughBytes?: number;
  diskCapBytes?: number;
  diskTtlMs?: number;
  timeoutMs?: number;
}

function createAsyncSemaphore(maxConcurrent: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  return {
    async run<T>(fn: () => Promise<T>): Promise<T> {
      if (active >= maxConcurrent) {
        await new Promise<void>((resolve) => queue.push(resolve));
      }
      active++;
      try {
        return await fn();
      } finally {
        active--;
        const next = queue.shift();
        if (next) next();
      }
    },
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  if (ms <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('VIDEO_PREVIEW_TIMEOUT')), ms);
    timer.unref?.();
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Host-side on-demand playable H.264 MP4 transcoding service (`video-preview-v1`).
 *
 * Invariants:
 * - Incompatible containers/codecs (`.webm`, `.mkv`, VP8/VP9/AV1) are always transcoded
 *   to `faststart` H.264 MP4 for universal iOS AVPlayer / Android / Desktop compatibility.
 * - Native iOS-compatible MP4/MOV <= 3 MiB passes through untouched (`transcoded: false`).
 * - Native iOS-compatible MP4/MOV > 3 MiB only serves transcoded output when it shrinks
 *   bytes by at least 15%.
 * - Enforces single-flight deduplication, 1-slot transcode concurrency, 45s timeout,
 *   50 MiB source guard, and an atomic 512 MiB / 30d disk cache.
 */
export function createVideoPreviewService(options: CreateVideoPreviewServiceOptions = {}): VideoPreviewService {
  const getTranscoder = options.getTranscoder ?? getActiveVideoTranscoder;
  const now = options.now ?? (() => Date.now());
  const maxSourceBytes = options.maxSourceBytes ?? VIDEO_PREVIEW_MAX_SOURCE_BYTES;
  const nativePassthroughBytes = options.nativePassthroughBytes ?? VIDEO_PREVIEW_NATIVE_PASSTHROUGH_BYTES;
  const diskCapBytes = options.diskCapBytes ?? VIDEO_PREVIEW_DISK_CAP_BYTES;
  const diskTtlMs = options.diskTtlMs ?? VIDEO_PREVIEW_DISK_TTL_MS;
  const timeoutMs = options.timeoutMs ?? VIDEO_PREVIEW_TIMEOUT_MS;
  const cacheDir = options.cacheDir;

  const semaphore = createAsyncSemaphore(VIDEO_PREVIEW_MAX_CONCURRENT_TRANSCODES);
  const inFlight = new Map<string, Promise<Buffer | null>>();
  let writeCount = 0;

  function diskPathForKey(key: string): string | null {
    if (!cacheDir) return null;
    return join(cacheDir, `${key}.mp4`);
  }

  function readDiskCache(key: string): Buffer | null {
    const filePath = diskPathForKey(key);
    if (!filePath || !existsSync(filePath)) return null;
    try {
      const st = statSync(filePath);
      if (now() - st.mtimeMs > diskTtlMs) {
        try {
          unlinkSync(filePath);
        } catch {
          // Ignore best-effort expiry cleanup.
        }
        return null;
      }
      const bytes = readFileSync(filePath);
      if (bytes.byteLength === 0) return null;
      try {
        const ts = new Date(now());
        utimesSync(filePath, ts, ts);
      } catch {
        // Ignore mtime touch failures.
      }
      return bytes;
    } catch {
      return null;
    }
  }

  function pruneDiskCache(): void {
    if (!cacheDir || !existsSync(cacheDir)) return;
    try {
      const cutoff = now() - diskTtlMs;
      const entries: Array<{ path: string; size: number; mtimeMs: number }> = [];
      let totalSize = 0;
      for (const name of readdirSync(cacheDir)) {
        if (!name.endsWith('.mp4')) continue;
        const full = join(cacheDir, name);
        try {
          const st = statSync(full);
          if (!st.isFile()) continue;
          if (st.mtimeMs < cutoff) {
            unlinkSync(full);
            continue;
          }
          entries.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
          totalSize += st.size;
        } catch {
          // Skip transient files.
        }
      }
      if (totalSize <= diskCapBytes) return;
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const entry of entries) {
        if (totalSize <= diskCapBytes) break;
        try {
          unlinkSync(entry.path);
          totalSize -= entry.size;
        } catch {
          // Ignore individual unlink failure.
        }
      }
    } catch {
      // Best-effort cache maintenance.
    }
  }

  function writeDiskCache(key: string, bytes: Buffer): void {
    const filePath = diskPathForKey(key);
    if (!filePath || !cacheDir) return;
    const tmpPath = `${filePath}.${randomUUID()}.tmp`;
    try {
      mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      writeFileSync(tmpPath, bytes, { mode: 0o600 });
      renameSync(tmpPath, filePath);
      writeCount++;
      if (writeCount % 4 === 0) {
        pruneDiskCache();
      }
    } catch {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore temp cleanup failures.
      }
    }
  }

  function passthrough(input: PreparePlayableVideoInput): PreparePlayableVideoResult {
    return {
      bytes: input.bytes,
      name: input.name,
      mimeType: input.mimeType || 'application/octet-stream',
      originalBytes: input.bytes.byteLength,
      transcoded: false,
    };
  }

  return {
    isAvailable(): boolean {
      return Boolean(getTranscoder());
    },

    async preparePlayableMp4(input: PreparePlayableVideoInput): Promise<PreparePlayableVideoResult> {
      const originalBytes = input.bytes.byteLength;
      if (originalBytes === 0 || originalBytes > maxSourceBytes) {
        return passthrough(input);
      }
      if (!isVideoMimeOrExt(input.mimeType, input.name)) {
        return passthrough(input);
      }

      const isNativeIos = isMp4WithIosNativeVideoCodec(input.bytes, input.mimeType, input.name);
      const mandatoryTranscode = !isNativeIos || isIosIncompatibleVideoFormat(input.mimeType, input.name);

      // Already small & iOS-native H.264/HEVC MP4/MOV: skip transcoding completely.
      if (!mandatoryTranscode && originalBytes <= nativePassthroughBytes) {
        return passthrough(input);
      }

      const transcoder = getTranscoder();
      if (!transcoder) {
        return passthrough(input);
      }

      const sourceSha = createHash('sha256').update(input.bytes).digest('hex');
      const cacheKey = `${sourceSha}-${VIDEO_PREVIEW_PROFILE_ID}`;

      const cached = readDiskCache(cacheKey);
      if (cached) {
        return {
          bytes: cached,
          name: replaceFileExtWithMp4(input.name),
          mimeType: 'video/mp4',
          originalBytes,
          transcoded: true,
        };
      }

      let work = inFlight.get(cacheKey);
      if (!work) {
        work = semaphore
          .run(async (): Promise<Buffer | null> => {
            const cachedAgain = readDiskCache(cacheKey);
            if (cachedAgain) return cachedAgain;

            try {
              const encoded = await withTimeout(
                transcoder.transcodePlayableMp4({
                  bytes: input.bytes,
                  mimeType: input.mimeType,
                  name: input.name,
                  maxLongEdge: VIDEO_PREVIEW_DEFAULT_MAX_LONG_EDGE,
                  maxShortEdge: VIDEO_PREVIEW_DEFAULT_MAX_SHORT_EDGE,
                  videoBitrate: VIDEO_PREVIEW_DEFAULT_VIDEO_BITRATE,
                  audioBitrate: VIDEO_PREVIEW_DEFAULT_AUDIO_BITRATE,
                  timeoutMs,
                }),
                timeoutMs,
              );
              if (
                !encoded ||
                encoded.bytes.byteLength === 0 ||
                encoded.bytes.byteLength > VIDEO_PREVIEW_MAX_OUTPUT_BYTES
              ) {
                return null;
              }
              // For already iOS-compatible native MP4/MOV, require at least 15% byte savings.
              if (!mandatoryTranscode && encoded.bytes.byteLength > originalBytes * VIDEO_PREVIEW_SIZE_WIN_RATIO) {
                return null;
              }
              writeDiskCache(cacheKey, encoded.bytes);
              return encoded.bytes;
            } catch {
              return null;
            }
          })
          .finally(() => {
            inFlight.delete(cacheKey);
          });
        inFlight.set(cacheKey, work);
      }

      const transcodedBytes = await work;
      if (!transcodedBytes) return passthrough(input);
      return {
        bytes: transcodedBytes,
        name: replaceFileExtWithMp4(input.name),
        mimeType: 'video/mp4',
        originalBytes,
        transcoded: true,
      };
    },
  };
}
