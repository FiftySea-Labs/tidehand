import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getActiveImageEncoder, type ImageEncoderAdapter } from '../../platform/image-encoder';

export const REMOTE_HTML_IMAGE_CACHE_MAX_BYTES = 128 * 1024 * 1024;
const OPTIMIZABLE_RASTER_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp']);

const ENCODE_LADDER: ReadonlyArray<{ maxLongEdgePx: number; quality: number }> = [
  { maxLongEdgePx: 1200, quality: 78 },
  { maxLongEdgePx: 1024, quality: 66 },
  { maxLongEdgePx: 800, quality: 56 },
];

export interface OptimizedRemoteHtmlImage {
  bytes: Buffer;
  mimeType: string;
  dataUrl: string;
  sha256: string;
  optimized: boolean;
}

function resolveHtmlPreviewCacheDir(dataRoot: string | undefined, scopeId: string): string {
  const safeScope = scopeId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'default';
  const dir = dataRoot
    ? join(dataRoot, 'projects', safeScope, 'html-preview-cache')
    : join(tmpdir(), 'tidehand-html-preview-cache', safeScope);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function pruneCacheDirIfNeeded(dir: string): void {
  try {
    const names = readdirSync(dir);
    if (names.length < 160) return;
    const files: Array<{ path: string; size: number; mtimeMs: number }> = [];
    let total = 0;
    for (const name of names) {
      const p = join(dir, name);
      try {
        const st = statSync(p);
        if (!st.isFile()) continue;
        total += st.size;
        files.push({ path: p, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // Ignore racing entry.
      }
    }
    if (total <= REMOTE_HTML_IMAGE_CACHE_MAX_BYTES) return;
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of files) {
      if (total <= REMOTE_HTML_IMAGE_CACHE_MAX_BYTES * 0.75) break;
      try {
        unlinkSync(entry.path);
        total -= entry.size;
      } catch {
        // Ignore cleanup failure.
      }
    }
  } catch {
    // Best-effort cache pruning.
  }
}

export function isOptimizableRemoteRasterExt(ext: string): boolean {
  return OPTIMIZABLE_RASTER_EXTS.has(ext.toLowerCase());
}

/**
 * Layer 2A host-side adaptive image optimizer for remote HTML previews (`html-preview-v2`).
 * Reuses TideHand's platform `image-encoder` (Electron `nativeImage` on Desktop Host) with
 * alpha-preserving PNG fallback and SHA-256 disk caching strictly inside host `dataRoot`
 * (never mutating user project folders).
 *
 * Returns `undefined` when encoding is unavailable or the image cannot fit `maxRawBytes`,
 * allowing the caller to promote the asset cleanly to Layer 2B `deferredAssets`.
 */
export async function optimizeRemoteHtmlImage(params: {
  rawBytes: Buffer;
  ext: string;
  maxRawBytes: number;
  dataRoot?: string;
  scopeId?: string;
  encoder?: ImageEncoderAdapter;
}): Promise<OptimizedRemoteHtmlImage | undefined> {
  if (!isOptimizableRemoteRasterExt(params.ext)) return undefined;
  if (params.maxRawBytes < 16 * 1024) return undefined;

  const sha256 = createHash('sha256').update(params.rawBytes).digest('hex');
  const cacheDir = params.dataRoot
    ? resolveHtmlPreviewCacheDir(params.dataRoot, params.scopeId ?? 'shared')
    : undefined;
  const encoder = params.encoder ?? getActiveImageEncoder();

  for (const step of ENCODE_LADDER) {
    const cachePrefix = cacheDir
      ? join(cacheDir, `${sha256.slice(0, 24)}-${step.maxLongEdgePx}-q${step.quality}`)
      : undefined;
    if (cachePrefix) {
      for (const [extSuffix, mime] of [
        ['.jpg', 'image/jpeg'],
        ['.png', 'image/png'],
      ] as const) {
        const hitPath = `${cachePrefix}${extSuffix}`;
        if (existsSync(hitPath)) {
          try {
            const cached = readFileSync(hitPath);
            if (cached.byteLength > 0 && cached.byteLength <= params.maxRawBytes) {
              return {
                bytes: cached,
                mimeType: mime,
                dataUrl: `data:${mime};base64,${cached.toString('base64')}`,
                sha256,
                optimized: true,
              };
            }
          } catch {
            // Fall through to re-encode.
          }
        }
      }
    }

    const encoded = encoder.encodePreview
      ? await encoder.encodePreview(params.rawBytes, {
          maxLongEdgePx: step.maxLongEdgePx,
          quality: step.quality,
          preserveAlphaPng: true,
        })
      : await encoder.resizeAndEncode(params.rawBytes, {
          maxLongEdgePx: step.maxLongEdgePx,
          quality: step.quality,
        });
    if (!encoded?.bytes || encoded.bytes.byteLength === 0) {
      // Encoder unavailable (e.g. headless Node without nativeImage); let caller promote to Layer 2B.
      return undefined;
    }

    if (cachePrefix) {
      const extSuffix = encoded.mimeType === 'image/png' ? '.png' : '.jpg';
      try {
        writeFileSync(`${cachePrefix}${extSuffix}`, encoded.bytes, { mode: 0o600 });
        pruneCacheDirIfNeeded(cacheDir!);
      } catch {
        // Ignore cache write errors.
      }
    }

    if (encoded.bytes.byteLength <= params.maxRawBytes) {
      return {
        bytes: encoded.bytes,
        mimeType: encoded.mimeType,
        dataUrl: `data:${encoded.mimeType};base64,${encoded.bytes.toString('base64')}`,
        sha256,
        optimized: true,
      };
    }
  }

  return undefined;
}
