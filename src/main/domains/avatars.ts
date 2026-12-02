import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HostError, type Data, type Handlers } from '../../shared/host';
import { object, text } from './common';

export const MAX_AVATAR_BYTES = 128 * 1024;
const MAX_BASE64_CHARS = Math.ceil((MAX_AVATAR_BYTES * 4) / 3) + 64;
const ASSET_ID_RE = /^[0-9a-f]{64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export type AvatarMimeType = 'image/webp' | 'image/png' | 'image/jpeg';

interface SniffedAvatarFormat {
  mimeType: AvatarMimeType;
  ext: 'webp' | 'png' | 'jpg';
}

const AVATAR_FORMATS: readonly SniffedAvatarFormat[] = [
  { mimeType: 'image/webp', ext: 'webp' },
  { mimeType: 'image/png', ext: 'png' },
  { mimeType: 'image/jpeg', ext: 'jpg' },
];

/**
 * Sniffs supported static raster avatar formats from file magic bytes.
 * Never trusts client-declared MIME types or filenames.
 */
export function sniffAvatarImage(bytes: Buffer): SniffedAvatarFormat | undefined {
  if (bytes.byteLength < 12) return undefined;
  // WebP: "RIFF" <4 bytes> "WEBP"
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mimeType: 'image/webp', ext: 'webp' };
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mimeType: 'image/png', ext: 'png' };
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: 'jpg' };
  }
  return undefined;
}

function decodeStrictBase64(raw: string): Buffer {
  const compact = raw.replace(/\s+/g, '');
  if (!compact || compact.length > MAX_BASE64_CHARS) {
    throw new HostError(compact.length > MAX_BASE64_CHARS ? 'AVATAR_TOO_LARGE' : 'INVALID_INPUT', {
      field: 'dataBase64',
      maxBytes: MAX_AVATAR_BYTES,
    });
  }
  if (compact.length % 4 !== 0 || !BASE64_RE.test(compact)) {
    throw new HostError('INVALID_INPUT', { field: 'dataBase64', reason: 'malformed_base64' });
  }
  const bytes = Buffer.from(compact, 'base64');
  if (bytes.byteLength === 0) {
    throw new HostError('INVALID_INPUT', { field: 'dataBase64', reason: 'empty_payload' });
  }
  if (bytes.byteLength > MAX_AVATAR_BYTES) {
    throw new HostError('AVATAR_TOO_LARGE', {
      maxBytes: MAX_AVATAR_BYTES,
      actualBytes: bytes.byteLength,
    });
  }
  return bytes;
}

export interface AvatarUploadResult {
  assetId: string;
  mimeType: AvatarMimeType;
  bytes: number;
}

export interface AvatarGetResult {
  assetId: string;
  mimeType: AvatarMimeType;
  dataBase64: string;
  bytes: number;
}

export function createAvatars(root?: string) {
  const memoryBlobs = new Map<string, { mimeType: AvatarMimeType; bytes: Buffer }>();
  const avatarDir = root ? join(root, 'blobs', 'avatars') : undefined;

  function upload(input: Data): AvatarUploadResult {
    const raw = object(input, 'input');
    const dataBase64 = text(raw.dataBase64, 'dataBase64', MAX_BASE64_CHARS + 256);
    const bytes = decodeStrictBase64(dataBase64);
    const format = sniffAvatarImage(bytes);
    if (!format) {
      throw new HostError('UNSUPPORTED_AVATAR_FORMAT', {
        supported: AVATAR_FORMATS.map((f) => f.mimeType),
      });
    }

    const assetId = createHash('sha256').update(bytes).digest('hex');

    if (avatarDir) {
      mkdirSync(avatarDir, { recursive: true });
      const targetPath = join(avatarDir, `${assetId}.${format.ext}`);
      if (!existsSync(targetPath)) {
        const tmpPath = join(avatarDir, `.${assetId}.${randomUUID()}.tmp`);
        try {
          writeFileSync(tmpPath, bytes, { mode: 0o600 });
          renameSync(tmpPath, targetPath);
        } catch (err) {
          try {
            rmSync(tmpPath, { force: true });
          } catch {
            // Ignore cleanup errors for partial temporary files.
          }
          throw err;
        }
      }
    } else {
      memoryBlobs.set(assetId, { mimeType: format.mimeType, bytes });
    }

    return {
      assetId,
      mimeType: format.mimeType,
      bytes: bytes.byteLength,
    };
  }

  function get(input: Data): AvatarGetResult {
    const raw = object(input, 'input');
    const assetId = text(raw.assetId, 'assetId', 128).toLowerCase();
    if (!ASSET_ID_RE.test(assetId)) {
      throw new HostError('INVALID_INPUT', { field: 'assetId' });
    }

    if (avatarDir) {
      for (const fmt of AVATAR_FORMATS) {
        const filePath = join(avatarDir, `${assetId}.${fmt.ext}`);
        if (existsSync(filePath)) {
          const bytes = readFileSync(filePath);
          const sniffed = sniffAvatarImage(bytes);
          return {
            assetId,
            mimeType: sniffed?.mimeType ?? fmt.mimeType,
            dataBase64: bytes.toString('base64'),
            bytes: bytes.byteLength,
          };
        }
      }
      throw new HostError('AVATAR_NOT_FOUND', { assetId });
    }

    const cached = memoryBlobs.get(assetId);
    if (!cached) {
      throw new HostError('AVATAR_NOT_FOUND', { assetId });
    }
    return {
      assetId,
      mimeType: cached.mimeType,
      dataBase64: cached.bytes.toString('base64'),
      bytes: cached.bytes.byteLength,
    };
  }

  const handlers: Handlers = {
    'avatars.upload': (input) => upload(input),
    'avatars.get': (input) => get(input),
  };

  return { handlers, upload, get };
}

export type Avatars = ReturnType<typeof createAvatars>;
