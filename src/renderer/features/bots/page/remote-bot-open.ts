import { createEffect, createSignal, onCleanup } from 'solid-js';
import type { ControlActionRecord } from '../../../../shared/host';
import { createHostQuery, desktopBridge, invoke, subscribeHostInvalidation } from '../../../app/host';
import { getQueryCacheHostScope, setQueryCacheEntry, stableQueryKey } from '../../../app/query-cache';
import { shouldRefreshForScopes } from '../../../app/query-stabilizer';
import type { RemoteContextValue } from '../../../app/remote-context';
import type { Conversation, ConversationPage, TurnChangeSetSummary } from '../live-types';

const OPEN_BOT_FRESH_WINDOW_MS = 1_500;
const DEFAULT_OPEN_BOT_LIMIT = 50;
const OPEN_BOT_INVALIDATION_SCOPES = ['messages', 'bot_sessions'] as const;

interface OpenBotResponse {
  sessions?: unknown[];
  activeSessionId?: string | null;
  page?: { items?: unknown[]; nextBeforeSeq?: number; hasMore?: boolean; etag?: string } | null;
  pageUnchanged?: boolean;
  etag?: string;
  activeRuns?: unknown[];
  latestFailedRun?: unknown;
  turnChanges?: unknown[];
  controlActions?: unknown[];
}

export interface RemoteBotOpenOptions {
  botId: () => string;
  sessionId: () => string | undefined;
  isRemote: () => boolean;
  activeHostId: () => string | undefined;
  supportsDeltaSync: () => boolean;
  isOnline?: () => boolean;
}

/**
 * Coordinates a single 1-RTT `conversations.openBot` composite fetch when opening
 * a BOT on a `delta-sync-v1` remote host. Uses synchronous `settledKey` tracking
 * so `inFlight()` is already `true` on frame 0 (preventing duplicate serial RPCs
 * from child `createHostQuery` hooks regardless of effect flush order), then seeds
 * `query-cache.ts` for sessions, active message page, turn changes, and control
 * actions so all slices adopt the hydrated payload in one round-trip.
 */
export function createRemoteBotOpenHydrator(options: RemoteBotOpenOptions) {
  const [settledKey, setSettledKey] = createSignal<string | undefined>(undefined);
  let lastRequestVersion = 0;
  let activeInFlightKey: string | undefined;

  const cancelInFlightHydration = () => {
    if (!activeInFlightKey) return;
    ++lastRequestVersion;
    const cancelledKey = activeInFlightKey;
    activeInFlightKey = undefined;
    setSettledKey(cancelledKey);
  };

  const unsubInvalidation = subscribeHostInvalidation((scopes) => {
    if (!scopes || scopes.length === 0 || shouldRefreshForScopes(OPEN_BOT_INVALIDATION_SCOPES, { scopes })) {
      cancelInFlightHydration();
    }
  });
  const unsubBridge = desktopBridge()?.subscribe((event) => {
    if (shouldRefreshForScopes(OPEN_BOT_INVALIDATION_SCOPES, event)) {
      cancelInFlightHydration();
    }
  });

  onCleanup(() => {
    ++lastRequestVersion;
    activeInFlightKey = undefined;
    unsubInvalidation();
    unsubBridge?.();
  });

  const targetKey = () => {
    if (!desktopBridge()) return undefined;
    if (!options.isRemote() || !options.supportsDeltaSync()) return undefined;
    if (options.isOnline && !options.isOnline()) return undefined;
    const hostId = options.activeHostId();
    const botId = options.botId();
    const sessionId = options.sessionId();
    if (!hostId || !botId || sessionId === 'new') return undefined;
    return `${hostId}\u0000${botId}\u0000${sessionId ?? ''}`;
  };

  const inFlight = () => {
    const key = targetKey();
    return key !== undefined && settledKey() !== key;
  };

  createEffect(
    () => targetKey(),
    (key) => {
      const version = ++lastRequestVersion;
      if (!key) {
        activeInFlightKey = undefined;
        return;
      }
      const [hostId, botId, sessionPart] = key.split('\u0000');
      if (!hostId || !botId) {
        activeInFlightKey = undefined;
        setSettledKey(key);
        return;
      }
      activeInFlightKey = key;
      const sessionId = sessionPart || undefined;

      const input = {
        botId,
        ...(sessionId ? { sessionId } : {}),
        includeArchived: true,
        limit: DEFAULT_OPEN_BOT_LIMIT,
      };

      void invoke<OpenBotResponse>('conversations.openBot', input)
        .then((res) => {
          if (version !== lastRequestVersion) return;
          if (getQueryCacheHostScope() !== hostId) return;
          const freshUntil = Date.now() + OPEN_BOT_FRESH_WINDOW_MS;
          const sessions = Array.isArray(res?.sessions) ? res.sessions : [];
          setQueryCacheEntry('conversations.list', stableQueryKey({ botId, includeArchived: true }), sessions, {
            hostScope: hostId,
            freshUntil,
            notify: true,
          });

          const activeSessionId =
            typeof res?.activeSessionId === 'string' && res.activeSessionId.trim()
              ? res.activeSessionId.trim()
              : undefined;
          if (activeSessionId) {
            if (res?.page && typeof res.page === 'object') {
              setQueryCacheEntry(
                'conversations.page',
                stableQueryKey({ botId, sessionId: activeSessionId, limit: DEFAULT_OPEN_BOT_LIMIT }),
                res.page,
                { hostScope: hostId, freshUntil, notify: true },
              );
            }
            if (Array.isArray(res?.turnChanges)) {
              setQueryCacheEntry(
                'turnChanges.list',
                stableQueryKey({ botId, sessionId: activeSessionId }),
                res.turnChanges,
                { hostScope: hostId, freshUntil, notify: true },
              );
            }
            if (Array.isArray(res?.controlActions)) {
              setQueryCacheEntry(
                'controlActions.list',
                stableQueryKey({ botId, sessionId: activeSessionId }),
                res.controlActions,
                { hostScope: hostId, freshUntil, notify: true },
              );
            }
          }
        })
        .catch(() => {
          // Graceful fallback: settling lets individual `createHostQuery` hooks run normally.
        })
        .finally(() => {
          if (version === lastRequestVersion) {
            activeInFlightKey = undefined;
            setSettledKey(key);
          }
        });
    },
  );

  return {
    inFlight,
  };
}

export function resolveDefaultBotSessionId(list: readonly Conversation[] | undefined): string | undefined {
  if (!list || list.length === 0) return undefined;
  return list.find((s) => !s.archived && (!s.purpose || s.purpose === 'chat'))?.id ?? list.find((s) => !s.archived)?.id;
}

export function createBotConversationQueries(
  remote: RemoteContextValue,
  botId: () => string,
  sessionId: () => string | undefined,
) {
  const remoteOpenBot = createRemoteBotOpenHydrator({
    botId,
    sessionId,
    isRemote: () => remote.isRemote(),
    activeHostId: () => remote.activeHost()?.hostId,
    supportsDeltaSync: () => Boolean(remote.activeHost()?.capabilities?.includes('delta-sync-v1')),
    isOnline: () => remote.activeHost()?.connectionState?.kind === 'online',
  });
  const deferOpt = { deferFetch: remoteOpenBot.inFlight };
  const sessions = createHostQuery<Conversation[]>(
    'conversations.list',
    () => ({ botId: botId(), includeArchived: true }),
    true,
    deferOpt,
  );
  const selected = () =>
    sessionId() === 'new' ? undefined : (sessionId() ?? resolveDefaultBotSessionId(sessions.data()));
  const session = () => sessions.data()?.find((item) => item.id === selected());
  const messages = createHostQuery<ConversationPage>(
    'conversations.page',
    () => (selected() ? { botId: botId(), sessionId: selected(), limit: 50 } : undefined),
    true,
    deferOpt,
  );
  const turnChanges = createHostQuery<TurnChangeSetSummary[]>(
    'turnChanges.list',
    () => (selected() ? { botId: botId(), sessionId: selected() } : undefined),
    true,
    deferOpt,
  );
  const controlActions = createHostQuery<ControlActionRecord[]>(
    'controlActions.list',
    () => (selected() ? { botId: botId(), sessionId: selected() } : undefined),
    true,
    deferOpt,
  );
  return { sessions, selected, session, messages, turnChanges, controlActions };
}
