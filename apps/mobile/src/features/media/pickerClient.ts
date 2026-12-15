import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';
import * as ImagePicker from 'expo-image-picker';
import { getUploadFullQualityEnabled } from './uploadImagePreferences';
import { isImageManipulatorAvailable } from './uploadImagePreprocess';

export interface PickedMobileAssetMeta {
  name: string;
  mimeType: string;
  uri: string;
  isImage: boolean;
  width?: number;
  height?: number;
  fileSize?: number;
  /** When true (e.g. explicit Document Picker), bypass uplink image compression. */
  skipUploadPreprocess?: boolean;
}

export interface PickedMobileFile extends PickedMobileAssetMeta {
  bytes: Uint8Array;
}

const B64_LOOKUP = (() => {
  const table = new Uint8Array(128).fill(255);
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < chars.length; i++) table[chars.charCodeAt(i)] = i;
  return table;
})();

/**
 * Fast base64 decoder using lookup table without intermediate binary strings.
 * Yields periodically on large photos so iOS/Android UI animations stay responsive.
 */
async function base64ToBytesAsync(raw: string): Promise<Uint8Array> {
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(raw, 'base64'));
  const clean = raw.replace(/[\r\n\s]/g, '');
  const len = clean.length;
  let padding = 0;
  if (len >= 2 && clean.charCodeAt(len - 1) === 61) padding++;
  if (len >= 2 && clean.charCodeAt(len - 2) === 61) padding++;
  const outLen = Math.max(0, ((len * 3) >> 2) - padding);
  const out = new Uint8Array(outLen);
  let outIdx = 0;
  const YIELD_STEP = 262_144; // ~192 KiB decoded per micro-slice
  for (let i = 0; i < len; i += 4) {
    if (i > 0 && i % YIELD_STEP === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    const c0 = B64_LOOKUP[clean.charCodeAt(i)] ?? 0;
    const c1 = B64_LOOKUP[clean.charCodeAt(i + 1)] ?? 0;
    const c2 = B64_LOOKUP[clean.charCodeAt(i + 2)] ?? 0;
    const c3 = B64_LOOKUP[clean.charCodeAt(i + 3)] ?? 0;
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (outIdx < outLen) out[outIdx++] = (triple >> 16) & 0xff;
    if (outIdx < outLen) out[outIdx++] = (triple >> 8) & 0xff;
    if (outIdx < outLen) out[outIdx++] = triple & 0xff;
  }
  return out;
}

export async function readPickedFileBytes(uri: string): Promise<Uint8Array> {
  const b64 = await FileSystem.readAsStringAsync(uri, {
    encoding: FileSystem.EncodingType.Base64,
  });
  return base64ToBytesAsync(b64);
}

/** Captures photo metadata immediately so UI can show an optimistic preparing chip before reading bytes. */
export async function selectPhotoFromCamera(): Promise<PickedMobileAssetMeta | null> {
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
    ...(typeof asset.width === 'number' ? { width: asset.width } : {}),
    ...(typeof asset.height === 'number' ? { height: asset.height } : {}),
    ...(typeof asset.fileSize === 'number' ? { fileSize: asset.fileSize } : {}),
  };
}

/** Picks up to `maxSelection` photos from the library (P1-3). */
export async function selectPhotosFromLibrary(maxSelection = 4): Promise<PickedMobileAssetMeta[]> {
  const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
  if (!perm.granted) {
    throw new Error('PHOTO_PERMISSION_DENIED');
  }
  const boundedLimit = Math.max(1, Math.min(4, Math.floor(maxSelection)));
  const useLosslessPick = getUploadFullQualityEnabled() || (await isImageManipulatorAvailable());
  const res = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images'],
    quality: useLosslessPick ? 1 : 0.78,
    allowsMultipleSelection: boundedLimit > 1,
    selectionLimit: boundedLimit,
  });
  if (res.canceled || !res.assets?.length) return [];
  return res.assets.slice(0, boundedLimit).map((asset, idx) => ({
    name: asset.fileName || `image-${Date.now()}-${idx + 1}.jpg`,
    mimeType: asset.mimeType || 'image/jpeg',
    uri: asset.uri,
    isImage: true,
    ...(typeof asset.width === 'number' ? { width: asset.width } : {}),
    ...(typeof asset.height === 'number' ? { height: asset.height } : {}),
    ...(typeof asset.fileSize === 'number' ? { fileSize: asset.fileSize } : {}),
  }));
}

/** Picks photo metadata immediately so UI can show an optimistic preparing chip before reading bytes. */
export async function selectPhotoFromLibrary(): Promise<PickedMobileAssetMeta | null> {
  const picked = await selectPhotosFromLibrary(1);
  return picked[0] ?? null;
}

/** Picks document metadata immediately so UI can show an optimistic preparing chip before reading bytes. */
export async function selectDocumentFile(): Promise<PickedMobileAssetMeta | null> {
  const res = await DocumentPicker.getDocumentAsync({
    copyToCacheDirectory: true,
    multiple: false,
  });
  if (res.canceled || !res.assets?.[0]) return null;
  const asset = res.assets[0];
  const mime = asset.mimeType || 'application/octet-stream';
  return {
    name: asset.name || `file-${Date.now()}`,
    mimeType: mime,
    uri: asset.uri,
    isImage: mime.startsWith('image/'),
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
