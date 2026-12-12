import { resolveBotAvatar, resolveFlowAvatar } from '@tidehand/avatar-kit';
import {
  normalizeMessageTriggerMeta,
  RemoteProtocolError,
  type CachedBotSkeleton,
  type CachedConversationMeta,
  type CachedFlowSkeleton,
  type CachedGroupSessionSnapshot,
  type MessageTriggerMeta,
  type WorkspaceFrameCache,
} from '@tidehand/remote-protocol';

const MAX_PAGE_CACHE_ENTRIES_PER_HOST = 64;
const DEFAULT_PAGE_LIMIT = 50;

interface CachedPageEntry {
  etag: string;
  page: Record<string, unknown>;
  updatedAt: number;
}

export interface PreparedEtagInvoke {
  outgoingInput: Record<string, unknown>;
  injectedEtag: boolean;
  limit: number;
}

export interface ReconciledEtagInvoke<T> {
  value: T;
  hydratedFrom304?: boolean;
  needsFullPageFallback?: {
    botId: string;
    sessionId: string;
    limit: number;
  };
}

function normalizeLimit(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw)
    ? Math.max(1, Math.min(200, Math.floor(raw)))
    : DEFAULT_PAGE_LIMIT;
}

function pageCacheKey(botId: string, sessionId: string, limit: number): string {
  return `${botId}\u0000${sessionId}\u0000${limit}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * Per-host bounded LRU ETag + page cache used by DesktopRemoteClientPool so
 * `conversations.page` and `conversations.openBot` automatically negotiate 304
 * (`unchanged` / `pageUnchanged`) responses over Relay while returning complete
 * page payloads to renderer consumers.
 */
export function createRemoteConversationEtagCache(now: () => number = Date.now) {
  const pagesByHost = new Map<string, Map<string, CachedPageEntry>>();
  const lastActiveSessionByHost = new Map<string, Map<string, string>>();

  function getHostPageMap(hostId: string): Map<string, CachedPageEntry> {
    let map = pagesByHost.get(hostId);
    if (!map) {
      map = new Map<string, CachedPageEntry>();
      pagesByHost.set(hostId, map);
    }
    return map;
  }

  function touchPageEntry(hostId: string, key: string): CachedPageEntry | undefined {
    const map = pagesByHost.get(hostId);
    if (!map) return undefined;
    const entry = map.get(key);
    if (!entry) return undefined;
    // Refresh LRU order.
    map.delete(key);
    map.set(key, entry);
    return entry;
  }

  function storePageEntry(hostId: string, key: string, etag: string, page: Record<string, unknown>): void {
    const map = getHostPageMap(hostId);
    map.delete(key);
    map.set(key, { etag, page, updatedAt: now() });
    while (map.size > MAX_PAGE_CACHE_ENTRIES_PER_HOST) {
      const oldest = map.keys().next();
      if (oldest.done) break;
      map.delete(oldest.value);
    }
  }

  function setLastActiveSession(hostId: string, botId: string, sessionId: string): void {
    let map = lastActiveSessionByHost.get(hostId);
    if (!map) {
      map = new Map<string, string>();
      lastActiveSessionByHost.set(hostId, map);
    }
    map.set(botId, sessionId);
  }

  function prepareInvoke(hostId: string, action: string, input: Record<string, unknown>): PreparedEtagInvoke {
    const limit = normalizeLimit(input.limit);
    if (
      action === 'conversations.page' &&
      input.beforeSeq === undefined &&
      typeof input.botId === 'string' &&
      input.botId.trim() &&
      typeof input.sessionId === 'string' &&
      input.sessionId.trim() &&
      typeof input.ifNoneMatch !== 'string'
    ) {
      const botId = input.botId.trim();
      const sessionId = input.sessionId.trim();
      const cached = touchPageEntry(hostId, pageCacheKey(botId, sessionId, limit));
      if (cached) {
        return {
          outgoingInput: { ...input, ifNoneMatch: cached.etag },
          injectedEtag: true,
          limit,
        };
      }
    }

    if (
      action === 'conversations.openBot' &&
      typeof input.botId === 'string' &&
      input.botId.trim() &&
      typeof input.ifNoneMatch !== 'string'
    ) {
      const botId = input.botId.trim();
      const candidateSessionId =
        typeof input.sessionId === 'string' && input.sessionId.trim()
          ? input.sessionId.trim()
          : lastActiveSessionByHost.get(hostId)?.get(botId);
      if (candidateSessionId) {
        const cached = touchPageEntry(hostId, pageCacheKey(botId, candidateSessionId, limit));
        if (cached) {
          return {
            outgoingInput: {
              ...input,
              ifNoneMatch: cached.etag,
              ifNoneMatchSessionId: candidateSessionId,
            },
            injectedEtag: true,
            limit,
          };
        }
      }
    }

    return { outgoingInput: input, injectedEtag: false, limit };
  }

  function reconcileResult<T>(
    hostId: string,
    action: string,
    input: Record<string, unknown>,
    result: T,
    prepared: PreparedEtagInvoke,
  ): ReconciledEtagInvoke<T> {
    if (
      action === 'conversations.page' &&
      input.beforeSeq === undefined &&
      typeof input.botId === 'string' &&
      typeof input.sessionId === 'string' &&
      isPlainRecord(result)
    ) {
      const botId = input.botId.trim();
      const sessionId = input.sessionId.trim();
      const key = pageCacheKey(botId, sessionId, prepared.limit);
      if (result.unchanged === true) {
        if (!prepared.injectedEtag) {
          return { value: result };
        }
        const cached = touchPageEntry(hostId, key);
        if (cached) {
          return { value: cached.page as T, hydratedFrom304: true };
        }
        return {
          value: result,
          needsFullPageFallback: { botId, sessionId, limit: prepared.limit },
        };
      }
      if (typeof result.etag === 'string' && result.etag && Array.isArray(result.items)) {
        storePageEntry(hostId, key, result.etag, result);
      }
      return { value: result };
    }

    if (action === 'conversations.openBot' && typeof input.botId === 'string' && isPlainRecord(result)) {
      const botId = input.botId.trim();
      const activeSessionId =
        typeof result.activeSessionId === 'string' && result.activeSessionId.trim()
          ? result.activeSessionId.trim()
          : undefined;
      if (activeSessionId) {
        setLastActiveSession(hostId, botId, activeSessionId);
      }
      const etag = typeof result.etag === 'string' && result.etag ? result.etag : undefined;
      if (result.pageUnchanged === true && activeSessionId) {
        if (!prepared.injectedEtag) {
          return { value: result };
        }
        const cached = touchPageEntry(hostId, pageCacheKey(botId, activeSessionId, prepared.limit));
        if (cached) {
          return {
            value: {
              ...result,
              etag: cached.etag,
              page: cached.page,
            } as T,
            hydratedFrom304: true,
          };
        }
        return {
          value: result,
          needsFullPageFallback: { botId, sessionId: activeSessionId, limit: prepared.limit },
        };
      }
      if (activeSessionId && etag && isPlainRecord(result.page) && Array.isArray(result.page.items)) {
        const pageWithEtag = typeof result.page.etag === 'string' ? result.page : { ...result.page, etag };
        storePageEntry(hostId, pageCacheKey(botId, activeSessionId, prepared.limit), etag, pageWithEtag);
      }
      return { value: result };
    }

    return { value: result };
  }

  function clearHost(hostId: string): void {
    pagesByHost.delete(hostId);
    lastActiveSessionByHost.delete(hostId);
  }

  return {
    prepareInvoke,
    reconcileResult,
    clearHost,
  };
}

function toCachedConversationList(botId: string, rawSessions: unknown): CachedConversationMeta[] {
  if (!Array.isArray(rawSessions)) return [];
  const out: CachedConversationMeta[] = [];
  for (const raw of rawSessions) {
    if (!isPlainRecord(raw) || typeof raw.id !== 'string' || !raw.id) continue;
    out.push({
      id: raw.id,
      botId: typeof raw.botId === 'string' && raw.botId ? raw.botId : botId,
      title: typeof raw.title === 'string' ? raw.title : '',
      ...(typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? { updatedAt: raw.updatedAt } : {}),
      ...(typeof raw.pinned === 'boolean' ? { pinned: raw.pinned } : {}),
      ...(typeof raw.archived === 'boolean' ? { archived: raw.archived } : {}),
    });
  }
  return out;
}

function extractSessionMessagesForCache(
  items: unknown,
  fallbackTimestamp: number,
): {
  messages: Array<{
    id: string;
    role: 'user' | 'assistant';
    text: string;
    createdAt: number;
    trigger?: MessageTriggerMeta;
  }>;
  lastSeq: number;
} {
  if (!Array.isArray(items)) return { messages: [], lastSeq: 0 };
  const messages: Array<{
    id: string;
    role: 'user' | 'assistant';
    text: string;
    createdAt: number;
    trigger?: MessageTriggerMeta;
  }> = [];
  let maxSeq = 0;
  for (const raw of items) {
    if (!isPlainRecord(raw)) continue;
    if (typeof raw.seq === 'number' && Number.isFinite(raw.seq) && raw.seq > maxSeq) {
      maxSeq = raw.seq;
    }
    if ((raw.role === 'user' || raw.role === 'assistant') && typeof raw.text === 'string') {
      const trigger = normalizeMessageTriggerMeta(raw.trigger);
      messages.push({
        id: typeof raw.id === 'string' ? raw.id : '',
        role: raw.role,
        text: raw.text,
        createdAt:
          typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : fallbackTimestamp,
        ...(trigger ? { trigger } : {}),
      });
    }
  }
  return { messages, lastSeq: maxSeq > 0 ? maxSeq : messages.length };
}

function extractGroupMessagesForCache(
  items: unknown,
  fallbackTimestamp: number,
): CachedGroupSessionSnapshot['messages'] {
  if (!Array.isArray(items)) return [];
  const messages: CachedGroupSessionSnapshot['messages'] = [];
  for (const raw of items) {
    if (!isPlainRecord(raw) || typeof raw.id !== 'string' || typeof raw.text !== 'string') continue;
    const seq = typeof raw.seq === 'number' && Number.isFinite(raw.seq) ? raw.seq : messages.length + 1;
    const senderRaw = isPlainRecord(raw.sender) ? raw.sender : undefined;
    const kind =
      senderRaw?.kind === 'user' || senderRaw?.kind === 'bot' || senderRaw?.kind === 'system'
        ? senderRaw.kind
        : 'system';
    messages.push({
      id: raw.id,
      seq,
      sender: {
        kind,
        ...(typeof senderRaw?.botId === 'string' ? { botId: senderRaw.botId } : {}),
        displayName: typeof senderRaw?.displayName === 'string' ? senderRaw.displayName : '',
      },
      text: raw.text,
      createdAt:
        typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : fallbackTimestamp,
    });
  }
  return messages;
}

/**
 * Opportunistically persists remote read results into `WorkspaceFrameCache` for
 * offline read-only fallback and cold-start / host-switch SWR hydration.
 */
export function toCachedBotSkeletons(raw: unknown): CachedBotSkeleton[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Array<Record<string, unknown>>)
    .filter((b) => typeof b.id === 'string' && typeof b.name === 'string')
    .map((b) => ({
      id: String(b.id),
      name: String(b.name),
      ...(typeof b.role === 'string' ? { role: b.role } : {}),
      ...(typeof b.dedicatedPrincipalId === 'string' ? { dedicatedPrincipalId: b.dedicatedPrincipalId } : {}),
      ...(typeof b.avatarColor === 'string' ? { avatarColor: b.avatarColor } : {}),
      avatar: resolveBotAvatar({ id: String(b.id), avatar: b.avatar }),
      ...(typeof b.groupId === 'string' && b.groupId ? { groupId: b.groupId } : {}),
      ...(typeof b.archived === 'boolean' ? { archived: b.archived } : {}),
      ...(typeof b.updatedAt === 'number' ? { updatedAt: b.updatedAt } : {}),
    }));
}

export function toCachedFlowSkeletons(raw: unknown): CachedFlowSkeleton[] {
  if (!Array.isArray(raw)) return [];
  return (raw as Array<Record<string, unknown>>)
    .filter((t) => typeof t.id === 'string' && typeof t.name === 'string')
    .map((t) => ({
      id: String(t.id),
      name: String(t.name),
      ...(typeof t.goal === 'string' ? { goal: t.goal } : {}),
      avatar: resolveFlowAvatar({ id: String(t.id), avatar: t.avatar }),
      ...(typeof t.groupId === 'string' && t.groupId ? { groupId: t.groupId } : {}),
      ...(typeof t.archived === 'boolean' ? { archived: t.archived } : {}),
      ...(typeof t.paused === 'boolean' ? { paused: t.paused } : {}),
      ...(typeof t.updatedAt === 'number' ? { updatedAt: t.updatedAt } : {}),
    }));
}

export async function persistRemoteCacheSlice(
  workspaceCache: WorkspaceFrameCache,
  hostId: string,
  action: string,
  input: Record<string, unknown>,
  result: unknown,
  now: () => number = Date.now,
  persistOptions?: { skipSessionSnapshot?: boolean },
): Promise<void> {
  try {
    if (action === 'bots.list' && Array.isArray(result)) {
      await workspaceCache.saveSkeleton(hostId, { bots: toCachedBotSkeletons(result) });
      return;
    }

    if (action === 'flows.list' && Array.isArray(result)) {
      await workspaceCache.saveSkeleton(hostId, { flows: toCachedFlowSkeletons(result) });
      return;
    }

    if (action === 'conversations.list' && typeof input.botId === 'string' && input.botId.trim()) {
      const botId = input.botId.trim();
      const conversations = toCachedConversationList(botId, result);
      await workspaceCache.saveBotConversations(hostId, { [botId]: conversations });
      return;
    }

    if (
      action === 'conversations.page' &&
      input.beforeSeq === undefined &&
      typeof input.sessionId === 'string' &&
      input.sessionId.trim() &&
      isPlainRecord(result) &&
      result.unchanged !== true &&
      Array.isArray(result.items)
    ) {
      const ts = now();
      const { messages, lastSeq } = extractSessionMessagesForCache(result.items, ts);
      await workspaceCache.saveSessionSnapshot(hostId, {
        botId: typeof input.botId === 'string' ? input.botId : '',
        sessionId: input.sessionId.trim(),
        lastSeq,
        updatedAt: ts,
        messages,
      });
      return;
    }

    if (
      action === 'conversations.openBot' &&
      typeof input.botId === 'string' &&
      input.botId.trim() &&
      isPlainRecord(result)
    ) {
      const botId = input.botId.trim();
      const conversations = toCachedConversationList(botId, result.sessions);
      if (Array.isArray(result.sessions)) {
        await workspaceCache.saveBotConversations(hostId, { [botId]: conversations });
      }
      if (persistOptions?.skipSessionSnapshot) {
        return;
      }
      const activeSessionId =
        typeof result.activeSessionId === 'string' && result.activeSessionId.trim()
          ? result.activeSessionId.trim()
          : undefined;
      if (activeSessionId && isPlainRecord(result.page) && Array.isArray(result.page.items)) {
        const ts = now();
        const { messages, lastSeq } = extractSessionMessagesForCache(result.page.items, ts);
        const matched = conversations.find((c) => c.id === activeSessionId);
        await workspaceCache.saveSessionSnapshot(hostId, {
          botId,
          sessionId: activeSessionId,
          ...(matched?.title ? { title: matched.title } : {}),
          lastSeq,
          updatedAt: ts,
          messages,
        });
      }
      return;
    }

    if (
      action === 'groupChats.messages.page' &&
      input.beforeSeq === undefined &&
      typeof input.groupChatId === 'string' &&
      input.groupChatId.trim() &&
      typeof input.groupSessionId === 'string' &&
      input.groupSessionId.trim() &&
      isPlainRecord(result) &&
      Array.isArray(result.items)
    ) {
      const ts = now();
      const messages = extractGroupMessagesForCache(result.items, ts);
      await workspaceCache.saveGroupSessionSnapshot(hostId, {
        groupChatId: input.groupChatId.trim(),
        sessionId: input.groupSessionId.trim(),
        updatedAt: ts,
        messages,
      });
    }
  } catch {
    // Ignore non-fatal cache write errors.
  }
}

export type RemoteConversationEtagCache = ReturnType<typeof createRemoteConversationEtagCache>;

const CACHE_PERSISTED_ACTIONS = new Set([
  'bots.list',
  'flows.list',
  'conversations.list',
  'conversations.page',
  'conversations.openBot',
  'groupChats.messages.page',
]);

/**
 * Executes a remote host RPC with transparent ETag 304 negotiation, epoch/session
 * cache fencing (preventing in-flight responses from resurrecting wiped or stale-ACL
 * caches), and opportunistic encrypted disk persistence.
 */
export async function invokeHostWithConversationCache<T>(params: {
  hostId: string;
  action: string;
  input: Record<string, unknown>;
  invokeRpc: (action: string, input: Record<string, unknown>) => Promise<unknown>;
  etagCache: RemoteConversationEtagCache;
  workspaceCache: WorkspaceFrameCache;
  isHostRegistered: () => boolean;
  isFenceIntact: () => boolean;
  now?: () => number;
}): Promise<T> {
  const { hostId, action, input, invokeRpc, etagCache, workspaceCache, isHostRegistered, isFenceIntact } = params;
  const now = params.now ?? Date.now;
  const prepared = etagCache.prepareInvoke(hostId, action, input);
  const rawResult = (await invokeRpc(action, prepared.outgoingInput)) as T;
  if (!isHostRegistered()) {
    throw new RemoteProtocolError('HOST_OFFLINE', { hostId });
  }
  if (!isFenceIntact()) {
    return rawResult;
  }

  const reconciled = etagCache.reconcileResult(hostId, action, input, rawResult, prepared);
  let result: unknown = reconciled.value;
  let skipSessionSnapshot = Boolean(reconciled.hydratedFrom304);
  if (reconciled.needsFullPageFallback) {
    const fb = reconciled.needsFullPageFallback;
    const freshPage = (await invokeRpc('conversations.page', {
      botId: fb.botId,
      sessionId: fb.sessionId,
      limit: fb.limit,
    })) as Record<string, unknown>;
    if (!isHostRegistered()) {
      throw new RemoteProtocolError('HOST_OFFLINE', { hostId });
    }
    if (action === 'conversations.page') {
      result = freshPage;
    } else if (action === 'conversations.openBot' && isPlainRecord(result)) {
      result = { ...result, page: freshPage, pageUnchanged: false };
    }
    if (!isFenceIntact()) {
      return result as T;
    }
    skipSessionSnapshot = false;
    etagCache.reconcileResult(
      hostId,
      'conversations.page',
      { botId: fb.botId, sessionId: fb.sessionId, limit: fb.limit },
      freshPage,
      { outgoingInput: {}, injectedEtag: false, limit: fb.limit },
    );
  }

  if (
    isFenceIntact() &&
    !(action === 'conversations.page' && skipSessionSnapshot) &&
    CACHE_PERSISTED_ACTIONS.has(action)
  ) {
    void persistRemoteCacheSlice(workspaceCache, hostId, action, input, result, now, { skipSessionSnapshot });
  }
  return result as T;
}
