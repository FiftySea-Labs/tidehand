/**
 * Device-local fallback preference store for Mobile Model Picker favorites and recents.
 *
 * Used strictly when connected as a non-owner shared member (`connectionsScrubbed: true`,
 * where owner host `pickerPrefs` must never be exposed), when connected to a legacy host
 * predating `model-picker-prefs-v1`, or during offline Demo mode.
 *
 * Pure TypeScript + `useSyncExternalStore` (zero React Native runtime imports) backed by
 * `tidehand.prefs.v1` MMKV via lazy require so Node unit tests execute directly.
 */

import { useSyncExternalStore } from 'react';
import type { MobileKeyValueStorage } from '../../transport/mmkvStorage';
import type { MobileModelPickerPrefs } from './botChatTypes';
import { getPickerSelectionIdentity, toCanonicalPickerSelection } from './modelPickerModel';

export const MOBILE_MODEL_PICKER_LOCAL_PREFS_KEY = 'tidehand.modelPickerPrefs.v1';
export const MAX_LOCAL_MODEL_FAVORITES = 40;
export const MAX_LOCAL_MODEL_RECENT = 8;

export interface ModelPickerLocalStorageLike {
  getItemSync?: (key: string) => string | null;
  getItem?: (key: string) => Promise<string | null> | string | null;
  setItem: (key: string, value: string) => Promise<void> | void;
}

const EMPTY_PREFS: MobileModelPickerPrefs = Object.freeze({ favorites: [], recent: [] }) as MobileModelPickerPrefs;

type PrefsByScopeMap = Record<string, MobileModelPickerPrefs>;

let customStorageGetter: (() => ModelPickerLocalStorageLike | null) | null = null;
let prefsByScope: PrefsByScopeMap = {};
const dirtyScopes = new Set<string>();
const deletedHosts = new Set<string>();
let hydrated = false;
let hydratePromise: Promise<void> | null = null;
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

function resolveStorage(): ModelPickerLocalStorageLike | null {
  if (customStorageGetter) return customStorageGetter();
  try {
    // Lazy-require so Node unit tests never import native Expo modules.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../../transport/persistentStorage') as {
      getSharedMobilePrefsStorage?: () => MobileKeyValueStorage;
    };
    return mod.getSharedMobilePrefsStorage?.() ?? null;
  } catch {
    return null;
  }
}

function normalizeSelectionList(raw: unknown, limit: number): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: Array<Record<string, unknown>> = [];
  for (const item of raw) {
    const clean = toCanonicalPickerSelection(item);
    if (!clean) continue;
    const id = getPickerSelectionIdentity(clean);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}

function parsePrefsMap(raw: string | null | undefined): PrefsByScopeMap {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: PrefsByScopeMap = {};
    for (const [scopeKey, entry] of Object.entries(parsed as Record<string, unknown>)) {
      const cleanScope = scopeKey.trim();
      if (!cleanScope || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const obj = entry as Record<string, unknown>;
      const favorites = normalizeSelectionList(obj.favorites, MAX_LOCAL_MODEL_FAVORITES);
      const recent = normalizeSelectionList(obj.recent, MAX_LOCAL_MODEL_RECENT);
      if (favorites.length > 0 || recent.length > 0) {
        out[cleanScope] = { favorites, recent };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function mergeHydratedMap(loaded: PrefsByScopeMap): PrefsByScopeMap {
  const merged: PrefsByScopeMap = { ...loaded };
  for (const hostId of deletedHosts) {
    const prefix = `${hostId}::`;
    for (const key of Object.keys(merged)) {
      if (key === hostId || key.startsWith(prefix)) {
        delete merged[key];
      }
    }
  }
  for (const scopeKey of dirtyScopes) {
    const live = prefsByScope[scopeKey];
    if (live && (live.favorites.length > 0 || live.recent.length > 0)) {
      merged[scopeKey] = live;
    } else {
      delete merged[scopeKey];
    }
  }
  return merged;
}

function persistNow(): void {
  const storage = resolveStorage();
  if (!storage || !hydrated) return;
  try {
    void Promise.resolve(storage.setItem(MOBILE_MODEL_PICKER_LOCAL_PREFS_KEY, JSON.stringify(prefsByScope))).catch(
      () => {},
    );
  } catch {
    // Best-effort local preference persistence.
  }
}

function ensureHydrated(): void {
  if (hydrated) return;
  const storage = resolveStorage();
  if (!storage) {
    hydrated = true;
    return;
  }
  if (typeof storage.getItemSync === 'function') {
    try {
      const loaded = parsePrefsMap(storage.getItemSync(MOBILE_MODEL_PICKER_LOCAL_PREFS_KEY));
      prefsByScope = mergeHydratedMap(loaded);
      hydrated = true;
      if (dirtyScopes.size > 0 || deletedHosts.size > 0) {
        dirtyScopes.clear();
        deletedHosts.clear();
        persistNow();
      }
      return;
    } catch {
      hydrated = true;
      return;
    }
  }
  if (!hydratePromise && typeof storage.getItem === 'function') {
    hydratePromise = Promise.resolve(storage.getItem(MOBILE_MODEL_PICKER_LOCAL_PREFS_KEY))
      .then((raw) => {
        const loaded = parsePrefsMap(raw);
        prefsByScope = mergeHydratedMap(loaded);
        hydrated = true;
        if (dirtyScopes.size > 0 || deletedHosts.size > 0) {
          dirtyScopes.clear();
          deletedHosts.clear();
          persistNow();
        }
        notify();
      })
      .catch(() => {
        hydrated = true;
      })
      .finally(() => {
        hydratePromise = null;
      });
  }
}

export function buildLocalModelPickerScopeKey(params: {
  demoMode?: boolean;
  hostId?: string | null;
  principalId?: string | null;
}): string {
  if (params.demoMode) return '__demo__';
  const host = (params.hostId ?? '').trim();
  if (!host) return '__unpaired__';
  const principal = (params.principalId ?? '').trim() || 'owner';
  return `${host}::${principal}`;
}

export function readLocalModelPickerPrefs(scopeKey: string): MobileModelPickerPrefs {
  ensureHydrated();
  const clean = scopeKey.trim();
  if (!clean) return EMPTY_PREFS;
  return prefsByScope[clean] ?? EMPTY_PREFS;
}

export function toggleLocalModelPickerFavorite(
  scopeKey: string,
  selection: Record<string, unknown>,
): MobileModelPickerPrefs {
  ensureHydrated();
  const cleanScope = scopeKey.trim();
  const canonical = toCanonicalPickerSelection(selection);
  if (!cleanScope || !canonical) return readLocalModelPickerPrefs(scopeKey);
  const current = prefsByScope[cleanScope] ?? EMPTY_PREFS;
  const targetId = getPickerSelectionIdentity(canonical);
  const exists = current.favorites.some((entry) => getPickerSelectionIdentity(entry) === targetId);
  const favorites = exists
    ? current.favorites.filter((entry) => getPickerSelectionIdentity(entry) !== targetId)
    : [canonical, ...current.favorites].slice(0, MAX_LOCAL_MODEL_FAVORITES);
  const next: MobileModelPickerPrefs = { favorites, recent: current.recent };
  if (next.favorites.length === 0 && next.recent.length === 0) {
    const rest = { ...prefsByScope };
    delete rest[cleanScope];
    prefsByScope = rest;
  } else {
    prefsByScope = { ...prefsByScope, [cleanScope]: next };
  }
  if (!hydrated) {
    dirtyScopes.add(cleanScope);
  } else {
    persistNow();
  }
  notify();
  return next;
}

export function recordLocalModelPickerRecent(
  scopeKey: string,
  selection: Record<string, unknown>,
): MobileModelPickerPrefs {
  ensureHydrated();
  const cleanScope = scopeKey.trim();
  const canonical = toCanonicalPickerSelection(selection);
  if (!cleanScope || !canonical) return readLocalModelPickerPrefs(scopeKey);
  const current = prefsByScope[cleanScope] ?? EMPTY_PREFS;
  const targetId = getPickerSelectionIdentity(canonical);
  const recent = [canonical, ...current.recent.filter((entry) => getPickerSelectionIdentity(entry) !== targetId)].slice(
    0,
    MAX_LOCAL_MODEL_RECENT,
  );
  const next: MobileModelPickerPrefs = { favorites: current.favorites, recent };
  prefsByScope = { ...prefsByScope, [cleanScope]: next };
  if (!hydrated) {
    dirtyScopes.add(cleanScope);
  } else {
    persistNow();
  }
  notify();
  return next;
}

export function removeLocalModelPickerPrefsForHost(hostId: string | null | undefined): void {
  ensureHydrated();
  const cleanHost = (hostId ?? '').trim();
  if (!cleanHost) return;
  const prefix = `${cleanHost}::`;
  let changed = false;
  const nextMap: PrefsByScopeMap = {};
  for (const [key, value] of Object.entries(prefsByScope)) {
    if (key === cleanHost || key.startsWith(prefix)) {
      changed = true;
      if (!hydrated) dirtyScopes.add(key);
      continue;
    }
    nextMap[key] = value;
  }
  if (!hydrated) {
    // Record host-level deletion so async hydration strips unloaded keys belonging to this host.
    deletedHosts.add(cleanHost);
  }
  if (!changed) return;
  prefsByScope = nextMap;
  if (hydrated) persistNow();
  notify();
}

export function subscribeLocalModelPickerPrefs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useLocalModelPickerPrefs(scopeKey: string): MobileModelPickerPrefs {
  return useSyncExternalStore(
    subscribeLocalModelPickerPrefs,
    () => readLocalModelPickerPrefs(scopeKey),
    () => EMPTY_PREFS,
  );
}

/** Test-only injection hook for deterministic storage verification. */
export function bindMobileModelPickerPrefsStorage(getter: (() => ModelPickerLocalStorageLike | null) | null): void {
  customStorageGetter = getter;
  hydrated = false;
  hydratePromise = null;
  prefsByScope = {};
  dirtyScopes.clear();
  deletedHosts.clear();
  ensureHydrated();
  notify();
}

export function resetMobileModelPickerPrefsStoreForTests(): void {
  customStorageGetter = null;
  hydrated = false;
  hydratePromise = null;
  prefsByScope = {};
  dirtyScopes.clear();
  deletedHosts.clear();
  listeners.clear();
}
