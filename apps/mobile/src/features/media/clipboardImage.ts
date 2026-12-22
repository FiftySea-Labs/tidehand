import * as Clipboard from 'expo-clipboard';
import * as FileSystem from 'expo-file-system';
import { readNativeClipboardImage } from '../../../modules/tidehand-composer-paste';
import { selectImageFromClipboardWithDeps } from './clipboardImageLogic';
import { normalizeClipboardImageBase64 } from './clipboardUtils';
import { cleanupPastedTempUri, MAX_PASTED_FILE_BYTES } from './composerPasteHelpers';
import { createSingleFlightPickerGuard, type PickedMobileAssetMeta } from './pickerHelpers';

export { normalizeClipboardImageBase64 };

const clipboardReadGuard = createSingleFlightPickerGuard();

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
 * Reads an image currently on the OS clipboard into a UUID-isolated `tidehand-paste/`
 * cache slot so it plugs straight into the existing chunked attachment uploader.
 *
 * Prefers native streaming file copy (`TideHandComposerPaste.readClipboardImageToFileAsync`)
 * to avoid full-bitmap PNG re-encoding, Base64 bridge OOM spikes, and Android `ImageDecoder`
 * hardware-bitmap compression failures, falling back gracefully on older OTA binaries.
 */
export async function selectImageFromClipboard(): Promise<PickedMobileAssetMeta | null> {
  return clipboardReadGuard.run(() =>
    selectImageFromClipboardWithDeps({
      maxBytes: MAX_PASTED_FILE_BYTES,
      readNativeClipboardImage,
      cleanupTempUri: cleanupPastedTempUri,
      hasLegacyClipboardImage: () => Clipboard.hasImageAsync(),
      readLegacyClipboardImage: (opts) => Clipboard.getImageAsync(opts),
      getCacheDirectory: () => FileSystem.cacheDirectory,
      makeDirectory: (dir) => FileSystem.makeDirectoryAsync(dir, { intermediates: true }),
      writeBase64File: (path, base64) =>
        FileSystem.writeAsStringAsync(path, base64, {
          encoding: FileSystem.EncodingType.Base64,
        }),
    }),
  );
}
