import { create } from 'zustand';
import type { MobileKeyValueStorage } from '../../transport/mmkvStorage';

export const ROSTER_PREFS_KEY_PREFIX = 'tidehand:host-ui-prefs:v1:';
const MAX_COLLAPSED_GROUP_KEYS = 200;

export interface HostRosterUiPrefs {
  collapsedBotGroupIds: Record<string, boolean>;
  collapsedFlowGroupIds: Record<string, boolean>;
}

function emptyPrefs(): HostRosterUiPrefs {
  return {
    collapsedBotGroupIds: {},
    collapsedFlowGroupIds: {},
  };
}

function prefsKey(hostId: string): string {
  return `${ROSTER_PREFS_KEY_PREFIX}${hostId}`;
}

function normalizeCollapsedRecord(raw: unknown): Record<string, boolean> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = Object.entries(raw as Record<string, unknown>)
    .filter(([k, v]) => typeof k === 'string' && k.length > 0 && v === true)
    .slice(-MAX_COLLAPSED_GROUP_KEYS);
  const out: Record<string, boolean> = {};
  for (const [k] of entries) {
    out[k] = true;
  }
  return out;
}

function parsePrefs(raw: string | null): HostRosterUiPrefs {
  if (!raw) return emptyPrefs();
  try {
    const parsed = JSON.parse(raw) as Partial<HostRosterUiPrefs>;
    return {
      collapsedBotGroupIds: normalizeCollapsedRecord(parsed.collapsedBotGroupIds),
      collapsedFlowGroupIds: normalizeCollapsedRecord(parsed.collapsedFlowGroupIds),
    };
  } catch {
    return emptyPrefs();
  }
}

function pruneCollapsedMap(
  current: Record<string, boolean>,
  validGroupIds: ReadonlySet<string>,
): { next: Record<string, boolean>; changed: boolean } {
  let changed = false;
  const next: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(current)) {
    if (!value) {
      changed = true;
      continue;
    }
    if (key === '__ungrouped__' || validGroupIds.has(key)) {
      next[key] = true;
    } else {
      changed = true;
    }
  }
  return { next: changed ? next : current, changed };
}

export interface RosterPrefsStoreState {
  hostId: string | null;
  collapsedBotGroupIds: Record<string, boolean>;
  collapsedFlowGroupIds: Record<string, boolean>;
  hydrateHostSync: (hostId: string | null, storage?: MobileKeyValueStorage) => boolean;
  hydrateHost: (hostId: string | null, storage?: MobileKeyValueStorage) => Promise<void>;
  toggleBotGroupCollapsed: (groupId: string, storage?: MobileKeyValueStorage) => void;
  toggleFlowGroupCollapsed: (groupId: string, storage?: MobileKeyValueStorage) => void;
  pruneGroups: (
    hostId: string,
    validBotGroupIds?: readonly string[],
    validFlowGroupIds?: readonly string[],
    storage?: MobileKeyValueStorage,
  ) => void;
  wipeHost: (hostId: string, storage?: MobileKeyValueStorage) => Promise<void>;
  retainHosts: (validHostIds: Iterable<string>, storage?: MobileKeyValueStorage) => Promise<void>;
  clearAll: (storage?: MobileKeyValueStorage) => Promise<void>;
}

let boundPrefsStorageResolver: (() => MobileKeyValueStorage) | null = null;

/** Registers the mobile preference storage provider without pulling native Expo imports into this store. */
export function bindRosterPrefsStorage(getStorage: () => MobileKeyValueStorage): void {
  boundPrefsStorageResolver = getStorage;
}

function resolvePrefsStorage(explicit?: MobileKeyValueStorage): MobileKeyValueStorage | null {
  return explicit ?? boundPrefsStorageResolver?.() ?? null;
}

function persistForHost(hostId: string | null, prefs: HostRosterUiPrefs, storage?: MobileKeyValueStorage): void {
  if (!hostId) return;
  const kv = resolvePrefsStorage(storage);
  if (!kv) return;
  void Promise.resolve(kv.setItem(prefsKey(hostId), JSON.stringify(prefs))).catch(() => {});
}

/**
 * Unified per-host persisted collapse state for BOT and Flow groups.
 * Shared across phone tabs (`bots.tsx`, `flows.tsx`) and iPad master panes
 * (`TabletBotsMasterPane.tsx`, `TabletFlowsMasterPane.tsx`) so collapse state
 * survives restarts, host switches, and compact/wide layout transitions.
 */
export const useRosterPrefsStore = create<RosterPrefsStoreState>((set, get) => ({
  hostId: null,
  collapsedBotGroupIds: {},
  collapsedFlowGroupIds: {},

  hydrateHostSync(hostId, storage) {
    if (!hostId) {
      set({ hostId: null, ...emptyPrefs() });
      return true;
    }
    const kv = resolvePrefsStorage(storage);
    const raw = kv ? kv.getItemSync(prefsKey(hostId)) : null;
    if (raw === null) {
      if (get().hostId !== hostId) {
        set({ hostId, ...emptyPrefs() });
      }
      return false;
    }
    set({ hostId, ...parsePrefs(raw) });
    return true;
  },

  async hydrateHost(hostId, storage) {
    if (!hostId) {
      set({ hostId: null, ...emptyPrefs() });
      return;
    }
    const kv = resolvePrefsStorage(storage);
    if (!kv) {
      set({ hostId, ...emptyPrefs() });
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

  toggleBotGroupCollapsed(groupId, storage) {
    const state = get();
    const nextMap = { ...state.collapsedBotGroupIds };
    if (nextMap[groupId]) {
      delete nextMap[groupId];
    } else {
      nextMap[groupId] = true;
    }
    const normalized = normalizeCollapsedRecord(nextMap);
    set({ collapsedBotGroupIds: normalized });
    persistForHost(
      state.hostId,
      { collapsedBotGroupIds: normalized, collapsedFlowGroupIds: state.collapsedFlowGroupIds },
      storage,
    );
  },

  toggleFlowGroupCollapsed(groupId, storage) {
    const state = get();
    const nextMap = { ...state.collapsedFlowGroupIds };
    if (nextMap[groupId]) {
      delete nextMap[groupId];
    } else {
      nextMap[groupId] = true;
    }
    const normalized = normalizeCollapsedRecord(nextMap);
    set({ collapsedFlowGroupIds: normalized });
    persistForHost(
      state.hostId,
      { collapsedBotGroupIds: state.collapsedBotGroupIds, collapsedFlowGroupIds: normalized },
      storage,
    );
  },

  pruneGroups(hostId, validBotGroupIds, validFlowGroupIds, storage) {
    const state = get();
    if (state.hostId !== hostId) return;
    let nextBot = state.collapsedBotGroupIds;
    let nextFlow = state.collapsedFlowGroupIds;
    let changed = false;

    if (validBotGroupIds) {
      const pruned = pruneCollapsedMap(nextBot, new Set(validBotGroupIds));
      if (pruned.changed) {
        nextBot = pruned.next;
        changed = true;
      }
    }
    if (validFlowGroupIds) {
      const pruned = pruneCollapsedMap(nextFlow, new Set(validFlowGroupIds));
      if (pruned.changed) {
        nextFlow = pruned.next;
        changed = true;
      }
    }
    if (!changed) return;
    set({ collapsedBotGroupIds: nextBot, collapsedFlowGroupIds: nextFlow });
    persistForHost(hostId, { collapsedBotGroupIds: nextBot, collapsedFlowGroupIds: nextFlow }, storage);
  },

  async wipeHost(hostId, storage) {
    const kv = resolvePrefsStorage(storage);
    if (get().hostId === hostId) {
      set(emptyPrefs());
    }
    if (kv) {
      await Promise.resolve(kv.removeItem(prefsKey(hostId))).catch(() => {});
    }
  },

  async retainHosts(validHostIds, storage) {
    const kv = resolvePrefsStorage(storage);
    const valid = new Set(validHostIds);
    const activeId = get().hostId;
    if (activeId && !valid.has(activeId)) {
      set({ hostId: null, ...emptyPrefs() });
    }
    if (!kv?.listKeys) return;
    const keys = await Promise.resolve(kv.listKeys()).catch(() => []);
    const orphanKeys = keys.filter(
      (k) => k.startsWith(ROSTER_PREFS_KEY_PREFIX) && !valid.has(k.slice(ROSTER_PREFS_KEY_PREFIX.length)),
    );
    await Promise.all(orphanKeys.map((k) => Promise.resolve(kv.removeItem(k)).catch(() => {})));
  },

  async clearAll(storage) {
    const kv = resolvePrefsStorage(storage);
    set(emptyPrefs());
    if (kv) {
      await kv.removeByPrefix(ROSTER_PREFS_KEY_PREFIX).catch(() => {});
    }
  },
}));
