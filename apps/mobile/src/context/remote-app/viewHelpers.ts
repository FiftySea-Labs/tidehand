import type React from 'react';
import type { MobileAppState, TransportMode } from '@tidehand/remote-protocol';
import type { MobileAttentionItem } from '../../features/attention/attentionStore';
import type { MobileChatMessage, MobileConversationItem } from '../../features/bots/botChatStore';
import { type DurableOutboxStore, projectSessionMessagesWithOutbox } from '../../features/bots/durableOutbox';
import { sharedModelSwitchWriteFence } from '../../features/bots/modelSelection';
import { projectGroupMessages, projectStreamMessages } from '../../features/bots/streamProjection';
import type { MobileGroupMessage, MobileGroupSession } from '../../features/groups/groupChatStore';
import type { createMultiHostPool } from '../../features/hosts/hostPool';
import { dismissDeliveredAttentionNotifications } from '../../features/notifications/notificationRuntime';
import { useHostSessionStore, useRunStreamStore } from '../../stores/remoteStores';
import type { RemoteStoreRefs, RemoteStoreSetters } from '../../stores/remoteStoreSetters';
import { areBotConversationsEqual, areGroupSessionsEqual, FOREGROUND_QUIET_RECONNECT_MS } from './helpers';
import type { QueuedSessionRun, RunTarget } from './types';

export interface RemoteViewHelpersDeps {
  storeSetters: RemoteStoreSetters;
  storeRefs: RemoteStoreRefs;
  durableOutbox: DurableOutboxStore;
  poolRef: React.MutableRefObject<ReturnType<typeof createMultiHostPool> | null>;
  runTargetRef: React.MutableRefObject<Map<string, RunTarget>>;
  pendingAttentionIdsByHostRef: React.MutableRefObject<Map<string, Set<string>>>;
}

/**
 * Builds referentially stable projection, notification, pool-snapshot, and run-target
 * helpers backed directly by single-source Zustand stores and provider refs.
 */
export function createRemoteViewHelpers(deps: RemoteViewHelpersDeps) {
  const { storeSetters, storeRefs, durableOutbox, poolRef, runTargetRef, pendingAttentionIdsByHostRef } = deps;
  const { activeHostRef } = storeRefs;
  const lastOnlineRouteByHost = new Map<string, TransportMode>();
  const onlineAtBackgroundHosts = new Set<string>();
  let prevNonTransientAppState: 'active' | 'background' = 'active';

  const reconcileAttentionNotifications = (hostId: string, list: readonly MobileAttentionItem[]) => {
    const nextPending = new Set<string>();
    const explicitlySettled: string[] = [];
    for (const item of list) {
      if (item.status === 'pending') nextPending.add(item.id);
      else explicitlySettled.push(item.id);
    }
    const prevPending = pendingAttentionIdsByHostRef.current.get(hostId);
    const newlySettled = new Set<string>(explicitlySettled);
    if (prevPending) {
      for (const oldId of prevPending) {
        if (!nextPending.has(oldId)) newlySettled.add(oldId);
      }
    }
    pendingAttentionIdsByHostRef.current.set(hostId, nextPending);
    if (newlySettled.size > 0) {
      void dismissDeliveredAttentionNotifications(newlySettled, hostId).catch(() => {
        // Best-effort OS notification dismissal.
      });
    }
  };

  const appendSecurityEvent = (hostId: string, route: string, event: string) => {
    storeSetters.setSecurityEvents((prev) => [{ at: Date.now(), hostId, route, event }, ...prev].slice(0, 30));
  };

  /** Preserves untouched message row object references via O(1) projection while retaining queued offline outbox entries. */
  const setProjectedSessionMessages = (sessionId: string, incoming: readonly MobileChatMessage[]) => {
    const merged = projectSessionMessagesWithOutbox(durableOutbox, activeHostRef.current?.hostId, sessionId, incoming);
    storeSetters.setMessagesBySession((prev) => {
      const existing = prev[sessionId];
      const projected = existing ? projectStreamMessages(existing, merged) : [...merged];
      if (existing === projected) return prev;
      return { ...prev, [sessionId]: projected };
    });
  };

  /** Preserves untouched BOT conversation lists so identical reloads never trigger re-renders. */
  const setProjectedBotConversations = (botId: string, incoming: MobileConversationItem[]) => {
    const fenced = sharedModelSwitchWriteFence.reconcileConversations(
      botId,
      incoming,
      activeHostRef.current?.hostId ?? '',
    );
    storeSetters.setConversationsByBot((prev) =>
      areBotConversationsEqual(prev[botId], fenced) ? prev : { ...prev, [botId]: fenced },
    );
  };

  /** Preserves untouched group session lists so identical reloads never trigger re-renders. */
  const setProjectedGroupSessions = (groupChatId: string, incoming: MobileGroupSession[]) => {
    storeSetters.setGroupSessionsByChat((prev) =>
      areGroupSessionsEqual(prev[groupChatId], incoming) ? prev : { ...prev, [groupChatId]: incoming },
    );
  };

  /** Preserves untouched group message row object references via O(1) projection. */
  const setProjectedGroupMessages = (sessionId: string, incoming: readonly MobileGroupMessage[]) => {
    storeSetters.setGroupMessagesBySession((prev) => {
      const existing = prev[sessionId];
      const projected = existing ? projectGroupMessages(existing, incoming) : [...incoming];
      if (existing === projected) return prev;
      return { ...prev, [sessionId]: projected };
    });
  };

  const clearForegroundQuietGrace = () => {
    if (useHostSessionStore.getState().quietFallbackRoute !== null) {
      storeSetters.setQuietFallbackRoute(null);
      storeSetters.setQuietStartUntil(0);
    }
  };

  const syncPoolView = () => {
    const pool = poolRef.current;
    if (!pool) {
      storeSetters.setHostPoolEntries([]);
      storeSetters.setAllPendingAttentions([]);
      storeSetters.setConnectionState({ kind: 'unpaired' });
      clearForegroundQuietGrace();
      return;
    }
    const entries = pool.getSnapshot();
    storeSetters.setHostPoolEntries(entries);
    storeSetters.setAllPendingAttentions(pool.listAggregatedPendingAttention('all'));
    const activeEntry = entries.find((e) => e.profile.hostId === pool.activeHostId);
    const connState = activeEntry?.connectionState ?? { kind: 'unpaired' as const };
    if (activeEntry && connState.kind === 'online') {
      lastOnlineRouteByHost.set(activeEntry.profile.hostId, connState.route);
      clearForegroundQuietGrace();
    } else if (
      !(connState.kind === 'connecting' && connState.attempt <= 1) &&
      !(connState.kind === 'reconnecting' && connState.attempt <= 1)
    ) {
      clearForegroundQuietGrace();
    }
    storeSetters.setConnectionState(connState);
  };

  const handleAppStateQuietGrace = (mapped: MobileAppState | 'active_settled') => {
    if (mapped === 'inactive') return;
    if (mapped === 'active_settled') {
      const pool = poolRef.current;
      const activeEntry = pool?.getSnapshot().find((e) => e.profile.hostId === pool.activeHostId);
      if (!activeEntry || activeEntry.connectionState.kind === 'online') {
        clearForegroundQuietGrace();
      }
      return;
    }
    if (mapped === 'background') {
      prevNonTransientAppState = 'background';
      onlineAtBackgroundHosts.clear();
      for (const entry of poolRef.current?.getSnapshot() ?? []) {
        if (entry.connectionState.kind === 'online') {
          onlineAtBackgroundHosts.add(entry.profile.hostId);
          lastOnlineRouteByHost.set(entry.profile.hostId, entry.connectionState.route);
        }
      }
      return;
    }
    if (mapped === 'active' && prevNonTransientAppState === 'background') {
      prevNonTransientAppState = 'active';
      const hostId = activeHostRef.current?.hostId;
      const sessionState = useHostSessionStore.getState();
      if (hostId && onlineAtBackgroundHosts.has(hostId) && sessionState.hydrationState !== 'empty') {
        const route = lastOnlineRouteByHost.get(hostId) ?? null;
        if (route) {
          storeSetters.setQuietFallbackRoute(route);
          storeSetters.setQuietStartUntil(Date.now() + FOREGROUND_QUIET_RECONNECT_MS);
        }
      }
      onlineAtBackgroundHosts.clear();
    }
  };

  const registerRunTarget = (runId: string, target: RunTarget) => {
    runTargetRef.current.set(runId, target);
    useRunStreamStore.getState().updateRunTargets((prev) => ({ ...prev, [runId]: target }));
  };

  const clearRunTarget = (runId: string) => {
    runTargetRef.current.delete(runId);
    useRunStreamStore.getState().updateRunTargets((prev) => {
      if (!(runId in prev)) return prev;
      const next = { ...prev };
      delete next[runId];
      return next;
    });
  };

  const removeQueuedRun = (runId: string) => {
    storeSetters.setQueuedBySession((prev) => {
      let changed = false;
      const next: Record<string, QueuedSessionRun[]> = {};
      for (const [sid, list] of Object.entries(prev)) {
        const filtered = list.filter((item) => item.runId !== runId);
        if (filtered.length !== list.length) changed = true;
        if (filtered.length > 0) next[sid] = filtered;
      }
      return changed ? next : prev;
    });
  };

  return {
    reconcileAttentionNotifications,
    appendSecurityEvent,
    setProjectedSessionMessages,
    setProjectedBotConversations,
    setProjectedGroupSessions,
    setProjectedGroupMessages,
    syncPoolView,
    handleAppStateQuietGrace,
    registerRunTarget,
    clearRunTarget,
    removeQueuedRun,
  };
}
