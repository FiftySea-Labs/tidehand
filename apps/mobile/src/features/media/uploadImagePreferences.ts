import { useSyncExternalStore } from 'react';

const STORAGE_KEY = 'tidehand.mobile.upload_full_quality.v1';

let uploadFullQualityEnabled = false;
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

export function getUploadFullQualityEnabled(): boolean {
  return uploadFullQualityEnabled;
}

export function setUploadFullQualityEnabled(enabled: boolean): void {
  const next = Boolean(enabled);
  if (uploadFullQualityEnabled === next) return;
  uploadFullQualityEnabled = next;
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

export async function hydrateUploadFullQualityPreference(): Promise<void> {
  if (hydrated) return;
  hydrated = true;
  try {
    const SecureStore = await import('expo-secure-store');
    const raw = await SecureStore.getItemAsync(STORAGE_KEY);
    if (raw === '0' || raw === '1') {
      const next = raw === '1';
      if (next !== uploadFullQualityEnabled) {
        uploadFullQualityEnabled = next;
        notify();
      }
    }
  } catch {
    // Ignore outside Expo native runtime.
  }
}

export function subscribeUploadFullQualityPreference(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useUploadFullQualityEnabled(): boolean {
  return useSyncExternalStore(
    subscribeUploadFullQualityPreference,
    getUploadFullQualityEnabled,
    getUploadFullQualityEnabled,
  );
}

/** Test-only reset helper. */
export function resetUploadFullQualityForTests(): void {
  uploadFullQualityEnabled = false;
  hydrated = false;
  notify();
}
