/**
 * Mobile persistent storage adapter for per-folder Project display preferences
 * (list/table/gallery/calendar, month/timeline sub-mode, and selected calendar date field)
 * backed by `getSharedMobilePrefsStorage()` (`tidehand.prefs.v1` MMKV) with a
 * synchronous write-through memory mirror for zero-flicker frame-0 reads.
 */

import {
  clearProjectFolderViewPrefsForHost,
  normalizeProjectFolderRelDir,
  patchProjectFolderViewPref,
  readProjectFolderViewPref,
  type ProjectFolderViewPreference,
  type ProjectFolderViewPreferencePatch,
  type SyncKeyValueStorageLike,
} from '@tidehand/composer-kit';
import type { MobileKeyValueStorage } from '../../transport/mmkvStorage';

const memoryMirror = new Map<string, string>();
let defaultAdapter: SyncKeyValueStorageLike | null = null;
let mobilePrefsEpoch = 0;
const mobilePrefsListeners = new Set<() => void>();

function bumpMobilePrefsEpoch(): void {
  mobilePrefsEpoch += 1;
  for (const listener of mobilePrefsListeners) listener();
}

export function getMobileProjectFolderViewPrefsEpoch(): number {
  return mobilePrefsEpoch;
}

export function subscribeMobileProjectFolderViewPrefs(listener: () => void): () => void {
  mobilePrefsListeners.add(listener);
  return () => {
    mobilePrefsListeners.delete(listener);
  };
}

/**
 * Guards timeline results against stale responses from a previous directory
 * while navigating between calendar-mode folders.
 */
export function resolveCurrentMobileTimelineData<T extends { relDir: string }>(
  data: T | null,
  relDir: string,
): T | null {
  if (!data) return null;
  return normalizeProjectFolderRelDir(data.relDir) === normalizeProjectFolderRelDir(relDir) ? data : null;
}

function resolveSharedMobilePrefsBacking(): Pick<
  MobileKeyValueStorage,
  'getItemSync' | 'setItem' | 'removeItem'
> | null {
  try {
    // Lazy-require so Node unit tests never import native Expo FileSystem/SecureStore modules.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../../transport/persistentStorage') as {
      getSharedMobilePrefsStorage?: () => MobileKeyValueStorage;
    };
    return mod.getSharedMobilePrefsStorage?.() ?? null;
  } catch {
    // Fall back to in-memory mirror when native runtime storage is unavailable.
    return null;
  }
}

export function createMobileFolderViewStorageAdapter(
  backing: Pick<MobileKeyValueStorage, 'getItemSync' | 'setItem' | 'removeItem'>,
  mirror: Map<string, string> = memoryMirror,
): SyncKeyValueStorageLike {
  return {
    getItem(key: string): string | null {
      const mem = mirror.get(key);
      if (mem !== undefined) return mem;
      try {
        const val = backing.getItemSync(key);
        if (val !== null) mirror.set(key, val);
        return val;
      } catch {
        // Fall back gracefully if MMKV read fails.
        return null;
      }
    },
    setItem(key: string, value: string): void {
      mirror.set(key, value);
      try {
        void Promise.resolve(backing.setItem(key, value)).catch(() => {
          // Best-effort persistence; in-memory mirror stays consistent.
        });
      } catch {
        // Ignore synchronous storage write errors.
      }
    },
    removeItem(key: string): void {
      mirror.delete(key);
      try {
        void Promise.resolve(backing.removeItem(key)).catch(() => {
          // Best-effort cleanup on host unpair/clear.
        });
      } catch {
        // Ignore synchronous storage removal errors.
      }
    },
  };
}

function getDefaultMobileFolderViewStorage(): SyncKeyValueStorageLike {
  if (!defaultAdapter) {
    const backing = resolveSharedMobilePrefsBacking();
    defaultAdapter = backing
      ? createMobileFolderViewStorageAdapter(backing)
      : {
          getItem: (key) => memoryMirror.get(key) ?? null,
          setItem: (key, value) => {
            memoryMirror.set(key, value);
          },
          removeItem: (key) => {
            memoryMirror.delete(key);
          },
        };
  }
  return defaultAdapter;
}

export function extractMobileProjectHostScope(hostId: string | undefined, fenceKey: string | undefined): string {
  const explicit = hostId?.trim();
  if (explicit) return explicit;
  const fromFence = fenceKey?.split(':')[0]?.trim();
  return fromFence || 'default';
}

export function readMobileProjectFolderViewPref(
  hostId: string | undefined,
  projectId: string,
  relDir: string | undefined,
  storage: SyncKeyValueStorageLike = getDefaultMobileFolderViewStorage(),
): ProjectFolderViewPreference | null {
  return readProjectFolderViewPref(storage, hostId, projectId, relDir);
}

export function saveMobileProjectFolderViewPref(
  hostId: string | undefined,
  projectId: string,
  relDir: string | undefined,
  patch: ProjectFolderViewPreferencePatch,
  storage: SyncKeyValueStorageLike = getDefaultMobileFolderViewStorage(),
): ProjectFolderViewPreference | null {
  return patchProjectFolderViewPref(storage, hostId, projectId, relDir, patch);
}

export function clearMobileProjectFolderViewPrefsForHost(
  hostId: string | undefined,
  storage: SyncKeyValueStorageLike = getDefaultMobileFolderViewStorage(),
): void {
  clearProjectFolderViewPrefsForHost(storage, hostId);
  bumpMobilePrefsEpoch();
}
