import { isVideoMedia } from './binaryUtils';

export interface PickedMobileAssetMeta {
  name: string;
  mimeType: string;
  uri: string;
  isImage: boolean;
  isVideo?: boolean;
  width?: number;
  height?: number;
  durationMs?: number;
  fileSize?: number;
  /** When true (e.g. explicit Document Picker or video), bypass uplink image compression. */
  skipUploadPreprocess?: boolean;
}

export interface RawLibraryPickerAsset {
  uri: string;
  fileName?: string | null;
  mimeType?: string | null;
  type?: string | null;
  width?: number | null;
  height?: number | null;
  duration?: number | null;
  fileSize?: number | null;
}

const VIDEO_EXT_TO_MIME: Readonly<Record<string, string>> = {
  mp4: 'video/mp4',
  m4v: 'video/x-m4v',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  ogv: 'video/ogg',
  avi: 'video/x-msvideo',
  '3gp': 'video/3gpp',
};

const IMAGE_EXT_TO_MIME: Readonly<Record<string, string>> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  heic: 'image/heic',
  heif: 'image/heif',
  avif: 'image/avif',
};

function extractLowerExt(pathOrName?: string | null): string {
  if (!pathOrName) return '';
  const cleaned = pathOrName.split('?')[0]?.split('#')[0] ?? '';
  const dotIdx = cleaned.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === cleaned.length - 1) return '';
  return cleaned.slice(dotIdx + 1).toLowerCase();
}

function defaultExtForVideoMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower === 'video/quicktime') return 'mov';
  if (lower === 'video/webm') return 'webm';
  if (lower === 'video/x-matroska' || lower === 'video/mkv') return 'mkv';
  if (lower === 'video/x-m4v') return 'm4v';
  return 'mp4';
}

/**
 * Resolves a concrete `video/*` MIME type when the OS document/media picker returns
 * an empty or generic `application/octet-stream` MIME for a known video extension.
 */
export function inferVideoMimeFromNameOrMime(
  name?: string | null,
  rawMime?: string | null,
  fallbackUri?: string | null,
): string {
  const cleaned = (rawMime ?? '').trim().toLowerCase().split(';')[0]?.trim() ?? '';
  if (cleaned.startsWith('video/')) return cleaned;
  const ext = extractLowerExt(name) || extractLowerExt(fallbackUri);
  return VIDEO_EXT_TO_MIME[ext] ?? 'video/mp4';
}

/**
 * Normalizes a photo or video asset returned by `expo-image-picker` into a typed
 * `PickedMobileAssetMeta`, ensuring video assets bypass image preprocessing and
 * receive accurate MIME types and fallback extensions.
 */
export function normalizeLibraryPickerAsset(
  asset: RawLibraryPickerAsset,
  index: number,
  nowMs = Date.now(),
): PickedMobileAssetMeta {
  const rawMime = (asset.mimeType ?? '').trim().toLowerCase().split(';')[0]?.trim() ?? '';
  const extFromName = extractLowerExt(asset.fileName);
  const extFromUri = extractLowerExt(asset.uri);
  const ext = extFromName || extFromUri;

  const isVideo =
    asset.type === 'video' ||
    rawMime.startsWith('video/') ||
    isVideoMedia(asset.fileName ?? asset.uri, rawMime || undefined);

  if (isVideo) {
    const mimeType = inferVideoMimeFromNameOrMime(asset.fileName, rawMime, asset.uri);
    const fallbackExt = VIDEO_EXT_TO_MIME[ext] ? ext : defaultExtForVideoMime(mimeType);
    const name = asset.fileName?.trim() || `video-${nowMs}-${index + 1}.${fallbackExt}`;
    return {
      name,
      mimeType,
      uri: asset.uri,
      isImage: false,
      isVideo: true,
      skipUploadPreprocess: true,
      ...(typeof asset.width === 'number' && asset.width > 0 ? { width: asset.width } : {}),
      ...(typeof asset.height === 'number' && asset.height > 0 ? { height: asset.height } : {}),
      ...(typeof asset.duration === 'number' && asset.duration > 0 ? { durationMs: asset.duration } : {}),
      ...(typeof asset.fileSize === 'number' && asset.fileSize > 0 ? { fileSize: asset.fileSize } : {}),
    };
  }

  const mimeType = rawMime.startsWith('image/') ? rawMime : (IMAGE_EXT_TO_MIME[ext] ?? 'image/jpeg');
  const fallbackExt = IMAGE_EXT_TO_MIME[ext] ? ext : 'jpg';
  const name = asset.fileName?.trim() || `image-${nowMs}-${index + 1}.${fallbackExt}`;
  return {
    name,
    mimeType,
    uri: asset.uri,
    isImage: true,
    isVideo: false,
    ...(typeof asset.width === 'number' && asset.width > 0 ? { width: asset.width } : {}),
    ...(typeof asset.height === 'number' && asset.height > 0 ? { height: asset.height } : {}),
    ...(typeof asset.fileSize === 'number' && asset.fileSize > 0 ? { fileSize: asset.fileSize } : {}),
  };
}

/**
 * Normalizes native `expo-document-picker` errors into stable error codes so UI layers
 * can display localized guidance instead of raw native exception stacks.
 */
export function normalizeDocumentPickerError(err: unknown): Error {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  if (/different document picking in progress/i.test(message) || /PickingInProgress/i.test(message)) {
    return new Error('DOCUMENT_PICKER_BUSY');
  }
  if (/Could not find the current ViewController/i.test(message) || /MissingViewController/i.test(message)) {
    return new Error('PICKER_OPEN_FAILED');
  }
  if (err instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(err.message)) {
    return err;
  }
  return new Error('PICKER_OPEN_FAILED');
}

/**
 * Normalizes native `expo-image-picker` exceptions while preserving explicit permission codes.
 */
export function normalizeMediaPickerError(err: unknown): Error {
  if (
    err instanceof Error &&
    (err.message === 'CAMERA_PERMISSION_DENIED' || err.message === 'PHOTO_PERMISSION_DENIED')
  ) {
    return err;
  }
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  if (/MissingCameraPermission/i.test(message)) return new Error('CAMERA_PERMISSION_DENIED');
  return new Error('PICKER_OPEN_FAILED');
}

/**
 * Single-flight async guard ensuring concurrent native picker invocations fail cleanly
 * with `busyErrorCode` (or return `null` when `busyErrorCode` is omitted) instead of racing UIKit.
 */
export function createSingleFlightPickerGuard(busyErrorCode?: string) {
  let inFlight: Promise<unknown> | null = null;
  return {
    async run<T>(task: () => Promise<T>): Promise<T | null> {
      if (inFlight) {
        if (busyErrorCode) throw new Error(busyErrorCode);
        return null;
      }
      const p = task();
      inFlight = p;
      try {
        return await p;
      } finally {
        if (inFlight === p) inFlight = null;
      }
    },
    isBusy(): boolean {
      return inFlight !== null;
    },
  };
}

/**
 * Returns true when an attachment picker action launches a native modal view controller or
 * system permission alert (including iOS 16+ UIPasteboard paste prompts) and must therefore
 * wait for any presenting React Native `<Modal>` sheet to finish dismissing first.
 */
export function requiresAttachSheetDismissBeforePick(kind: 'camera' | 'library' | 'file' | 'clipboard'): boolean {
  return kind === 'camera' || kind === 'library' || kind === 'file' || kind === 'clipboard';
}
