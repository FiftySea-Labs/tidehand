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

export type ScreenshotCandidateAsset = {
  id: string;
  filename?: string;
  uri?: string;
  creationTime?: number;
  mediaSubtypes?: string[];
};

export type FetchScreenshotResult =
  | { ok: true; asset: PickedMobileAssetMeta }
  | { ok: false; code: 'PERMISSION_DENIED' | 'LIMITED_LIBRARY' | 'NOT_FOUND' | 'UNAVAILABLE' };

const SCREENSHOT_LOOKBACK_MS = 10_000;
const SCREENSHOT_STRICT_WINDOW_MS = 5_000;
const SCREENSHOT_FORWARD_SLACK_MS = 15_000;

/**
 * Pure matching helper that selects only a photo captured around `screenshotAtMs`,
 * preferring explicit screenshot metadata (`mediaSubtypes: ['screenshot']` on iOS or
 * screenshot filename/path on Android) and NEVER falling back to unrelated older photos.
 */
export function selectMatchingScreenshotAsset<T extends ScreenshotCandidateAsset>(
  assets: readonly T[],
  screenshotAtMs: number,
): T | null {
  if (!Number.isFinite(screenshotAtMs) || screenshotAtMs <= 0) return null;
  const minTime = screenshotAtMs - SCREENSHOT_LOOKBACK_MS;
  const maxTime = screenshotAtMs + SCREENSHOT_FORWARD_SLACK_MS;

  const recent = assets.filter((asset) => {
    const created = typeof asset.creationTime === 'number' ? asset.creationTime : 0;
    return created >= minTime && created <= maxTime;
  });
  if (recent.length === 0) return null;

  const isTaggedScreenshot = (asset: T): boolean => {
    if (Array.isArray(asset.mediaSubtypes) && asset.mediaSubtypes.includes('screenshot')) {
      return true;
    }
    const nameOrUri = `${asset.filename ?? ''} ${asset.uri ?? ''}`;
    return /screenshot/i.test(nameOrUri);
  };

  const tagged = recent.find(isTaggedScreenshot);
  if (tagged) return tagged;

  const tight = recent.find((asset) => (asset.creationTime ?? 0) >= screenshotAtMs - SCREENSHOT_STRICT_WINDOW_MS);
  return tight ?? null;
}

/**
 * Fetches ONLY a freshly captured screenshot matching `screenshotAtMs` after explicit
 * user tap. Refuses to silently pick stale photos under limited library access or when
 * OS screenshot persistence lags, retrying briefly before returning `NOT_FOUND`.
 */
export async function fetchMostRecentScreenshotAsset(screenshotAtMs: number): Promise<FetchScreenshotResult> {
  if (!Number.isFinite(screenshotAtMs) || screenshotAtMs <= 0) {
    return { ok: false, code: 'NOT_FOUND' };
  }

  let MediaLibrary: typeof import('expo-media-library');
  try {
    MediaLibrary = await import('expo-media-library');
  } catch {
    return { ok: false, code: 'UNAVAILABLE' };
  }

  const perm = await MediaLibrary.requestPermissionsAsync(false, ['photo']).catch(() => null);
  if (!perm?.granted) {
    return { ok: false, code: 'PERMISSION_DENIED' };
  }
  if (perm.accessPrivileges === 'limited') {
    return { ok: false, code: 'LIMITED_LIBRARY' };
  }

  const createdAfter = Math.max(0, screenshotAtMs - SCREENSHOT_LOOKBACK_MS);
  const maxAttempts = 3;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const page = await MediaLibrary.getAssetsAsync({
      first: 5,
      mediaType: [MediaLibrary.MediaType.photo],
      createdAfter,
      sortBy: [[MediaLibrary.SortBy.creationTime, false]],
    }).catch(() => null);

    const matched = page?.assets ? selectMatchingScreenshotAsset(page.assets, screenshotAtMs) : null;
    if (matched) {
      const info = await MediaLibrary.getAssetInfoAsync(matched).catch(() => null);
      // Strictly require a readable local file URI (`localUri`) — never pass raw `ph://`.
      const localUri = info?.localUri;
      if (localUri && !localUri.startsWith('ph://')) {
        const name = matched.filename || `screenshot-${Date.now()}.png`;
        const lower = name.toLowerCase();
        const mimeType = lower.endsWith('.png') ? 'image/png' : lower.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
        return {
          ok: true,
          asset: {
            name,
            mimeType,
            uri: localUri,
            isImage: true,
          },
        };
      }
    }

    if (attempt < maxAttempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
  }

  return { ok: false, code: 'NOT_FOUND' };
}

/** Test-only reset helper. */
export function resetScreenshotQuickAttachForTests(): void {
  screenshotQuickAttachEnabled = true;
  hydrated = false;
  notify();
}
