import type React from 'react';
import { useCallback } from 'react';
import {
  normalizeMessageTriggerMeta,
  type EffectiveAclView,
  type WorkspaceFrameCache,
} from '@tidehand/remote-protocol';
import type { MobileBotSummary, MobileChatMessage, MobileConversationItem } from '../../features/bots/botChatStore';
import {
  mergeOutboxWithProjectedMessages,
  type DurableOutboxEntry,
  type DurableOutboxStore,
} from '../../features/bots/durableOutbox';
import { projectMetaSnapshotToMobileState } from '../../features/cache/workspaceCacheBridge';
import type { bindSharedMobileDraftStore } from '../../features/composer/draftStore';
import type { MobileFlowGroup, MobileFlowSummary, MobileScheduleSummary } from '../../features/flows/flowStore';
import type {
  MobileBotGroup,
  MobileGroupChat,
  MobileGroupMessage,
  MobileGroupSession,
  MobileSidebarPrefs,
} from '../../features/groups/groupChatStore';
import { useRosterPrefsStore } from '../../features/groups/rosterPrefsStore';
import { useAttentionStore, type WorkspaceHydrationState } from '../../stores/remoteStores';
import type { PairedHostCredential } from '../../transport/secureStore';
import { COLD_START_META_TIMEOUT_MS, QUIET_START_GRACE_MS } from './helpers';
import type { HostSummarySnapshot } from './types';

export interface OfflineCacheHydrationDeps {
  workspaceCache: WorkspaceFrameCache;
  draftStore: ReturnType<typeof bindSharedMobileDraftStore>;
  durableOutbox: DurableOutboxStore;
  activeHostRef: React.MutableRefObject<PairedHostCredential | null>;
  hostSwitchEpochRef: React.MutableRefObject<number>;
  hydrationStateRef: React.MutableRefObject<WorkspaceHydrationState>;
  pageRestoreLockRef: React.MutableRefObject<Map<string, number>>;
  deferredPageWritesRef: React.MutableRefObject<Map<string, Array<() => Promise<void>>>>;
  setBots: React.Dispatch<React.SetStateAction<MobileBotSummary[]>>;
  setBotGroups: React.Dispatch<React.SetStateAction<MobileBotGroup[]>>;
  setFlowGroups: React.Dispatch<React.SetStateAction<MobileFlowGroup[]>>;
  setSidebarPrefs: React.Dispatch<React.SetStateAction<MobileSidebarPrefs | null>>;
  setGroupChats: React.Dispatch<React.SetStateAction<MobileGroupChat[]>>;
  setFlows: React.Dispatch<React.SetStateAction<MobileFlowSummary[]>>;
  setSchedules: React.Dispatch<React.SetStateAction<MobileScheduleSummary[]>>;
  setEffectiveAcl: React.Dispatch<React.SetStateAction<EffectiveAclView | null>>;
  setHostCapabilities: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>;
  setHostSummary: React.Dispatch<React.SetStateAction<HostSummarySnapshot | null>>;
  setHydrationState: React.Dispatch<React.SetStateAction<WorkspaceHydrationState>>;
  setQuietStartUntil: React.Dispatch<React.SetStateAction<number>>;
  setConversationsByBot: React.Dispatch<React.SetStateAction<Record<string, MobileConversationItem[]>>>;
  setMessagesBySession: React.Dispatch<React.SetStateAction<Record<string, MobileChatMessage[]>>>;
  setGroupSessionsByChat: React.Dispatch<React.SetStateAction<Record<string, MobileGroupSession[]>>>;
  setGroupMessagesBySession: React.Dispatch<React.SetStateAction<Record<string, MobileGroupMessage[]>>>;
}

export function useOfflineCacheHydration(deps: OfflineCacheHydrationDeps) {
  const {
    workspaceCache,
    draftStore,
    durableOutbox,
    activeHostRef,
    hostSwitchEpochRef,
    hydrationStateRef,
    pageRestoreLockRef,
    deferredPageWritesRef,
    setBots,
    setBotGroups,
    setFlowGroups,
    setSidebarPrefs,
    setGroupChats,
    setFlows,
    setSchedules,
    setEffectiveAcl,
    setHostCapabilities,
    setHostSummary,
    setHydrationState,
    setQuietStartUntil,
    setConversationsByBot,
    setMessagesBySession,
    setGroupSessionsByChat,
    setGroupMessagesBySession,
  } = deps;

  const runPageCacheWrite = useCallback(
    (hostId: string, operation: () => Promise<void>) => {
      if ((pageRestoreLockRef.current.get(hostId) ?? 0) > 0) {
        const queue = deferredPageWritesRef.current.get(hostId) ?? [];
        if (queue.length < 16) {
          queue.push(operation);
          deferredPageWritesRef.current.set(hostId, queue);
        }
        return;
      }
      void operation().catch(() => {});
    },
    [deferredPageWritesRef, pageRestoreLockRef],
  );

  const applyCachedMetaSnapshot = useCallback(
    (
      hostId: string,
      epoch: number,
      cached: NonNullable<Awaited<ReturnType<typeof workspaceCache.readSkeletonFast>>>,
    ) => {
      if (activeHostRef.current?.hostId !== hostId) return;
      if (hostSwitchEpochRef.current !== epoch) return;
      if (hydrationStateRef.current === 'live') return;

      const hydrated = projectMetaSnapshotToMobileState(cached);
      setBots(hydrated.bots);
      setBotGroups(hydrated.botGroups);
      setFlowGroups(hydrated.flowGroups);
      setSidebarPrefs(hydrated.sidebarPrefs);
      setGroupChats(hydrated.groupChats);
      setFlows(hydrated.flows);
      setSchedules(hydrated.schedules);
      if (hydrated.effectiveAcl) setEffectiveAcl(hydrated.effectiveAcl);
      if (hydrated.hostCapabilities.size > 0) setHostCapabilities(hydrated.hostCapabilities);
      if (hydrated.hostSummary) setHostSummary(hydrated.hostSummary);
      if (hydrated.inboxSnapshot) {
        useAttentionStore.getState().syncUnifiedInbox(hostId, hydrated.inboxSnapshot, hostId);
      }
      setHydrationState('cached');
      hydrationStateRef.current = 'cached';
      setQuietStartUntil(Date.now() + QUIET_START_GRACE_MS);
    },
    [
      activeHostRef,
      hostSwitchEpochRef,
      hydrationStateRef,
      setBotGroups,
      setBots,
      setEffectiveAcl,
      setFlowGroups,
      setFlows,
      setGroupChats,
      setHostCapabilities,
      setHostSummary,
      setHydrationState,
      setQuietStartUntil,
      setSchedules,
      setSidebarPrefs,
    ],
  );

  const hydrateOfflinePagesLazy = useCallback(
    async (hostId: string, epoch: number) => {
      pageRestoreLockRef.current.set(hostId, (pageRestoreLockRef.current.get(hostId) ?? 0) + 1);
      try {
        const [pages, outboxEntries] = await Promise.all([
          workspaceCache.readPages(hostId).catch(() => null),
          durableOutbox.loadHost(hostId).catch(() => [] as DurableOutboxEntry[]),
        ]);
        if (activeHostRef.current?.hostId !== hostId || hostSwitchEpochRef.current !== epoch) return;

        const outboxBySession = new Map<string, DurableOutboxEntry[]>();
        for (const entry of outboxEntries) {
          const list = outboxBySession.get(entry.sessionId);
          if (list) list.push(entry);
          else outboxBySession.set(entry.sessionId, [entry]);
        }

        if (pages && (Object.keys(pages.conversationsByBot).length > 0 || pages.recentSessions.length > 0)) {
          setConversationsByBot((prev) => {
            const next = { ...prev };
            for (const [botId, list] of Object.entries(pages.conversationsByBot)) {
              if (!next[botId]?.length && list.length > 0) {
                next[botId] = list.map((c) => ({
                  id: c.id,
                  botId: c.botId,
                  title: c.title,
                  updatedAt: c.updatedAt,
                  pinned: c.pinned,
                  archived: c.archived,
                }));
              }
            }
            for (const snap of pages.recentSessions) {
              if (!next[snap.botId]?.length) {
                next[snap.botId] = [
                  {
                    id: snap.sessionId,
                    botId: snap.botId,
                    title: snap.title ?? 'Session',
                    updatedAt: snap.updatedAt,
                  },
                ];
              }
            }
            return next;
          });
        }

        if ((pages && pages.recentSessions.length > 0) || outboxBySession.size > 0) {
          setMessagesBySession((prev) => {
            const next = { ...prev };
            if (pages) {
              for (const snap of pages.recentSessions) {
                if (!next[snap.sessionId]?.length) {
                  const base: MobileChatMessage[] = snap.messages.map((m) => {
                    const trigger = normalizeMessageTriggerMeta(m.trigger);
                    return {
                      id: m.id,
                      role: m.role,
                      text: m.text,
                      createdAt: m.createdAt,
                      ...(trigger ? { trigger } : {}),
                    };
                  });
                  const pending = outboxBySession.get(snap.sessionId);
                  next[snap.sessionId] = pending ? mergeOutboxWithProjectedMessages(base, pending) : base;
                }
              }
            }
            for (const [sid, entries] of outboxBySession.entries()) {
              next[sid] = mergeOutboxWithProjectedMessages(next[sid] ?? [], entries);
            }
            return next;
          });
        }

        if (pages && pages.recentGroupSessions.length > 0) {
          setGroupSessionsByChat((prev) => {
            const next = { ...prev };
            for (const snap of pages.recentGroupSessions) {
              if (!next[snap.groupChatId]?.length) {
                next[snap.groupChatId] = [
                  {
                    id: snap.sessionId,
                    groupChatId: snap.groupChatId,
                    title: snap.title ?? 'Session',
                    updatedAt: snap.updatedAt,
                  },
                ];
              }
            }
            return next;
          });
          setGroupMessagesBySession((prev) => {
            const next = { ...prev };
            for (const snap of pages.recentGroupSessions) {
              if (!next[snap.sessionId]?.length) {
                next[snap.sessionId] = snap.messages.map((m) => ({
                  id: m.id,
                  seq: m.seq,
                  sender: m.sender,
                  text: m.text,
                  createdAt: m.createdAt,
                }));
              }
            }
            return next;
          });
        }
      } finally {
        const remaining = (pageRestoreLockRef.current.get(hostId) ?? 1) - 1;
        if (remaining > 0) {
          pageRestoreLockRef.current.set(hostId, remaining);
        } else {
          pageRestoreLockRef.current.delete(hostId);
          const pendingWrites = deferredPageWritesRef.current.get(hostId);
          deferredPageWritesRef.current.delete(hostId);
          if (pendingWrites && pendingWrites.length > 0) {
            for (const op of pendingWrites) {
              void op().catch(() => {});
            }
          }
        }
      }
    },
    [
      activeHostRef,
      deferredPageWritesRef,
      durableOutbox,
      hostSwitchEpochRef,
      pageRestoreLockRef,
      setConversationsByBot,
      setGroupMessagesBySession,
      setGroupSessionsByChat,
      setMessagesBySession,
      workspaceCache,
    ],
  );

  const hydrateOfflineSkeleton = useCallback(
    async (hostId: string, epoch: number) => {
      // Hydrate per-host collapsed groups & drafts (sync via MMKV when available).
      const prefsSyncHit = useRosterPrefsStore.getState().hydrateHostSync(hostId);
      const prefsPromise = prefsSyncHit ? Promise.resolve() : useRosterPrefsStore.getState().hydrateHost(hostId);
      const draftsPromise = draftStore.hydrateHost(hostId).catch(() => {});

      // Fast-path synchronous MMKV metadata read (<1ms) before falling back to bounded async read.
      const syncMeta = workspaceCache.readSkeletonFastSync(hostId);
      if (syncMeta) {
        applyCachedMetaSnapshot(hostId, epoch, syncMeta);
        await Promise.race([Promise.all([prefsPromise, draftsPromise]), new Promise<void>((r) => setTimeout(r, 200))]);
        return;
      }

      const metaPromise = workspaceCache.readSkeletonFast(hostId).catch(() => null);
      const cached = await Promise.race([
        metaPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), COLD_START_META_TIMEOUT_MS)),
      ]);
      if (cached) {
        applyCachedMetaSnapshot(hostId, epoch, cached);
      } else {
        // If slow storage finishes before live sync settles, still apply safely.
        void metaPromise.then((late) => {
          if (late) applyCachedMetaSnapshot(hostId, epoch, late);
        });
      }
      await Promise.race([Promise.all([prefsPromise, draftsPromise]), new Promise<void>((r) => setTimeout(r, 250))]);
    },
    [applyCachedMetaSnapshot, draftStore, workspaceCache],
  );

  return {
    runPageCacheWrite,
    applyCachedMetaSnapshot,
    hydrateOfflinePagesLazy,
    hydrateOfflineSkeleton,
  };
}
