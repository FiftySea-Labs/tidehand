import type { SessionHubDensity, SessionHubGroupBy } from '@tidehand/composer-kit';
import { create } from 'zustand';
import type { MobileKeyValueStorage } from '../../transport/mmkvStorage';

export const SESSIONS_PREFS_KEY_PREFIX = 'tidehand:sessions-hub-prefs:v1:';
const MAX_COLLAPSED_KEYS = 200;

export interface HostSessionsUiPrefs {
  collapsedKeys: Record<string, boolean>;
  groupBy: SessionHubGroupBy;
  density: SessionHubDensity;
  includeAutomation: boolean;
}

function emptyPrefs(): HostSessionsUiPrefs {
  return {
    collapsedKeys: {},
    groupBy: 'workspace',
    density: 'comfortable',
    includeAutomation: false,
  };
}

function prefsKey(hostId: string): string {
  return `${SESSIONS_PREFS_KEY_PREFIX}${hostId}`;
}

function normalizeCollapsedRecord(raw: unknown): Record<string, boolean> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = Object.entries(raw as Record<string, unknown>)
    .filter(([k, v]) => typeof k === 'string' && k.length > 0 && v === true)
    .slice(-MAX_COLLAPSED_KEYS);
  const out: Record<string, boolean> = {};
  for (const [k] of entries) {
    out[k] = true;
  }
  return out;
}

function parsePrefs(raw: string | null): HostSessionsUiPrefs {
  if (!raw) return emptyPrefs();
  try {
    const parsed = JSON.parse(raw) as Partial<HostSessionsUiPrefs>;
    return {
      collapsedKeys: normalizeCollapsedRecord(parsed.collapsedKeys),
      groupBy:
        parsed.groupBy === 'entity' || parsed.groupBy === 'timeline' || parsed.groupBy === 'workspace'
          ? parsed.groupBy
          : 'workspace',
      density: parsed.density === 'compact' ? 'compact' : 'comfortable',
      includeAutomation: parsed.includeAutomation === true,
    };
  } catch {
    return emptyPrefs();
  }
}

export interface SessionsPrefsStoreState extends HostSessionsUiPrefs {
  hostId: string | null;
  hydrateHost: (hostId: string | null, storage?: MobileKeyValueStorage) => Promise<void>;
  toggleCollapsed: (key: string, storage?: MobileKeyValueStorage) => void;
  setKeyCollapsed: (key: string, collapsed: boolean, storage?: MobileKeyValueStorage) => void;
  setGroupBy: (groupBy: SessionHubGroupBy, storage?: MobileKeyValueStorage) => void;
  setDensity: (density: SessionHubDensity, storage?: MobileKeyValueStorage) => void;
  setIncludeAutomation: (includeAutomation: boolean, storage?: MobileKeyValueStorage) => void;
}

let boundSessionsStorageResolver: (() => MobileKeyValueStorage) | null = null;

/** Registers the mobile preference storage provider without pulling native Expo imports into this store. */
export function bindSessionsPrefsStorage(getStorage: () => MobileKeyValueStorage): void {
  boundSessionsStorageResolver = getStorage;
}

function resolveStorage(explicit?: MobileKeyValueStorage): MobileKeyValueStorage | null {
  return explicit ?? boundSessionsStorageResolver?.() ?? null;
}

function persistForHost(hostId: string | null, prefs: HostSessionsUiPrefs, storage?: MobileKeyValueStorage): void {
  if (!hostId) return;
  const kv = resolveStorage(storage);
  if (!kv) return;
  void Promise.resolve(kv.setItem(prefsKey(hostId), JSON.stringify(prefs))).catch(() => {});
}

/**
 * Per-host persisted UI preferences for the unified Sessions Hub across iPhone (`sessions.tsx`)
 * and iPad/Android Tablet (`TabletSessionsMasterPane.tsx`), covering collapsible zone/group keys
 * (`sec:attention`, `sec:pinned`, `sec:recent`, workspace/entity/timeline group IDs), grouping mode,
 * density, and automation visibility.
 */
export const useSessionsPrefsStore = create<SessionsPrefsStoreState>((set, get) => ({
  hostId: null,
  ...emptyPrefs(),

  async hydrateHost(hostId, storage) {
    if (!hostId) {
      set({ hostId: null, ...emptyPrefs() });
      return;
    }
    const kv = resolveStorage(storage);
    if (!kv) {
      if (get().hostId !== hostId) {
        set({ hostId, ...emptyPrefs() });
      }
      return;
    }
    const syncRaw = kv.getItemSync(prefsKey(hostId));
    if (syncRaw !== null) {
      set({ hostId, ...parsePrefs(syncRaw) });
      return;
    }
    set({ hostId, ...emptyPrefs() });
    const raw = await Promise.resolve(kv.getItem(prefsKey(hostId))).catch(() => null);
    if (get().hostId !== hostId) return;
    set({ hostId, ...parsePrefs(raw) });
  },

  toggleCollapsed(key, storage) {
    const state = get();
    const nextMap = { ...state.collapsedKeys };
    if (nextMap[key]) delete nextMap[key];
    else nextMap[key] = true;
    const collapsedKeys = normalizeCollapsedRecord(nextMap);
    set({ collapsedKeys });
    persistForHost(
      state.hostId,
      {
        collapsedKeys,
        groupBy: state.groupBy,
        density: state.density,
        includeAutomation: state.includeAutomation,
      },
      storage,
    );
  },

  setKeyCollapsed(key, collapsed, storage) {
    const state = get();
    const currentlyCollapsed = Boolean(state.collapsedKeys[key]);
    if (currentlyCollapsed === collapsed) return;
    const nextMap = { ...state.collapsedKeys };
    if (collapsed) nextMap[key] = true;
    else delete nextMap[key];
    const collapsedKeys = normalizeCollapsedRecord(nextMap);
    set({ collapsedKeys });
    persistForHost(
      state.hostId,
      {
        collapsedKeys,
        groupBy: state.groupBy,
        density: state.density,
        includeAutomation: state.includeAutomation,
      },
      storage,
    );
  },

  setGroupBy(groupBy, storage) {
    const state = get();
    set({ groupBy });
    persistForHost(
      state.hostId,
      {
        collapsedKeys: state.collapsedKeys,
        groupBy,
        density: state.density,
        includeAutomation: state.includeAutomation,
      },
      storage,
    );
  },

  setDensity(density, storage) {
    const state = get();
    set({ density });
    persistForHost(
      state.hostId,
      {
        collapsedKeys: state.collapsedKeys,
        groupBy: state.groupBy,
        density,
        includeAutomation: state.includeAutomation,
      },
      storage,
    );
  },

  setIncludeAutomation(includeAutomation, storage) {
    const state = get();
    set({ includeAutomation });
    persistForHost(
      state.hostId,
      {
        collapsedKeys: state.collapsedKeys,
        groupBy: state.groupBy,
        density: state.density,
        includeAutomation,
      },
      storage,
    );
  },
}));
