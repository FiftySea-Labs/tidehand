import type { MobileKeyValueStorage } from '../../transport/persistentStorage';

export const COMPOSER_DRAFTS_KEY_PREFIX = 'tidehand:drafts:v1:';
const MAX_DRAFTS_PER_HOST = 50;
const MAX_DRAFT_CHARS = 8_000;
const DRAFT_PERSIST_DEBOUNCE_MS = 400;

interface DraftEntry {
  text: string;
  updatedAt: number;
}

type HostDraftMap = Record<string, DraftEntry>;

function draftsKey(hostId: string): string {
  return `${COMPOSER_DRAFTS_KEY_PREFIX}${hostId}`;
}

export function makeBotDraftKey(botId: string, sessionId?: string): string {
  return sessionId ? `bot:${botId}:${sessionId}` : `bot:${botId}`;
}

export function makeGroupDraftKey(groupChatId: string, groupSessionId?: string): string {
  return groupSessionId ? `group:${groupChatId}:${groupSessionId}` : `group:${groupChatId}`;
}

function parseDraftMap(raw: string | null): HostDraftMap {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: HostDraftMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        typeof k === 'string' &&
        k.length > 0 &&
        v &&
        typeof v === 'object' &&
        typeof (v as DraftEntry).text === 'string' &&
        (v as DraftEntry).text.length > 0
      ) {
        out[k] = {
          text: (v as DraftEntry).text.slice(0, MAX_DRAFT_CHARS),
          updatedAt: typeof (v as DraftEntry).updatedAt === 'number' ? (v as DraftEntry).updatedAt : 0,
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function trimDraftMap(map: HostDraftMap): HostDraftMap {
  const entries = Object.entries(map)
    .filter(([, v]) => v.text.length > 0)
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    .slice(0, MAX_DRAFTS_PER_HOST);
  const out: HostDraftMap = {};
  for (const [k, v] of entries) {
    out[k] = { text: v.text.slice(0, MAX_DRAFT_CHARS), updatedAt: v.updatedAt };
  }
  return out;
}

export interface DraftScopeSnapshot {
  hostId: string | undefined;
  draftKey: string;
  text: string;
}

/**
 * Pure transition resolver when a chat screen's `(hostId, draftKey)` changes.
 * - Never writes across different hosts or unrelated sessions.
 * - Smoothly migrates in-progress text when an unsessioned key (`bot:<id>` / `group:<id>`)
 *   resolves to its initial session (`bot:<id>:<sid>` / `group:<id>:<sid>`) on the SAME host
 *   and the target session slot is still empty.
 */
export function resolveDraftScopeTransition(
  store: Pick<ReturnType<typeof createMobileDraftStore>, 'getDraft' | 'setDraft' | 'clearDraft'> | null | undefined,
  prev: DraftScopeSnapshot | null,
  next: { hostId: string | undefined; draftKey: string },
): string {
  if (!next.draftKey) return '';
  const restored = store?.getDraft(next.hostId, next.draftKey) ?? '';
  if (
    prev &&
    prev.hostId &&
    prev.hostId === next.hostId &&
    prev.draftKey &&
    prev.text.length > 0 &&
    next.draftKey.startsWith(`${prev.draftKey}:`) &&
    !restored
  ) {
    store?.clearDraft(prev.hostId, prev.draftKey);
    store?.setDraft(next.hostId, next.draftKey, prev.text);
    return prev.text;
  }
  return restored;
}

/**
 * Per-host encrypted composer draft persistence backed by MMKV (`tidehand.cache.v1`).
 * Debounces writes (400ms), flushes cleanly on app background, and isolates/wipes
 * drafts per host with epoch fencing against stale writes after unpair/revocation.
 */
export function createMobileDraftStore(getStorage: () => MobileKeyValueStorage) {
  const cacheByHost = new Map<string, HostDraftMap>();
  const dirtyKeysByHost = new Map<string, Set<string>>();
  const timersByHost = new Map<string, ReturnType<typeof setTimeout>>();
  const epochByHost = new Map<string, number>();

  function getEpoch(hostId: string): number {
    return epochByHost.get(hostId) ?? 0;
  }

  function markDirtyKey(hostId: string, targetKey: string): void {
    let set = dirtyKeysByHost.get(hostId);
    if (!set) {
      set = new Set<string>();
      dirtyKeysByHost.set(hostId, set);
    }
    set.add(targetKey);
  }

  function ensureLoadedSync(hostId: string): HostDraftMap {
    const existing = cacheByHost.get(hostId);
    if (existing) return existing;
    const raw = getStorage().getItemSync(draftsKey(hostId));
    const parsed = parseDraftMap(raw);
    cacheByHost.set(hostId, parsed);
    return parsed;
  }

  async function persistHostNow(hostId: string): Promise<void> {
    const timer = timersByHost.get(hostId);
    if (timer) {
      clearTimeout(timer);
      timersByHost.delete(hostId);
    }
    const epoch = getEpoch(hostId);
    const map = cacheByHost.get(hostId);
    if (!map || Object.keys(map).length === 0) {
      await Promise.resolve(getStorage().removeItem(draftsKey(hostId))).catch(() => {});
      return;
    }
    const trimmed = trimDraftMap(map);
    cacheByHost.set(hostId, trimmed);
    if (epoch !== getEpoch(hostId)) return;
    await Promise.resolve(getStorage().setItem(draftsKey(hostId), JSON.stringify(trimmed))).catch(() => {});
    if (epoch !== getEpoch(hostId)) {
      await Promise.resolve(getStorage().removeItem(draftsKey(hostId))).catch(() => {});
    }
  }

  function schedulePersist(hostId: string): void {
    const existing = timersByHost.get(hostId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      timersByHost.delete(hostId);
      void persistHostNow(hostId);
    }, DRAFT_PERSIST_DEBOUNCE_MS);
    timersByHost.set(hostId, timer);
  }

  return {
    async hydrateHost(hostId: string): Promise<void> {
      const epoch = getEpoch(hostId);
      const syncRaw = getStorage().getItemSync(draftsKey(hostId));
      const raw =
        syncRaw !== null ? syncRaw : await Promise.resolve(getStorage().getItem(draftsKey(hostId))).catch(() => null);
      if (epoch !== getEpoch(hostId)) return;
      const diskMap = parseDraftMap(raw);
      const inMemory = cacheByHost.get(hostId);
      const dirtyKeys = dirtyKeysByHost.get(hostId);
      if (!inMemory || !dirtyKeys || dirtyKeys.size === 0) {
        cacheByHost.set(hostId, diskMap);
        return;
      }
      // Merge disk drafts with any dirty in-memory edits/clears that happened before hydration finished.
      const merged: HostDraftMap = { ...diskMap };
      for (const key of dirtyKeys) {
        if (key in inMemory) {
          merged[key] = inMemory[key]!;
        } else {
          delete merged[key];
        }
      }
      cacheByHost.set(hostId, merged);
    },

    getDraft(hostId: string | undefined, targetKey: string): string {
      if (!hostId || !targetKey) return '';
      const map = ensureLoadedSync(hostId);
      return map[targetKey]?.text ?? '';
    },

    setDraft(hostId: string | undefined, targetKey: string, text: string): void {
      if (!hostId || !targetKey) return;
      const map = { ...ensureLoadedSync(hostId) };
      if (!text) {
        if (!(targetKey in map)) {
          markDirtyKey(hostId, targetKey);
          return;
        }
        delete map[targetKey];
      } else {
        map[targetKey] = {
          text: text.slice(0, MAX_DRAFT_CHARS),
          updatedAt: Date.now(),
        };
      }
      markDirtyKey(hostId, targetKey);
      cacheByHost.set(hostId, map);
      schedulePersist(hostId);
    },

    clearDraft(hostId: string | undefined, targetKey: string): void {
      if (!hostId || !targetKey) return;
      const map = { ...ensureLoadedSync(hostId) };
      markDirtyKey(hostId, targetKey);
      if (!(targetKey in map)) return;
      delete map[targetKey];
      cacheByHost.set(hostId, map);
      schedulePersist(hostId);
    },

    async flushAll(): Promise<void> {
      const pendingHostIds = [...timersByHost.keys()];
      await Promise.all(pendingHostIds.map((hostId) => persistHostNow(hostId)));
    },

    async retainHosts(validHostIds: Iterable<string>): Promise<void> {
      const valid = new Set(validHostIds);
      const storage = getStorage();
      const keys = storage.listKeys ? await Promise.resolve(storage.listKeys()).catch(() => []) : [];
      const orphans = new Set<string>();
      for (const key of keys) {
        if (!key.startsWith(COMPOSER_DRAFTS_KEY_PREFIX)) continue;
        const hostId = key.slice(COMPOSER_DRAFTS_KEY_PREFIX.length);
        if (hostId && !valid.has(hostId)) orphans.add(hostId);
      }
      for (const hostId of cacheByHost.keys()) {
        if (!valid.has(hostId)) orphans.add(hostId);
      }
      await Promise.all(
        [...orphans].map(async (hostId) => {
          epochByHost.set(hostId, getEpoch(hostId) + 1);
          const timer = timersByHost.get(hostId);
          if (timer) {
            clearTimeout(timer);
            timersByHost.delete(hostId);
          }
          cacheByHost.delete(hostId);
          dirtyKeysByHost.delete(hostId);
          await Promise.resolve(storage.removeItem(draftsKey(hostId))).catch(() => {});
        }),
      );
    },

    async wipeHost(hostId: string): Promise<void> {
      epochByHost.set(hostId, getEpoch(hostId) + 1);
      const timer = timersByHost.get(hostId);
      if (timer) {
        clearTimeout(timer);
        timersByHost.delete(hostId);
      }
      cacheByHost.delete(hostId);
      dirtyKeysByHost.delete(hostId);
      await Promise.resolve(getStorage().removeItem(draftsKey(hostId))).catch(() => {});
    },

    async clearAll(): Promise<void> {
      for (const [hostId, timer] of timersByHost.entries()) {
        clearTimeout(timer);
        epochByHost.set(hostId, getEpoch(hostId) + 1);
      }
      timersByHost.clear();
      for (const hostId of cacheByHost.keys()) {
        epochByHost.set(hostId, getEpoch(hostId) + 1);
      }
      cacheByHost.clear();
      dirtyKeysByHost.clear();
      await getStorage()
        .removeByPrefix(COMPOSER_DRAFTS_KEY_PREFIX)
        .catch(() => {});
    },
  };
}

let sharedDraftStore: ReturnType<typeof createMobileDraftStore> | null = null;

export function bindSharedMobileDraftStore(getStorage: () => MobileKeyValueStorage) {
  if (!sharedDraftStore) {
    sharedDraftStore = createMobileDraftStore(getStorage);
  }
  return sharedDraftStore;
}

export function getSharedMobileDraftStore(): ReturnType<typeof createMobileDraftStore> | null {
  return sharedDraftStore;
}
