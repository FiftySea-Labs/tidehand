import { reconcileReconnectedHost } from '@tidehand/remote-client';
import type {
  ActiveEntityRunSummary,
  RemoteRpcClient,
  UnifiedInboxSnapshot,
  WorkspaceFrameCache,
} from '@tidehand/remote-protocol';
import type { createAttentionController, MobileAttentionItem } from '../../features/attention/attentionStore';
import type {
  createBotChatController,
  MobileBotSummary,
  MobileChatMessage,
  MobileConversationItem,
  MobileHydratedActiveRun,
} from '../../features/bots/botChatStore';
import {
  buildWorkspaceMetaPatch,
  toCacheableConversations,
  type createDebouncedMetaPersister,
  type PersistedSyncCursor,
} from '../../features/cache/workspaceCacheBridge';
import { sharedModelSwitchWriteFence } from '../../features/bots/modelSelection';
import {
  normalizeMobileFlowList,
  normalizeScheduleList,
  type createFlowController,
  type MobileFlowGroup,
  type MobileFlowSummary,
  type MobileScheduleSummary,
} from '../../features/flows/flowStore';
import type { MobileBotGroup, MobileGroupChat, MobileSidebarPrefs } from '../../features/groups/groupChatStore';
import { useRosterPrefsStore } from '../../features/groups/rosterPrefsStore';
import { PROJECTS_CAPABILITY, type MobileProjectSummary } from '../../features/projects/projectClient';
import type { createMultiHostPool } from '../../features/hosts/hostPool';
import { applyPendingReadQueueToSnapshot, type DurableReadQueueStore } from '../../features/inbox/durableReadQueue';
import { applyInboxUnreadToRosterSetters } from '../../features/inbox/unreadSyncHelpers';
import { type createNativePushSealBridge, resolveNativePushToken } from '../../features/notifications/nativePushToken';
import { syncHostNotificationAvatars } from '../../features/notifications/notificationAvatarSync';
import { registerHostSealedPush, type PushRegistrationStatus } from '../../features/notifications/pushRegistration';
import type { MobileLanguage } from '../../i18n';
import {
  useAttentionStore,
  useChatStore,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
  type WorkspaceHydrationState,
} from '../../stores/remoteStores';
import { resolveMobileDeviceIdentity } from '../../transport/deviceInfo';
import type { createMobileSecretStorage } from '../../transport/persistentStorage';
import type { PairedHostCredential } from '../../transport/secureStore';
import { captureActiveBotRunIds } from './activeRunSyncHelpers';
import {
  areBotConversationsEqual,
  resolveOpenBotEtagOptions,
  toCacheableMessages,
  tryLoadFirstBotSnapshot,
} from './helpers';
import type { HydrateBotActiveRunsOptions } from './hydrateBotActiveRuns';
import type { HostSummarySnapshot } from './types';

export interface FetchedHostSnapshot {
  hasFreshSnapshot: boolean;
  unchanged?: boolean;
  activeRunIds?: ReadonlySet<string>;
  summary: HostSummarySnapshot | null;
  attList: MobileAttentionItem[] | null;
  botList: MobileBotSummary[] | null;
  groupList: MobileBotGroup[] | null;
  flowGroupList: MobileFlowGroup[] | null;
  prefsRes: MobileSidebarPrefs | null;
  groupChatList: MobileGroupChat[] | null;
  projectList?: MobileProjectSummary[] | null;
  overview: { flows: MobileFlowSummary[]; schedules: MobileScheduleSummary[] } | null;
}

const activeBotViewStacks = new Map<string, Array<{ token: symbol; sessionId: string | undefined }>>();

/**
 * Tracks actively mounted mobile BOT chat screens with per-bot reference stacks
 * so nested/stacked screen pushes and pops never clobber the underlying active
 * session, and reconnect snapshot refreshes reload only viewed sessions.
 */
export function registerActiveBotViewSession(botId: string, sessionId?: string): () => void {
  if (!botId) return () => {};
  const token = Symbol(botId);
  const stack = activeBotViewStacks.get(botId) ?? [];
  stack.push({ token, sessionId });
  activeBotViewStacks.set(botId, stack);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const current = activeBotViewStacks.get(botId);
    if (!current) return;
    const idx = current.findIndex((entry) => entry.token === token);
    if (idx >= 0) {
      current.splice(idx, 1);
    }
    if (current.length === 0) {
      activeBotViewStacks.delete(botId);
    }
  };
}

export function getSubscribedBotSessionsSnapshot(): Map<string, string | undefined> {
  const snapshot = new Map<string, string | undefined>();
  for (const [botId, stack] of activeBotViewStacks.entries()) {
    if (stack.length > 0) {
      snapshot.set(botId, stack[stack.length - 1]!.sessionId);
    }
  }
  return snapshot;
}

const activeGroupViewStacks = new Map<string, Array<{ token: symbol; sessionId: string | undefined }>>();

/**
 * Tracks actively mounted mobile Group Chat screens with per-group reference stacks
 * so reconnect and foreground catch-up restore `group:<id>:sessions` subscriptions
 * and reload only viewed group sessions.
 */
export function registerActiveGroupViewSession(groupChatId: string, sessionId?: string): () => void {
  if (!groupChatId) return () => {};
  const token = Symbol(groupChatId);
  const stack = activeGroupViewStacks.get(groupChatId) ?? [];
  stack.push({ token, sessionId });
  activeGroupViewStacks.set(groupChatId, stack);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const current = activeGroupViewStacks.get(groupChatId);
    if (!current) return;
    const idx = current.findIndex((entry) => entry.token === token);
    if (idx >= 0) {
      current.splice(idx, 1);
    }
    if (current.length === 0) {
      activeGroupViewStacks.delete(groupChatId);
    }
  };
}

export function getSubscribedGroupSessionsSnapshot(): Map<string, string | undefined> {
  const snapshot = new Map<string, string | undefined>();
  for (const [groupChatId, stack] of activeGroupViewStacks.entries()) {
    if (stack.length > 0) {
      snapshot.set(groupChatId, stack[stack.length - 1]!.sessionId);
    }
  }
  return snapshot;
}

/**
 * Selects which BOT conversation snapshots to fetch after a host snapshot commit:
 * - On reconnect (`isReconnect: true`), skips sessions no longer subscribed by any active view
 *   and fetches only actively subscribed `(botId, sessionId)` targets.
 * - On initial cold connect (`isReconnect: false`), fetches subscribed targets if present,
 *   otherwise warms the first BOT in the roster.
 */
export function selectReconnectSnapshotTarget(params: {
  botList: readonly { id: string }[] | null;
  subscribedBotSessions: ReadonlyMap<string, string | undefined>;
  isReconnect: boolean;
}): Array<{ botId: string; sessionId?: string }> {
  const { botList, subscribedBotSessions, isReconnect } = params;
  if (subscribedBotSessions.size > 0) {
    const validBotIds = botList ? new Set(botList.map((b) => b.id)) : null;
    const targets: Array<{ botId: string; sessionId?: string }> = [];
    for (const [botId, sessionId] of subscribedBotSessions.entries()) {
      if (validBotIds && !validBotIds.has(botId)) continue;
      targets.push({ botId, sessionId });
    }
    return targets;
  }
  if (isReconnect) {
    return [];
  }
  if (botList?.[0]) {
    return [{ botId: botList[0].id, sessionId: undefined }];
  }
  return [];
}

export async function fetchHostSnapshotOrLegacy(params: {
  hostId: string;
  rpc: RemoteRpcClient;
  chatCtrl: ReturnType<typeof createBotChatController>;
  flowCtrl: ReturnType<typeof createFlowController>;
  attCtrl: ReturnType<typeof createAttentionController> | undefined;
  initialTopics: readonly string[];
  activeRunCursors: Map<string, number>;
  activeHostId: () => string | undefined;
  syncCursorByHost: Map<string, PersistedSyncCursor>;
  /**
   * True when local workspace metadata is already populated (either hydrated from
   * non-empty offline cache or already live). When false, forces `sinceRevision: 0`
   * so a 304 response can never leave the screen blank.
   */
  hasLocalWorkspaceState?: boolean;
}): Promise<FetchedHostSnapshot> {
  const {
    hostId,
    rpc,
    chatCtrl,
    flowCtrl,
    attCtrl,
    initialTopics,
    activeRunCursors,
    activeHostId,
    syncCursorByHost,
    hasLocalWorkspaceState = true,
  } = params;

  let summary: HostSummarySnapshot | null = null;
  let attList: MobileAttentionItem[] | null = null;
  let botList: MobileBotSummary[] | null = null;
  let groupList: MobileBotGroup[] | null = null;
  let flowGroupList: MobileFlowGroup[] | null = null;
  let prefsRes: MobileSidebarPrefs | null = null;
  let groupChatList: MobileGroupChat[] | null = null;
  let projectList: MobileProjectSummary[] | null = null;
  let overview: { flows: MobileFlowSummary[]; schedules: MobileScheduleSummary[] } | null = null;

  const cachedCursor = syncCursorByHost.get(hostId);
  const canUsePersistedCursor = Boolean(
    hasLocalWorkspaceState &&
      cachedCursor &&
      cachedCursor.revision > 0 &&
      typeof cachedCursor.syncEpoch === 'string' &&
      cachedCursor.syncEpoch.trim().length > 0,
  );
  const syncPromise = rpc.hasNegotiatedCapability('sync-v1')
    ? rpc
        .invoke<{
          unchanged?: boolean;
          revision?: number;
          aclVersion?: number;
          syncEpoch?: string;
          hostSummary?: HostSummarySnapshot;
          bots?: MobileBotSummary[];
          botGroups?: MobileBotGroup[];
          flowGroups?: MobileFlowGroup[];
          sidebarPrefs?: MobileSidebarPrefs;
          groupChats?: MobileGroupChat[];
          projects?: MobileProjectSummary[];
          flows?: MobileFlowSummary[];
          schedules?: MobileScheduleSummary[];
          attentions?: MobileAttentionItem[];
          inboxSnapshot?: UnifiedInboxSnapshot;
          activeEntityRuns?: ActiveEntityRunSummary[];
        }>('remote.syncSnapshot', {
          sinceRevision: canUsePersistedCursor ? cachedCursor!.revision : 0,
          sinceAclVersion: canUsePersistedCursor ? cachedCursor!.aclVersion : -1,
          ...(canUsePersistedCursor ? { sinceEpoch: cachedCursor!.syncEpoch!.trim() } : {}),
        })
        .catch(() => null)
    : Promise.resolve(null);

  const [, snapshot] = await Promise.all([rpc.subscribe(initialTopics as never).catch(() => {}), syncPromise]);

  let activeRunIds: ReadonlySet<string> | undefined;

  if (snapshot && snapshot.unchanged === true && typeof snapshot.revision === 'number') {
    const nextSyncEpoch =
      typeof snapshot.syncEpoch === 'string' && snapshot.syncEpoch.trim()
        ? snapshot.syncEpoch.trim()
        : cachedCursor?.syncEpoch;
    if (nextSyncEpoch) {
      syncCursorByHost.set(hostId, {
        revision: snapshot.revision,
        aclVersion: typeof snapshot.aclVersion === 'number' ? snapshot.aclVersion : (cachedCursor?.aclVersion ?? 0),
        syncEpoch: nextSyncEpoch,
      });
    } else {
      syncCursorByHost.delete(hostId);
    }
    if (Array.isArray(snapshot.attentions)) {
      attList = attCtrl ? attCtrl.hydrate(snapshot.attentions) : snapshot.attentions;
    }
    if (Array.isArray(snapshot.activeEntityRuns)) {
      useRunStreamStore.getState().setActiveEntityRuns(snapshot.activeEntityRuns);
      activeRunIds = new Set(snapshot.activeEntityRuns.map((r) => r.runId));
    }
    return {
      hasFreshSnapshot: true,
      unchanged: true,
      activeRunIds,
      summary: null,
      attList,
      botList: null,
      groupList: null,
      flowGroupList: null,
      prefsRes: null,
      groupChatList: null,
      projectList: null,
      overview: null,
    };
  }

  if (snapshot && snapshot.unchanged !== true && typeof snapshot.revision === 'number') {
    const nextSyncEpoch =
      typeof snapshot.syncEpoch === 'string' && snapshot.syncEpoch.trim() ? snapshot.syncEpoch.trim() : undefined;
    if (nextSyncEpoch) {
      syncCursorByHost.set(hostId, {
        revision: snapshot.revision,
        aclVersion: typeof snapshot.aclVersion === 'number' ? snapshot.aclVersion : 0,
        syncEpoch: nextSyncEpoch,
      });
    } else {
      // Older hosts without `syncEpoch` must never persist a cold-start 304 cursor.
      syncCursorByHost.delete(hostId);
    }
    summary = snapshot.hostSummary ?? null;
    botList = Array.isArray(snapshot.bots) ? snapshot.bots : null;
    groupList = Array.isArray(snapshot.botGroups) ? snapshot.botGroups : null;
    flowGroupList = Array.isArray(snapshot.flowGroups) ? snapshot.flowGroups : null;
    prefsRes = snapshot.sidebarPrefs ?? null;
    groupChatList = Array.isArray(snapshot.groupChats) ? snapshot.groupChats : null;
    if (Array.isArray(snapshot.projects)) {
      projectList = snapshot.projects;
    } else if (rpc.hasNegotiatedCapability(PROJECTS_CAPABILITY)) {
      const projRes = await rpc
        .invoke<{ projects?: MobileProjectSummary[] }>('projects.list', { includeArchived: true })
        .catch(() => null);
      if (Array.isArray(projRes?.projects)) projectList = projRes.projects;
    }
    overview = {
      flows: Array.isArray(snapshot.flows) ? normalizeMobileFlowList(snapshot.flows) : [],
      schedules: snapshot.schedules !== undefined ? normalizeScheduleList(snapshot.schedules) : [],
    };
    if (Array.isArray(snapshot.attentions)) {
      attList = attCtrl ? attCtrl.hydrate(snapshot.attentions) : snapshot.attentions;
    }
    if (snapshot.inboxSnapshot && typeof snapshot.inboxSnapshot === 'object') {
      useAttentionStore.getState().syncUnifiedInbox(hostId, snapshot.inboxSnapshot, activeHostId(), { force: true });
    } else {
      useAttentionStore.getState().syncUnifiedInbox(hostId, null, activeHostId(), { force: true });
    }
    if (Array.isArray(snapshot.activeEntityRuns)) {
      useRunStreamStore.getState().setActiveEntityRuns(snapshot.activeEntityRuns);
      activeRunIds = new Set(snapshot.activeEntityRuns.map((r) => r.runId));
    }
  } else {
    const [reconciled, legacyBots, legacyOverview, legacyGroups, legacyPrefs, legacyGroupChats, legacyProjects] =
      await Promise.all([
        reconcileReconnectedHost({
          rpc,
          activeRunCursors,
          onRunEvents: () => {},
        }).catch(() => null),
        chatCtrl.listBots().catch(() => null),
        flowCtrl.listOverview().catch(() => null),
        rpc.invoke<MobileBotGroup[]>('botGroups.list', {}).catch(() => null),
        rpc.invoke<MobileSidebarPrefs>('sidebarPrefs.get', {}).catch(() => null),
        rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null),
        rpc.hasNegotiatedCapability(PROJECTS_CAPABILITY)
          ? rpc
              .invoke<{ projects?: MobileProjectSummary[] }>('projects.list', { includeArchived: true })
              .catch(() => null)
          : Promise.resolve(null),
      ]);
    summary = (reconciled?.hostSummary as HostSummarySnapshot | null) ?? null;
    botList = legacyBots;
    overview = legacyOverview;
    groupList = legacyGroups;
    prefsRes = legacyPrefs;
    groupChatList = legacyGroupChats;
    projectList = Array.isArray(legacyProjects?.projects) ? legacyProjects.projects : null;
    if (reconciled?.pendingAttentions) {
      const items = reconciled.pendingAttentions as unknown as MobileAttentionItem[];
      attList = attCtrl ? attCtrl.hydrate(items) : items;
    } else if (attCtrl) {
      attList = await attCtrl.sync().catch(() => null);
    }
  }

  const hasFreshSnapshot =
    Boolean(snapshot && snapshot.unchanged !== true && typeof snapshot.revision === 'number') ||
    summary !== null ||
    botList !== null ||
    attList !== null ||
    overview !== null ||
    Array.isArray(groupList) ||
    Array.isArray(flowGroupList) ||
    prefsRes !== null ||
    Array.isArray(groupChatList);

  return {
    hasFreshSnapshot,
    activeRunIds,
    summary,
    attList,
    botList,
    groupList,
    flowGroupList,
    prefsRes,
    groupChatList,
    projectList,
    overview,
  };
}

export async function commitHostSnapshotAndOpenFirstBot(params: {
  hostId: string;
  rpc: RemoteRpcClient;
  chatCtrl: ReturnType<typeof createBotChatController>;
  fetched: FetchedHostSnapshot;
  activeHostRef: { current: PairedHostCredential | null };
  hydrationStateRef: { current: WorkspaceHydrationState };
  languageRef: { current: MobileLanguage };
  poolRef: { current: ReturnType<typeof createMultiHostPool> | null };
  activeBotSessionRef: { current: Map<string, string> };
  subscribedBotSessions?: ReadonlyMap<string, string | undefined>;
  isReconnect?: boolean;
  syncCursorByHost?: ReadonlyMap<string, PersistedSyncCursor>;
  onSettleStaleStreamingRows?: (activeRunIds: ReadonlySet<string>) => void;
  pageEtagBySessionRef: { current: Map<string, string> };
  nextBeforeSeqRef: { current: Record<string, number | undefined> };
  secretStorage: ReturnType<typeof createMobileSecretStorage>;
  nativePushSealBridge: ReturnType<typeof createNativePushSealBridge>;
  workspaceCache: WorkspaceFrameCache;
  metaPersister: ReturnType<typeof createDebouncedMetaPersister>;
  reconcileAttentionNotifications: (hostId: string, list: readonly MobileAttentionItem[]) => void;
  hydrateBotActiveRuns: (
    botId: string,
    activeRuns: readonly MobileHydratedActiveRun[],
    fallbackSessionId?: string,
    rpcOverride?: RemoteRpcClient | null,
    options?: HydrateBotActiveRunsOptions,
  ) => void;
  setHostSummary: (v: HostSummarySnapshot | null) => void;
  setAttentions: (v: MobileAttentionItem[]) => void;
  setBots: (v: MobileBotSummary[]) => void;
  setBotGroups: (v: MobileBotGroup[]) => void;
  setFlowGroups: (v: MobileFlowGroup[]) => void;
  setSidebarPrefs: (v: MobileSidebarPrefs | null) => void;
  setGroupChats: (v: MobileGroupChat[]) => void;
  setProjects?: (v: MobileProjectSummary[]) => void;
  setFlows: (v: MobileFlowSummary[]) => void;
  setSchedules: (v: MobileScheduleSummary[]) => void;
  setHydrationState: (v: WorkspaceHydrationState) => void;
  setQuietStartUntil: (v: number) => void;
  setPushStatus: (v: PushRegistrationStatus | null) => void;
  setConversationsByBot: React.Dispatch<React.SetStateAction<Record<string, MobileConversationItem[]>>>;
  setHasMoreBySession: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  setProjectedSessionMessages: (sessionId: string, incoming: readonly MobileChatMessage[]) => void;
  runPageCacheWrite: (hostId: string, write: () => Promise<void>) => void;
}): Promise<void> {
  const { hostId, rpc, chatCtrl, fetched } = params;
  if (params.activeHostRef.current?.hostId !== hostId || !fetched.hasFreshSnapshot) return;

  const { summary, attList, botList, groupList, flowGroupList, prefsRes, groupChatList, projectList, overview } =
    fetched;
  if (summary) params.setHostSummary(summary);
  if (attList !== null) {
    params.reconcileAttentionNotifications(hostId, attList);
    params.setAttentions(attList);
    params.poolRef.current?.updateHostAttentions(hostId, attList);
  }
  if (botList !== null) params.setBots(sharedModelSwitchWriteFence.reconcileBotList(botList, hostId));
  if (Array.isArray(groupList)) params.setBotGroups(groupList);
  if (Array.isArray(flowGroupList)) params.setFlowGroups(flowGroupList);
  if (prefsRes) params.setSidebarPrefs(prefsRes);
  if (Array.isArray(groupChatList)) params.setGroupChats(groupChatList);
  if (Array.isArray(projectList)) params.setProjects?.(projectList);
  if (overview !== null) {
    params.setFlows(overview.flows);
    params.setSchedules(overview.schedules);
  }
  params.setHydrationState('live');
  params.hydrationStateRef.current = 'live';
  params.setQuietStartUntil(0);

  useRosterPrefsStore
    .getState()
    .pruneGroups(
      hostId,
      Array.isArray(groupList) ? groupList.map((g) => g.id) : undefined,
      Array.isArray(flowGroupList) ? flowGroupList.map((g) => g.id) : undefined,
    );

  const { platform } = resolveMobileDeviceIdentity();
  void registerHostSealedPush({
    hostId,
    platform,
    rpc,
    secrets: params.secretStorage,
    locale: useHostSessionStore.getState().language ?? params.languageRef.current,
    resolveNativeToken: resolveNativePushToken,
    nativeSealSync: params.nativePushSealBridge,
  })
    .then((res) => {
      if (params.activeHostRef.current?.hostId === hostId) params.setPushStatus(res);
    })
    .catch(() => {});

  void syncHostNotificationAvatars({
    hostId,
    bots: botList ?? useRosterStore.getState().bots,
    flows: overview ? overview.flows : useFlowStore.getState().flows,
    groupChats: Array.isArray(groupChatList) ? groupChatList : useRosterStore.getState().groupChats,
    nativeSealSync: params.nativePushSealBridge,
  }).catch(() => {});

  if (fetched.activeRunIds && params.onSettleStaleStreamingRows) {
    params.onSettleStaleStreamingRows(fetched.activeRunIds);
  }

  const immediatePatch = buildWorkspaceMetaPatch({
    bots: botList ?? useRosterStore.getState().bots,
    botGroups: Array.isArray(groupList) ? groupList : useRosterStore.getState().botGroups,
    flowGroups: Array.isArray(flowGroupList) ? flowGroupList : useFlowStore.getState().flowGroups,
    sidebarPrefs: prefsRes ?? useRosterStore.getState().sidebarPrefs,
    groupChats: Array.isArray(groupChatList) ? groupChatList : useRosterStore.getState().groupChats,
    flows: overview ? overview.flows : useFlowStore.getState().flows,
    schedules: overview ? overview.schedules : useFlowStore.getState().schedules,
    projects: Array.isArray(projectList) ? projectList : useRosterStore.getState().projects,
    effectiveAcl: useHostSessionStore.getState().effectiveAcl,
    hostCapabilities: useHostSessionStore.getState().hostCapabilities,
    hostSummary: summary ?? useHostSessionStore.getState().hostSummary,
    inboxSnapshot: useAttentionStore.getState().unifiedInboxByHost[hostId] ?? null,
    language: params.languageRef.current,
    syncCursor: params.syncCursorByHost?.get(hostId),
  });
  if (!fetched.unchanged) {
    void params.workspaceCache
      .saveSkeleton(hostId, immediatePatch)
      .then((saved) => {
        if (saved) params.metaPersister.recordSaved(hostId, immediatePatch);
      })
      .catch(() => {});
  }

  const snapshotTargets = selectReconnectSnapshotTarget({
    botList: botList ?? useRosterStore.getState().bots,
    subscribedBotSessions: params.subscribedBotSessions ?? getSubscribedBotSessionsSnapshot(),
    isReconnect: Boolean(params.isReconnect),
  });

  for (const target of snapshotTargets) {
    const preOpenBotRunIds = captureActiveBotRunIds(target.botId);
    const chatState = useChatStore.getState();
    const etagOpts = resolveOpenBotEtagOptions({
      requestedSessionId: target.sessionId,
      activeSessionId: params.activeBotSessionRef.current.get(target.botId),
      sessions: chatState.conversationsByBot[target.botId] ?? [],
      pageEtags: params.pageEtagBySessionRef.current,
      messagesBySession: chatState.messagesBySession,
    });
    const opened = await tryLoadFirstBotSnapshot(
      (id) => chatCtrl.openBot(id, target.sessionId, 30, etagOpts),
      target.botId,
    );
    if (!opened || params.activeHostRef.current?.hostId !== hostId) return;
    const fencedSessions = sharedModelSwitchWriteFence.reconcileConversations(target.botId, opened.sessions, hostId);
    params.setConversationsByBot((prev) =>
      areBotConversationsEqual(prev[target.botId], fencedSessions) ? prev : { ...prev, [target.botId]: fencedSessions },
    );
    if (opened.sessions.length > 0) {
      params.runPageCacheWrite(hostId, () =>
        params.workspaceCache.saveBotConversations(hostId, {
          [target.botId]: toCacheableConversations(target.botId, opened.sessions),
        }),
      );
    }
    if (opened.activeSessionId) {
      params.activeBotSessionRef.current.set(target.botId, opened.activeSessionId);
      if (opened.latestFailedRun !== undefined) {
        useRunStreamStore.getState().setSessionFailedRun(opened.activeSessionId, opened.latestFailedRun);
      }
    }
    if (opened.activeRuns) {
      params.hydrateBotActiveRuns(target.botId, opened.activeRuns, opened.activeSessionId, rpc, {
        preExistingBotRunIds: preOpenBotRunIds,
      });
    }
    if (opened.activeSessionId && opened.pageUnchanged) {
      if (opened.etag) params.pageEtagBySessionRef.current.set(opened.activeSessionId, opened.etag);
    } else if (opened.activeSessionId && opened.page) {
      const sid = opened.activeSessionId;
      const activeConv = opened.sessions.find((c) => c.id === sid);
      if (opened.page.etag) params.pageEtagBySessionRef.current.set(sid, opened.page.etag);
      params.nextBeforeSeqRef.current[sid] = opened.page.nextBeforeSeq;
      params.setHasMoreBySession((prev) => ({ ...prev, [sid]: opened.page!.hasMore }));
      params.setProjectedSessionMessages(sid, opened.page.messages);
      params.runPageCacheWrite(hostId, () =>
        params.workspaceCache.saveSessionSnapshot(hostId, {
          botId: target.botId,
          sessionId: sid,
          title: activeConv?.title,
          lastSeq: opened.page!.messages.at(-1)?.seq ?? 0,
          updatedAt: Date.now(),
          messages: toCacheableMessages(opened.page!.messages),
        }),
      );
    }
  }
}

export { partitionHydratedBotRuns } from './hydrateBotActiveRuns';

export function reconcilePendingReadQueueOnConnect(params: {
  hostId: string;
  activeHostId: string | undefined;
  durableReadQueue: DurableReadQueueStore;
  chatCtrl: ReturnType<typeof createBotChatController>;
  rpc: RemoteRpcClient;
  setBots: (updater: (prev: MobileBotSummary[]) => MobileBotSummary[]) => void;
  setGroupChats: (updater: (prev: MobileGroupChat[]) => MobileGroupChat[]) => void;
}): void {
  const { hostId, activeHostId, durableReadQueue, chatCtrl, rpc, setBots, setGroupChats } = params;
  const pendingReads = durableReadQueue.listHost(hostId);
  const latestInbox =
    useAttentionStore.getState().unifiedInboxByHost[hostId] ?? useAttentionStore.getState().unifiedInbox;
  if (pendingReads.length === 0 || activeHostId !== hostId) return;
  const { snapshot: overlaid, changed } = applyPendingReadQueueToSnapshot(latestInbox, pendingReads);
  if (changed && overlaid) {
    useAttentionStore.getState().syncUnifiedInbox(hostId, overlaid, hostId, { force: true });
    applyInboxUnreadToRosterSetters({
      targetHostId: hostId,
      activeHostId: hostId,
      snapshot: overlaid,
      setBots,
      setGroupChats,
    });
  }
  void durableReadQueue
    .flushHost(
      hostId,
      async (receipt) => {
        if (receipt.entityKind === 'bot') {
          await chatCtrl.markConversationRead(receipt.entityId, receipt.sessionId);
        } else {
          await rpc.invoke('groupChats.sessions.markRead', {
            groupChatId: receipt.entityId,
            groupSessionId: receipt.sessionId,
          });
        }
      },
      latestInbox,
    )
    .catch(() => {
      // Transient reconnect flush errors remain queued for the next reconnect.
    });
}

export { mergeHydratedPausedQueuedRuns } from './helpers';
