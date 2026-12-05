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

/**
 * Per-host encrypted composer draft persistence backed by MMKV (`tidehand.cache.v1`).
 * Debounces writes (400ms), flushes cleanly on app background, and isolates/wipes
 * drafts per host with epoch fencing against stale writes after unpair/revocation.
 */
export function createMobileDraftStore(getStorage: () => MobileKeyValueStorage) {
  const cacheByHost = new Map<string, HostDraftMap>();
  const timersByHost = new Map<string, ReturnType<typeof setTimeout>>();
  const epochByHost = new Map<string, number>();

  function getEpoch(hostId: string): number {
    return epochByHost.get(hostId) ?? 0;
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
      if (syncRaw !== null) {
        cacheByHost.set(hostId, parseDraftMap(syncRaw));
        return;
      }
      const raw = await Promise.resolve(getStorage().getItem(draftsKey(hostId))).catch(() => null);
      if (epoch !== getEpoch(hostId)) return;
      if (!cacheByHost.has(hostId) || Object.keys(cacheByHost.get(hostId)!).length === 0) {
        cacheByHost.set(hostId, parseDraftMap(raw));
      }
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
        if (!(targetKey in map)) return;
        delete map[targetKey];
      } else {
        map[targetKey] = {
          text: text.slice(0, MAX_DRAFT_CHARS),
          updatedAt: Date.now(),
        };
      }
      cacheByHost.set(hostId, map);
      schedulePersist(hostId);
    },

    clearDraft(hostId: string | undefined, targetKey: string): void {
      if (!hostId || !targetKey) return;
      const map = { ...ensureLoadedSync(hostId) };
      if (!(targetKey in map)) return;
      delete map[targetKey];
      cacheByHost.set(hostId, map);
      schedulePersist(hostId);
    },

    async flushAll(): Promise<void> {
      const pendingHostIds = [...timersByHost.keys()];
      await Promise.all(pendingHostIds.map((hostId) => persistHostNow(hostId)));
    },

    async wipeHost(hostId: string): Promise<void> {
      epochByHost.set(hostId, getEpoch(hostId) + 1);
      const timer = timersByHost.get(hostId);
      if (timer) {
        clearTimeout(timer);
        timersByHost.delete(hostId);
      }
      cacheByHost.delete(hostId);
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
