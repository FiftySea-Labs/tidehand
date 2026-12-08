import { reconcileReconnectedHost } from '@tidehand/remote-client';
import type {
  ActiveEntityRunSummary,
  RemoteRpcClient,
  RemoteTopic,
  UnifiedInboxSnapshot,
  WorkspaceFrameCache,
} from '@tidehand/remote-protocol';
import type { createAttentionController, MobileAttentionItem } from '../../features/attention/attentionStore';
import type {
  createBotChatController,
  MobileActiveRunStream,
  MobileBotSummary,
  MobileChatMessage,
  MobileConversationItem,
  MobileHydratedActiveRun,
} from '../../features/bots/botChatStore';
import {
  buildWorkspaceMetaPatch,
  toCacheableConversations,
  type createDebouncedMetaPersister,
} from '../../features/cache/workspaceCacheBridge';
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
import type { createMultiHostPool } from '../../features/hosts/hostPool';
import { createNativePushSealBridge, resolveNativePushToken } from '../../features/notifications/nativePushToken';
import { registerHostSealedPush, type PushRegistrationStatus } from '../../features/notifications/pushRegistration';
import type { MobileLanguage } from '../../i18n';
import {
  useAttentionStore,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
  type WorkspaceHydrationState,
} from '../../stores/remoteStores';
import { resolveMobileDeviceIdentity } from '../../transport/deviceInfo';
import type { createMobileSecretStorage } from '../../transport/persistentStorage';
import type { PairedHostCredential } from '../../transport/secureStore';
import { toCacheableMessages } from './helpers';
import type { HostSummarySnapshot } from './types';

export interface FetchedHostSnapshot {
  hasFreshSnapshot: boolean;
  summary: HostSummarySnapshot | null;
  attList: MobileAttentionItem[] | null;
  botList: MobileBotSummary[] | null;
  groupList: MobileBotGroup[] | null;
  flowGroupList: MobileFlowGroup[] | null;
  prefsRes: MobileSidebarPrefs | null;
  groupChatList: MobileGroupChat[] | null;
  overview: { flows: MobileFlowSummary[]; schedules: MobileScheduleSummary[] } | null;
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
  syncCursorByHost: Map<string, { revision: number; aclVersion: number }>;
}): Promise<FetchedHostSnapshot> {
  const { hostId, rpc, chatCtrl, flowCtrl, attCtrl, initialTopics, activeRunCursors, activeHostId, syncCursorByHost } =
    params;

  let summary: HostSummarySnapshot | null = null;
  let attList: MobileAttentionItem[] | null = null;
  let botList: MobileBotSummary[] | null = null;
  let groupList: MobileBotGroup[] | null = null;
  let flowGroupList: MobileFlowGroup[] | null = null;
  let prefsRes: MobileSidebarPrefs | null = null;
  let groupChatList: MobileGroupChat[] | null = null;
  let overview: { flows: MobileFlowSummary[]; schedules: MobileScheduleSummary[] } | null = null;

  const syncPromise = rpc.hasNegotiatedCapability('sync-v1')
    ? rpc
        .invoke<{
          unchanged?: boolean;
          revision?: number;
          aclVersion?: number;
          hostSummary?: HostSummarySnapshot;
          bots?: MobileBotSummary[];
          botGroups?: MobileBotGroup[];
          flowGroups?: MobileFlowGroup[];
          sidebarPrefs?: MobileSidebarPrefs;
          groupChats?: MobileGroupChat[];
          flows?: MobileFlowSummary[];
          schedules?: MobileScheduleSummary[];
          attentions?: MobileAttentionItem[];
          inboxSnapshot?: UnifiedInboxSnapshot;
          activeEntityRuns?: ActiveEntityRunSummary[];
        }>('remote.syncSnapshot', { sinceRevision: 0, sinceAclVersion: -1 })
        .catch(() => null)
    : Promise.resolve(null);

  const [, snapshot] = await Promise.all([rpc.subscribe(initialTopics as never).catch(() => {}), syncPromise]);

  if (snapshot && snapshot.unchanged !== true && typeof snapshot.revision === 'number') {
    syncCursorByHost.set(hostId, {
      revision: snapshot.revision,
      aclVersion: typeof snapshot.aclVersion === 'number' ? snapshot.aclVersion : 0,
    });
    summary = snapshot.hostSummary ?? null;
    botList = Array.isArray(snapshot.bots) ? snapshot.bots : null;
    groupList = Array.isArray(snapshot.botGroups) ? snapshot.botGroups : null;
    flowGroupList = Array.isArray(snapshot.flowGroups) ? snapshot.flowGroups : null;
    prefsRes = snapshot.sidebarPrefs ?? null;
    groupChatList = Array.isArray(snapshot.groupChats) ? snapshot.groupChats : null;
    overview = {
      flows: Array.isArray(snapshot.flows) ? normalizeMobileFlowList(snapshot.flows) : [],
      schedules: snapshot.schedules !== undefined ? normalizeScheduleList(snapshot.schedules) : [],
    };
    if (Array.isArray(snapshot.attentions)) {
      attList = attCtrl ? attCtrl.hydrate(snapshot.attentions) : snapshot.attentions;
    }
    if (snapshot.inboxSnapshot && typeof snapshot.inboxSnapshot === 'object') {
      useAttentionStore.getState().syncUnifiedInbox(hostId, snapshot.inboxSnapshot, activeHostId());
    } else {
      useAttentionStore.getState().syncUnifiedInbox(hostId, null, activeHostId());
    }
    if (Array.isArray(snapshot.activeEntityRuns)) {
      useRunStreamStore.getState().setActiveEntityRuns(snapshot.activeEntityRuns);
    }
  } else {
    const [reconciled, legacyBots, legacyOverview, legacyGroups, legacyPrefs, legacyGroupChats] = await Promise.all([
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
    ]);
    summary = (reconciled?.hostSummary as HostSummarySnapshot | null) ?? null;
    botList = legacyBots;
    overview = legacyOverview;
    groupList = legacyGroups;
    prefsRes = legacyPrefs;
    groupChatList = legacyGroupChats;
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

  return { hasFreshSnapshot, summary, attList, botList, groupList, flowGroupList, prefsRes, groupChatList, overview };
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
  ) => void;
  setHostSummary: (v: HostSummarySnapshot | null) => void;
  setAttentions: (v: MobileAttentionItem[]) => void;
  setBots: (v: MobileBotSummary[]) => void;
  setBotGroups: (v: MobileBotGroup[]) => void;
  setFlowGroups: (v: MobileFlowGroup[]) => void;
  setSidebarPrefs: (v: MobileSidebarPrefs | null) => void;
  setGroupChats: (v: MobileGroupChat[]) => void;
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

  const { summary, attList, botList, groupList, flowGroupList, prefsRes, groupChatList, overview } = fetched;
  if (summary) params.setHostSummary(summary);
  if (attList !== null) {
    params.reconcileAttentionNotifications(hostId, attList);
    params.setAttentions(attList);
    params.poolRef.current?.updateHostAttentions(hostId, attList);
  }
  if (botList !== null) params.setBots(botList);
  if (Array.isArray(groupList)) params.setBotGroups(groupList);
  if (Array.isArray(flowGroupList)) params.setFlowGroups(flowGroupList);
  if (prefsRes) params.setSidebarPrefs(prefsRes);
  if (Array.isArray(groupChatList)) params.setGroupChats(groupChatList);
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
    resolveNativeToken: resolveNativePushToken,
    nativeSealSync: params.nativePushSealBridge,
  })
    .then((res) => {
      if (params.activeHostRef.current?.hostId === hostId) params.setPushStatus(res);
    })
    .catch(() => {});

  const immediatePatch = buildWorkspaceMetaPatch({
    bots: botList ?? useRosterStore.getState().bots,
    botGroups: Array.isArray(groupList) ? groupList : useRosterStore.getState().botGroups,
    flowGroups: Array.isArray(flowGroupList) ? flowGroupList : useFlowStore.getState().flowGroups,
    sidebarPrefs: prefsRes ?? useRosterStore.getState().sidebarPrefs,
    groupChats: Array.isArray(groupChatList) ? groupChatList : useRosterStore.getState().groupChats,
    flows: overview ? overview.flows : useFlowStore.getState().flows,
    schedules: overview ? overview.schedules : useFlowStore.getState().schedules,
    effectiveAcl: useHostSessionStore.getState().effectiveAcl,
    hostCapabilities: useHostSessionStore.getState().hostCapabilities,
    hostSummary: summary ?? useHostSessionStore.getState().hostSummary,
    inboxSnapshot: useAttentionStore.getState().unifiedInboxByHost[hostId] ?? null,
    language: params.languageRef.current,
  });
  void params.workspaceCache
    .saveSkeleton(hostId, immediatePatch)
    .then((saved) => {
      if (saved) params.metaPersister.recordSaved(hostId, immediatePatch);
    })
    .catch(() => {});

  if (botList?.[0]) {
    const firstBotId = botList[0].id;
    const opened = await chatCtrl.openBot(firstBotId).catch(() => ({
      sessions: [] as MobileConversationItem[],
      activeSessionId: undefined,
      activeRuns: undefined,
      page: undefined,
    }));
    if (params.activeHostRef.current?.hostId !== hostId) return;
    params.setConversationsByBot((prev) => ({ ...prev, [firstBotId]: opened.sessions }));
    if (opened.sessions.length > 0) {
      params.runPageCacheWrite(hostId, () =>
        params.workspaceCache.saveBotConversations(hostId, {
          [firstBotId]: toCacheableConversations(firstBotId, opened.sessions),
        }),
      );
    }
    if (opened.activeSessionId) {
      params.activeBotSessionRef.current.set(firstBotId, opened.activeSessionId);
    }
    if (opened.activeRuns?.length) {
      params.hydrateBotActiveRuns(firstBotId, opened.activeRuns, opened.activeSessionId, rpc);
    }
    if (opened.activeSessionId && opened.page) {
      const sid = opened.activeSessionId;
      const activeConv = opened.sessions.find((c) => c.id === sid);
      if (opened.page.etag) params.pageEtagBySessionRef.current.set(sid, opened.page.etag);
      params.nextBeforeSeqRef.current[sid] = opened.page.nextBeforeSeq;
      params.setHasMoreBySession((prev) => ({ ...prev, [sid]: opened.page!.hasMore }));
      params.setProjectedSessionMessages(sid, opened.page.messages);
      params.runPageCacheWrite(hostId, () =>
        params.workspaceCache.saveSessionSnapshot(hostId, {
          botId: firstBotId,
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

export function partitionHydratedBotRuns(
  botId: string,
  runs: readonly MobileHydratedActiveRun[],
  fallbackSessionId: string | undefined,
  ctrl: ReturnType<typeof createBotChatController> | null,
  registerRunTarget: (runId: string, target: { kind: 'bot'; botId: string; sessionId: string }) => void,
  clearRunTarget: (runId: string) => void,
  isRunStatusActive: (status: string) => boolean,
): {
  seeded: MobileActiveRunStream[];
  pausedQueuedBySession: Map<string, Array<{ runId: string; text: string; restorePaused?: boolean }>>;
  topicsToSubscribe: RemoteTopic[];
  topicsToUnsubscribe: RemoteTopic[];
} {
  const seeded: MobileActiveRunStream[] = [];
  const pausedQueuedBySession = new Map<string, Array<{ runId: string; text: string; restorePaused?: boolean }>>();
  const topicsToSubscribe: RemoteTopic[] = [];
  const topicsToUnsubscribe: RemoteTopic[] = [];
  for (const item of runs) {
    const sid = item.sessionId ?? fallbackSessionId;
    if (!item.runId || !sid) continue;
    if (item.status === 'queued' && item.restorePaused === true) {
      registerRunTarget(item.runId, { kind: 'bot', botId, sessionId: sid });
      const list = pausedQueuedBySession.get(sid) ?? [];
      list.push({ runId: item.runId, text: item.queuedText ?? '', restorePaused: true });
      pausedQueuedBySession.set(sid, list);
      topicsToSubscribe.push(`run:${item.runId}` as RemoteTopic);
      continue;
    }
    const {
      sessionId: _omitSessionId,
      restorePaused: _omitRestorePaused,
      queuedText: _omitQueuedText,
      ...snapshot
    } = item;
    const merged = ctrl ? ctrl.seedActiveRun(snapshot) : snapshot;
    if (merged.endedAt !== undefined || !isRunStatusActive(merged.status)) {
      clearRunTarget(item.runId);
      topicsToUnsubscribe.push(`run:${item.runId}` as RemoteTopic);
      continue;
    }
    registerRunTarget(item.runId, { kind: 'bot', botId, sessionId: sid });
    seeded.push(merged);
    topicsToSubscribe.push(`run:${item.runId}` as RemoteTopic);
  }
  return { seeded, pausedQueuedBySession, topicsToSubscribe, topicsToUnsubscribe };
}

export function mergeHydratedPausedQueuedRuns(
  prev: Record<string, Array<{ runId: string; text: string; restorePaused?: boolean }>>,
  incomingBySession: ReadonlyMap<string, Array<{ runId: string; text: string; restorePaused?: boolean }>>,
): Record<string, Array<{ runId: string; text: string; restorePaused?: boolean }>> {
  const next = { ...prev };
  for (const [sid, incoming] of incomingBySession) {
    const byId = new Map((next[sid] ?? []).map((entry) => [entry.runId, entry]));
    for (const entry of incoming) {
      const prevEntry = byId.get(entry.runId);
      byId.set(entry.runId, {
        runId: entry.runId,
        text: entry.text || prevEntry?.text || '',
        restorePaused: true,
      });
    }
    next[sid] = [...byId.values()];
  }
  return next;
}
