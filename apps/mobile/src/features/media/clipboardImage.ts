import * as Clipboard from 'expo-clipboard';
import * as FileSystem from 'expo-file-system';
import { allocateShareFileSlot, generateShareUuid } from '../share/incomingShareStore';
import { normalizeClipboardImageBase64 } from './clipboardUtils';
import type { PickedMobileAssetMeta } from './pickerClient';

export { normalizeClipboardImageBase64 };

/**
 * Checks whether the OS clipboard currently holds an image using metadata-only
 * inspection (`UIPasteboard.general.hasImages` on iOS; `primaryClipDescription`
 * MIME check on Android), which does not trigger system paste permission prompts.
 */
export async function hasImageInClipboard(): Promise<boolean> {
  try {
    return Boolean(await Clipboard.hasImageAsync());
  } catch {
    return false;
  }
}

/**
 * Reads an image currently on the OS clipboard (`expo-clipboard`) and writes it
 * into a UUID-isolated cache slot so it plugs straight into the existing chunked
 * attachment uploader (`uploadAttachment`).
 */
export async function selectImageFromClipboard(): Promise<PickedMobileAssetMeta | null> {
  const hasImage = await Clipboard.hasImageAsync().catch(() => false);
  if (!hasImage) {
    throw new Error('CLIPBOARD_NO_IMAGE');
  }
  const img = await Clipboard.getImageAsync({ format: 'png' });
  if (!img?.data) {
    throw new Error('CLIPBOARD_NO_IMAGE');
  }
  const normalized = normalizeClipboardImageBase64(img.data);
  if (!normalized?.base64) {
    throw new Error('CLIPBOARD_NO_IMAGE');
  }
  const cacheRoot = FileSystem.cacheDirectory ?? '';
  const batchId = `clip-${generateShareUuid()}`;
  const slot = allocateShareFileSlot(cacheRoot, batchId, `clipboard-${Date.now()}.${normalized.ext}`);
  await FileSystem.makeDirectoryAsync(slot.dir, { intermediates: true });
  await FileSystem.writeAsStringAsync(slot.path, normalized.base64, {
    encoding: FileSystem.EncodingType.Base64,
  });
  return {
    name: slot.safeName,
    mimeType: normalized.mimeType,
    uri: slot.path,
    isImage: true,
  };
}
