import type { PastedNativeError, PastedNativeFile } from '../../../modules/tidehand-composer-paste';
import type { PickedMobileAssetMeta } from './pickerClient';

export const MAX_PASTED_FILE_BYTES = 20 * 1024 * 1024;
const TEMP_PASTE_SEGMENT = '/tidehand-paste/';

const EXT_TO_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  heic: 'image/heic',
  heif: 'image/heif',
  webp: 'image/webp',
  gif: 'image/gif',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  m4a: 'audio/mp4',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  txt: 'text/plain',
};

const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'application/pdf': 'pdf',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'audio/mp4': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
};

export interface NormalizedPastedBatch {
  accepted: PickedMobileAssetMeta[];
  rejectedOversized: Array<{ name: string; uri: string; bytes: number }>;
  rejectedInvalid: number;
}

export function normalizePastedMimeType(rawMime: string | undefined, rawName: string | undefined): string {
  const mime = (rawMime ?? '').trim().toLowerCase().split(';')[0]?.trim() ?? '';
  if (mime && mime !== 'application/octet-stream' && mime.includes('/')) {
    return mime;
  }
  const name = (rawName ?? '').trim().toLowerCase();
  const dotIdx = name.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < name.length - 1) {
    const ext = name.slice(dotIdx + 1);
    if (EXT_TO_MIME[ext]) return EXT_TO_MIME[ext]!;
  }
  return mime || 'application/octet-stream';
}

export function normalizePastedFileName(
  rawName: string | undefined,
  mimeType: string,
  index: number,
  nowMs = Date.now(),
): string {
  const ext = MIME_TO_EXT[mimeType] ?? (mimeType.startsWith('image/') ? 'png' : 'bin');
  const trimmed = (rawName ?? '').trim();
  const stripped = trimmed.replace(/^.*[\\/]/, '').replace(/[^A-Za-z0-9._-]/g, '_');
  if (!stripped || stripped === '.' || stripped === '..') {
    return `pasted-${nowMs}-${index + 1}.${ext}`;
  }
  const dotIdx = stripped.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === stripped.length - 1) {
    return `${stripped}.${ext}`;
  }
  return stripped;
}

/**
 * Validates and normalizes native pasted files against the 20 MiB single-file cap,
 * separating valid `PickedMobileAssetMeta` entries from oversized or malformed items.
 */
export function normalizePastedNativeFiles(
  files: readonly PastedNativeFile[],
  options: { maxBytes?: number; nowMs?: number } = {},
): NormalizedPastedBatch {
  const maxBytes = options.maxBytes ?? MAX_PASTED_FILE_BYTES;
  const nowMs = options.nowMs ?? Date.now();
  const accepted: PickedMobileAssetMeta[] = [];
  const rejectedOversized: Array<{ name: string; uri: string; bytes: number }> = [];
  let rejectedInvalid = 0;

  for (let i = 0; i < files.length; i++) {
    const item = files[i];
    if (!item || typeof item.uri !== 'string' || !item.uri.trim()) {
      rejectedInvalid += 1;
      continue;
    }
    const uri = item.uri.trim();
    const mimeType = normalizePastedMimeType(item.mimeType, item.name);
    const name = normalizePastedFileName(item.name, mimeType, i, nowMs);
    const bytes = typeof item.bytes === 'number' && Number.isFinite(item.bytes) ? item.bytes : 0;

    if (bytes > maxBytes) {
      rejectedOversized.push({ name, uri, bytes });
      continue;
    }

    accepted.push({
      uri,
      name,
      mimeType,
      isImage: mimeType.startsWith('image/'),
    });
  }

  return { accepted, rejectedOversized, rejectedInvalid };
}

export function isPastedTempUri(uri: string | undefined | null): boolean {
  if (!uri || typeof uri !== 'string') return false;
  return uri.includes(TEMP_PASTE_SEGMENT);
}

/**
 * Resolves the parent UUID directory under `.../tidehand-paste/<uuid>/` so cleanup
 * removes both the temp file and its isolated directory without touching other files.
 */
export function resolvePastedTempCleanupTarget(uri: string): string | null {
  if (!isPastedTempUri(uri)) return null;
  const idx = uri.indexOf(TEMP_PASTE_SEGMENT);
  if (idx < 0) return null;
  const rest = uri.slice(idx + TEMP_PASTE_SEGMENT.length);
  const slashIdx = rest.indexOf('/');
  if (slashIdx > 0) {
    return uri.slice(0, idx + TEMP_PASTE_SEGMENT.length + slashIdx);
  }
  return uri;
}

export async function cleanupPastedTempUri(
  uri: string | undefined | null,
  deleteFn?: (targetUri: string) => Promise<void>,
): Promise<boolean> {
  if (!uri) return false;
  const target = resolvePastedTempCleanupTarget(uri);
  if (!target) return false;
  try {
    if (deleteFn) {
      await deleteFn(target);
      return true;
    }
    const FileSystem = await import('expo-file-system');
    await FileSystem.deleteAsync(target, { idempotent: true });
    return true;
  } catch {
    return false;
  }
}

export function isOversizedPasteError(err: PastedNativeError | null | undefined): boolean {
  return err?.code === 'FILE_TOO_LARGE';
}
