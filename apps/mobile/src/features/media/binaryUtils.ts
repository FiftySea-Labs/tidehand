/**
 * Binary encoding & artifact preview classification utilities for Mobile (M12 / P1-2).
 */

export type ArtifactPreviewKind =
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'html'
  | 'text'
  | 'sheet'
  | 'docx'
  | 'pptx'
  | 'epub'
  | 'binary';

const VIDEO_EXT_RE = /\.(mp4|m4v|mov|webm|mkv|3gp)$/i;
const AUDIO_EXT_RE = /\.(mp3|m4a|wav|ogg|flac|aac|opus|weba)$/i;

/**
 * Returns true when a file name or MIME type represents a playable mobile video attachment.
 */
export function isVideoMedia(name?: string, mimeType?: string): boolean {
  const lowerMime = (mimeType ?? '').toLowerCase();
  if (lowerMime.startsWith('video/')) return true;
  return VIDEO_EXT_RE.test((name ?? '').toLowerCase());
}

/**
 * Returns true when a file name or MIME type represents a playable mobile audio file.
 */
export function isAudioMedia(name?: string, mimeType?: string): boolean {
  const lowerMime = (mimeType ?? '').toLowerCase();
  if (lowerMime.startsWith('audio/')) return true;
  return AUDIO_EXT_RE.test((name ?? '').toLowerCase());
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * Pure-TS chunked Uint8Array -> standard Base64 encoder that avoids
 * O(n^2) per-byte string concatenation and `String.fromCharCode(...bytes)`
 * stack overflows on large artifacts (up to 20 MiB).
 */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const len = bytes.byteLength;
  if (len === 0) return '';
  const parts: string[] = [];
  const CHUNK_TRIPLETS = 8_192; // 24 KiB per chunk (multiple of 3)
  const chunkSize = CHUNK_TRIPLETS * 3;

  for (let offset = 0; offset < len; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, len);
    let out = '';
    let i = offset;
    for (; i + 2 < end; i += 3) {
      const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
      out +=
        BASE64_ALPHABET[(n >> 18) & 63]! +
        BASE64_ALPHABET[(n >> 12) & 63]! +
        BASE64_ALPHABET[(n >> 6) & 63]! +
        BASE64_ALPHABET[n & 63]!;
    }
    const rem = end - i;
    if (rem === 1) {
      const n = bytes[i]! << 16;
      out += BASE64_ALPHABET[(n >> 18) & 63]! + BASE64_ALPHABET[(n >> 12) & 63]! + '==';
    } else if (rem === 2) {
      const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
      out +=
        BASE64_ALPHABET[(n >> 18) & 63]! + BASE64_ALPHABET[(n >> 12) & 63]! + BASE64_ALPHABET[(n >> 6) & 63]! + '=';
    }
    parts.push(out);
  }
  return parts.join('');
}

export function classifyArtifactPreviewKind(name: string, mimeType?: string): ArtifactPreviewKind {
  const lowerMime = (mimeType ?? '').toLowerCase();
  const lowerName = name.toLowerCase();

  if (lowerMime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|heic|svg)$/i.test(lowerName)) {
    return 'image';
  }
  if (isVideoMedia(lowerName, lowerMime)) {
    return 'video';
  }
  if (isAudioMedia(lowerName, lowerMime)) {
    return 'audio';
  }
  if (lowerMime === 'application/pdf' || /\.pdf$/i.test(lowerName)) {
    return 'pdf';
  }
  if (/\.epub$/i.test(lowerName)) return 'epub';
  if (/\.docx$/i.test(lowerName)) return 'docx';
  if (/\.pptx$/i.test(lowerName)) return 'pptx';
  if (/\.(xlsx|csv|tsv)$/i.test(lowerName)) return 'sheet';
  if (lowerMime === 'text/html' || /\.html?$/i.test(lowerName)) {
    return 'html';
  }
  if (
    lowerMime.startsWith('text/') ||
    lowerMime.includes('json') ||
    lowerMime.includes('xml') ||
    lowerMime.includes('yaml') ||
    /\.(md|markdown|txt|json|csv|tsv|log|ts|tsx|js|jsx|mjs|cjs|py|swift|kt|java|go|rs|rb|sh|zsh|bash|yml|yaml|toml|sql|css|scss|xml)$/i.test(
      lowerName,
    )
  ) {
    return 'text';
  }
  return 'binary';
}
