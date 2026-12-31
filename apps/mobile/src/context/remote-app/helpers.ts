import type { AppStateStatus } from 'react-native';
import {
  normalizeMessageTriggerMeta,
  type MessageTriggerMeta,
  type MobileAppState,
  type MobileNetworkKind,
} from '@tidehand/remote-protocol';
import type { MobileChatMessage, MobileConversationItem } from '../../features/bots/botChatStore';
import type { MobileGroupSession } from '../../features/groups/groupChatStore';
import type { HostPoolProfile } from '../../features/hosts/hostPool';
import type { PairedHostCredential } from '../../transport/secureStore';

export const LANGUAGE_STORAGE_KEY = 'tidehand.mobile.language.v1';
export const COLD_START_META_TIMEOUT_MS = 1_500;
export const QUIET_START_GRACE_MS = 3_500;
export const FOREGROUND_QUIET_RECONNECT_MS = 3_500;

export function mapNetworkState(state: { isConnected?: boolean | null; type?: string | null }): MobileNetworkKind {
  const type = String(state.type ?? '').toUpperCase();
  if (state.isConnected === false || type === 'NONE') {
    return 'none';
  }
  if (type === 'WIFI' || type === 'ETHERNET') {
    return 'wifi';
  }
  if (type === 'CELLULAR') {
    return 'cellular';
  }
  return 'wifi';
}

/**
 * Debounces transient OS `'none'` network blips during foreground wake / Android
 * background restrictions and deduplicates redundant same-kind wake broadcasts
 * fired alongside `pool.onAppStateChange('active')`.
 */
export function createMobileNetworkTransitionFilter(options: {
  initialKind?: MobileNetworkKind;
  offlineDebounceMs?: number;
  wakeDedupeMs?: number;
  now?: () => number;
  onForward: (kind: MobileNetworkKind) => void;
}) {
  const offlineDebounceMs = options.offlineDebounceMs ?? 600;
  const wakeDedupeMs = options.wakeDedupeMs ?? 500;
  const now = options.now ?? Date.now;
  let lastForwardedKind: MobileNetworkKind | null = options.initialKind ?? null;
  let pendingOfflineTimer: ReturnType<typeof setTimeout> | null = null;
  let ignoreSameKindUntil = 0;

  return {
    noteForegroundWake(): void {
      ignoreSameKindUntil = now() + wakeDedupeMs;
    },
    handleNetworkKind(kind: MobileNetworkKind): { forwardedImmediately: boolean } {
      if (kind === 'none') {
        if (pendingOfflineTimer !== null || lastForwardedKind === 'none') {
          return { forwardedImmediately: false };
        }
        pendingOfflineTimer = setTimeout(() => {
          pendingOfflineTimer = null;
          lastForwardedKind = 'none';
          options.onForward('none');
        }, offlineDebounceMs);
        return { forwardedImmediately: false };
      }
      if (pendingOfflineTimer !== null) {
        clearTimeout(pendingOfflineTimer);
        pendingOfflineTimer = null;
      }
      if (kind === lastForwardedKind && now() < ignoreSameKindUntil) {
        return { forwardedImmediately: false };
      }
      lastForwardedKind = kind;
      options.onForward(kind);
      return { forwardedImmediately: true };
    },
    dispose(): void {
      if (pendingOfflineTimer !== null) {
        clearTimeout(pendingOfflineTimer);
        pendingOfflineTimer = null;
      }
    },
  };
}

/**
 * Filters Relay -> LAN upgrade candidates against `LanDiscoveryCoordinator`
 * rate-limit and per-endpoint failure backoff caches.
 */
export function resolveEligibleLanUpgradeCandidates(params: {
  hostId: string;
  preferredEndpoint?: string;
  dynamicLanHints?: readonly string[];
  profileDynamicLanHint?: string;
  credLanHint?: string;
  isHostRateLimited?: (hostId: string) => boolean;
  isEndpointBackedOff?: (hostId: string, endpoint: string) => boolean;
}): { primaryHint: string; candidates: string[] } | null {
  const preferred = params.preferredEndpoint?.trim();
  if (!preferred && params.isHostRateLimited?.(params.hostId)) {
    return null;
  }
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const raw of [preferred, ...(params.dynamicLanHints ?? []), params.profileDynamicLanHint, params.credLanHint]) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed || seen.has(trimmed)) continue;
    if (params.isEndpointBackedOff?.(params.hostId, trimmed)) continue;
    seen.add(trimmed);
    candidates.push(trimmed);
  }
  if (candidates.length === 0) return null;
  return { primaryHint: candidates[0]!, candidates };
}

export function toCacheableMessages(
  messages: readonly MobileChatMessage[],
): Array<{ id: string; role: 'user' | 'assistant'; text: string; createdAt: number; trigger?: MessageTriggerMeta }> {
  const out: Array<{
    id: string;
    role: 'user' | 'assistant';
    text: string;
    createdAt: number;
    trigger?: MessageTriggerMeta;
  }> = [];
  for (const m of messages) {
    if (m.outboxEntryId) continue;
    if (m.role === 'user' || m.role === 'assistant') {
      const normalizedTrigger = normalizeMessageTriggerMeta(m.trigger);
      out.push({
        id: m.id,
        role: m.role,
        text: m.text,
        createdAt: m.createdAt,
        ...(normalizedTrigger ? { trigger: normalizedTrigger } : {}),
      });
    }
  }
  return out;
}

export function mergeOlderMessages(
  older: readonly MobileChatMessage[],
  existing: readonly MobileChatMessage[],
): MobileChatMessage[] {
  const seen = new Set(existing.map((m) => m.id));
  const prefix = older.filter((m) => !seen.has(m.id));
  return [...prefix, ...existing];
}

export function isActiveStatus(status: string | undefined): boolean {
  return status === 'running' || status === 'queued' || status === 'preparing';
}

export function mapAppState(state: AppStateStatus): MobileAppState {
  if (state === 'active') return 'active';
  if (state === 'inactive') return 'inactive';
  return 'background';
}

export function credToProfile(cred: PairedHostCredential, order: number): HostPoolProfile {
  return {
    hostId: cred.hostId,
    alias: cred.hostName || cred.hostId,
    hostPubKey: cred.hostPubKey,
    relayUrl: cred.relayUrl,
    lanHint: cred.lanHint,
    order,
  };
}

function areRuntimeSummariesEqual(
  a: MobileConversationItem['runtimeSummary'],
  b: MobileConversationItem['runtimeSummary'],
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.state === b.state &&
    a.queuedCount === b.queuedCount &&
    a.pendingAttentionCount === b.pendingAttentionCount &&
    a.unreadDone === b.unreadDone &&
    a.hasUnreadMessage === b.hasUnreadMessage &&
    a.readCursorAt === b.readCursorAt &&
    a.contextPercent === b.contextPercent &&
    a.planMode === b.planMode &&
    a.pinned === b.pinned &&
    a.lastError === b.lastError &&
    a.lastErrorAt === b.lastErrorAt
  );
}

export function areBotConversationsEqual(
  existing: readonly MobileConversationItem[] | undefined,
  incoming: readonly MobileConversationItem[],
): boolean {
  return Boolean(
    existing &&
      existing.length === incoming.length &&
      existing.every(
        (row, idx) =>
          row.id === incoming[idx]?.id &&
          row.botId === incoming[idx]?.botId &&
          row.title === incoming[idx]?.title &&
          row.updatedAt === incoming[idx]?.updatedAt &&
          row.version === incoming[idx]?.version &&
          row.archived === incoming[idx]?.archived &&
          row.pinned === incoming[idx]?.pinned &&
          row.planMode === incoming[idx]?.planMode &&
          JSON.stringify(row.modelOverride ?? null) === JSON.stringify(incoming[idx]?.modelOverride ?? null) &&
          areRuntimeSummariesEqual(row.runtimeSummary, incoming[idx]?.runtimeSummary),
      ),
  );
}

export function areGroupSessionsEqual(
  existing: readonly MobileGroupSession[] | undefined,
  incoming: readonly MobileGroupSession[],
): boolean {
  return Boolean(
    existing &&
      existing.length === incoming.length &&
      existing.every(
        (row, idx) =>
          row.id === incoming[idx]?.id &&
          row.groupChatId === incoming[idx]?.groupChatId &&
          row.title === incoming[idx]?.title &&
          row.updatedAt === incoming[idx]?.updatedAt &&
          row.lastReadAt === incoming[idx]?.lastReadAt &&
          row.archived === incoming[idx]?.archived &&
          row.pinned === incoming[idx]?.pinned &&
          areRuntimeSummariesEqual(row.runtimeSummary, incoming[idx]?.runtimeSummary),
      ),
  );
}

export const DEFAULT_MODEL_CATALOG_CACHE_TTL_MS = 45_000;

export interface HostAccessRevisionCache<TValue> {
  get(hostId: string): TValue | undefined;
  set(hostId: string, value: TValue, capturedRevision: string): boolean;
  invalidateHost(hostId: string): void;
  clear(): void;
}

/**
 * Monotonic per-host access-revision tracker for Mobile.
 * Bumping immediately on host revocation, removal, disconnect, ACL change, or host switch
 * ensures cached model catalogs are partitioned by generation, bounded by TTL, and stale
 * in-flight fetches never resurrect data for a revoked or switched host.
 */
export function createHostAccessRevisionTracker(now: () => number = Date.now) {
  let globalRevision = 1;
  const hostState = new Map<string, { revision: number; revoked: boolean }>();

  function getRevision(hostId: string): string {
    const entry = hostState.get(hostId);
    if (!entry) return '0:active';
    return `${entry.revision}:${entry.revoked ? 'revoked' : 'active'}`;
  }

  function isRevoked(hostId: string): boolean {
    return hostState.get(hostId)?.revoked === true;
  }

  function isCurrent(hostId: string, capturedRevision: string): boolean {
    if (!hostId || isRevoked(hostId)) return false;
    return getRevision(hostId) === capturedRevision;
  }

  function bumpHost(hostId: string): string {
    if (!hostId) return '0:active';
    const prev = hostState.get(hostId);
    globalRevision += 1;
    hostState.set(hostId, {
      revision: (prev?.revision ?? 0) + 1,
      revoked: prev?.revoked ?? false,
    });
    return getRevision(hostId);
  }

  function markRevoked(hostId: string): string {
    if (!hostId) return '0:revoked';
    const prev = hostState.get(hostId);
    globalRevision += 1;
    hostState.set(hostId, {
      revision: (prev?.revision ?? 0) + 1,
      revoked: true,
    });
    return getRevision(hostId);
  }

  function markActive(hostId: string): string {
    if (!hostId) return '0:active';
    const prev = hostState.get(hostId);
    globalRevision += 1;
    hostState.set(hostId, {
      revision: (prev?.revision ?? 0) + 1,
      revoked: false,
    });
    return getRevision(hostId);
  }

  function createCatalogCache<TValue>(
    ttlMs: number = DEFAULT_MODEL_CATALOG_CACHE_TTL_MS,
  ): HostAccessRevisionCache<TValue> {
    const cache = new Map<string, { revision: string; value: TValue; storedAt: number }>();
    return {
      get(hostId: string): TValue | undefined {
        if (!hostId || isRevoked(hostId)) {
          cache.delete(hostId);
          return undefined;
        }
        const row = cache.get(hostId);
        if (!row) return undefined;
        if (row.revision !== getRevision(hostId) || now() - row.storedAt >= ttlMs) {
          cache.delete(hostId);
          return undefined;
        }
        return row.value;
      },
      set(hostId: string, value: TValue, capturedRevision: string): boolean {
        if (!isCurrent(hostId, capturedRevision)) {
          cache.delete(hostId);
          return false;
        }
        cache.set(hostId, { revision: capturedRevision, value, storedAt: now() });
        return true;
      },
      invalidateHost(hostId: string): void {
        cache.delete(hostId);
      },
      clear(): void {
        cache.clear();
      },
    };
  }

  return {
    getGlobalRevision: () => globalRevision,
    getRevision,
    isRevoked,
    isCurrent,
    bumpHost,
    markRevoked,
    markActive,
    createCatalogCache,
  };
}

export type HostAccessRevisionTracker = ReturnType<typeof createHostAccessRevisionTracker>;

/**
 * Detaches a tracked host session from `connectionsByHost` before closing it intentionally
 * (foreground rebuild, network switch, connection replacement, revocation, or unpair), so
 * synchronous `onClosed` callbacks never misreport intentional teardown as an unexpected drop.
 */
export function detachActiveHostConnection<TConn extends { close(code?: number, reason?: string): void }>(params: {
  hostId: string;
  connectionsByHost: Map<string, TConn>;
  expectedConn?: TConn;
  hostAccessRevisions: HostAccessRevisionTracker;
  modelCatalogCache: { invalidateHost(hostId: string): void };
  reason: string;
  code?: number;
}): boolean {
  const existing = params.connectionsByHost.get(params.hostId);
  if (!existing) return false;
  if (params.expectedConn !== undefined && existing !== params.expectedConn) return false;
  params.hostAccessRevisions.bumpHost(params.hostId);
  params.modelCatalogCache.invalidateHost(params.hostId);
  params.connectionsByHost.delete(params.hostId);
  existing.close(params.code ?? 1000, params.reason);
  return true;
}

/**
 * Loads a BOT's active session snapshot during host hydration, returning `null` on transport or RPC
 * failure so callers never wipe previously loaded conversation lists with an empty array.
 */
export async function tryLoadFirstBotSnapshot<TResult>(
  loadBotSnapshot: (botId: string) => Promise<TResult>,
  botId: string,
): Promise<TResult | null> {
  try {
    return await loadBotSnapshot(botId);
  } catch {
    return null;
  }
}

/**
 * Resolves the ETag conditional-fetch parameters for `conversations.openBot`
 * only when the candidate session already has projected messages in memory.
 */
export function resolveOpenBotEtagOptions(params: {
  requestedSessionId?: string;
  activeSessionId?: string;
  sessions: readonly { id: string; archived?: boolean; purpose?: string }[];
  pageEtags: ReadonlyMap<string, string>;
  messagesBySession: Readonly<Record<string, readonly unknown[] | undefined>>;
}): { ifNoneMatch: string; ifNoneMatchSessionId: string } | undefined {
  const candidateSessionId =
    params.requestedSessionId ??
    params.activeSessionId ??
    params.sessions.find((c) => !c.archived && (!c.purpose || c.purpose === 'chat'))?.id ??
    params.sessions.find((c) => !c.archived)?.id ??
    params.sessions[0]?.id;
  if (!candidateSessionId) return undefined;
  if ((params.messagesBySession[candidateSessionId]?.length ?? 0) === 0) return undefined;
  const etag = params.pageEtags.get(candidateSessionId);
  return etag ? { ifNoneMatch: etag, ifNoneMatchSessionId: candidateSessionId } : undefined;
}

export function persistOpenedBotSnapshots(params: {
  hostId?: string;
  botId: string;
  convs: readonly { id: string; title?: string; updatedAt?: number; pinned?: boolean; archived?: boolean }[];
  targetId?: string;
  messages?: readonly MobileChatMessage[];
  runPageCacheWrite: (hostId: string, op: () => Promise<void>) => void;
  saveBotConversations: (hostId: string) => Promise<void>;
  saveSessionSnapshot: (
    hostId: string,
    snap: {
      botId: string;
      sessionId: string;
      title?: string;
      lastSeq: number;
      updatedAt: number;
      messages: ReturnType<typeof toCacheableMessages>;
    },
  ) => Promise<void>;
}): void {
  const { hostId, botId, convs, targetId, messages, runPageCacheWrite } = params;
  if (!hostId) return;
  if (convs.length > 0) {
    runPageCacheWrite(hostId, () => params.saveBotConversations(hostId));
  }
  if (targetId && messages) {
    const target = convs.find((c) => c.id === targetId);
    runPageCacheWrite(hostId, () =>
      params.saveSessionSnapshot(hostId, {
        botId,
        sessionId: targetId,
        title: target?.title,
        lastSeq: messages.at(-1)?.seq ?? 0,
        updatedAt: Date.now(),
        messages: toCacheableMessages(messages),
      }),
    );
  }
}

export function mergeHydratedPausedQueuedRuns(
  prev: Record<string, Array<{ runId: string; text: string; restorePaused?: boolean; userPaused?: boolean }>>,
  incomingBySession: ReadonlyMap<
    string,
    Array<{ runId: string; text: string; restorePaused?: boolean; userPaused?: boolean }>
  >,
  reconciledSessionIds?: Iterable<string>,
): Record<string, Array<{ runId: string; text: string; restorePaused?: boolean; userPaused?: boolean }>> {
  const sessionsToReconcile = new Set<string>(incomingBySession.keys());
  if (reconciledSessionIds) {
    for (const sid of reconciledSessionIds) {
      if (sid) sessionsToReconcile.add(sid);
    }
  }
  if (sessionsToReconcile.size === 0) return prev;

  let anyChanged = false;
  const next = { ...prev };
  for (const sid of sessionsToReconcile) {
    const existing = prev[sid] ?? [];
    const incoming = incomingBySession.get(sid) ?? [];
    const incomingIds = new Set(incoming.map((entry) => entry.runId));
    const prevById = new Map(existing.map((entry) => [entry.runId, entry]));

    let sessionChanged = false;
    const reconciled: Array<{ runId: string; text: string; restorePaused?: boolean; userPaused?: boolean }> = [];
    const seenIds = new Set<string>();
    for (const entry of existing) {
      if ((entry.restorePaused || entry.userPaused) && !incomingIds.has(entry.runId)) {
        sessionChanged = true;
        continue;
      }
      reconciled.push(entry);
      seenIds.add(entry.runId);
    }

    for (const entry of incoming) {
      const prevEntry = prevById.get(entry.runId);
      const mergedEntry = {
        runId: entry.runId,
        text: entry.text || prevEntry?.text || '',
        ...(entry.restorePaused ? { restorePaused: true } : {}),
        ...(entry.userPaused ? { userPaused: true } : {}),
      };
      if (seenIds.has(entry.runId)) {
        const idx = reconciled.findIndex((item) => item.runId === entry.runId);
        if (
          idx >= 0 &&
          (reconciled[idx]!.text !== mergedEntry.text ||
            reconciled[idx]!.restorePaused !== mergedEntry.restorePaused ||
            reconciled[idx]!.userPaused !== mergedEntry.userPaused)
        ) {
          reconciled[idx] = mergedEntry;
          sessionChanged = true;
        }
      } else {
        reconciled.push(mergedEntry);
        seenIds.add(entry.runId);
        sessionChanged = true;
      }
    }

    if (sessionChanged) {
      next[sid] = reconciled;
      anyChanged = true;
    }
  }
  return anyChanged ? next : prev;
}
