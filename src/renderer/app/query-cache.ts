import { normalizeMessageTriggerMeta, type WorkspaceFrameDocument } from '@tidehand/remote-protocol';
import type { Data } from '../../shared/host';

const MAX_ENTRIES_PER_HOST = 256;

export const SWR_CACHEABLE_ACTIONS: ReadonlySet<string> = new Set([
  'conversations.list',
  'conversations.page',
  'runs.list',
  'turnChanges.list',
  'controlActions.list',
  'botTasks.list',
  'groupChats.sessions.list',
  'groupChats.messages.page',
  'bots.list',
  'flows.list',
  'botGroups.list',
  'flowGroups.list',
  'groupChats.list',
  'sidebarPrefs.get',
  'models.list',
  'attention.list',
  'projects.list',
  'projects.get',
  'projects.files.listDir',
  'projects.conversations.list',
  'inbox.snapshot',
  'settings.get',
  'skills.listForExecutor',
]);

export interface QueryCacheEntry<T = unknown> {
  data: T;
  updatedAt: number;
  freshUntil: number;
  fromOfflineDisk?: boolean;
}

type KeyListener = (entry: QueryCacheEntry<unknown>) => void;
type ScopeListener = (hostScope: string) => void;

let activeHostScope = 'local';
// A queued action must not survive a host switch and return, even when the host ID matches again.
let accessGeneration = 0;
export function queryAccessGeneration() {
  return accessGeneration;
}
const scopeListeners = new Set<ScopeListener>();
const entriesByHost = new Map<string, Map<string, QueryCacheEntry<unknown>>>();
const keyListeners = new Map<string, Set<KeyListener>>();

/**
 * Deterministic canonical JSON serialization for query parameter objects so
 * cache lookups never miss due to object key insertion order or `undefined` fields.
 */
export function stableQueryKey(input: Data): string {
  const keys = Object.keys(input).sort();
  const normalized: Record<string, unknown> = {};
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    const v = input[k];
    if (v !== undefined) {
      normalized[k] = v;
    }
  }
  return JSON.stringify(normalized);
}

export function isSwrCacheableAction(action: string, input?: Data): boolean {
  if (!SWR_CACHEABLE_ACTIONS.has(action)) return false;
  if (
    (action === 'conversations.page' || action === 'groupChats.messages.page') &&
    input &&
    input.beforeSeq !== undefined
  ) {
    return false;
  }
  return true;
}

function makeActionKey(action: string, paramsKey: string): string {
  return `${action}\u0000${paramsKey}`;
}

function makeScopedListenerKey(hostScope: string, action: string, paramsKey: string): string {
  return `${hostScope}\u0000${action}\u0000${paramsKey}`;
}

export function getQueryCacheHostScope(): string {
  return activeHostScope;
}

export function setQueryCacheHostScope(nextHostScope: string): void {
  const normalized = nextHostScope.trim() || 'local';
  if (normalized === activeHostScope) return;
  accessGeneration++;
  activeHostScope = normalized;
  for (const listener of scopeListeners) {
    listener(activeHostScope);
  }
}

export function subscribeQueryCacheHostScope(listener: ScopeListener): () => void {
  scopeListeners.add(listener);
  return () => {
    scopeListeners.delete(listener);
  };
}

export function getQueryCacheEntry<T>(
  action: string,
  paramsKey: string,
  hostScope: string = activeHostScope,
): QueryCacheEntry<T> | undefined {
  const map = entriesByHost.get(hostScope);
  if (!map) return undefined;
  const k = makeActionKey(action, paramsKey);
  const entry = map.get(k);
  if (!entry) return undefined;
  // Touch LRU order.
  map.delete(k);
  map.set(k, entry);
  return entry as QueryCacheEntry<T>;
}

export function setQueryCacheEntry<T>(
  action: string,
  paramsKey: string,
  data: T,
  options?: {
    hostScope?: string;
    freshUntil?: number;
    fromOfflineDisk?: boolean;
    onlyIfEmpty?: boolean;
    notify?: boolean;
    now?: number;
  },
): void {
  const scope = options?.hostScope ?? activeHostScope;
  let map = entriesByHost.get(scope);
  if (!map) {
    map = new Map<string, QueryCacheEntry<unknown>>();
    entriesByHost.set(scope, map);
  }
  const k = makeActionKey(action, paramsKey);
  const existing = map.get(k);
  if (options?.onlyIfEmpty && existing && !existing.fromOfflineDisk) {
    return;
  }
  const entry: QueryCacheEntry<T> = {
    data,
    updatedAt: options?.now ?? Date.now(),
    freshUntil: options?.freshUntil ?? 0,
    ...(options?.fromOfflineDisk ? { fromOfflineDisk: true } : {}),
  };
  map.delete(k);
  map.set(k, entry);
  while (map.size > MAX_ENTRIES_PER_HOST) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }

  if (options?.notify) {
    const listeners = keyListeners.get(makeScopedListenerKey(scope, action, paramsKey));
    if (listeners) {
      for (const listener of listeners) {
        listener(entry);
      }
    }
  }
}

export function subscribeQueryCacheKey(
  hostScope: string,
  action: string,
  paramsKey: string,
  listener: KeyListener,
): () => void {
  const lk = makeScopedListenerKey(hostScope, action, paramsKey);
  let set = keyListeners.get(lk);
  if (!set) {
    set = new Set<KeyListener>();
    keyListeners.set(lk, set);
  }
  set.add(listener);
  return () => {
    const current = keyListeners.get(lk);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) keyListeners.delete(lk);
  };
}

const clearHostListeners = new Set<(hostId: string) => void>();

export function onClearQueryCacheForHost(listener: (hostId: string) => void): () => void {
  clearHostListeners.add(listener);
  return () => {
    clearHostListeners.delete(listener);
  };
}

export function clearQueryCacheForHost(hostId: string): void {
  if (hostId === activeHostScope) accessGeneration++;
  entriesByHost.delete(hostId);
  for (const listener of clearHostListeners) {
    listener(hostId);
  }
}

export function deleteQueryCacheEntry(action: string, paramsKey: string, hostScope: string = activeHostScope): void {
  const map = entriesByHost.get(hostScope);
  if (!map) return;
  map.delete(makeActionKey(action, paramsKey));
}

const clearAllListeners = new Set<() => void>();

export function onClearAllQueryCache(listener: () => void): () => void {
  clearAllListeners.add(listener);
  return () => {
    clearAllListeners.delete(listener);
  };
}

export function clearAllQueryCache(): void {
  accessGeneration++;
  entriesByHost.clear();
  activeHostScope = 'local';
  for (const listener of clearAllListeners) {
    listener();
  }
}

/**
 * Hydrates renderer SWR cache entries from a persisted `WorkspaceFrameDocument`
 * (cold start or host switch). Never overwrites live in-memory entries and sets
 * `freshUntil = 0` so online background revalidation always reconciles fresh data.
 */
export function hydrateQueryCacheFromOfflineDocument(
  hostId: string,
  doc: WorkspaceFrameDocument | null | undefined,
): void {
  if (!hostId || hostId === 'local' || !doc) return;

  const byBot = new Map<
    string,
    Array<{
      id: string;
      version: number;
      botId: string;
      title: string;
      purpose: 'chat';
      archived: boolean;
      pinned?: boolean;
      updatedAt: number;
    }>
  >();

  for (const [botId, list] of Object.entries(doc.conversationsByBot ?? {})) {
    if (!botId || !Array.isArray(list)) continue;
    const mapped = list.map((c) => ({
      id: c.id,
      version: 0,
      botId: c.botId || botId,
      title: c.title ?? '',
      purpose: 'chat' as const,
      archived: Boolean(c.archived),
      ...(c.pinned ? { pinned: true } : {}),
      updatedAt: c.updatedAt ?? 0,
    }));
    byBot.set(botId, mapped);
  }

  for (const snap of doc.recentSessions ?? []) {
    if (!snap.botId || !snap.sessionId) continue;
    const list = byBot.get(snap.botId) ?? [];
    if (!list.some((item) => item.id === snap.sessionId)) {
      list.push({
        id: snap.sessionId,
        version: 0,
        botId: snap.botId,
        title: snap.title ?? '',
        purpose: 'chat',
        archived: false,
        updatedAt: snap.updatedAt ?? 0,
      });
    }
    byBot.set(snap.botId, list);

    const items = (snap.messages ?? []).map((m, idx) => {
      const trigger = normalizeMessageTriggerMeta(m.trigger);
      return {
        id: m.id,
        seq: idx + 1,
        role: m.role,
        text: m.text,
        createdAt: m.createdAt,
        ...(trigger ? { trigger } : {}),
      };
    });
    setQueryCacheEntry(
      'conversations.page',
      stableQueryKey({ botId: snap.botId, sessionId: snap.sessionId, limit: 50 }),
      { items, hasMore: false },
      { hostScope: hostId, freshUntil: 0, fromOfflineDisk: true, onlyIfEmpty: true, notify: true },
    );
  }

  for (const [botId, list] of byBot.entries()) {
    const sorted = [...list].sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.updatedAt - a.updatedAt);
    setQueryCacheEntry('conversations.list', stableQueryKey({ botId, includeArchived: true }), sorted, {
      hostScope: hostId,
      freshUntil: 0,
      fromOfflineDisk: true,
      onlyIfEmpty: true,
      notify: true,
    });
    const activeOnly = sorted.filter((c) => !c.archived);
    setQueryCacheEntry('conversations.list', stableQueryKey({ botId }), activeOnly, {
      hostScope: hostId,
      freshUntil: 0,
      fromOfflineDisk: true,
      onlyIfEmpty: true,
      notify: true,
    });
  }

  const sessionsByGroup = new Map<
    string,
    Array<{ id: string; version: number; groupChatId: string; title: string; archived: boolean; updatedAt: number }>
  >();
  for (const snap of doc.recentGroupSessions ?? []) {
    if (!snap.groupChatId || !snap.sessionId) continue;
    const list = sessionsByGroup.get(snap.groupChatId) ?? [];
    if (!list.some((item) => item.id === snap.sessionId)) {
      list.push({
        id: snap.sessionId,
        version: 0,
        groupChatId: snap.groupChatId,
        title: snap.title ?? '',
        archived: false,
        updatedAt: snap.updatedAt ?? 0,
      });
    }
    sessionsByGroup.set(snap.groupChatId, list);

    setQueryCacheEntry(
      'groupChats.messages.page',
      stableQueryKey({ groupChatId: snap.groupChatId, groupSessionId: snap.sessionId, limit: 80 }),
      { items: snap.messages ?? [], hasMore: false },
      { hostScope: hostId, freshUntil: 0, fromOfflineDisk: true, onlyIfEmpty: true, notify: true },
    );
  }

  for (const [groupChatId, list] of sessionsByGroup.entries()) {
    setQueryCacheEntry('groupChats.sessions.list', stableQueryKey({ groupChatId, includeArchived: true }), list, {
      hostScope: hostId,
      freshUntil: 0,
      fromOfflineDisk: true,
      onlyIfEmpty: true,
      notify: true,
    });
  }
}
