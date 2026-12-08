import '../transport/polyfills';
import type React from 'react';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Platform } from 'react-native';
import Constants from 'expo-constants';
import { router, usePathname } from 'expo-router';
import { isTabRouteHref, resolveTabReturnAction } from '../features/navigation/tabletShell';
import {
  WorkspaceFrameCache,
  type ConnectionState,
  type EffectiveAclView,
  type MobileNetworkKind,
  type RelayEnvironment,
  type RemoteRpcClient,
  type RemoteTopic,
  type UnifiedInboxSnapshot,
} from '@tidehand/remote-protocol';
import { setCurrentMobileLanguage, type MobileLanguage } from '../i18n';
import { setMobileAvatarFetcher, type RemoteAvatarBlob } from '../features/media/avatarCache';
import { wipeHostMediaDir } from '../features/media/hostMediaCache';
import { createDebouncedMetaPersister, toCacheableConversations } from '../features/cache/workspaceCacheBridge';
import { bindSharedMobileDraftStore } from '../features/composer/draftStore';
import { bindRosterPrefsStorage } from '../features/groups/rosterPrefsStore';
import type { createAttentionController, MobileAttentionItem } from '../features/attention/attentionStore';
import {
  createBotChatController,
  type MobileActiveRunStream,
  type MobileBotSummary,
  type MobileChatMessage,
  type MobileConversationItem,
  type MobileHydratedActiveRun,
  type MobileModelCatalog,
} from '../features/bots/botChatStore';
import { createDurableOutboxStore, projectSessionMessagesWithOutbox } from '../features/bots/durableOutbox';
import { projectGroupMessages, projectStreamMessages } from '../features/bots/streamProjection';
import {
  createStreamBatcher,
  isRunStatusActive,
  resetAllRemoteStores,
  shouldApplyRunSnapshot,
  useAttentionStore,
  useChatStore,
  useRunStreamStore,
  type WorkspaceHydrationState,
} from '../stores/remoteStores';
import type {
  MobileBotGroup,
  MobileGroupChat,
  MobileGroupMessage,
  MobileGroupSession,
  MobileSidebarPrefs,
} from '../features/groups/groupChatStore';
import type { createMultiHostPool, HostPoolEntryState } from '../features/hosts/hostPool';
import { createNativePushSealBridge } from '../features/notifications/nativePushToken';
import type { NonGmsKeepaliveMode } from '../features/notifications/nonGmsKeepalive';
import { dismissDeliveredAttentionNotifications } from '../features/notifications/notificationRuntime';
import { isAndroidGmsAvailable } from '../features/updates/androidInstallerBridge';
import type { PushRegistrationStatus } from '../features/notifications/pushRegistration';
import { createMobileHostManager } from '../features/security/hostManager';
import {
  createFlowController,
  type MobileFlowGroup,
  type MobileScheduleSummary,
  type MobileFlowSummary,
} from '../features/flows/flowStore';
import { isMobileTestBuild } from '../features/testing/testEnvironment';
import type { ConnectedHostSession } from '../transport/connectHost';
import {
  consumePendingHostSwitchId,
  interceptIncomingDeepLink,
  subscribePendingHostSwitch,
} from '../transport/pairIntentStore';
import {
  createEncryptedKeyValueStorage,
  createFileKeyValueStorage,
  createMobileSecretStorage,
  getSharedMobileEncryptedMetaStorage,
  getSharedMobilePrefsStorage,
} from '../transport/persistentStorage';
import type { PairedHostCredential } from '../transport/secureStore';
import {
  areBotConversationsEqual,
  areGroupSessionsEqual,
  createHostAccessRevisionTracker,
  isActiveStatus,
  LANGUAGE_STORAGE_KEY,
  mergeOlderMessages,
  persistOpenedBotSnapshots,
  resolveOpenBotEtagOptions,
  toCacheableMessages,
} from './remote-app/helpers';
import type {
  CrossHostAttentionItem,
  HostSummarySnapshot,
  MobileConnectionSecurityEvent,
  PairingProgressState,
  QueuedSessionRun,
  RemoteAppActionsValue,
  RunTarget,
} from './remote-app/types';
import { useBotMemoryAndFollowUpActions } from './remote-app/useBotMemoryAndFollowUpActions';
import { useCapabilitiesAndOnboardingActions } from './remote-app/useCapabilitiesAndOnboardingActions';
import { useBotConversationActions } from './remote-app/useBotConversationActions';
import { useFilesAndBotLifecycleActions } from './remote-app/useFilesAndBotLifecycleActions';
import { useFlowAndScheduleActions } from './remote-app/useFlowAndScheduleActions';
import { useGovernanceAndInboxActions } from './remote-app/useGovernanceAndInboxActions';
import { useGroupChatAndRosterActions } from './remote-app/useGroupChatAndRosterActions';
import { useHostLifecycleActions } from './remote-app/useHostLifecycleActions';
import { useLiveMetaPersistence } from './remote-app/useLiveMetaPersistence';
import { useMultiHostPool } from './remote-app/useMultiHostPool';
import { useOfflineCacheHydration } from './remote-app/useOfflineCacheHydration';
import { useRemoteStoreSync } from './remote-app/useRemoteStoreSync';
import {
  handleGroupSessionsChangedTopicEvent,
  handleHostStatusTopicEvent,
  handleSettledRunTargetRefresh,
  type HostTopicEventContext,
} from './remote-app/hostTopicHandlers';
import {
  commitHostSnapshotAndOpenFirstBot,
  fetchHostSnapshotOrLegacy,
  mergeHydratedPausedQueuedRuns,
  partitionHydratedBotRuns,
} from './remote-app/hydrateHostSnapshot';
import { useOsAndPushLifecycle } from './remote-app/useOsAndPushLifecycle';
import { useRunStreamControllers } from './remote-app/useRunStreamControllers';

export type {
  CrossHostAttentionItem,
  HostSummarySnapshot,
  MobileActiveGroupRunEntry,
  MobileConnectionSecurityEvent,
  PairingProgressState,
  QueuedSessionRun,
  RemoteAppActionsValue,
  RunTarget,
  UploadedMobileAttachment,
} from './remote-app/types';

const RemoteActionsContext = createContext<RemoteAppActionsValue | null>(null);

const secretStorage = createMobileSecretStorage();
const nativePushSealBridge = createNativePushSealBridge();
const cacheStorage = getSharedMobilePrefsStorage();
const encryptedMetaStorage = getSharedMobileEncryptedMetaStorage(secretStorage);
const encryptedPagesStorage = createEncryptedKeyValueStorage({
  inner: createFileKeyValueStorage(),
  secrets: secretStorage,
});
const workspaceCache = new WorkspaceFrameCache(encryptedMetaStorage, Date.now, encryptedPagesStorage);
const draftStore = bindSharedMobileDraftStore(() => encryptedMetaStorage);
const durableOutbox = createDurableOutboxStore({ storage: encryptedMetaStorage });
const hostAccessRevisions = createHostAccessRevisionTracker();
const resilienceDeps = {
  durableOutbox,
  hostAccessRevisions,
  modelCatalogCache: hostAccessRevisions.createCatalogCache<MobileModelCatalog>(),
};
bindRosterPrefsStorage(() => cacheStorage);
const metaPersister = createDebouncedMetaPersister(workspaceCache, 1_000);
const hostManager = createMobileHostManager({
  secrets: secretStorage,
  workspaceCache,
  mediaCache: { wipeHostMedia: (hostId: string) => wipeHostMediaDir(hostId) },
});

export function RemoteAppProvider(props: { children: React.ReactNode }) {
  const pathname = usePathname();
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;

  const testEntryEnabled = useMemo(() => {
    const extra = (Constants.expoConfig?.extra ?? {}) as { appEnv?: string };
    return isMobileTestBuild({
      isDev: typeof __DEV__ === 'boolean' && __DEV__,
      appEnv: extra.appEnv,
    });
  }, []);

  const [bootReady, setBootReady] = useState(false);
  const [hydrationState, setHydrationState] = useState<WorkspaceHydrationState>('empty');
  const [quietStartUntil, setQuietStartUntil] = useState<number>(0);
  // Default to English per TideHand AGENTS.md §6, reading synchronously from MMKV when available.
  const [language, setLanguageState] = useState<MobileLanguage>(() => {
    const syncLang = cacheStorage.getItemSync(LANGUAGE_STORAGE_KEY);
    return syncLang === 'en' || syncLang === 'zh-CN' ? syncLang : 'en';
  });
  const [relayEnv, setRelayEnvState] = useState<RelayEnvironment>('production');
  const [connectionState, setConnectionState] = useState<ConnectionState>({ kind: 'unpaired' });
  const [pairingState, setPairingState] = useState<PairingProgressState>({ phase: 'idle' });
  const [activeHost, setActiveHost] = useState<PairedHostCredential | null>(null);
  const [hostPoolEntries, setHostPoolEntries] = useState<HostPoolEntryState[]>([]);
  const [allPendingAttentions, setAllPendingAttentions] = useState<CrossHostAttentionItem[]>([]);
  const [pushStatus, setPushStatus] = useState<PushRegistrationStatus | null>(null);
  const [gmsAvailable] = useState<boolean>(() => (Platform.OS === 'android' ? isAndroidGmsAvailable() : true));
  const [nonGmsKeepaliveMode, setNonGmsKeepaliveModeState] = useState<NonGmsKeepaliveMode>('auto');
  const [hostSummary, setHostSummary] = useState<HostSummarySnapshot | null>(null);
  const [effectiveAcl, setEffectiveAcl] = useState<EffectiveAclView | null>(null);
  const [hostCapabilities, setHostCapabilities] = useState<ReadonlySet<string>>(() => new Set());
  const [securityEvents, setSecurityEvents] = useState<MobileConnectionSecurityEvent[]>([]);
  const [bots, setBots] = useState<MobileBotSummary[]>([]);
  const [botGroups, setBotGroups] = useState<MobileBotGroup[]>([]);
  const [flowGroups, setFlowGroups] = useState<MobileFlowGroup[]>([]);
  const [sidebarPrefs, setSidebarPrefs] = useState<MobileSidebarPrefs | null>(null);
  const [groupChats, setGroupChats] = useState<MobileGroupChat[]>([]);
  const [groupSessionsByChat, setGroupSessionsByChat] = useState<Record<string, MobileGroupSession[]>>({});
  const [groupMessagesBySession, setGroupMessagesBySession] = useState<Record<string, MobileGroupMessage[]>>({});
  const [conversationsByBot, setConversationsByBot] = useState<Record<string, MobileConversationItem[]>>({});
  const [messagesBySession, setMessagesBySession] = useState<Record<string, MobileChatMessage[]>>({});
  const [hasMoreBySession, setHasMoreBySession] = useState<Record<string, boolean>>({});
  const [queuedBySession, setQueuedBySession] = useState<Record<string, QueuedSessionRun[]>>({});
  const [flows, setFlows] = useState<MobileFlowSummary[]>([]);
  const syncCursorByHostRef = useRef<Map<string, { revision: number; aclVersion: number }>>(new Map());
  const pendingAttentionIdsByHostRef = useRef<Map<string, Set<string>>>(new Map());

  const reconcileAttentionNotifications = useCallback((hostId: string, list: readonly MobileAttentionItem[]) => {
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
      void dismissDeliveredAttentionNotifications(newlySettled, hostId).catch(() => {});
    }
  }, []);
  const [schedules, setSchedules] = useState<MobileScheduleSummary[]>([]);
  const [attentions, setAttentions] = useState<MobileAttentionItem[]>([]);

  const languageRef = useRef<MobileLanguage>(language);
  languageRef.current = language;
  setCurrentMobileLanguage(language);
  const relayEnvRef = useRef<RelayEnvironment>(relayEnv);
  relayEnvRef.current = relayEnv;
  const relayEnvHydratedRef = useRef(false);
  const botsRef = useRef<MobileBotSummary[]>(bots);
  botsRef.current = bots;
  const conversationsByBotRef = useRef<Record<string, MobileConversationItem[]>>(conversationsByBot);
  conversationsByBotRef.current = conversationsByBot;
  const foregroundCatchUpRef = useRef<(() => void) | null>(null);
  const flushHostOutboxRef = useRef<((hostId: string) => Promise<void>) | null>(null);
  const activeHostRef = useRef<PairedHostCredential | null>(activeHost);
  activeHostRef.current = activeHost;
  const hydrationStateRef = useRef<WorkspaceHydrationState>(hydrationState);
  hydrationStateRef.current = hydrationState;
  const hostSwitchEpochRef = useRef<number>(0);
  const pageRestoreLockRef = useRef<Map<string, number>>(new Map());
  const deferredPageWritesRef = useRef<Map<string, Array<() => Promise<void>>>>(new Map());

  const appendSecurityEvent = useCallback((hostId: string, route: string, event: string) => {
    setSecurityEvents((prev) => [{ at: Date.now(), hostId, route, event }, ...prev].slice(0, 10));
  }, []);
  const nextBeforeSeqRef = useRef<Record<string, number | undefined>>({});
  const pageEtagBySessionRef = useRef<Map<string, string>>(new Map());
  const probingTimeoutHostsRef = useRef<Set<string>>(new Set());
  const networkKindRef = useRef<MobileNetworkKind>('wifi');
  const poolRef = useRef<ReturnType<typeof createMultiHostPool> | null>(null);
  const credsByHostRef = useRef<Map<string, PairedHostCredential>>(new Map());
  const lanHintsByHostRef = useRef<Map<string, string[]>>(new Map());
  const overlayHintsByHostRef = useRef<Map<string, string[]>>(new Map());
  const lanUpgradeInFlightRef = useRef<Set<string>>(new Set());
  const overlayUpgradeInFlightRef = useRef<Set<string>>(new Set());
  const tryUpgradeLanRef = useRef<((hostId: string) => void) | null>(null);
  const connectionsByHostRef = useRef<Map<string, ConnectedHostSession>>(new Map());
  const attentionCtrlsByHostRef = useRef<Map<string, ReturnType<typeof createAttentionController>>>(new Map());
  const chatCtrlRef = useRef<ReturnType<typeof createBotChatController> | null>(null);
  const flowCtrlRef = useRef<ReturnType<typeof createFlowController> | null>(null);
  const runTargetRef = useRef<Map<string, RunTarget>>(new Map());
  const activeBotSessionRef = useRef<Map<string, string>>(new Map());
  const activeGroupSessionRef = useRef<Map<string, string>>(new Map());
  const groupSessionsByChatRef = useRef<Record<string, MobileGroupSession[]>>({});
  groupSessionsByChatRef.current = groupSessionsByChat;
  const convListSeqByBotRef = useRef<Map<string, number>>(new Map());
  const pairingAbortRef = useRef<AbortController | null>(null);

  // Coalesce high-frequency streaming deltas into 36ms frames so JS/UI threads
  // stay smooth even under rapid token output while settling immediately.
  const streamBatcherRef = useRef<ReturnType<typeof createStreamBatcher<MobileActiveRunStream>> | null>(null);
  if (!streamBatcherRef.current) {
    streamBatcherRef.current = createStreamBatcher<MobileActiveRunStream>((batch) => {
      useRunStreamStore.getState().updateActiveRuns((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [runId, snap] of batch) {
          if (shouldApplyRunSnapshot(prev[runId], snap)) {
            next[runId] = snap;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, 36);
  }

  useEffect(() => {
    return () => {
      streamBatcherRef.current?.clear();
      resetAllRemoteStores();
    };
  }, []);

  /** Preserves untouched message row object references via O(1) projection while retaining queued offline outbox entries. */
  const setProjectedSessionMessages = useCallback((sessionId: string, incoming: readonly MobileChatMessage[]) => {
    const merged = projectSessionMessagesWithOutbox(durableOutbox, activeHostRef.current?.hostId, sessionId, incoming);
    setMessagesBySession((prev) => {
      const existing = prev[sessionId];
      const projected = existing ? projectStreamMessages(existing, merged) : [...merged];
      if (existing === projected) return prev;
      return { ...prev, [sessionId]: projected };
    });
  }, []);

  /** Preserves untouched BOT conversation lists so identical reloads never trigger re-renders. */
  const setProjectedBotConversations = useCallback((botId: string, incoming: MobileConversationItem[]) => {
    setConversationsByBot((prev) =>
      areBotConversationsEqual(prev[botId], incoming) ? prev : { ...prev, [botId]: incoming },
    );
  }, []);

  /** Preserves untouched group session lists so identical reloads never trigger re-renders. */
  const setProjectedGroupSessions = useCallback((groupChatId: string, incoming: MobileGroupSession[]) => {
    setGroupSessionsByChat((prev) =>
      areGroupSessionsEqual(prev[groupChatId], incoming) ? prev : { ...prev, [groupChatId]: incoming },
    );
  }, []);

  /** Preserves untouched group message row object references via O(1) projection. */
  const setProjectedGroupMessages = useCallback((sessionId: string, incoming: readonly MobileGroupMessage[]) => {
    setGroupMessagesBySession((prev) => {
      const existing = prev[sessionId];
      const projected = existing ? projectGroupMessages(existing, incoming) : [...incoming];
      if (existing === projected) return prev;
      return { ...prev, [sessionId]: projected };
    });
  }, []);

  useEffect(() => {
    let mounted = true;
    void Promise.resolve(cacheStorage.getItem(LANGUAGE_STORAGE_KEY))
      .then((raw) => {
        if (!mounted) return;
        if (raw === 'en' || raw === 'zh-CN') {
          setLanguageState(raw);
        }
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, []);

  const setLanguage = useCallback((next: MobileLanguage) => {
    setLanguageState(next);
    void Promise.resolve(cacheStorage.setItem(LANGUAGE_STORAGE_KEY, next)).catch(() => {});
  }, []);

  const syncPoolView = useCallback(() => {
    const pool = poolRef.current;
    if (!pool) {
      setHostPoolEntries([]);
      setAllPendingAttentions([]);
      setConnectionState({ kind: 'unpaired' });
      return;
    }
    const entries = pool.getSnapshot();
    setHostPoolEntries(entries);
    setAllPendingAttentions(pool.listAggregatedPendingAttention('all'));
    const activeEntry = entries.find((e) => e.profile.hostId === pool.activeHostId);
    setConnectionState(activeEntry?.connectionState ?? { kind: 'unpaired' });
  }, []);

  const registerRunTarget = useCallback((runId: string, target: RunTarget) => {
    runTargetRef.current.set(runId, target);
    useRunStreamStore.getState().updateRunTargets((prev) => ({ ...prev, [runId]: target }));
  }, []);

  const clearRunTarget = useCallback((runId: string) => {
    runTargetRef.current.delete(runId);
    useRunStreamStore.getState().updateRunTargets((prev) => {
      if (!(runId in prev)) return prev;
      const next = { ...prev };
      delete next[runId];
      return next;
    });
  }, []);

  const reconcileCaughtTerminalRun = useCallback(
    (
      hostId: string,
      rpc: RemoteRpcClient,
      chatCtrl: ReturnType<typeof createBotChatController>,
      flowCtrl: ReturnType<typeof createFlowController> | null,
      runId: string,
      caught: MobileActiveRunStream,
    ) => {
      const target = runTargetRef.current.get(runId);
      if (target?.kind === 'bot') {
        if (caught.status === 'failed' || caught.status === 'interrupted') {
          useRunStreamStore.getState().setSessionFailedRun(target.sessionId, {
            runId,
            status: caught.status,
            error: caught.error || 'EXECUTION_FAILED',
            ...(caught.errorDetail ? { errorDetail: caught.errorDetail } : {}),
            endedAt: caught.endedAt ?? Date.now(),
            ...(caught.reasoningText ? { reasoningText: caught.reasoningText } : {}),
            ...(caught.steps.length > 0 ? { steps: caught.steps } : {}),
            retryable: true,
            source: 'live',
          });
          clearRunTarget(runId);
          void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
        } else if (caught.status === 'succeeded') {
          useRunStreamStore.getState().setSessionFailedRun(target.sessionId, null);
          clearRunTarget(runId);
          void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
          const prevEtag = pageEtagBySessionRef.current.get(target.sessionId);
          void chatCtrl
            .loadPage(target.botId, target.sessionId, undefined, 30, prevEtag)
            .then((page) => {
              if (activeHostRef.current?.hostId !== hostId) return;
              if (page.etag) pageEtagBySessionRef.current.set(target.sessionId, page.etag);
              if (page.unchanged) return;
              nextBeforeSeqRef.current[target.sessionId] = page.nextBeforeSeq;
              setHasMoreBySession((prev) => ({ ...prev, [target.sessionId]: page.hasMore }));
              setProjectedSessionMessages(target.sessionId, page.messages);
            })
            .catch(() => {});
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
        clearRunTarget(runId);
        void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
        void rpc
          .invoke<{ items: MobileGroupMessage[] }>('groupChats.messages.page', {
            groupChatId: target.groupChatId,
            groupSessionId: target.groupSessionId,
            limit: 80,
          })
          .then((page) => {
            if (activeHostRef.current?.hostId !== hostId) return;
            if (page?.items) {
              setProjectedGroupMessages(target.groupSessionId, page.items);
            }
          })
          .catch(() => {});
      }
    },
    [clearRunTarget, setProjectedGroupMessages, setProjectedSessionMessages],
  );

  const removeQueuedRun = useCallback((runId: string) => {
    setQueuedBySession((prev) => {
      let changed = false;
      const next: Record<string, QueuedSessionRun[]> = {};
      for (const [sid, list] of Object.entries(prev)) {
        const filtered = list.filter((item) => item.runId !== runId);
        if (filtered.length !== list.length) changed = true;
        if (filtered.length > 0) next[sid] = filtered;
      }
      return changed ? next : prev;
    });
  }, []);

  const clearActiveWorkspaceView = useCallback(() => {
    streamBatcherRef.current?.clear();
    chatCtrlRef.current?.dispose();
    chatCtrlRef.current = null;
    flowCtrlRef.current = null;
    runTargetRef.current.clear();
    activeBotSessionRef.current.clear();
    activeGroupSessionRef.current.clear();
    nextBeforeSeqRef.current = {};
    pageEtagBySessionRef.current.clear();
    useRunStreamStore.getState().clearActiveRuns();
    setBots([]);
    setBotGroups([]);
    setFlowGroups([]);
    setSidebarPrefs(null);
    setGroupChats([]);
    setGroupSessionsByChat({});
    setGroupMessagesBySession({});
    setConversationsByBot({});
    setMessagesBySession({});
    setHasMoreBySession({});
    setQueuedBySession({});
    useRunStreamStore.getState().clearAllFailedRuns();
    setFlows([]);
    setSchedules([]);
    setAttentions([]);
    useAttentionStore.getState().setActiveHostUnifiedInbox(null);
    setHostSummary(null);
    setEffectiveAcl(null);
    setHostCapabilities(new Set());
    setHydrationState('empty');
    hydrationStateRef.current = 'empty';
    setQuietStartUntil(0);
  }, []);

  const { runPageCacheWrite, hydrateOfflinePagesLazy, hydrateOfflineSkeleton } = useOfflineCacheHydration({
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
  });

  const getActiveRpc = useCallback((): RemoteRpcClient | null => {
    const hostId = activeHostRef.current?.hostId;
    if (!hostId) return null;
    return connectionsByHostRef.current.get(hostId)?.rpc ?? null;
  }, []);

  const hydrateBotActiveRuns = useCallback(
    (
      botId: string,
      runs: readonly MobileHydratedActiveRun[] | undefined,
      fallbackSessionId?: string,
      rpcOverride?: RemoteRpcClient | null,
      options?: { reconcilePausedQueue?: boolean },
    ) => {
      if (!runs) return;
      const shouldReconcilePaused = options?.reconcilePausedQueue !== false;
      const reconciled = fallbackSessionId ? [fallbackSessionId] : undefined;
      if (runs.length === 0) {
        if (shouldReconcilePaused && reconciled) {
          setQueuedBySession((prev) => mergeHydratedPausedQueuedRuns(prev, new Map(), reconciled));
        }
        return;
      }
      const ctrl = chatCtrlRef.current;
      const rpc = rpcOverride ?? getActiveRpc();
      const { seeded, pausedQueuedBySession, topicsToSubscribe, topicsToUnsubscribe } = partitionHydratedBotRuns(
        botId,
        runs,
        fallbackSessionId,
        ctrl,
        registerRunTarget,
        clearRunTarget,
        isRunStatusActive,
      );
      if (shouldReconcilePaused && (pausedQueuedBySession.size > 0 || reconciled)) {
        setQueuedBySession((prev) => mergeHydratedPausedQueuedRuns(prev, pausedQueuedBySession, reconciled));
      }
      if (seeded.length > 0) {
        useRunStreamStore.getState().updateActiveRuns((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const snap of seeded) {
            const existing = next[snap.runId];
            if (!existing || shouldApplyRunSnapshot(existing, snap)) {
              next[snap.runId] = snap;
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
      if (rpc && topicsToUnsubscribe.length > 0) {
        void rpc.unsubscribe(topicsToUnsubscribe).catch(() => {});
      }
      if (rpc && topicsToSubscribe.length > 0) {
        void rpc.subscribe(topicsToSubscribe).catch(() => {});
      }
    },
    [clearRunTarget, getActiveRpc, registerRunTarget],
  );

  /**
   * Binds full BOT/Flow/Attention controllers and reconciles data for the active host.
   */
  const hydrateActiveHostFull = useCallback(
    async (hostId: string, rpc: RemoteRpcClient) => {
      const chatCtrl = createBotChatController(rpc);
      const flowCtrl = createFlowController(rpc);

      chatCtrlRef.current?.dispose();
      chatCtrlRef.current = chatCtrl;
      flowCtrlRef.current = flowCtrl;

      chatCtrl.subscribe((caughtUpRunId) => {
        if (!caughtUpRunId || activeHostRef.current?.hostId !== hostId) return;
        const snap = chatCtrl.getActiveRun(caughtUpRunId);
        if (!snap) return;
        const isSettled = snap.endedAt !== undefined || !isRunStatusActive(snap.status);
        streamBatcherRef.current?.enqueue(caughtUpRunId, snap, isSettled);
      });

      const attCtrl = attentionCtrlsByHostRef.current.get(hostId);
      if (attCtrl) {
        setAttentions(attCtrl.listAll());
      }

      const topicCtx: HostTopicEventContext = {
        hostId,
        rpc,
        chatCtrl,
        flowCtrl,
        attCtrl,
        activeHostRef,
        poolRef,
        activeGroupSessionRef,
        pageEtagBySessionRef,
        nextBeforeSeqRef,
        workspaceCache,
        ...resilienceDeps,
        setEffectiveAcl,
        setConversationsByBot,
        setBots,
        setFlows,
        setSchedules,
        setAttentions,
        setHostSummary,
        setBotGroups,
        setFlowGroups,
        setSidebarPrefs,
        setGroupChats,
        setProjectedGroupSessions,
        setProjectedGroupMessages,
        setProjectedSessionMessages,
        setHasMoreBySession,
        runPageCacheWrite,
      };

      rpc.onTopicEvent((ev) => {
        if (ev.topic === 'attention:inbox' && ev.type === 'inbox.changed') {
          if (rpc.hasNegotiatedCapability('unified-inbox-v1')) {
            void rpc
              .invoke<UnifiedInboxSnapshot>('inbox.snapshot', { includeResolved: true })
              .then((snap) => {
                if (snap) {
                  useAttentionStore.getState().syncUnifiedInbox(hostId, snap, activeHostRef.current?.hostId);
                }
              })
              .catch(() => {});
          }
          return;
        }
        if (activeHostRef.current?.hostId !== hostId) return;
        if (handleHostStatusTopicEvent(topicCtx, ev)) return;
        if (ev.topic.startsWith('bot:') && ev.type === 'sessions.changed') {
          const payloadBotId =
            typeof ev.payload.botId === 'string' && ev.payload.botId
              ? ev.payload.botId
              : (ev.topic.split(':')[1] ?? '');
          if (!payloadBotId) return;
          const payloadSessionIds = Array.isArray(ev.payload.sessionIds)
            ? ev.payload.sessionIds.filter((s): s is string => typeof s === 'string' && s.length > 0)
            : [];
          const trackedSid = activeBotSessionRef.current.get(payloadBotId);
          const sessionIdsToReload = new Set<string>(payloadSessionIds);
          if (trackedSid) sessionIdsToReload.add(trackedSid);

          void rpc
            .invoke<MobileConversationItem[]>('conversations.list', { botId: payloadBotId })
            .then((nextSessions) => {
              if (activeHostRef.current?.hostId !== hostId) return;
              const list = Array.isArray(nextSessions) ? nextSessions : [];
              setProjectedBotConversations(payloadBotId, list);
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
                  void chatCtrl
                    .openBot(payloadBotId, sid)
                    .then((opened) => {
                      if (activeHostRef.current?.hostId !== hostId) return;
                      if (opened.activeRuns) {
                        hydrateBotActiveRuns(payloadBotId, opened.activeRuns, sid, rpc);
                      }
                      if (opened.latestFailedRun !== undefined) {
                        useRunStreamStore.getState().setSessionFailedRun(sid, opened.latestFailedRun);
                      }
                      if (opened.page) {
                        if (opened.page.etag) pageEtagBySessionRef.current.set(sid, opened.page.etag);
                        nextBeforeSeqRef.current[sid] = opened.page.nextBeforeSeq;
                        setHasMoreBySession((prev) => ({ ...prev, [sid]: opened.page!.hasMore }));
                        setProjectedSessionMessages(sid, opened.page.messages);
                        runPageCacheWrite(hostId, () =>
                          workspaceCache.saveSessionSnapshot(hostId, {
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
                const prevEtag = pageEtagBySessionRef.current.get(sid);
                void chatCtrl
                  .loadPage(payloadBotId, sid, undefined, 30, prevEtag)
                  .then((page) => {
                    if (activeHostRef.current?.hostId !== hostId) return;
                    if (page.etag) pageEtagBySessionRef.current.set(sid, page.etag);
                    if (page.unchanged) return;
                    nextBeforeSeqRef.current[sid] = page.nextBeforeSeq;
                    setHasMoreBySession((prev) => ({ ...prev, [sid]: page.hasMore }));
                    setProjectedSessionMessages(sid, page.messages);
                    runPageCacheWrite(hostId, () =>
                      workspaceCache.saveSessionSnapshot(hostId, {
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
        const snap = chatCtrl.getActiveRun(runId);
        const isSettledEvent = ev.type === 'settled' || ev.type === 'run.settled';
        if (snap) {
          streamBatcherRef.current?.enqueue(runId, snap, isSettledEvent);
        }
        if (isSettledEvent) {
          useRunStreamStore.getState().removeActiveEntityRunByRunId(runId);
          removeQueuedRun(runId);
          void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {});
          const target = runTargetRef.current.get(runId);
          if (target) {
            handleSettledRunTargetRefresh({ ctx: topicCtx, runId, target, payload: ev.payload, snap, clearRunTarget });
          }
          void rpc
            .invoke<HostSummarySnapshot>('remote.hostSummary', {})
            .then((sum) => setHostSummary(sum))
            .catch(() => {});
        }
      });

      // Capture in-flight run cursors so reconnects catch up missed delta events via `afterSeq` (M15 P0-3).
      const activeRunCursors = new Map<string, number>();
      for (const [runId, stream] of Object.entries(useRunStreamStore.getState().activeRuns)) {
        if (isActiveStatus(stream.status) || runTargetRef.current.has(runId)) {
          activeRunCursors.set(runId, stream.lastSeq ?? 0);
        }
      }
      const initialTopics = [
        'host:status' as const,
        'attention:inbox' as const,
        'flows:overview' as const,
        ...[...activeRunCursors.keys()].map((id) => `run:${id}` as const),
      ];

      const fetched = await fetchHostSnapshotOrLegacy({
        hostId,
        rpc,
        chatCtrl,
        flowCtrl,
        attCtrl,
        initialTopics,
        activeRunCursors,
        activeHostId: () => activeHostRef.current?.hostId,
        syncCursorByHost: syncCursorByHostRef.current,
      });

      if (activeRunCursors.size > 0 && activeHostRef.current?.hostId === hostId) {
        await Promise.all(
          [...activeRunCursors.keys()].map(async (runId) => {
            try {
              const caught = await chatCtrl.catchUpRun(runId);
              if (caught && activeHostRef.current?.hostId === hostId) {
                streamBatcherRef.current?.delete(runId);
                useRunStreamStore
                  .getState()
                  .updateActiveRuns((prev) =>
                    shouldApplyRunSnapshot(prev[runId], caught) ? { ...prev, [runId]: caught } : prev,
                  );
                reconcileCaughtTerminalRun(hostId, rpc, chatCtrl, flowCtrl, runId, caught);
              }
            } catch {
              // Run may already have settled on host; conversation refresh will display final output.
            }
          }),
        );
      }

      await durableOutbox.loadHost(hostId).catch(() => []);
      await commitHostSnapshotAndOpenFirstBot({
        hostId,
        rpc,
        chatCtrl,
        fetched,
        activeHostRef,
        hydrationStateRef,
        languageRef,
        poolRef,
        activeBotSessionRef,
        pageEtagBySessionRef,
        nextBeforeSeqRef,
        secretStorage,
        nativePushSealBridge,
        workspaceCache,
        metaPersister,
        reconcileAttentionNotifications,
        hydrateBotActiveRuns,
        setHostSummary,
        setAttentions,
        setBots,
        setBotGroups,
        setFlowGroups,
        setSidebarPrefs,
        setGroupChats,
        setFlows,
        setSchedules,
        setHydrationState,
        setQuietStartUntil,
        setPushStatus,
        setConversationsByBot,
        setHasMoreBySession,
        setProjectedSessionMessages,
        runPageCacheWrite,
      });
      void flushHostOutboxRef.current?.(hostId);
    },
    [clearRunTarget, hydrateBotActiveRuns, reconcileCaughtTerminalRun, removeQueuedRun, runPageCacheWrite],
  );

  const { rebuildMultiHostPool } = useMultiHostPool({
    testEntryEnabled,
    cacheStorage,
    secretStorage,
    nativePushSealBridge,
    workspaceCache,
    draftStore,
    ...resilienceDeps,
    metaPersister,
    hostManager,
    poolRef,
    connectionsByHostRef,
    attentionCtrlsByHostRef,
    credsByHostRef,
    activeHostRef,
    hostSwitchEpochRef,
    relayEnvRef,
    relayEnvHydratedRef,
    networkKindRef,
    lanHintsByHostRef,
    overlayHintsByHostRef,
    probingTimeoutHostsRef,
    lanUpgradeInFlightRef,
    overlayUpgradeInFlightRef,
    deferredPageWritesRef,
    syncCursorByHostRef,
    pendingAttentionIdsByHostRef,
    tryUpgradeLanRef,
    setRelayEnvState,
    setActiveHost,
    setBootReady,
    setAttentions,
    setEffectiveAcl,
    setHostCapabilities,
    clearActiveWorkspaceView,
    syncPoolView,
    hydrateOfflineSkeleton,
    hydrateOfflinePagesLazy,
    hydrateActiveHostFull,
    reconcileAttentionNotifications,
    appendSecurityEvent,
  });

  const hostLifecycleActions = useHostLifecycleActions({
    testEntryEnabled,
    cacheStorage,
    secretStorage,
    nativePushSealBridge,
    workspaceCache,
    draftStore,
    ...resilienceDeps,
    metaPersister,
    hostManager,
    poolRef,
    connectionsByHostRef,
    attentionCtrlsByHostRef,
    chatCtrlRef,
    flowCtrlRef,
    credsByHostRef,
    activeHostRef,
    hostSwitchEpochRef,
    relayEnvRef,
    relayEnvHydratedRef,
    pairingAbortRef,
    deferredPageWritesRef,
    syncCursorByHostRef,
    pendingAttentionIdsByHostRef,
    getActiveRpc,
    rebuildMultiHostPool,
    clearActiveWorkspaceView,
    syncPoolView,
    hydrateOfflineSkeleton,
    hydrateOfflinePagesLazy,
    reconcileAttentionNotifications,
    setRelayEnvState,
    setNonGmsKeepaliveModeState,
    setActiveHost,
    setPairingState,
    setHostSummary,
    setBots,
    setBotGroups,
    setFlowGroups,
    setSidebarPrefs,
    setGroupChats,
    setFlows,
    setSchedules,
    setAttentions,
  });
  const { switchHost, refreshWorkspace } = hostLifecycleActions;

  useOsAndPushLifecycle({
    language,
    testEntryEnabled,
    secretStorage,
    nativePushSealBridge,
    metaPersister,
    draftStore,
    hostManager,
    poolRef,
    connectionsByHostRef,
    credsByHostRef,
    activeHostRef,
    relayEnvRef,
    networkKindRef,
    lanHintsByHostRef,
    tryUpgradeLanRef,
    languageRef,
    setPushStatus,
    onForegroundActive: () => foregroundCatchUpRef.current?.(),
    onOpenDeepLink: (deepLink) => {
      const targetRoute = interceptIncomingDeepLink(deepLink);
      if (!targetRoute) return;
      try {
        if (isTabRouteHref(targetRoute)) {
          const navAction = resolveTabReturnAction(pathnameRef.current, router.canDismiss());
          if (navAction === 'dismissTo') {
            router.dismissTo(targetRoute as never);
          } else if (navAction === 'replace') {
            router.replace(targetRoute as never);
          } else {
            router.navigate(targetRoute as never);
          }
        } else {
          router.push(targetRoute as never);
        }
      } catch {
        // Router may not be mounted yet; pairIntentStore retains host switch.
      }
    },
  });

  // Boot restore + deep-link multi-host switch listener (M08 + M14).
  useEffect(() => {
    const initialDeepLinkHost = consumePendingHostSwitchId() ?? undefined;
    void rebuildMultiHostPool(initialDeepLinkHost);
    const offHostLink = subscribePendingHostSwitch((targetHostId) => {
      void switchHost(targetHostId);
    });
    return () => {
      offHostLink();
      poolRef.current?.stopAll();
      for (const conn of connectionsByHostRef.current.values()) {
        conn.close(1000, 'unmount');
      }
      connectionsByHostRef.current.clear();
    };
  }, [rebuildMultiHostPool, switchHost]);

  const loadBotConversation = useCallback(
    async (
      botId: string,
      requestedSessionId?: string,
      options?: { loadOlder?: boolean },
    ): Promise<string | undefined> => {
      const ctrl = chatCtrlRef.current;
      // Read via ref so `loadBotConversation` and `useRemoteActions()` stay referentially stable.
      if (!ctrl) return requestedSessionId ?? conversationsByBotRef.current[botId]?.[0]?.id;

      if (options?.loadOlder && requestedSessionId) {
        const cursor = nextBeforeSeqRef.current[requestedSessionId];
        if (cursor === undefined) return requestedSessionId;
        const page = await ctrl.loadPage(botId, requestedSessionId, cursor);
        nextBeforeSeqRef.current[requestedSessionId] = page.nextBeforeSeq;
        setHasMoreBySession((prev) => ({ ...prev, [requestedSessionId]: page.hasMore }));
        setMessagesBySession((prev) => ({
          ...prev,
          [requestedSessionId]: mergeOlderMessages(page.messages, prev[requestedSessionId] ?? []),
        }));
        return requestedSessionId;
      }

      const listSeq = (convListSeqByBotRef.current.get(botId) ?? 0) + 1;
      convListSeqByBotRef.current.set(botId, listSeq);
      const capturedHostId = activeHostRef.current?.hostId;
      const etagOpts = resolveOpenBotEtagOptions({
        requestedSessionId,
        activeSessionId: activeBotSessionRef.current.get(botId),
        sessions: conversationsByBotRef.current[botId] ?? [],
        pageEtags: pageEtagBySessionRef.current,
        messagesBySession: useChatStore.getState().messagesBySession,
      });
      const opened = await ctrl.openBot(botId, requestedSessionId, 30, etagOpts);
      if (capturedHostId && activeHostRef.current?.hostId !== capturedHostId) return opened.activeSessionId;
      const convs = opened.sessions;
      if (convListSeqByBotRef.current.get(botId) === listSeq) setProjectedBotConversations(botId, convs);
      const targetId = opened.activeSessionId;
      if (targetId) activeBotSessionRef.current.set(botId, targetId);
      if (opened.activeRuns) hydrateBotActiveRuns(botId, opened.activeRuns, targetId);
      if (targetId && opened.latestFailedRun !== undefined) {
        useRunStreamStore.getState().setSessionFailedRun(targetId, opened.latestFailedRun);
      }
      if (targetId && opened.pageUnchanged) {
        if (opened.etag) pageEtagBySessionRef.current.set(targetId, opened.etag);
      } else if (targetId && opened.page) {
        const page = opened.page;
        if (page.etag) pageEtagBySessionRef.current.set(targetId, page.etag);
        nextBeforeSeqRef.current[targetId] = page.nextBeforeSeq;
        setHasMoreBySession((prev) => ({ ...prev, [targetId]: page.hasMore }));
        setProjectedSessionMessages(targetId, page.messages);
      }
      persistOpenedBotSnapshots({
        hostId: capturedHostId,
        botId,
        convs,
        targetId,
        messages: opened.pageUnchanged ? undefined : opened.page?.messages,
        runPageCacheWrite,
        saveBotConversations: (hid) =>
          workspaceCache.saveBotConversations(hid, { [botId]: toCacheableConversations(botId, convs) }),
        saveSessionSnapshot: (hid, snap) => workspaceCache.saveSessionSnapshot(hid, snap),
      });
      return targetId;
    },
    [hydrateBotActiveRuns, runPageCacheWrite, setProjectedBotConversations, setProjectedSessionMessages],
  );

  const { flushHostOutbox, ...botConversationActions } = useBotConversationActions({
    getActiveRpc,
    chatCtrlRef,
    activeHostRef,
    languageRef,
    ...resilienceDeps,
    botsRef,
    conversationsByBotRef,
    convListSeqByBotRef,
    nextBeforeSeqRef,
    registerRunTarget,
    removeQueuedRun,
    runPageCacheWrite,
    workspaceCache,
    setProjectedBotConversations,
    setProjectedSessionMessages,
    setBots,
    setConversationsByBot,
    setMessagesBySession,
    setHasMoreBySession,
    setQueuedBySession,
  });
  flushHostOutboxRef.current = flushHostOutbox;

  const { createBotConversation, listBotConversations } = botConversationActions;
  const flowAndScheduleActions = useFlowAndScheduleActions({
    getActiveRpc,
    createBotConversation,
    listBotConversations,
    flowCtrlRef,
    registerRunTarget,
    setFlows,
    setSchedules,
    setHostSummary,
  });

  const { reconcileTerminalRun, registerGroupRunStreams } = useRunStreamControllers({
    chatCtrlRef,
    streamBatcherRef,
    activeGroupSessionRef,
    getActiveRpc,
    registerRunTarget,
    clearRunTarget,
  });

  useEffect(() => {
    foregroundCatchUpRef.current = () => {
      const hostId = activeHostRef.current?.hostId;
      const rpc = getActiveRpc();
      const chatCtrl = chatCtrlRef.current;
      const flowCtrl = flowCtrlRef.current;
      if (!hostId || !rpc || !chatCtrl) return;
      const trackedIds = Object.entries(useRunStreamStore.getState().activeRuns)
        .filter(([runId, stream]) => isRunStatusActive(stream.status) || runTargetRef.current.has(runId))
        .map(([runId]) => runId);
      if (trackedIds.length === 0) return;
      for (const runId of trackedIds) {
        void chatCtrl
          .catchUpRun(runId)
          .then((caught) => {
            if (!caught || activeHostRef.current?.hostId !== hostId) return;
            streamBatcherRef.current?.delete(runId);
            useRunStreamStore
              .getState()
              .updateActiveRuns((prev) =>
                shouldApplyRunSnapshot(prev[runId], caught) ? { ...prev, [runId]: caught } : prev,
              );
            if (isRunStatusActive(caught.status)) return;
            reconcileCaughtTerminalRun(hostId, rpc, chatCtrl, flowCtrl, runId, caught);
          })
          .catch(() => {});
      }
    };
    return () => {
      foregroundCatchUpRef.current = null;
    };
  }, [getActiveRpc, reconcileCaughtTerminalRun]);

  const handoffFlowToBot = useCallback(
    async (
      runId: string,
      botId: string,
      options?: {
        targetKind?: 'bot' | 'group';
        groupChatId?: string;
        sessionMode?: 'new' | 'latest';
        note?: string;
      },
    ): Promise<
      | {
          targetKind?: 'bot' | 'group';
          botId?: string;
          groupChatId?: string;
          sessionId?: string;
          groupSessionId?: string;
          roundId?: string;
          runId?: string;
          runIds?: string[];
          round?: { id?: string; activeRunIds?: string[]; targetBotIds?: string[] };
        }
      | undefined
    > => {
      if (!flowCtrlRef.current) return undefined;
      const res = await flowCtrlRef.current.handoffToBot(runId, botId, options);
      if (!res) return res;
      const rpc = getActiveRpc();
      if (res.targetKind === 'group' || options?.targetKind === 'group') {
        const groupChatId = res.groupChatId ?? options?.groupChatId ?? botId;
        const groupSessionId = res.sessionId ?? res.groupSessionId;
        const rawRunIds = Array.isArray(res.runIds)
          ? res.runIds
          : Array.isArray(res.round?.activeRunIds)
            ? res.round.activeRunIds
            : [];
        const runIds = rawRunIds.filter((rid): rid is string => typeof rid === 'string' && rid.length > 0);
        const roundId = res.roundId ?? res.round?.id;
        if (rpc && groupChatId && groupSessionId) {
          await registerGroupRunStreams(rpc, groupChatId, groupSessionId, runIds, roundId);
        }
        return res;
      }

      const targetBotId = res.botId ?? botId;
      const targetSessionId = res.sessionId;
      if (targetBotId && targetSessionId) {
        activeBotSessionRef.current.set(targetBotId, targetSessionId);
        if (res.runId) {
          hydrateBotActiveRuns(
            targetBotId,
            [
              {
                runId: res.runId,
                sessionId: targetSessionId,
                status: 'running',
                text: '',
                reasoningText: '',
                steps: [],
                lastSeq: 0,
              },
            ],
            targetSessionId,
            rpc,
            { reconcilePausedQueue: false },
          );
        }
        if (rpc) {
          void rpc.subscribe([`bot:${targetBotId}:sessions` as RemoteTopic]).catch(() => {});
        }
      }
      return res;
    },
    [getActiveRpc, hydrateBotActiveRuns, registerGroupRunStreams],
  );

  const filesAndBotLifecycleActions = useFilesAndBotLifecycleActions({
    getActiveRpc,
    activeHostRef,
    chatCtrlRef,
    setBots,
    setGroupChats,
  });

  useEffect(() => {
    setMobileAvatarFetcher(async (assetId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return undefined;
      return rpc.invoke<RemoteAvatarBlob>('avatars.get', { assetId });
    });
    return () => {
      setMobileAvatarFetcher(null);
    };
  }, [getActiveRpc]);

  const resolveHostRpc = useCallback(
    (targetHostId?: string): { rpc: RemoteRpcClient; resolvedHostId: string } | null => {
      const resolvedHostId = targetHostId || activeHostRef.current?.hostId;
      if (!resolvedHostId) return null;
      const conn = connectionsByHostRef.current.get(resolvedHostId);
      if (conn?.rpc) return { rpc: conn.rpc, resolvedHostId };
      const activeRpc = getActiveRpc();
      if (activeRpc && resolvedHostId === activeHostRef.current?.hostId) {
        return { rpc: activeRpc, resolvedHostId };
      }
      return null;
    },
    [getActiveRpc],
  );

  const governanceAndInboxActions = useGovernanceAndInboxActions({
    getActiveRpc,
    resolveHostRpc,
    activeHostRef,
    setFlows,
  });

  const botMemoryAndFollowUpActions = useBotMemoryAndFollowUpActions({
    getActiveRpc,
    refreshWorkspace,
    loadBotConversation,
    registerRunTarget,
    setConversationsByBot,
    chatCtrlRef,
  });

  useRemoteStoreSync({
    cacheStorage,
    setNonGmsKeepaliveModeState,
    bootReady,
    hydrationState,
    quietStartUntil,
    language,
    testEntryEnabled,
    relayEnv,
    connectionState,
    pairingState,
    activeHost,
    hostPoolEntries,
    pushStatus,
    gmsAvailable,
    nonGmsKeepaliveMode,
    hostSummary,
    effectiveAcl,
    hostCapabilities,
    securityEvents,
    bots,
    botGroups,
    sidebarPrefs,
    groupChats,
    conversationsByBot,
    messagesBySession,
    hasMoreBySession,
    queuedBySession,
    groupSessionsByChat,
    groupMessagesBySession,
    flows,
    flowGroups,
    schedules,
    attentions,
    allPendingAttentions,
  });

  // Single debounced write-back trigger for ALL live workspace metadata mutations
  // (groups, group chats, sidebar pins/order, BOTs, Flows, schedules, ACL, capabilities, and Inbox).
  useLiveMetaPersistence({
    metaPersister,
    activeHostId: activeHost?.hostId,
    hydrationState,
    activeHostRef,
    hydrationStateRef,
    languageRef,
    bots,
    botGroups,
    flowGroups,
    sidebarPrefs,
    groupChats,
    flows,
    schedules,
    effectiveAcl,
    hostCapabilities,
    hostSummary,
    language,
  });

  const groupChatAndRosterActions = useGroupChatAndRosterActions({
    getActiveRpc,
    refreshWorkspace,
    loadBotConversation,
    sendBotMessage: botConversationActions.sendBotMessage,
    registerGroupRunStreams,
    clearRunTarget,
    runPageCacheWrite,
    setProjectedGroupSessions,
    setProjectedGroupMessages,
    workspaceCache,
    activeHostRef,
    chatCtrlRef,
    flowCtrlRef,
    attentionCtrlsByHostRef,
    groupSessionsByChatRef,
    activeGroupSessionRef,
    setSidebarPrefs,
    setBotGroups,
    setBots,
    setGroupChats,
    setFlowGroups,
    setFlows,
    setSchedules,
    setGroupSessionsByChat,
    setGroupMessagesBySession,
  });

  const capabilitiesAndOnboardingActions = useCapabilitiesAndOnboardingActions({
    getActiveRpc,
    refreshWorkspace,
    languageRef,
  });

  const actionsValue = useMemo<RemoteAppActionsValue>(
    () => ({
      setLanguage,
      loadBotConversation,
      reconcileTerminalRun,
      handoffFlowToBot,
      ...hostLifecycleActions,
      ...botConversationActions,
      ...flowAndScheduleActions,
      ...filesAndBotLifecycleActions,
      ...groupChatAndRosterActions,
      ...botMemoryAndFollowUpActions,
      ...governanceAndInboxActions,
      ...capabilitiesAndOnboardingActions,
    }),
    [
      setLanguage,
      loadBotConversation,
      reconcileTerminalRun,
      handoffFlowToBot,
      hostLifecycleActions,
      botConversationActions,
      flowAndScheduleActions,
      filesAndBotLifecycleActions,
      groupChatAndRosterActions,
      botMemoryAndFollowUpActions,
      governanceAndInboxActions,
      capabilitiesAndOnboardingActions,
    ],
  );

  return <RemoteActionsContext.Provider value={actionsValue}>{props.children}</RemoteActionsContext.Provider>;
}

export function useRemoteActions(): RemoteAppActionsValue {
  const ctx = useContext(RemoteActionsContext);
  if (!ctx) throw new Error('useRemoteActions must be called inside RemoteAppProvider');
  return ctx;
}
