import * as Sharing from 'expo-sharing';

export interface SafeShareOptions {
  mimeType?: string;
  UTI?: string;
  dialogTitle?: string;
  /** Called after the async availability check, immediately before opening the OS sheet. */
  canShare?: () => boolean;
}

export type SafeShareResult =
  | { ok: true }
  | { ok: false; reason: 'busy' | 'unavailable' | 'invalid_uri' | 'failed'; error?: unknown };

let shareSheetInFlight = false;

/**
 * Checks whether OS file sharing is available on the current device without throwing.
 */
export async function isFileSharingAvailable(): Promise<boolean> {
  try {
    return (await Sharing.isAvailableAsync()) === true;
  } catch {
    return false;
  }
}

/**
 * Safe single-flight wrapper around `expo-sharing`:
 * - Guards against concurrent share sheet presentation (which crashes UIKit on iPadOS).
 * - Validates the URI and availability before invoking the native sheet.
 * - Normalizes optional metadata (`mimeType`, `UTI`, `dialogTitle`) and errors cleanly.
 */
export async function shareFileSafely(uri: string, options?: SafeShareOptions): Promise<SafeShareResult> {
  const trimmedUri = typeof uri === 'string' ? uri.trim() : '';
  if (!trimmedUri) {
    return { ok: false, reason: 'invalid_uri' };
  }
  if (shareSheetInFlight) {
    return { ok: false, reason: 'busy' };
  }
  shareSheetInFlight = true;
  try {
    const available = await isFileSharingAvailable();
    if (!available || (options?.canShare && !options.canShare())) {
      return { ok: false, reason: 'unavailable' };
    }
    await Sharing.shareAsync(trimmedUri, {
      ...(options?.mimeType ? { mimeType: options.mimeType } : {}),
      ...(options?.UTI ? { UTI: options.UTI } : {}),
      ...(options?.dialogTitle ? { dialogTitle: options.dialogTitle } : {}),
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: 'failed', error };
  } finally {
    shareSheetInFlight = false;
  }
}
