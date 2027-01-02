import { useSessionsPrefsStore } from '../../features/sessions/sessionsPrefsStore';
import { clearMobileProjectPersistedTabsForHost } from '../../features/projects/layout/projectPadLayoutStore';
import type React from 'react';
import {
  parseRemoteHostRestartingEvent,
  parseRemoteHostUpdateState,
  type EffectiveAclView,
  type RemoteRpcClient,
  type RemoteTopic,
  type UnifiedInboxSnapshot,
  type WorkspaceFrameCache,
} from '@tidehand/remote-protocol';
import { mobileToast } from '../../components/toast/toastStore';
import { currentMobileI18n } from '../../i18n';
import { useHostUpdateStore } from '../../features/updates/hostUpdateStore';
import type { createAttentionController, MobileAttentionItem } from '../../features/attention/attentionStore';
import type {
  createBotChatController,
  MobileActiveRunStream,
  MobileBotSummary,
  MobileChatMessage,
  MobileConversationItem,
  MobileHydratedActiveRun,
  MobileModelCatalog,
} from '../../features/bots/botChatStore';
import { deriveLiveFailedRunTriggerFields } from '../../features/bots/failedTurnRecovery';
import { sharedModelSwitchWriteFence } from '../../features/bots/modelSelection';
import {
  extractSettledRunActivity,
  isMobileDeliverableSettledStream,
  removeUnconfirmedOptimisticRunMessage,
  upsertOptimisticSettledBotMessage,
  upsertOptimisticSettledGroupMessage,
} from '../../features/bots/streamSettleProjection';
import { toCacheableGroupMessages } from '../../features/cache/workspaceCacheBridge';
import { applyInboxUnreadToRosterSetters } from '../../features/inbox/unreadSyncHelpers';
import type {
  createFlowController,
  MobileFlowGroup,
  MobileFlowSummary,
  MobileScheduleSummary,
} from '../../features/flows/flowStore';
import {
  normalizeMobileGroupFailedRun,
  type MobileBotGroup,
  type MobileGroupChat,
  type MobileGroupFailedRun,
  type MobileGroupMessage,
  type MobileGroupRound,
  type MobileGroupSession,
  type MobileSidebarPrefs,
} from '../../features/groups/groupChatStore';
import type { createMultiHostPool } from '../../features/hosts/hostPool';
import {
  isRunStatusActive,
  makeSessionUsageKey,
  useAttentionStore,
  useChatStore,
  useRosterStore,
  useRunStreamStore,
} from '../../stores/remoteStores';
import type { PairedHostCredential } from '../../transport/secureStore';
import { captureActiveBotRunIds, catchUpAndReconcileRun } from './activeRunSyncHelpers';
import { toCacheableMessages, type HostAccessRevisionCache, type HostAccessRevisionTracker } from './helpers';
import { PROJECTS_CAPABILITY, type MobileProjectSummary } from '../../features/projects/projectClient';
import type { ProjectOfflineCache } from '../../features/projects/projectOfflineCache';
import type { HydrateBotActiveRunsOptions } from './hydrateBotActiveRuns';
import type { HostSummarySnapshot, RunTarget } from './types';

export interface HostTopicEventContext {
  hostId: string;
  rpc: RemoteRpcClient;
  chatCtrl: ReturnType<typeof createBotChatController>;
  flowCtrl: ReturnType<typeof createFlowController>;
  attCtrl: ReturnType<typeof createAttentionController> | undefined;
  activeHostRef: { current: PairedHostCredential | null };
  poolRef: { current: ReturnType<typeof createMultiHostPool> | null };
  activeBotSessionRef?: { current: Map<string, string> };
  activeGroupSessionRef: { current: Map<string, string> };
  pageEtagBySessionRef: { current: Map<string, string> };
  nextBeforeSeqRef: { current: Record<string, number | undefined> };
  workspaceCache: WorkspaceFrameCache;
  projectOfflineCache?: ProjectOfflineCache;
  hostAccessRevisions?: HostAccessRevisionTracker;
  modelCatalogCache?: HostAccessRevisionCache<MobileModelCatalog>;
  hydrateBotActiveRuns?: (
    botId: string,
    activeRuns: readonly MobileHydratedActiveRun[] | undefined,
    fallbackSessionId?: string,
    rpcOverride?: RemoteRpcClient | null,
    options?: HydrateBotActiveRunsOptions,
  ) => void;
  registerGroupRunStreams?: (
    rpc: RemoteRpcClient,
    groupChatId: string,
    groupSessionId: string,
    runIds: string[],
    roundId?: string,
    preloadedRound?: MobileGroupRound | null,
  ) => Promise<void>;
  registerGroupRunStreamsRef?: {
    current:
      | ((
          rpc: RemoteRpcClient,
          groupChatId: string,
          groupSessionId: string,
          runIds: string[],
          roundId?: string,
          preloadedRound?: MobileGroupRound | null,
        ) => Promise<void>)
      | null
      | undefined;
  };
  deleteBatchedRun?: (runId: string) => void;
  reconcileCaughtTerminalRun?: (runId: string, caught: MobileActiveRunStream) => void;
  setEffectiveAcl: (v: EffectiveAclView | null) => void;
  setConversationsByBot: React.Dispatch<React.SetStateAction<Record<string, MobileConversationItem[]>>>;
  setProjectedBotConversations?: (botId: string, incoming: MobileConversationItem[]) => void;
  setBots: React.Dispatch<React.SetStateAction<MobileBotSummary[]>>;
  setFlows: (v: MobileFlowSummary[]) => void;
  setSchedules: (v: MobileScheduleSummary[]) => void;
  setAttentions: (v: MobileAttentionItem[]) => void;
  setHostSummary: (v: HostSummarySnapshot | null) => void;
  setBotGroups: (v: MobileBotGroup[]) => void;
  setFlowGroups: (v: MobileFlowGroup[]) => void;
  setSidebarPrefs: (v: MobileSidebarPrefs | null) => void;
  setGroupChats: React.Dispatch<React.SetStateAction<MobileGroupChat[]>>;
  setProjects?: React.Dispatch<React.SetStateAction<MobileProjectSummary[]>>;
  setProjectedGroupSessions: (groupChatId: string, incoming: MobileGroupSession[]) => void;
  setProjectedGroupMessages: (sessionId: string, incoming: readonly MobileGroupMessage[]) => void;
  setProjectedSessionMessages: (sessionId: string, incoming: readonly MobileChatMessage[]) => void;
  setHasMoreBySession: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  runPageCacheWrite: (hostId: string, write: () => Promise<void>) => void;
}

export function handleHostUpdateTopicEvent(
  hostId: string,
  ev: { topic: string; type: string; payload: Record<string, unknown> },
  hostLabel?: string,
): boolean {
  if (ev.topic !== 'host:status') return false;
  if (ev.type === 'host.update_state') {
    const parsed = parseRemoteHostUpdateState(ev.payload);
    if (parsed) {
      const outcome = useHostUpdateStore.getState().setHostState(hostId, parsed);
      const errCode = outcome.clearedAbortedRestart?.errorCode;
      if (errCode) {
        const msg = currentMobileI18n().t('mobile.settings.hostUpdateErrorToast', { code: errCode });
        mobileToast.error(hostLabel ? `${hostLabel} · ${msg}` : msg, {
          id: `host-update-result:${hostId}`,
        });
      }
    }
    return true;
  }
  if (ev.type === 'host.restarting') {
    const parsed = parseRemoteHostRestartingEvent(ev.payload);
    if (parsed) useHostUpdateStore.getState().armRestartTracker(hostId, parsed);
    return true;
  }
  return false;
}

export function handleHostStatusTopicEvent(
  ctx: HostTopicEventContext,
  ev: { topic: string; type: string; payload: Record<string, unknown> },
): boolean {
  if (ev.topic.startsWith('project:') && ev.type === 'project.fs_changed') {
    const pid =
      (typeof ev.payload?.projectId === 'string' && ev.payload.projectId) ||
      ev.topic.slice('project:'.length).replace(/:fs$/, '');
    if (pid) {
      const relPaths = Array.isArray(ev.payload?.relPaths)
        ? ev.payload.relPaths.filter((p): p is string => typeof p === 'string')
        : [];
      const rawProg = ev.payload?.transcribeProgress as
        | { relPath?: unknown; completedSegments?: unknown; totalSegments?: unknown; percent?: unknown }
        | undefined;
      const transcribeProgress =
        rawProg &&
        typeof rawProg.relPath === 'string' &&
        typeof rawProg.completedSegments === 'number' &&
        typeof rawProg.totalSegments === 'number' &&
        typeof rawProg.percent === 'number'
          ? {
              relPath: rawProg.relPath,
              completedSegments: rawProg.completedSegments,
              totalSegments: rawProg.totalSegments,
              percent: rawProg.percent,
            }
          : undefined;
      useRosterStore.getState().recordProjectFsEvent(ctx.hostId, pid, {
        manifestChanged: ev.payload?.manifestChanged === true,
        automationsChanged: ev.payload?.automationsChanged === true,
        relPaths,
        ...(transcribeProgress ? { transcribeProgress } : {}),
      });
    }
    return true;
  }
  if (ev.topic === 'host:status' && ev.type === 'acl.updated') {
    ctx.hostAccessRevisions?.bumpHost(ctx.hostId);
    ctx.modelCatalogCache?.invalidateHost(ctx.hostId);
    clearMobileProjectPersistedTabsForHost(ctx.hostId);
    void ctx.projectOfflineCache?.wipeHost(ctx.hostId).catch(() => {});
    const nextAcl = (ev.payload as { effectiveAcl?: EffectiveAclView }).effectiveAcl;
    if (nextAcl && typeof nextAcl === 'object') {
      ctx.setEffectiveAcl(nextAcl);
      const allowedBotIds = new Set(Object.keys(nextAcl.botModes ?? {}));
      if (!nextAcl.isOwner) {
        ctx.setConversationsByBot((prev) => {
          const pruned: Record<string, MobileConversationItem[]> = {};
          for (const [bid, list] of Object.entries(prev)) {
            if (allowedBotIds.has(bid)) pruned[bid] = list;
          }
          return pruned;
        });
      }
    }
    void Promise.all([
      ctx.chatCtrl.listBots().catch(() => null),
      ctx.flowCtrl.listOverview().catch(() => null),
      ctx.attCtrl ? ctx.attCtrl.sync().catch(() => null) : Promise.resolve(null),
      ctx.rpc.invoke<HostSummarySnapshot>('remote.hostSummary', {}).catch(() => null),
      ctx.rpc.hasNegotiatedCapability(PROJECTS_CAPABILITY)
        ? ctx.rpc
            .invoke<{ projects?: MobileProjectSummary[] }>('projects.list', { includeArchived: true })
            .catch(() => null)
        : Promise.resolve(null),
    ]).then(([nextBots, nextOverview, nextAtt, nextSummary, nextProjects]) => {
      if (ctx.activeHostRef.current?.hostId !== ctx.hostId) return;
      if (nextBots !== null) ctx.setBots(sharedModelSwitchWriteFence.reconcileBotList(nextBots, ctx.hostId));
      if (nextOverview !== null) {
        ctx.setFlows(nextOverview.flows);
        ctx.setSchedules(nextOverview.schedules);
      }
      if (nextAtt !== null) {
        ctx.setAttentions(nextAtt);
        ctx.poolRef.current?.updateHostAttentions(ctx.hostId, nextAtt);
      }
      if (nextSummary) ctx.setHostSummary(nextSummary);
      if (Array.isArray(nextProjects?.projects)) ctx.setProjects?.(nextProjects.projects);
    });
    return true;
  }

  if (ev.topic === 'host:status' && ev.type === 'models.prefs_changed') {
    ctx.modelCatalogCache?.invalidateHost(ctx.hostId);
    return true;
  }

  if (
    ev.topic === 'host:status' &&
    (ev.type === 'sessions.invalidated' || ev.type === 'sidebar.changed') &&
    ctx.activeHostRef.current?.hostId === ctx.hostId
  ) {
    useSessionsPrefsStore.getState().bumpRefreshNonce();
  }
  if (ev.topic === 'host:status' && ev.type === 'sidebar.changed') {
    void Promise.all([
      ctx.rpc.invoke<MobileBotGroup[]>('botGroups.list', {}).catch(() => null),
      ctx.rpc.invoke<MobileSidebarPrefs>('sidebarPrefs.get', {}).catch(() => null),
      ctx.chatCtrl.listBots().catch(() => null),
      ctx.rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null),
      ctx.rpc.hasNegotiatedCapability('flow-groups-v1')
        ? ctx.rpc.invoke<MobileFlowGroup[]>('flowGroups.list', {}).catch(() => null)
        : Promise.resolve(null),
      ctx.flowCtrl.listOverview().catch(() => null),
      ctx.rpc.hasNegotiatedCapability(PROJECTS_CAPABILITY)
        ? ctx.rpc
            .invoke<{ projects?: MobileProjectSummary[] }>('projects.list', { includeArchived: true })
            .catch(() => null)
        : Promise.resolve(null),
    ]).then(([nextGroups, nextPrefs, nextBots, nextGroupChats, nextFlowGroups, nextOverview, nextProjects]) => {
      if (ctx.activeHostRef.current?.hostId !== ctx.hostId) return;
      if (Array.isArray(nextGroups)) ctx.setBotGroups(nextGroups);
      if (nextPrefs) ctx.setSidebarPrefs(nextPrefs);
      if (nextBots !== null) ctx.setBots(sharedModelSwitchWriteFence.reconcileBotList(nextBots, ctx.hostId));
      if (Array.isArray(nextGroupChats)) ctx.setGroupChats(nextGroupChats);
      if (Array.isArray(nextFlowGroups)) ctx.setFlowGroups(nextFlowGroups);
      if (nextOverview) {
        ctx.setFlows(nextOverview.flows);
        ctx.setSchedules(nextOverview.schedules);
      }
      if (Array.isArray(nextProjects?.projects)) ctx.setProjects?.(nextProjects.projects);
    });
    return true;
  }

  return false;
}

const inboxFetchSeqByHost = new Map<string, number>();

export function handleInboxChangedTopicEvent(
  ctx: Pick<HostTopicEventContext, 'hostId' | 'rpc' | 'activeHostRef' | 'setBots' | 'setGroupChats'>,
  ev: { topic: string; type: string },
): boolean {
  if (ev.topic !== 'attention:inbox' || ev.type !== 'inbox.changed') return false;
  if (ctx.rpc.hasNegotiatedCapability('unified-inbox-v1')) {
    const seq = (inboxFetchSeqByHost.get(ctx.hostId) ?? 0) + 1;
    inboxFetchSeqByHost.set(ctx.hostId, seq);
    void ctx.rpc
      .invoke<UnifiedInboxSnapshot>('inbox.snapshot', { includeResolved: true })
      .then((snap) => {
        if (!snap || inboxFetchSeqByHost.get(ctx.hostId) !== seq) return;
        const activeId = ctx.activeHostRef.current?.hostId;
        useAttentionStore.getState().syncUnifiedInbox(ctx.hostId, snap, activeId);
        if (useAttentionStore.getState().unifiedInboxByHost[ctx.hostId] !== snap) return;
        applyInboxUnreadToRosterSetters({
          targetHostId: ctx.hostId,
          activeHostId: activeId,
          snapshot: snap,
          setBots: ctx.setBots,
          setGroupChats: ctx.setGroupChats,
        });
      })
      .catch(() => {});
  }
  return true;
}

export function handleBotSessionsChangedTopicEvent(
  ctx: HostTopicEventContext,
  ev: { topic: string; type: string; payload: Record<string, unknown> },
): void {
  const payloadBotId =
    typeof ev.payload.botId === 'string' && ev.payload.botId ? ev.payload.botId : (ev.topic.split(':')[1] ?? '');
  if (!payloadBotId) return;
  const payloadSessionIds = Array.isArray(ev.payload.sessionIds)
    ? ev.payload.sessionIds.filter((s): s is string => typeof s === 'string' && s.length > 0)
    : [];
  const trackedSid = ctx.activeBotSessionRef?.current.get(payloadBotId);
  const sessionIdsToReload = new Set<string>(payloadSessionIds);
  if (trackedSid) sessionIdsToReload.add(trackedSid);

  void ctx.rpc
    .invoke<MobileConversationItem[]>('conversations.list', { botId: payloadBotId })
    .then((nextSessions) => {
      if (ctx.activeHostRef.current?.hostId !== ctx.hostId) return;
      const list = Array.isArray(nextSessions) ? nextSessions : [];
      ctx.setProjectedBotConversations?.(payloadBotId, list);
      const anySessionRunning = list.some(
        (s) => s.runtimeSummary?.state === 'running' || s.runtimeSummary?.state === 'awaiting',
      );
      if (!anySessionRunning) {
        useRunStreamStore.getState().removeActiveEntityRunByEntity('bot', payloadBotId);
      }
      if (sessionIdsToReload.size === 0 && list[0]) {
        sessionIdsToReload.add(list[0].id);
      }
      const activeBySession = useRunStreamStore.getState().activeRunsBySession;
      for (const sid of sessionIdsToReload) {
        const sessionMeta = list.find((s) => s.id === sid);
        const runtimeState = sessionMeta?.runtimeSummary?.state;
        const looksRunning = runtimeState === 'running' || runtimeState === 'awaiting';
        if (looksRunning && !isRunStatusActive(activeBySession[sid]?.status)) {
          const preOpenBotRunIds = captureActiveBotRunIds(payloadBotId);
          void ctx.chatCtrl
            .openBot(payloadBotId, sid)
            .then((opened) => {
              if (ctx.activeHostRef.current?.hostId !== ctx.hostId) return;
              if (opened.activeRuns) {
                ctx.hydrateBotActiveRuns?.(payloadBotId, opened.activeRuns, sid, ctx.rpc, {
                  preExistingBotRunIds: preOpenBotRunIds,
                });
              }
              if (opened.latestFailedRun !== undefined) {
                useRunStreamStore.getState().setSessionFailedRun(sid, opened.latestFailedRun);
              }
              if (opened.page) {
                if (opened.page.etag) ctx.pageEtagBySessionRef.current.set(sid, opened.page.etag);
                ctx.nextBeforeSeqRef.current[sid] = opened.page.nextBeforeSeq;
                ctx.setHasMoreBySession((prev) => ({ ...prev, [sid]: opened.page!.hasMore }));
                ctx.setProjectedSessionMessages(sid, opened.page.messages);
                ctx.runPageCacheWrite(ctx.hostId, () =>
                  ctx.workspaceCache.saveSessionSnapshot(ctx.hostId, {
                    botId: payloadBotId,
                    sessionId: sid,
                    title: sessionMeta?.title,
                    lastSeq: opened.page!.messages.at(-1)?.seq ?? 0,
                    updatedAt: Date.now(),
                    messages: toCacheableMessages(opened.page!.messages),
                  }),
                );
              }
            })
            .catch(() => {});
          continue;
        }
        const localActiveRun = activeBySession[sid];
        if (sessionMeta && !looksRunning && localActiveRun && isRunStatusActive(localActiveRun.status)) {
          void catchUpAndReconcileRun({
            runId: localActiveRun.runId,
            hostId: ctx.hostId,
            chatCtrl: ctx.chatCtrl,
            getCurrentHostId: () => ctx.activeHostRef.current?.hostId,
            deleteBatchedRun: ctx.deleteBatchedRun,
            reconcileCaughtTerminalRun: ctx.reconcileCaughtTerminalRun,
          }).catch(() => {});
        }
        const prevEtag = ctx.pageEtagBySessionRef.current.get(sid);
        void ctx.chatCtrl
          .loadPage(payloadBotId, sid, undefined, 30, prevEtag)
          .then((page) => {
            if (ctx.activeHostRef.current?.hostId !== ctx.hostId) return;
            if (page.etag) ctx.pageEtagBySessionRef.current.set(sid, page.etag);
            if (page.unchanged) return;
            ctx.nextBeforeSeqRef.current[sid] = page.nextBeforeSeq;
            ctx.setHasMoreBySession((prev) => ({ ...prev, [sid]: page.hasMore }));
            ctx.setProjectedSessionMessages(sid, page.messages);
            ctx.runPageCacheWrite(ctx.hostId, () =>
              ctx.workspaceCache.saveSessionSnapshot(ctx.hostId, {
                botId: payloadBotId,
                sessionId: sid,
                title: sessionMeta?.title,
                lastSeq: page.messages.at(-1)?.seq ?? 0,
                updatedAt: Date.now(),
                messages: toCacheableMessages(page.messages),
              }),
            );
          })
          .catch(() => {});
      }
    })
    .catch(() => {});
}

function syncActiveGroupRoundStreams(params: {
  ctx: HostTopicEventContext;
  groupChatId: string;
  groupSessionId: string;
  roundId: string;
  excludeRunId?: string;
}): void {
  const { ctx, groupChatId, groupSessionId, roundId, excludeRunId } = params;
  const registerFn = ctx.registerGroupRunStreams ?? ctx.registerGroupRunStreamsRef?.current;
  if (!roundId || !registerFn) return;
  void ctx.rpc
    .invoke<MobileGroupRound>('groupChats.rounds.get', { roundId })
    .then((round) => {
      if (ctx.activeHostRef.current?.hostId !== ctx.hostId) return;
      if (!round || round.cancelled || !Array.isArray(round.activeRunIds) || round.activeRunIds.length === 0) return;
      const store = useRunStreamStore.getState();
      const untrackedRunIds = round.activeRunIds.filter((rid) => {
        if (!rid || rid === excludeRunId) return false;
        const target = store.runTargets[rid];
        const active = store.activeRuns[rid];
        return !(target?.kind === 'group' && active && isRunStatusActive(active.status));
      });
      if (untrackedRunIds.length > 0) {
        void registerFn(ctx.rpc, groupChatId, groupSessionId, untrackedRunIds, round.id, round);
      }
    })
    .catch(() => {});
}

export function handleGroupSessionsChangedTopicEvent(
  ctx: HostTopicEventContext,
  ev: { topic: string; type: string; payload: Record<string, unknown> },
): void {
  const payloadGroupId =
    typeof ev.payload.groupChatId === 'string' && ev.payload.groupChatId
      ? ev.payload.groupChatId
      : (ev.topic.split(':')[1] ?? '');
  if (!payloadGroupId) return;
  const payloadSessionIds = Array.isArray(ev.payload.sessionIds)
    ? ev.payload.sessionIds.filter((s): s is string => typeof s === 'string' && s.length > 0)
    : [];
  const trackedSid = ctx.activeGroupSessionRef.current.get(payloadGroupId);
  const sessionIdsToReload = new Set<string>(payloadSessionIds);
  if (trackedSid) sessionIdsToReload.add(trackedSid);

  void Promise.all([
    ctx.rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null),
    ctx.rpc.invoke<MobileGroupSession[]>('groupChats.sessions.list', { groupChatId: payloadGroupId }).catch(() => null),
  ]).then(([nextGroupChats, nextSessions]) => {
    if (ctx.activeHostRef.current?.hostId !== ctx.hostId) return;
    if (Array.isArray(nextGroupChats)) ctx.setGroupChats(nextGroupChats);
    if (Array.isArray(nextSessions)) {
      ctx.setProjectedGroupSessions(payloadGroupId, nextSessions);
      const activeByGroupSession = useRunStreamStore.getState().activeRunsByGroupSession;
      const anySessionSummaryRunning = nextSessions.some(
        (s) => s.runtimeSummary?.state === 'running' || s.runtimeSummary?.state === 'awaiting',
      );
      const hasActiveGroupRun =
        anySessionSummaryRunning || nextSessions.some((s) => (activeByGroupSession[s.id]?.length ?? 0) > 0);
      if (!hasActiveGroupRun) {
        useRunStreamStore.getState().removeActiveEntityRunByEntity('group', payloadGroupId);
      }
      if (sessionIdsToReload.size === 0 && nextSessions[0]) {
        sessionIdsToReload.add(nextSessions[0].id);
      }
    }
    for (const sid of sessionIdsToReload) {
      const matchedSession = nextSessions?.find((s) => s.id === sid);
      const trackedRoundId = useRunStreamStore
        .getState()
        .activeRunsByGroupSession[sid]?.find((entry) => entry.roundId)?.roundId;
      void ctx.rpc
        .invoke<{ items: MobileGroupMessage[]; failedRuns?: unknown[] }>('groupChats.messages.page', {
          groupChatId: payloadGroupId,
          groupSessionId: sid,
          limit: 80,
        })
        .then((page) => {
          if (ctx.activeHostRef.current?.hostId !== ctx.hostId) return;
          if (Array.isArray(page?.failedRuns)) {
            const normalizedFailed = page.failedRuns
              .map(normalizeMobileGroupFailedRun)
              .filter((entry): entry is MobileGroupFailedRun => Boolean(entry));
            useRunStreamStore.getState().setGroupSessionFailedRuns(sid, normalizedFailed);
          }
          let latestMessageRoundId: string | undefined;
          if (page?.items) {
            for (let i = page.items.length - 1; i >= 0; i -= 1) {
              const candidate = page.items[i]?.roundId;
              if (candidate) {
                latestMessageRoundId = candidate;
                break;
              }
            }
            ctx.setProjectedGroupMessages(sid, page.items);
            ctx.runPageCacheWrite(ctx.hostId, () =>
              ctx.workspaceCache.saveGroupSessionSnapshot(ctx.hostId, {
                groupChatId: payloadGroupId,
                sessionId: sid,
                title: matchedSession?.title,
                updatedAt: Date.now(),
                messages: toCacheableGroupMessages(page.items),
              }),
            );
          }
          const sessionLooksRunning =
            matchedSession?.runtimeSummary?.state === 'running' || matchedSession?.runtimeSummary?.state === 'awaiting';
          const roundIdToSync = trackedRoundId ?? (sessionLooksRunning ? latestMessageRoundId : undefined);
          if (roundIdToSync) {
            syncActiveGroupRoundStreams({
              ctx,
              groupChatId: payloadGroupId,
              groupSessionId: sid,
              roundId: roundIdToSync,
            });
          }
        })
        .catch(() => {});
    }
  });
}

/**
 * Records an incoming `run.usage` topic event as a reactive per-(host, session) tick
 * so active BOT chat views can refresh `conversations.context` live without polling.
 */
export function handleRunUsageTopicEvent(params: {
  hostId: string;
  runId: string;
  target?: RunTarget;
  payload?: Record<string, unknown>;
}): boolean {
  const { hostId, runId, payload } = params;
  if (!hostId || !runId) return false;
  const resolvedTarget = params.target ?? useRunStreamStore.getState().runTargets[runId];
  const sessionId =
    resolvedTarget?.kind === 'bot'
      ? resolvedTarget.sessionId
      : typeof payload?.sessionId === 'string' && payload.sessionId.trim()
        ? payload.sessionId.trim()
        : undefined;
  if (!sessionId) return false;
  useRunStreamStore.getState().bumpSessionUsageTick(makeSessionUsageKey(hostId, sessionId));
  return true;
}

/**
 * Synchronously records settled run activity and materializes deliverable replies into the
 * local session / group message store under deterministic `run:<runId>` before the active
 * run target is cleared, preventing a blank-frame gap during the follow-up page fetch.
 * Returns `true` when the target now has a local row for `runId` (so `clearRunTarget` is safe
 * immediately), or `false` when callers should keep the live row until the page fetch finishes.
 */
export function materializeOptimisticSettledTarget(params: {
  runId: string;
  target: RunTarget;
  settledStatus: string;
  snap: MobileActiveRunStream | undefined;
  setProjectedSessionMessages: (sessionId: string, incoming: readonly MobileChatMessage[]) => void;
  setProjectedGroupMessages: (sessionId: string, incoming: readonly MobileGroupMessage[]) => void;
}): boolean {
  const { runId, target, settledStatus, snap, setProjectedSessionMessages, setProjectedGroupMessages } = params;
  const settledActivity = extractSettledRunActivity(snap);
  if (settledActivity) {
    useRunStreamStore.getState().recordSettledRunActivity(settledActivity);
  }
  if (!isMobileDeliverableSettledStream(settledStatus, snap) || !snap) return false;

  if (target.kind === 'bot') {
    const currentMessages = useChatStore.getState().messagesBySession[target.sessionId] ?? [];
    const nextMessages = upsertOptimisticSettledBotMessage(currentMessages, { runId, snap });
    if (nextMessages !== currentMessages) {
      setProjectedSessionMessages(target.sessionId, nextMessages);
    }
    return true;
  }

  if (target.kind === 'group') {
    const currentGroupMessages = useChatStore.getState().groupMessagesBySession[target.groupSessionId] ?? [];
    const speaker = target.botId
      ? useRosterStore.getState().bots.find((candidate) => candidate.id === target.botId)
      : undefined;
    const nextGroupMessages = upsertOptimisticSettledGroupMessage(currentGroupMessages, {
      runId,
      botId: target.botId,
      botName: speaker?.name,
      roundId: target.roundId,
      snap,
    });
    if (nextGroupMessages !== currentGroupMessages) {
      setProjectedGroupMessages(target.groupSessionId, nextGroupMessages);
    }
    return true;
  }

  return false;
}

/**
 * Purges an unconfirmed optimistic settled 1:1 BOT message when the server confirms via
 * `unchanged: true` ETag that the run produced no persisted transcript row (e.g. silent settle).
 */
export function rollbackUnconfirmedOptimisticBotMessage(
  sessionId: string,
  runId: string,
  setProjectedSessionMessages: (sessionId: string, incoming: readonly MobileChatMessage[]) => void,
): void {
  const current = useChatStore.getState().messagesBySession[sessionId] ?? [];
  const next = removeUnconfirmedOptimisticRunMessage(current, runId);
  if (next !== current) {
    setProjectedSessionMessages(sessionId, next);
  }
}

export function handleSettledRunTargetRefresh(params: {
  ctx: HostTopicEventContext;
  runId: string;
  target: RunTarget;
  payload: Record<string, unknown>;
  snap: MobileActiveRunStream | undefined;
  clearRunTarget: (runId: string) => void;
}): void {
  const { ctx, runId, target, payload, snap, clearRunTarget } = params;
  const settledStatus = typeof payload.status === 'string' ? payload.status : (snap?.status ?? 'succeeded');

  if (target.kind === 'bot') {
    if (settledStatus === 'failed' || settledStatus === 'interrupted') {
      const errCode =
        typeof payload.error === 'string' && payload.error.trim()
          ? payload.error.trim()
          : snap?.error || 'EXECUTION_FAILED';
      const errDetail =
        payload.errorDetail && typeof payload.errorDetail === 'object' && !Array.isArray(payload.errorDetail)
          ? (payload.errorDetail as Record<string, unknown>)
          : snap?.errorDetail;
      const triggerFields = deriveLiveFailedRunTriggerFields(snap?.trigger);
      useRunStreamStore.getState().setSessionFailedRun(target.sessionId, {
        runId,
        status: settledStatus,
        error: errCode,
        ...(errDetail ? { errorDetail: errDetail } : {}),
        ...(typeof snap?.startedAt === 'number' ? { startedAt: snap.startedAt } : {}),
        endedAt: snap?.endedAt ?? Date.now(),
        ...(snap?.reasoningText ? { reasoningText: snap.reasoningText } : {}),
        ...(snap?.steps?.length ? { steps: snap.steps } : {}),
        ...(snap?.stepNotes?.length ? { stepNotes: snap.stepNotes } : {}),
        ...triggerFields,
        source: 'live',
      });
    } else if (settledStatus === 'succeeded') {
      useRunStreamStore.getState().setSessionFailedRun(target.sessionId, null);
    }
  } else if (target.kind === 'group') {
    const isEmptyPartialFailure = settledStatus === 'partial' && !isMobileDeliverableSettledStream(settledStatus, snap);
    if (settledStatus === 'failed' || settledStatus === 'interrupted' || isEmptyPartialFailure) {
      const errCode =
        typeof payload.error === 'string' && payload.error.trim()
          ? payload.error.trim()
          : snap?.error || (isEmptyPartialFailure ? 'EXECUTION_INTERRUPTED' : 'EXECUTION_FAILED');
      const errDetail =
        payload.errorDetail && typeof payload.errorDetail === 'object' && !Array.isArray(payload.errorDetail)
          ? (payload.errorDetail as Record<string, unknown>)
          : snap?.errorDetail;
      const botId = target.botId ?? '';
      const rosterState = useRosterStore.getState();
      const botName = (botId ? rosterState.bots.find((b) => b.id === botId)?.name : undefined) ?? botId ?? 'BOT';
      const groupMeta = rosterState.groupChats.find((g) => g.id === target.groupChatId);
      const optimisticallyRetryable = !groupMeta?.archived && groupMeta?.remoteGrantMode !== 'read_only';
      if (botId) {
        useRunStreamStore.getState().upsertGroupSessionFailedRun(target.groupSessionId, {
          runId,
          status: settledStatus === 'failed' ? 'failed' : 'interrupted',
          error: errCode,
          ...(errDetail ? { errorDetail: errDetail } : {}),
          ...(typeof snap?.startedAt === 'number' ? { startedAt: snap.startedAt } : {}),
          endedAt: snap?.endedAt ?? Date.now(),
          ...(snap?.reasoningText ? { reasoningText: snap.reasoningText } : {}),
          ...(snap?.steps?.length ? { steps: snap.steps } : {}),
          ...(snap?.stepNotes?.length ? { stepNotes: snap.stepNotes } : {}),
          botId,
          botName,
          ...(target.roundId ? { groupRoundId: target.roundId } : {}),
          retryable: optimisticallyRetryable,
          source: 'live',
        });
      }
    }
  }

  const materialized = materializeOptimisticSettledTarget({
    runId,
    target,
    settledStatus,
    snap,
    setProjectedSessionMessages: ctx.setProjectedSessionMessages,
    setProjectedGroupMessages: ctx.setProjectedGroupMessages,
  });

  const isGroupEmptyPartialFailure =
    target.kind === 'group' && settledStatus === 'partial' && !isMobileDeliverableSettledStream(settledStatus, snap);
  const deferClear =
    !materialized &&
    !isGroupEmptyPartialFailure &&
    (target.kind === 'bot' || target.kind === 'group') &&
    (settledStatus === 'succeeded' || settledStatus === 'partial');
  if (!deferClear) {
    clearRunTarget(runId);
  }

  if (target.kind === 'bot') {
    const prevEtag = ctx.pageEtagBySessionRef.current.get(target.sessionId);
    void ctx.chatCtrl
      .loadPage(target.botId, target.sessionId, undefined, 30, prevEtag)
      .then((page) => {
        if (ctx.activeHostRef.current?.hostId !== ctx.hostId) return;
        if (page.etag) ctx.pageEtagBySessionRef.current.set(target.sessionId, page.etag);
        if (page.unchanged) {
          rollbackUnconfirmedOptimisticBotMessage(target.sessionId, runId, ctx.setProjectedSessionMessages);
          return;
        }
        ctx.nextBeforeSeqRef.current[target.sessionId] = page.nextBeforeSeq;
        ctx.setHasMoreBySession((prev) => ({ ...prev, [target.sessionId]: page.hasMore }));
        ctx.setProjectedSessionMessages(target.sessionId, page.messages);
        ctx.runPageCacheWrite(ctx.hostId, () =>
          ctx.workspaceCache.saveSessionSnapshot(ctx.hostId, {
            botId: target.botId,
            sessionId: target.sessionId,
            lastSeq: snap?.lastSeq ?? 0,
            updatedAt: Date.now(),
            messages: toCacheableMessages(page.messages),
          }),
        );
      })
      .catch(() => {})
      .finally(() => {
        if (deferClear) clearRunTarget(runId);
      });
  } else if (target.kind === 'group') {
    if (target.roundId) {
      syncActiveGroupRoundStreams({
        ctx,
        groupChatId: target.groupChatId,
        groupSessionId: target.groupSessionId,
        roundId: target.roundId,
        excludeRunId: runId,
      });
    }
    void ctx.rpc
      .invoke<{ items: MobileGroupMessage[]; failedRuns?: unknown[] }>('groupChats.messages.page', {
        groupChatId: target.groupChatId,
        groupSessionId: target.groupSessionId,
        limit: 80,
      })
      .then((page) => {
        if (ctx.activeHostRef.current?.hostId !== ctx.hostId) return;
        if (Array.isArray(page?.failedRuns)) {
          const normalizedFailed = page.failedRuns
            .map(normalizeMobileGroupFailedRun)
            .filter((entry): entry is MobileGroupFailedRun => Boolean(entry));
          useRunStreamStore.getState().setGroupSessionFailedRuns(target.groupSessionId, normalizedFailed);
        }
        if (page?.items) {
          ctx.setProjectedGroupMessages(target.groupSessionId, page.items);
          ctx.runPageCacheWrite(ctx.hostId, () =>
            ctx.workspaceCache.saveGroupSessionSnapshot(ctx.hostId, {
              groupChatId: target.groupChatId,
              sessionId: target.groupSessionId,
              updatedAt: Date.now(),
              messages: toCacheableGroupMessages(page.items),
            }),
          );
        }
      })
      .catch(() => {})
      .finally(() => {
        if (deferClear) clearRunTarget(runId);
      });
  } else {
    void ctx.flowCtrl
      .listOverview()
      .then((overview) => {
        ctx.setFlows(overview.flows);
        ctx.setSchedules(overview.schedules);
      })
      .catch(() => {});
  }
}

export function reconcileCaughtTerminalRunTarget(params: {
  hostId: string;
  rpc: RemoteRpcClient;
  chatCtrl: ReturnType<typeof createBotChatController>;
  flowCtrl: ReturnType<typeof createFlowController> | null;
  runId: string;
  caught: MobileActiveRunStream;
  target: RunTarget | undefined;
  activeHostRef: React.MutableRefObject<{ hostId: string } | null>;
  pageEtagBySessionRef: React.MutableRefObject<Map<string, string>>;
  nextBeforeSeqRef: React.MutableRefObject<Record<string, number | undefined>>;
  setHasMoreBySession: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  setProjectedSessionMessages: (sessionId: string, incoming: readonly MobileChatMessage[]) => void;
  setProjectedGroupMessages: (sessionId: string, incoming: readonly MobileGroupMessage[]) => void;
  setFlows: React.Dispatch<React.SetStateAction<MobileFlowSummary[]>>;
  setSchedules: React.Dispatch<React.SetStateAction<MobileScheduleSummary[]>>;
  clearRunTarget: (runId: string) => void;
}): void {
  const {
    hostId,
    rpc,
    chatCtrl,
    flowCtrl,
    runId,
    caught,
    target,
    activeHostRef,
    pageEtagBySessionRef,
    nextBeforeSeqRef,
    setHasMoreBySession,
    setProjectedSessionMessages,
    setProjectedGroupMessages,
    setFlows,
    setSchedules,
    clearRunTarget,
  } = params;
  const isDeliverableStatus = caught.status === 'succeeded' || caught.status === 'partial';
  const materialized =
    target && isDeliverableStatus
      ? materializeOptimisticSettledTarget({
          runId,
          target,
          settledStatus: caught.status,
          snap: caught,
          setProjectedSessionMessages,
          setProjectedGroupMessages,
        })
      : false;
  const isGroupEmptyPartialFailure =
    target?.kind === 'group' && caught.status === 'partial' && !isMobileDeliverableSettledStream(caught.status, caught);
  const deferClear = !materialized && !isGroupEmptyPartialFailure && isDeliverableStatus;

  if (target?.kind === 'bot') {
    if (caught.status === 'failed' || caught.status === 'interrupted') {
      const triggerFields = deriveLiveFailedRunTriggerFields(caught.trigger);
      useRunStreamStore.getState().setSessionFailedRun(target.sessionId, {
        runId,
        status: caught.status,
        error: caught.error || 'EXECUTION_FAILED',
        ...(caught.errorDetail ? { errorDetail: caught.errorDetail } : {}),
        ...(typeof caught.startedAt === 'number' ? { startedAt: caught.startedAt } : {}),
        endedAt: caught.endedAt ?? Date.now(),
        ...(caught.reasoningText ? { reasoningText: caught.reasoningText } : {}),
        ...(caught.steps.length > 0 ? { steps: caught.steps } : {}),
        ...(caught.stepNotes?.length ? { stepNotes: caught.stepNotes } : {}),
        ...triggerFields,
        source: 'live',
      });
      clearRunTarget(runId);
      void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
    } else if (isDeliverableStatus) {
      if (caught.status === 'succeeded') useRunStreamStore.getState().setSessionFailedRun(target.sessionId, null);
      if (!deferClear) clearRunTarget(runId);
      void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
      const prevEtag = pageEtagBySessionRef.current.get(target.sessionId);
      void chatCtrl
        .loadPage(target.botId, target.sessionId, undefined, 30, prevEtag)
        .then((page) => {
          if (activeHostRef.current?.hostId !== hostId) return;
          if (page.etag) pageEtagBySessionRef.current.set(target.sessionId, page.etag);
          if (page.unchanged) {
            rollbackUnconfirmedOptimisticBotMessage(target.sessionId, runId, setProjectedSessionMessages);
            return;
          }
          nextBeforeSeqRef.current[target.sessionId] = page.nextBeforeSeq;
          setHasMoreBySession((prev) => ({ ...prev, [target.sessionId]: page.hasMore }));
          setProjectedSessionMessages(target.sessionId, page.messages);
        })
        .catch(() => {})
        .finally(() => {
          if (deferClear) clearRunTarget(runId);
        });
    } else if (!isRunStatusActive(caught.status)) {
      clearRunTarget(runId);
      void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
    }
  } else if (target?.kind === 'flow' && !isRunStatusActive(caught.status)) {
    clearRunTarget(runId);
    void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
    if (flowCtrl) {
      void flowCtrl
        .listOverview()
        .then((nextOverview) => {
          if (activeHostRef.current?.hostId !== hostId) return;
          setFlows(nextOverview.flows);
          setSchedules(nextOverview.schedules);
        })
        .catch(() => {});
    }
  } else if (target?.kind === 'group' && !isRunStatusActive(caught.status)) {
    const isEmptyPartialFailure =
      caught.status === 'partial' && !isMobileDeliverableSettledStream(caught.status, caught);
    if (caught.status === 'failed' || caught.status === 'interrupted' || isEmptyPartialFailure) {
      const botId = target.botId ?? '';
      const rosterState = useRosterStore.getState();
      const botName = (botId ? rosterState.bots.find((b) => b.id === botId)?.name : undefined) ?? botId ?? 'BOT';
      const groupMeta = rosterState.groupChats.find((g) => g.id === target.groupChatId);
      const optimisticallyRetryable = !groupMeta?.archived && groupMeta?.remoteGrantMode !== 'read_only';
      if (botId) {
        useRunStreamStore.getState().upsertGroupSessionFailedRun(target.groupSessionId, {
          runId,
          status: caught.status === 'failed' ? 'failed' : 'interrupted',
          error: caught.error || (isEmptyPartialFailure ? 'EXECUTION_INTERRUPTED' : 'EXECUTION_FAILED'),
          ...(caught.errorDetail ? { errorDetail: caught.errorDetail } : {}),
          ...(typeof caught.startedAt === 'number' ? { startedAt: caught.startedAt } : {}),
          endedAt: caught.endedAt ?? Date.now(),
          ...(caught.reasoningText ? { reasoningText: caught.reasoningText } : {}),
          ...(caught.steps.length > 0 ? { steps: caught.steps } : {}),
          ...(caught.stepNotes?.length ? { stepNotes: caught.stepNotes } : {}),
          botId,
          botName,
          ...(target.roundId ? { groupRoundId: target.roundId } : {}),
          retryable: optimisticallyRetryable,
          source: 'live',
        });
      }
    }
    if (!deferClear) clearRunTarget(runId);
    void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
    void rpc
      .invoke<{ items: MobileGroupMessage[]; failedRuns?: unknown[] }>('groupChats.messages.page', {
        groupChatId: target.groupChatId,
        groupSessionId: target.groupSessionId,
        limit: 80,
      })
      .then((page) => {
        if (activeHostRef.current?.hostId !== hostId) return;
        if (Array.isArray(page?.failedRuns)) {
          const normalizedFailed = page.failedRuns
            .map(normalizeMobileGroupFailedRun)
            .filter((entry): entry is MobileGroupFailedRun => Boolean(entry));
          useRunStreamStore.getState().setGroupSessionFailedRuns(target.groupSessionId, normalizedFailed);
        }
        if (page?.items) {
          setProjectedGroupMessages(target.groupSessionId, page.items);
        }
      })
      .catch(() => {
        // Best-effort group message reconciliation.
      })
      .finally(() => {
        if (deferClear) clearRunTarget(runId);
      });
  }
}

/**
 * Attaches the active host's topic-event router to an RPC session, dispatching
 * inbox, host status, BOT/group session, flow overview, and live run streaming events.
 */
export function bindActiveHostTopicEvents(params: {
  topicCtx: HostTopicEventContext;
  runTargetRef: React.MutableRefObject<Map<string, RunTarget>>;
  streamBatcherRef: React.MutableRefObject<{
    enqueue: (key: string, value: MobileActiveRunStream, immediate?: boolean) => void;
  } | null>;
  removeQueuedRun: (runId: string) => void;
  clearRunTarget: (runId: string) => void;
}): void {
  const { topicCtx, runTargetRef, streamBatcherRef, removeQueuedRun, clearRunTarget } = params;
  const { hostId, rpc, chatCtrl, flowCtrl, activeHostRef, setFlows, setSchedules, setHostSummary } = topicCtx;

  rpc.onTopicEvent((ev) => {
    if (handleInboxChangedTopicEvent(topicCtx, ev)) return;
    if (activeHostRef.current?.hostId !== hostId) return;
    if (handleHostStatusTopicEvent(topicCtx, ev)) return;
    if (ev.topic.startsWith('bot:') && ev.type === 'sessions.changed') {
      handleBotSessionsChangedTopicEvent(topicCtx, ev);
      return;
    }
    if (ev.topic.startsWith('bot:') && ev.type === 'memory.changed') {
      const payloadBotId =
        typeof ev.payload.botId === 'string' && ev.payload.botId ? ev.payload.botId : (ev.topic.split(':')[1] ?? '');
      const epoch = typeof ev.payload.epoch === 'number' ? ev.payload.epoch : 0;
      if (payloadBotId) {
        useChatStore.getState().bumpBotMemoryEpoch(payloadBotId, epoch);
      }
      return;
    }
    if (ev.topic.startsWith('group:') && ev.type === 'group.sessions.changed') {
      handleGroupSessionsChangedTopicEvent(topicCtx, ev);
      return;
    }
    if (ev.topic === 'flows:overview') {
      void flowCtrl
        .listOverview()
        .then((overview) => {
          setFlows(overview.flows);
          setSchedules(overview.schedules);
          useRunStreamStore.getState().reconcileActiveFlowRuns(overview.flows);
        })
        .catch(() => {
          // Best-effort flows overview refresh.
        });
      return;
    }
    if (!ev.topic.startsWith('run:')) return;
    const runId = ev.topic.slice(4);
    if (ev.type === 'run.usage') {
      handleRunUsageTopicEvent({
        hostId,
        runId,
        target: runTargetRef.current.get(runId),
        payload: ev.payload,
      });
      return;
    }
    const snap = chatCtrl.getActiveRun(runId);
    const isSettledEvent = ev.type === 'settled' || ev.type === 'run.settled';
    if (snap) {
      streamBatcherRef.current?.enqueue(runId, snap, isSettledEvent);
      if (snap.status !== 'queued') {
        removeQueuedRun(runId);
      }
    }
    if (isSettledEvent) {
      useRunStreamStore.getState().removeActiveEntityRunByRunId(runId);
      removeQueuedRun(runId);
      void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {
        // Best-effort unsubscribe on settled run topic.
      });
      const target = runTargetRef.current.get(runId);
      if (target) {
        handleSettledRunTargetRefresh({ ctx: topicCtx, runId, target, payload: ev.payload, snap, clearRunTarget });
      }
      void rpc
        .invoke<HostSummarySnapshot>('remote.hostSummary', {})
        .then((sum) => setHostSummary(sum))
        .catch(() => {
          // Best-effort host summary refresh after settled run.
        });
    }
  });
}
