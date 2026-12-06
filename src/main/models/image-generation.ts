import { readFileSync, realpathSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import type { Data, ImageGenerationAspectRatio } from '../../shared/host';
import { MAX_ATTACHMENT_BYTES } from '../../shared/attachments';
import { record, str } from './types';

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
};

const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
};

export type ParsedImageGenerationItem = {
  id: string;
  status?: string;
  prompt?: string;
  aspectRatio?: ImageGenerationAspectRatio;
  failure?: string;
  result?: string;
  savedPath?: string;
};

export type DecodedGeneratedImage = {
  bytes: Buffer;
  mimeType: string;
  name: string;
  width?: number;
  height?: number;
  aspectRatio?: ImageGenerationAspectRatio;
};

/**
 * Recognizes Codex image generation items across app-server v2 (`imageGeneration`),
 * legacy Responses API (`image_generation_call`), and extension rollout payloads
 * (`Extension` with `kind: "image_gen.generation"`).
 */
export function isCodexImageGenerationItem(raw: Data): boolean {
  const type = str(raw.type);
  if (type === 'imageGeneration' || type === 'image_generation_call') return true;
  if (type === 'Extension' && str(raw.kind) === 'image_gen.generation') return true;
  return false;
}

function normalizeAspectRatio(value: unknown): ImageGenerationAspectRatio | undefined {
  if (value === 'square' || value === 'landscape' || value === 'portrait') return value;
  return undefined;
}

export function aspectRatioFromDimensions(width?: number, height?: number): ImageGenerationAspectRatio | undefined {
  if (!width || !height || width <= 0 || height <= 0) return undefined;
  const ratio = width / height;
  if (ratio > 1.15) return 'landscape';
  if (ratio < 0.87) return 'portrait';
  return 'square';
}

export function extractImageGenerationFailure(raw: Data): string | undefined {
  const failureObj = record(raw.failure);
  const failureMsg = str(failureObj.message) ?? str(failureObj.reason);
  if (failureMsg) return failureMsg;
  if (typeof raw.failure === 'string' && raw.failure.trim()) return raw.failure.trim();
  const errorStr = str(raw.error);
  if (errorStr) return errorStr;
  return undefined;
}

export function parseCodexImageGenerationItem(raw: Data): ParsedImageGenerationItem | undefined {
  if (!isCodexImageGenerationItem(raw)) return undefined;
  const id = str(raw.id);
  if (!id) return undefined;
  const prompt = str(raw.revisedPrompt) ?? str(raw.revised_prompt) ?? str(raw.prompt);
  const aspectRatio = normalizeAspectRatio(raw.aspectRatio ?? raw.aspect_ratio);
  const failure = extractImageGenerationFailure(raw);
  const result = str(raw.result);
  const savedPath = str(raw.savedPath) ?? str(raw.saved_path);
  return {
    id,
    status: str(raw.status),
    ...(prompt ? { prompt } : {}),
    ...(aspectRatio ? { aspectRatio } : {}),
    ...(failure ? { failure } : {}),
    ...(result ? { result } : {}),
    ...(savedPath ? { savedPath } : {}),
  };
}

export function sniffImageMime(bytes: Buffer, fallbackName?: string): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (bytes.length >= 6) {
    const header = bytes.subarray(0, 6).toString('ascii');
    if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif';
  }
  if (fallbackName) {
    const ext = extname(fallbackName).toLowerCase();
    return IMAGE_MIME_BY_EXT[ext];
  }
  return undefined;
}

export function parseImageDimensions(bytes: Buffer, mimeType?: string): { width: number; height: number } | undefined {
  const mime = mimeType ?? sniffImageMime(bytes);
  // PNG: IHDR chunk width/height at bytes 16..24 (big-endian uint32)
  if (mime === 'image/png' && bytes.length >= 24) {
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    if (width > 0 && height > 0) return { width, height };
  }
  // GIF: logical screen width/height at bytes 6..10 (little-endian uint16)
  if (mime === 'image/gif' && bytes.length >= 10) {
    const width = bytes.readUInt16LE(6);
    const height = bytes.readUInt16LE(8);
    if (width > 0 && height > 0) return { width, height };
  }
  // WebP: VP8X / VP8L / VP8
  if (mime === 'image/webp' && bytes.length >= 30) {
    const chunk = bytes.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X' && bytes.length >= 30) {
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      if (width > 0 && height > 0) return { width, height };
    } else if (chunk === 'VP8L' && bytes.length >= 25) {
      const bits = bytes.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (width > 0 && height > 0) return { width, height };
    } else if (chunk === 'VP8 ' && bytes.length >= 30) {
      const width = bytes.readUInt16LE(26) & 0x3fff;
      const height = bytes.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) return { width, height };
    }
  }
  // JPEG: scan SOF0/SOF1/SOF2 markers
  if (mime === 'image/jpeg' && bytes.length >= 4) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) break;
      while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
      if (offset >= bytes.length) break;
      const marker = bytes[offset]!;
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break;
      if (offset + 2 > bytes.length) break;
      const length = bytes.readUInt16BE(offset);
      if (length < 2 || offset + length > bytes.length) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb)
      ) {
        if (offset + 7 <= bytes.length) {
          const height = bytes.readUInt16BE(offset + 3);
          const width = bytes.readUInt16BE(offset + 5);
          if (width > 0 && height > 0) return { width, height };
        }
        break;
      }
      offset += length;
    }
  }
  return undefined;
}

function decodeBase64Image(raw: string): { bytes: Buffer; declaredMime?: string } | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let declaredMime: string | undefined;
  let payload = trimmed;
  const dataUri = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(trimmed);
  if (dataUri) {
    declaredMime = dataUri[1]!.toLowerCase();
    payload = dataUri[2]!.replace(/\s+/g, '');
  } else {
    // Reject URLs or file paths masquerading as base64.
    if (/^(?:https?:|\/|[A-Za-z]:[\\/])/i.test(trimmed)) return undefined;
    payload = trimmed.replace(/\s+/g, '');
  }
  const maxEncodedBytes = Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + 8;
  if (!payload || payload.length > maxEncodedBytes || payload.length % 4 === 1) return undefined;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) return undefined;
  const bytes = Buffer.from(payload, 'base64');
  if (bytes.length === 0 || bytes.length > MAX_ATTACHMENT_BYTES) return undefined;
  return { bytes, declaredMime };
}

function readBoundedGeneratedImageFile(savedPath: string, codexProfileDir?: string): Buffer | undefined {
  if (!codexProfileDir) return undefined;
  try {
    const allowedRoot = realpathSync(resolve(codexProfileDir, 'generated_images'));
    const realTarget = realpathSync(savedPath);
    const prefix = allowedRoot.endsWith(sep) ? allowedRoot : allowedRoot + sep;
    if (!realTarget.startsWith(prefix)) return undefined;
    const bytes = readFileSync(realTarget);
    if (bytes.length === 0 || bytes.length > MAX_ATTACHMENT_BYTES) return undefined;
    return bytes;
  } catch {
    return undefined;
  }
}

export function resolveCodexGeneratedImage(
  item: ParsedImageGenerationItem,
  codexProfileDir?: string,
): DecodedGeneratedImage | undefined {
  let bytes: Buffer | undefined;
  let declaredMime: string | undefined;

  if (item.result) {
    const decoded = decodeBase64Image(item.result);
    if (decoded) {
      bytes = decoded.bytes;
      declaredMime = decoded.declaredMime;
    }
  }
  if (!bytes && item.savedPath) {
    bytes = readBoundedGeneratedImageFile(item.savedPath, codexProfileDir);
  }
  if (!bytes) return undefined;

  const mimeType = sniffImageMime(bytes, item.savedPath) ?? declaredMime ?? 'image/png';
  const ext = EXT_BY_MIME[mimeType] ?? 'png';
  const dims = parseImageDimensions(bytes, mimeType);
  const aspectRatio = aspectRatioFromDimensions(dims?.width, dims?.height) ?? item.aspectRatio;
  return {
    bytes,
    mimeType,
    name: `generated-image.${ext}`,
    ...(dims ? { width: dims.width, height: dims.height } : {}),
    ...(aspectRatio ? { aspectRatio } : {}),
  };
}
