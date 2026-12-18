import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import { isVideoMedia } from './binaryUtils';
import { readLocalFileBytes } from './nativeFileIo';
import {
  createSingleFlightPickerGuard,
  inferVideoMimeFromNameOrMime,
  normalizeDocumentPickerError,
  normalizeLibraryPickerAsset,
  normalizeMediaPickerError,
  type PickedMobileAssetMeta,
} from './pickerHelpers';
import { getUploadFullQualityEnabled } from './uploadImagePreferences';
import { isImageManipulatorAvailable } from './uploadImagePreprocess';

export type { PickedMobileAssetMeta } from './pickerHelpers';

export interface PickedMobileFile extends PickedMobileAssetMeta {
  bytes: Uint8Array;
}

export interface LibraryPickOptions {
  /** Include videos alongside photos in the system media picker (default false). */
  allowVideos?: boolean;
}

const documentPickerGuard = createSingleFlightPickerGuard('DOCUMENT_PICKER_BUSY');
const mediaPickerGuard = createSingleFlightPickerGuard();

export async function readPickedFileBytes(uri: string): Promise<Uint8Array> {
  return readLocalFileBytes(uri);
}

/**
 * Single-flight wrapper around `DocumentPicker.getDocumentAsync` shared across chat attachments,
 * Flow inputs, and Flow JSON imports so concurrent triggers never leak native iOS `pickingContext`.
 */
export async function runDocumentPickerSingleFlight(
  options: DocumentPicker.DocumentPickerOptions,
): Promise<DocumentPicker.DocumentPickerResult> {
  const result = await documentPickerGuard.run(async () => {
    try {
      return await DocumentPicker.getDocumentAsync(options);
    } catch (err) {
      throw normalizeDocumentPickerError(err);
    }
  });
  if (!result) {
    throw new Error('DOCUMENT_PICKER_BUSY');
  }
  return result;
}

/** Captures photo metadata immediately so UI can show an optimistic preparing chip before reading bytes. */
export async function selectPhotoFromCamera(): Promise<PickedMobileAssetMeta | null> {
  return mediaPickerGuard.run(async () => {
    try {
      const perm = await ImagePicker.requestCameraPermissionsAsync();
      if (!perm.granted) {
        throw new Error('CAMERA_PERMISSION_DENIED');
      }
      const useLosslessPick = getUploadFullQualityEnabled() || (await isImageManipulatorAvailable());
      const res = await ImagePicker.launchCameraAsync({
        mediaTypes: ['images'],
        quality: useLosslessPick ? 1 : 0.72,
        allowsEditing: false,
      });
      if (res.canceled || !res.assets?.[0]) return null;
      const asset = res.assets[0];
      return {
        name: asset.fileName || `photo-${Date.now()}.jpg`,
        mimeType: asset.mimeType || 'image/jpeg',
        uri: asset.uri,
        isImage: true,
        isVideo: false,
        ...(typeof asset.width === 'number' ? { width: asset.width } : {}),
        ...(typeof asset.height === 'number' ? { height: asset.height } : {}),
        ...(typeof asset.fileSize === 'number' ? { fileSize: asset.fileSize } : {}),
      };
    } catch (err) {
      throw normalizeMediaPickerError(err);
    }
  });
}

/** Picks up to `maxSelection` photos (and optionally videos) from the library (P1-3). */
export async function selectPhotosFromLibrary(
  maxSelection = 4,
  options: LibraryPickOptions = {},
): Promise<PickedMobileAssetMeta[]> {
  const res = await mediaPickerGuard.run(async () => {
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        throw new Error('PHOTO_PERMISSION_DENIED');
      }
      const boundedLimit = Math.max(1, Math.min(4, Math.floor(maxSelection)));
      const fullQuality = getUploadFullQualityEnabled();
      const useLosslessPick = fullQuality || (await isImageManipulatorAvailable());
      const allowVideos = Boolean(options.allowVideos);
      const exportPreset = allowVideos
        ? fullQuality
          ? ImagePicker.VideoExportPreset?.Passthrough
          : ImagePicker.VideoExportPreset?.MediumQuality
        : undefined;

      const picked = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: allowVideos ? ['images', 'videos'] : ['images'],
        quality: useLosslessPick ? 1 : 0.78,
        allowsMultipleSelection: boundedLimit > 1,
        selectionLimit: boundedLimit,
        ...(exportPreset !== undefined ? { videoExportPreset: exportPreset } : {}),
      });
      if (picked.canceled || !picked.assets?.length) return [];
      const nowMs = Date.now();
      return picked.assets.slice(0, boundedLimit).map((asset, idx) => normalizeLibraryPickerAsset(asset, idx, nowMs));
    } catch (err) {
      throw normalizeMediaPickerError(err);
    }
  });
  return res ?? [];
}

/** Picks up to `maxSelection` photos or videos from the library for chat attachments. */
export async function selectMediaFromLibrary(maxSelection = 4): Promise<PickedMobileAssetMeta[]> {
  return selectPhotosFromLibrary(maxSelection, { allowVideos: true });
}

/** Picks single photo metadata immediately (images-only, used by Flow image inputs). */
export async function selectPhotoFromLibrary(): Promise<PickedMobileAssetMeta | null> {
  const picked = await selectPhotosFromLibrary(1, { allowVideos: false });
  return picked[0] ?? null;
}

/** Picks document metadata immediately so UI can show an optimistic preparing chip before reading bytes. */
export async function selectDocumentFile(): Promise<PickedMobileAssetMeta | null> {
  const res = await runDocumentPickerSingleFlight({
    copyToCacheDirectory: true,
    multiple: false,
  });
  if (res.canceled || !res.assets?.[0]) return null;
  const asset = res.assets[0];
  const name = asset.name || `file-${Date.now()}`;
  const rawMime = asset.mimeType || 'application/octet-stream';
  const isVideo = isVideoMedia(name, rawMime);
  const mime = isVideo ? inferVideoMimeFromNameOrMime(name, rawMime, asset.uri) : rawMime;
  return {
    name,
    mimeType: mime,
    uri: asset.uri,
    isImage: !isVideo && mime.startsWith('image/'),
    isVideo,
    ...(typeof asset.size === 'number' ? { fileSize: asset.size } : {}),
    skipUploadPreprocess: true,
  };
}

/** Captures a compressed photo via the system camera (M13). */
export async function pickPhotoFromCamera(): Promise<PickedMobileFile | null> {
  const meta = await selectPhotoFromCamera();
  if (!meta) return null;
  const bytes = await readPickedFileBytes(meta.uri);
  return { ...meta, bytes };
}

/** Picks a compressed photo from the system photo library (M13). */
export async function pickPhotoFromLibrary(): Promise<PickedMobileFile | null> {
  const meta = await selectPhotoFromLibrary();
  if (!meta) return null;
  const bytes = await readPickedFileBytes(meta.uri);
  return { ...meta, bytes };
}

/** Picks a local document/file for chunked E2EE upload (M13). */
export async function pickDocumentFile(): Promise<PickedMobileFile | null> {
  const meta = await selectDocumentFile();
  if (!meta) return null;
  const bytes = await readPickedFileBytes(meta.uri);
  return { ...meta, bytes };
}
