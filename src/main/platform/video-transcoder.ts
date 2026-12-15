/**
 * Platform-agnostic video transcoding & poster extraction contract.
 *
 * Desktop Electron registers an implementation backed by a sandboxed hidden
 * WebCodecs/mediabunny worker (Apple VideoToolbox + AudioToolbox on macOS).
 * Headless server mode registers an optional `ffmpeg` CLI fallback when present.
 */

export interface VideoPosterInput {
  bytes: Buffer;
  mimeType: string;
  name: string;
  maxEdge: number;
  quality?: number;
}

export interface VideoPosterResult {
  bytes: Buffer;
  mimeType: 'image/jpeg';
  width: number;
  height: number;
  durationMs?: number;
}

export interface VideoTranscodeInput {
  bytes: Buffer;
  mimeType: string;
  name: string;
  /** Maximum long edge in pixels (default 1280). Never upscales. */
  maxLongEdge: number;
  /** Maximum short edge in pixels (default 720). Never upscales. */
  maxShortEdge: number;
  /** Target video bitrate in bits/second (default 1_500_000). */
  videoBitrate: number;
  /** Target audio bitrate in bits/second (default 96_000). */
  audioBitrate?: number;
  /** Hard timeout in milliseconds (default 45_000). */
  timeoutMs?: number;
}

export interface VideoTranscodeResult {
  bytes: Buffer;
  mimeType: 'video/mp4';
  width?: number;
  height?: number;
  durationMs?: number;
}

export interface VideoTranscoderAdapter {
  extractPoster(input: VideoPosterInput): Promise<VideoPosterResult | null>;
  transcodePlayableMp4(input: VideoTranscodeInput): Promise<VideoTranscodeResult | null>;
  dispose?: () => void;
}

let activeVideoTranscoder: VideoTranscoderAdapter | null = null;

export function registerVideoTranscoder(adapter: VideoTranscoderAdapter | null): void {
  if (activeVideoTranscoder && activeVideoTranscoder !== adapter) {
    try {
      activeVideoTranscoder.dispose?.();
    } catch {
      // Best-effort cleanup of replaced transcoder.
    }
  }
  activeVideoTranscoder = adapter;
}

export function getActiveVideoTranscoder(): VideoTranscoderAdapter | null {
  return activeVideoTranscoder;
}

const VIDEO_EXT_RE = /\.(mp4|m4v|mov|webm|mkv|3gp|avi|ogv|mpeg|mpg)$/i;
const IOS_INCOMPATIBLE_EXT_RE = /\.(webm|mkv|avi|ogv|mpeg|mpg|flv|wmv)$/i;
const IOS_INCOMPATIBLE_MIMES = new Set([
  'video/webm',
  'video/x-matroska',
  'video/mkv',
  'video/x-msvideo',
  'video/ogg',
  'video/mpeg',
  'video/x-flv',
  'video/x-ms-wmv',
]);
const IOS_NATIVE_CONTAINER_EXT_RE = /\.(mp4|m4v|mov)$/i;
const IOS_NATIVE_CONTAINER_MIMES = new Set(['video/mp4', 'video/quicktime', 'video/x-m4v']);

export function isVideoMimeOrExt(mimeType?: string, name?: string): boolean {
  const cleanedMime = (mimeType ?? '').trim().toLowerCase().split(';')[0]?.trim() ?? '';
  if (cleanedMime.startsWith('video/')) return true;
  return VIDEO_EXT_RE.test((name ?? '').trim());
}

/**
 * Returns true when the container/MIME is known to be unplayable in iOS native AVPlayer
 * (e.g., Playwright `.webm`, Matroska `.mkv`, `.avi`, `.ogv`).
 */
export function isIosIncompatibleVideoFormat(mimeType?: string, name?: string): boolean {
  const cleanedMime = (mimeType ?? '').trim().toLowerCase().split(';')[0]?.trim() ?? '';
  if (IOS_INCOMPATIBLE_MIMES.has(cleanedMime)) return true;
  return IOS_INCOMPATIBLE_EXT_RE.test((name ?? '').trim());
}

/**
 * Computes bounded even video dimensions for H.264 encoding without upscaling.
 * Preserves aspect ratio across both landscape and portrait recordings.
 */
export function computeBoundedVideoDimensions(
  sourceWidth: number,
  sourceHeight: number,
  maxLongEdge = 1280,
  maxShortEdge = 720,
): { width: number; height: number } {
  const w = Math.max(2, Math.floor(sourceWidth));
  const h = Math.max(2, Math.floor(sourceHeight));
  const longEdge = Math.max(w, h);
  const shortEdge = Math.min(w, h);
  const scale = Math.min(1, maxLongEdge / longEdge, maxShortEdge / shortEdge);
  const scaledW = Math.max(2, Math.round(w * scale));
  const scaledH = Math.max(2, Math.round(h * scale));
  // H.264 encoders require even dimensions (YUV 4:2:0).
  return {
    width: scaledW - (scaledW % 2) || 2,
    height: scaledH - (scaledH % 2) || 2,
  };
}

const CODEC_INCOMPATIBLE_FOURCCS = [Buffer.from('vp08'), Buffer.from('vp09'), Buffer.from('av01'), Buffer.from('Opus')];
const CODEC_IOS_NATIVE_FOURCCS = [Buffer.from('avc1'), Buffer.from('avc3'), Buffer.from('hvc1'), Buffer.from('hev1')];

/**
 * Lightweight ISOBMFF (MP4 / QuickTime) top-level box scanner.
 *
 * Walks top-level boxes skipping media payload (`mdat`) in O(number of top-level boxes)
 * and inspects ONLY `moov` box slices for iOS-native H.264 (`avc1`/`avc3`) or HEVC
 * (`hvc1`/`hev1`) sample entries while rejecting VP8/VP9/AV1/Opus tracks.
 */
export function isMp4WithIosNativeVideoCodec(bytes: Buffer, mimeType?: string, name?: string): boolean {
  if (bytes.byteLength < 16) return false;
  if (isIosIncompatibleVideoFormat(mimeType, name)) return false;
  const cleanedMime = (mimeType ?? '').trim().toLowerCase().split(';')[0]?.trim() ?? '';
  const hasNativeMeta =
    IOS_NATIVE_CONTAINER_MIMES.has(cleanedMime) || IOS_NATIVE_CONTAINER_EXT_RE.test((name ?? '').trim());
  if (!hasNativeMeta) return false;

  // Verify leading `ftyp` box signature at offset 4.
  if (bytes[4] !== 0x66 || bytes[5] !== 0x74 || bytes[6] !== 0x79 || bytes[7] !== 0x70) {
    return false;
  }

  let offset = 0;
  let foundMoov = false;
  let hasNativeVideo = false;
  const len = bytes.byteLength;

  while (offset + 8 <= len) {
    const size32 = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
    let headerLen = 8;
    let boxSize = size32;

    if (size32 === 1) {
      if (offset + 16 > len) break;
      const hi = bytes.readUInt32BE(offset + 8);
      const lo = bytes.readUInt32BE(offset + 12);
      boxSize = hi * 0x1_0000_0000 + lo;
      headerLen = 16;
    } else if (size32 === 0) {
      boxSize = len - offset;
    }

    if (boxSize < headerLen || offset + boxSize > len) break;

    if (type === 'moov') {
      foundMoov = true;
      const moovSlice = bytes.subarray(offset + headerLen, offset + boxSize);
      for (const bad of CODEC_INCOMPATIBLE_FOURCCS) {
        if (moovSlice.includes(bad)) return false;
      }
      for (const good of CODEC_IOS_NATIVE_FOURCCS) {
        if (moovSlice.includes(good)) {
          hasNativeVideo = true;
          break;
        }
      }
    }

    offset += boxSize;
  }

  return foundMoov && hasNativeVideo;
}

export function replaceFileExtWithMp4(name: string): string {
  const trimmed = (name || 'video').trim() || 'video';
  if (/\.mp4$/i.test(trimmed)) return trimmed;
  const dot = trimmed.lastIndexOf('.');
  const stem = dot > 0 ? trimmed.slice(0, dot) : trimmed;
  return `${stem}.mp4`;
}
