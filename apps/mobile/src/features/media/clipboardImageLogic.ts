import type { NativeClipboardImageResult } from '../../../modules/tidehand-composer-paste';
import { generateShareUuid, sanitizeSharedFileName } from '../share/incomingShareStore';
import { normalizeClipboardImageBase64 } from './clipboardUtils';
import { isOversizedPasteError, MAX_PASTED_FILE_BYTES, normalizePastedNativeFiles } from './composerPasteHelpers';
import type { PickedMobileAssetMeta } from './pickerHelpers';

export interface LegacyClipboardImagePayload {
  data?: string | null;
  size?: {
    width?: number | null;
    height?: number | null;
  } | null;
}

export interface SelectClipboardImageDeps {
  maxBytes?: number;
  nowMs?: () => number;
  generateId?: () => string;
  readNativeClipboardImage: (options: { maxBytes: number }) => Promise<NativeClipboardImageResult | null>;
  cleanupTempUri?: (uri: string) => Promise<unknown>;
  hasLegacyClipboardImage: () => Promise<boolean>;
  readLegacyClipboardImage: (options: {
    format: 'jpeg';
    jpegQuality: number;
  }) => Promise<LegacyClipboardImagePayload | null>;
  getCacheDirectory: () => string | null | undefined;
  makeDirectory: (dirUri: string) => Promise<void>;
  writeBase64File: (fileUri: string, base64: string) => Promise<void>;
}

/**
 * Allocates a UUID-isolated file slot inside `<cacheDirectory>/tidehand-paste/<uuid>/`
 * so clipboard fallback images inherit the exact same temp cleanup lifecycle as native pastes.
 */
export function allocateClipboardPasteTempSlot(
  cacheRoot: string,
  originalName: string,
  uuid = generateShareUuid(),
): { dir: string; path: string; safeName: string } {
  const normalizedRoot = cacheRoot.endsWith('/') ? cacheRoot : `${cacheRoot}/`;
  const safeName = sanitizeSharedFileName(originalName, 'clipboard.jpg');
  const safeUuid = uuid.replace(/[^a-zA-Z0-9-]/g, '') || 'clip';
  const dir = `${normalizedRoot}tidehand-paste/${safeUuid}/`;
  return {
    dir,
    path: `${dir}${safeName}`,
    safeName,
  };
}

/**
 * Pure orchestration for selecting an image from the OS clipboard:
 * 1. Prefers native streaming file copy (`TideHandComposerPaste.readClipboardImageToFileAsync`)
 *    which avoids full-bitmap decode, lossless PNG bloat, Base64 JS bridge copies, and
 *    Android `ImageDecoder` hardware-bitmap compression failures.
 * 2. Falls back cleanly on older OTA binaries without the native method using JPEG (`0.92`)
 *    instead of lossless PNG, validates `cacheDirectory`, omits iOS point-unit `img.size`
 *    so downstream preprocessing probes true pixels from headers, and stores the output
 *    inside `tidehand-paste/<uuid>/` for automatic cleanup.
 * 3. Normalizes all unexpected native/filesystem rejections into `CLIPBOARD_READ_FAILED` so
 *    raw native exception stacks never leak into user-facing Toasts.
 */
export async function selectImageFromClipboardWithDeps(deps: SelectClipboardImageDeps): Promise<PickedMobileAssetMeta> {
  const maxBytes = deps.maxBytes ?? MAX_PASTED_FILE_BYTES;
  const nowMs = (deps.nowMs ?? Date.now)();

  let nativeResult: NativeClipboardImageResult | null;
  try {
    nativeResult = await deps.readNativeClipboardImage({ maxBytes });
  } catch {
    throw new Error('CLIPBOARD_READ_FAILED');
  }

  if (nativeResult !== null) {
    if (nativeResult.status === 'empty') {
      throw new Error('CLIPBOARD_NO_IMAGE');
    }
    if (nativeResult.status === 'error') {
      if (isOversizedPasteError(nativeResult.error)) {
        throw new Error('CLIPBOARD_IMAGE_TOO_LARGE');
      }
      throw new Error('CLIPBOARD_READ_FAILED');
    }

    const normalized = normalizePastedNativeFiles([nativeResult.file], { maxBytes, nowMs });
    if (normalized.rejectedOversized.length > 0) {
      for (const oversized of normalized.rejectedOversized) {
        await deps.cleanupTempUri?.(oversized.uri).catch(() => {});
      }
      throw new Error('CLIPBOARD_IMAGE_TOO_LARGE');
    }
    const accepted = normalized.accepted[0];
    if (!accepted?.isImage) {
      if (accepted?.uri) {
        await deps.cleanupTempUri?.(accepted.uri).catch(() => {});
      }
      throw new Error('CLIPBOARD_NO_IMAGE');
    }
    const bytes =
      typeof nativeResult.file.bytes === 'number' &&
      Number.isFinite(nativeResult.file.bytes) &&
      nativeResult.file.bytes > 0
        ? nativeResult.file.bytes
        : undefined;
    return {
      ...accepted,
      ...(bytes !== undefined ? { fileSize: bytes } : {}),
    };
  }

  // Legacy OTA fallback when running on an older native binary without `readClipboardImageToFileAsync`.
  const hasImage = await deps.hasLegacyClipboardImage().catch(() => false);
  if (!hasImage) {
    throw new Error('CLIPBOARD_NO_IMAGE');
  }
  let img: LegacyClipboardImagePayload | null;
  try {
    img = await deps.readLegacyClipboardImage({ format: 'jpeg', jpegQuality: 0.92 });
  } catch {
    throw new Error('CLIPBOARD_READ_FAILED');
  }
  if (!img?.data) {
    throw new Error('CLIPBOARD_NO_IMAGE');
  }
  const normalized = normalizeClipboardImageBase64(img.data);
  if (!normalized?.base64) {
    throw new Error('CLIPBOARD_NO_IMAGE');
  }
  const cacheRoot = deps.getCacheDirectory()?.trim() ?? '';
  if (!cacheRoot) {
    throw new Error('CLIPBOARD_READ_FAILED');
  }
  const estimatedBytes = Math.floor((normalized.base64.length * 3) / 4);
  if (estimatedBytes > maxBytes) {
    throw new Error('CLIPBOARD_IMAGE_TOO_LARGE');
  }
  const slot = allocateClipboardPasteTempSlot(cacheRoot, `clipboard-${nowMs}.${normalized.ext}`, deps.generateId?.());
  try {
    await deps.makeDirectory(slot.dir);
    await deps.writeBase64File(slot.path, normalized.base64);
  } catch {
    await deps.cleanupTempUri?.(slot.path).catch(() => {});
    throw new Error('CLIPBOARD_READ_FAILED');
  }

  // Intentionally omit `width`/`height` here: `expo-clipboard` iOS reports `UIImage.size` in
  // logical points (`pt`) rather than pixels (`px`), which would cause `preprocessMobileImageForUpload`
  // to skip resizing 3x screenshots. Downstream `Image.getSize` probes true pixel headers cheaply.
  return {
    name: slot.safeName,
    mimeType: normalized.mimeType,
    uri: slot.path,
    isImage: true,
  };
}
