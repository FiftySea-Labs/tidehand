/**
 * Privacy-first foreground screenshot quick-attach preference and JIT asset reader (P1-2).
 *
 * Security invariants:
 * - Listening for OS screenshot events never reads the photo library.
 * - Photo library access is requested strictly Just-in-Time ONLY when the user
 *   deliberately taps the 6-second quick-attach pill, and reads only the single
 *   most recent photo asset.
 */

import { useSyncExternalStore } from 'react';
import type { PickedMobileAssetMeta } from './pickerClient';

const STORAGE_KEY = 'tidehand.mobile.screenshot_quick_attach.v1';

let screenshotQuickAttachEnabled = true;
let hydrated = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      // Ignore subscriber errors.
    }
  }
}

export function getScreenshotQuickAttachEnabled(): boolean {
  return screenshotQuickAttachEnabled;
}

export function setScreenshotQuickAttachEnabled(enabled: boolean): void {
  const next = Boolean(enabled);
  if (screenshotQuickAttachEnabled === next) return;
  screenshotQuickAttachEnabled = next;
  notify();
  void persistPreference(next);
}

async function persistPreference(value: boolean): Promise<void> {
  try {
    const SecureStore = await import('expo-secure-store');
    await SecureStore.setItemAsync(STORAGE_KEY, value ? '1' : '0');
  } catch {
    // Non-native test runtime.
  }
}

export async function hydrateScreenshotQuickAttachPreference(): Promise<void> {
  if (hydrated) return;
  hydrated = true;
  try {
    const SecureStore = await import('expo-secure-store');
    const raw = await SecureStore.getItemAsync(STORAGE_KEY);
    if (raw === '0' || raw === '1') {
      const next = raw === '1';
      if (next !== screenshotQuickAttachEnabled) {
        screenshotQuickAttachEnabled = next;
        notify();
      }
    }
  } catch {
    // Ignore outside Expo native runtime.
  }
}

export function subscribeScreenshotQuickAttachPreference(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useScreenshotQuickAttachEnabled(): boolean {
  return useSyncExternalStore(
    subscribeScreenshotQuickAttachPreference,
    getScreenshotQuickAttachEnabled,
    getScreenshotQuickAttachEnabled,
  );
}

/**
 * Fetches ONLY the single newest photo asset after explicit user confirmation.
 */
export async function fetchMostRecentScreenshotAsset(): Promise<PickedMobileAssetMeta | null> {
  let MediaLibrary: typeof import('expo-media-library');
  try {
    MediaLibrary = await import('expo-media-library');
  } catch {
    return null;
  }

  const perm = await MediaLibrary.requestPermissionsAsync(false, ['photo']).catch(() => null);
  if (!perm?.granted) return null;

  const page = await MediaLibrary.getAssetsAsync({
    first: 1,
    mediaType: [MediaLibrary.MediaType.photo],
    sortBy: [[MediaLibrary.SortBy.creationTime, false]],
  }).catch(() => null);

  const asset = page?.assets?.[0];
  if (!asset) return null;

  const info = await MediaLibrary.getAssetInfoAsync(asset).catch(() => null);
  const uri = info?.localUri || asset.uri;
  if (!uri) return null;

  const name = asset.filename || `screenshot-${Date.now()}.png`;
  const lower = name.toLowerCase();
  const mimeType = lower.endsWith('.png') ? 'image/png' : lower.endsWith('.webp') ? 'image/webp' : 'image/jpeg';

  return {
    name,
    mimeType,
    uri,
    isImage: true,
  };
}

/** Test-only reset helper. */
export function resetScreenshotQuickAttachForTests(): void {
  screenshotQuickAttachEnabled = true;
  hydrated = false;
  notify();
}
