import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import { isVideoMedia } from './binaryUtils';
import { readLocalFileBytes } from './nativeFileIo';
import { normalizeDocumentPickerError, normalizeLibraryPickerAsset, type PickedMobileAssetMeta } from './pickerHelpers';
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

let activeDocumentPick: Promise<PickedMobileAssetMeta | null> | null = null;
let activeMediaPick: Promise<unknown> | null = null;

export async function readPickedFileBytes(uri: string): Promise<Uint8Array> {
  return readLocalFileBytes(uri);
}

/** Captures photo metadata immediately so UI can show an optimistic preparing chip before reading bytes. */
export async function selectPhotoFromCamera(): Promise<PickedMobileAssetMeta | null> {
  if (activeMediaPick) return null;
  const run = (async (): Promise<PickedMobileAssetMeta | null> => {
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
  })();
  activeMediaPick = run;
  try {
    return await run;
  } finally {
    if (activeMediaPick === run) activeMediaPick = null;
  }
}

/** Picks up to `maxSelection` photos (and optionally videos) from the library (P1-3). */
export async function selectPhotosFromLibrary(
  maxSelection = 4,
  options: LibraryPickOptions = {},
): Promise<PickedMobileAssetMeta[]> {
  if (activeMediaPick) return [];
  const run = (async (): Promise<PickedMobileAssetMeta[]> => {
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

    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: allowVideos ? ['images', 'videos'] : ['images'],
      quality: useLosslessPick ? 1 : 0.78,
      allowsMultipleSelection: boundedLimit > 1,
      selectionLimit: boundedLimit,
      ...(exportPreset !== undefined ? { videoExportPreset: exportPreset } : {}),
    });
    if (res.canceled || !res.assets?.length) return [];
    const nowMs = Date.now();
    return res.assets.slice(0, boundedLimit).map((asset, idx) => normalizeLibraryPickerAsset(asset, idx, nowMs));
  })();
  activeMediaPick = run;
  try {
    return await run;
  } finally {
    if (activeMediaPick === run) activeMediaPick = null;
  }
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
  if (activeDocumentPick) {
    throw new Error('DOCUMENT_PICKER_BUSY');
  }
  const run = (async (): Promise<PickedMobileAssetMeta | null> => {
    let res: DocumentPicker.DocumentPickerResult;
    try {
      res = await DocumentPicker.getDocumentAsync({
        copyToCacheDirectory: true,
        multiple: false,
      });
    } catch (err) {
      throw normalizeDocumentPickerError(err);
    }
    if (res.canceled || !res.assets?.[0]) return null;
    const asset = res.assets[0];
    const mime = asset.mimeType || 'application/octet-stream';
    const name = asset.name || `file-${Date.now()}`;
    const isVideo = isVideoMedia(name, mime);
    return {
      name,
      mimeType: mime,
      uri: asset.uri,
      isImage: !isVideo && mime.startsWith('image/'),
      isVideo,
      ...(typeof asset.size === 'number' ? { fileSize: asset.size } : {}),
      skipUploadPreprocess: true,
    };
  })();
  activeDocumentPick = run;
  try {
    return await run;
  } finally {
    if (activeDocumentPick === run) activeDocumentPick = null;
  }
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
