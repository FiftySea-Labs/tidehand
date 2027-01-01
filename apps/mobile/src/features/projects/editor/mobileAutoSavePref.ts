import { useCallback, useSyncExternalStore } from 'react';
import type { MobileKeyValueStorage } from '../../../transport/mmkvStorage';

const AUTO_SAVE_PREF_KEY = 'tidehand.mobile.projectAutoSave.v1';

let resolvedBacking: Pick<MobileKeyValueStorage, 'getItemSync' | 'setItem'> | null | undefined;
function getBacking(): Pick<MobileKeyValueStorage, 'getItemSync' | 'setItem'> | null {
  if (resolvedBacking !== undefined) return resolvedBacking;
  try {
    // Lazy-require so Node unit tests never import native Expo FileSystem/SecureStore modules.
    const mod = require('../../../transport/persistentStorage') as {
      getSharedMobilePrefsStorage?: () => MobileKeyValueStorage;
    };
    resolvedBacking = mod.getSharedMobilePrefsStorage?.() ?? null;
  } catch {
    // Fall back to in-memory mirror when native runtime storage is unavailable.
    resolvedBacking = null;
  }
  return resolvedBacking;
}

let hydrated = false;
let cachedEnabled = true;
let epoch = 0;
const listeners = new Set<() => void>();

function ensureHydrated() {
  if (hydrated) return;
  hydrated = true;
  try {
    const raw = getBacking()?.getItemSync(AUTO_SAVE_PREF_KEY);
    if (raw === '0' || raw === 'false') cachedEnabled = false;
    else if (raw === '1' || raw === 'true') cachedEnabled = true;
    else cachedEnabled = true;
  } catch {
    cachedEnabled = true;
  }
}

export function readMobileProjectAutoSavePref(): boolean {
  ensureHydrated();
  return cachedEnabled;
}

export function writeMobileProjectAutoSavePref(enabled: boolean): void {
  ensureHydrated();
  if (cachedEnabled === enabled) return;
  cachedEnabled = enabled;
  epoch += 1;
  try {
    const backing = getBacking();
    if (backing) {
      void Promise.resolve(backing.setItem(AUTO_SAVE_PREF_KEY, enabled ? '1' : '0')).catch(() => {
        // Best-effort MMKV write.
      });
    }
  } catch {
    // Best-effort storage write.
  }
  for (const fn of listeners) fn();
}

/**
 * Restricts automatic background saving strictly to prose/markup authoring formats
 * (Markdown and HTML), keeping `.json`, `.txt`, code files, and raw `.csv` on explicit save.
 */
export function isMobileAutoSaveEligibleFile(ext: string, hasCsvPreview?: boolean): boolean {
  if (hasCsvPreview) return false;
  const lower = ext.toLowerCase();
  return lower === '.md' || lower === '.markdown' || lower === '.html' || lower === '.htm';
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): boolean {
  void epoch;
  return readMobileProjectAutoSavePref();
}

export function useMobileProjectAutoSavePref(): [boolean, (next: boolean) => void] {
  const enabled = useSyncExternalStore(subscribe, getSnapshot);
  const setEnabled = useCallback((next: boolean) => {
    writeMobileProjectAutoSavePref(next);
  }, []);
  return [enabled, setEnabled];
}
