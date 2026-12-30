import '../transport/polyfills';
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import { Platform } from 'react-native';
import Constants from 'expo-constants';
import { router, usePathname } from 'expo-router';
import { isTabRouteHref, resolveTabReturnAction } from '../features/navigation/tabletShell';
import {
  WorkspaceFrameCache,
  type MobileNetworkKind,
  type RemoteRpcClient,
  type RemoteTopic,
} from '@tidehand/remote-protocol';
import type { MobileLanguage } from '../i18n';
import { setMobileAvatarFetcher, type RemoteAvatarBlob } from '../features/media/avatarCache';
import { wipeHostMediaDir } from '../features/media/hostMediaCache';
import {
  createDebouncedMetaPersister,
  toCacheableConversations,
  type PersistedSyncCursor,
} from '../features/cache/workspaceCacheBridge';
import { bindSharedMobileDraftStore } from '../features/composer/draftStore';
import { bindRosterPrefsStorage } from '../features/groups/rosterPrefsStore';
import { bindSessionsPrefsStorage } from '../features/sessions/sessionsPrefsStore';
import type { createAttentionController } from '../features/attention/attentionStore';
import { DEMO_HOST_ID } from '../features/demo/demoFixtures';
import {
  createBotChatController,
  settleStaleStreamingRows,
  type MobileActiveRunStream,
  type MobileHydratedActiveRun,
  type MobileModelCatalog,
} from '../features/bots/botChatStore';
import { createDurableOutboxStore } from '../features/bots/durableOutbox';
import { createDurableReadQueueStore } from '../features/inbox/durableReadQueue';
import {
  createStreamBatcher,
  isRunStatusActive,
  resetAllRemoteStores,
  shouldApplyRunSnapshot,
  useChatStore,
  useRunStreamStore,
} from '../stores/remoteStores';
import {
  createRemoteStoreRefs,
  createRemoteStoreSetters,
  syncHostSessionBootDefaults,
} from '../stores/remoteStoreSetters';
import type { createMultiHostPool } from '../features/hosts/hostPool';
import { createMobileProjectOfflineCache } from '../features/projects/useProjectPdfCitations';
import { flushProjectOfflineQueueOnConnect } from '../features/projects/projectOfflineQueueRuntime';
import { createNativePushSealBridge } from '../features/notifications/nativePushToken';
import { bindLiveActivityPrefsStorage } from '../features/notifications/liveActivityController';
import { isAndroidGmsAvailable } from '../features/updates/androidInstallerBridge';
import { createMobileHostManager } from '../features/security/hostManager';
import { createFlowController } from '../features/flows/flowStore';
import { isMobileTestBuild } from '../features/testing/testEnvironment';
import type { ConnectedHostSession } from '../transport/connectHost';
import type { LanDiscoveryCoordinator } from '../transport/lanDiscovery';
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
  createHostAccessRevisionTracker,
  isActiveStatus,
  LANGUAGE_STORAGE_KEY,
  mergeOlderMessages,
  persistOpenedBotSnapshots,
  resolveOpenBotEtagOptions,
} from './remote-app/helpers';
import type { RemoteAppActionsValue, RunTarget } from './remote-app/types';
import { useBotMemoryAndFollowUpActions } from './remote-app/useBotMemoryAndFollowUpActions';
import { useCapabilitiesAndOnboardingActions } from './remote-app/useCapabilitiesAndOnboardingActions';
import { useProjectActions } from './remote-app/useProjectActions';
import { resetActiveWorkspaceView, type ClearWorkspaceViewOptions } from './remote-app/clearWorkspaceView';
import { useBotConversationActions } from './remote-app/useBotConversationActions';
import { useDemoModeController } from './remote-app/useDemoModeController';
import { useFilesAndBotLifecycleActions } from './remote-app/useFilesAndBotLifecycleActions';
import { useFlowAndScheduleActions } from './remote-app/useFlowAndScheduleActions';
import { useGovernanceAndInboxActions } from './remote-app/useGovernanceAndInboxActions';
import { useGroupChatAndRosterActions } from './remote-app/useGroupChatAndRosterActions';
import { useHostLifecycleActions } from './remote-app/useHostLifecycleActions';
import { useLiveMetaPersistence } from './remote-app/useLiveMetaPersistence';
import { useMultiHostPool } from './remote-app/useMultiHostPool';
import { useOfflineCacheHydration } from './remote-app/useOfflineCacheHydration';
import {
  bindActiveHostTopicEvents,
  reconcileCaughtTerminalRunTarget,
  type HostTopicEventContext,
} from './remote-app/hostTopicHandlers';
import { createRemoteViewHelpers } from './remote-app/viewHelpers';
import {
  commitHostSnapshotAndOpenFirstBot,
  fetchHostSnapshotOrLegacy,
  getSubscribedBotSessionsSnapshot,
  getSubscribedGroupSessionsSnapshot,
  reconcilePendingReadQueueOnConnect,
} from './remote-app/hydrateHostSnapshot';
import {
  buildReconnectInitialTopics,
  captureActiveBotRunIds,
  catchUpAndReconcileReconnectRuns,
  refreshActiveBotSessionPage,
  runForegroundSessionCatchUp,
  runWithGuaranteedOutboxFlush,
} from './remote-app/activeRunSyncHelpers';
import { applyHydratedBotActiveRuns, type HydrateBotActiveRunsOptions } from './remote-app/hydrateBotActiveRuns';
import { useOsAndPushLifecycle } from './remote-app/useOsAndPushLifecycle';
import { useOutboxAutoFlush } from './remote-app/useOutboxAutoFlush';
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
const projectOfflineCache = createMobileProjectOfflineCache(encryptedPagesStorage, encryptedMetaStorage);
const draftStore = bindSharedMobileDraftStore(() => encryptedMetaStorage);
const durableOutbox = createDurableOutboxStore({ storage: encryptedMetaStorage });
const durableReadQueue = createDurableReadQueueStore({ storage: encryptedMetaStorage });
const hostAccessRevisions = createHostAccessRevisionTracker();
const resilienceDeps = {
  durableOutbox,
  durableReadQueue,
  hostAccessRevisions,
  modelCatalogCache: hostAccessRevisions.createCatalogCache<MobileModelCatalog>(),
  projectOfflineCache,
};
bindRosterPrefsStorage(() => cacheStorage);
bindSessionsPrefsStorage(() => cacheStorage);
bindLiveActivityPrefsStorage(() => cacheStorage);
const metaPersister = createDebouncedMetaPersister(workspaceCache, 1_000);
const hostManager = createMobileHostManager({
  secrets: secretStorage,
  workspaceCache,
  mediaCache: { wipeHostMedia: (hostId: string) => wipeHostMediaDir(hostId) },
});

/**
 * Zero-UI leaf bridge that tracks route pathname into a ref so navigation changes
 * never re-render `RemoteAppProvider`.
 */
const RemotePathnameTracker = React.memo(function RemotePathnameTracker(props: {
  pathnameRef: React.MutableRefObject<string>;
}) {
  props.pathnameRef.current = usePathname();
  return null;
});

export function RemoteAppProvider(props: { children: React.ReactNode }) {
  const pathnameRef = useRef('/');

  const testEntryEnabled = useMemo(() => {
    const extra = (Constants.expoConfig?.extra ?? {}) as { appEnv?: string };
    return isMobileTestBuild({
      isDev: typeof __DEV__ === 'boolean' && __DEV__,
      appEnv: extra.appEnv,
    });
  }, []);

  const gmsAvailable = useMemo(() => (Platform.OS === 'android' ? isAndroidGmsAvailable() : true), []);
  const readSyncInitialLanguage = useCallback((): MobileLanguage => {
    // Default to English per TideHand AGENTS.md, reading synchronously from MMKV when available.
    const syncLang = cacheStorage.getItemSync(LANGUAGE_STORAGE_KEY);
    return syncLang === 'en' || syncLang === 'zh-CN' ? syncLang : 'en';
  }, []);

  const initializedRef = useRef(false);
  if (!initializedRef.current) {
    initializedRef.current = true;
    syncHostSessionBootDefaults({
      initialLanguage: readSyncInitialLanguage(),
      testEntryEnabled,
      gmsAvailable,
    });
  }

  const storeSetters = useMemo(() => createRemoteStoreSetters(), []);
  const storeRefs = useMemo(() => createRemoteStoreRefs(storeSetters), [storeSetters]);
  const { activeHostRef, demoModeRef, hydrationStateRef, conversationsByBotRef } = storeRefs;

  const syncCursorByHostRef = useRef<Map<string, PersistedSyncCursor>>(new Map());
  const pendingAttentionIdsByHostRef = useRef<Map<string, Set<string>>>(new Map());
  const registerGroupRunStreamsRef = useRef<HostTopicEventContext['registerGroupRunStreams'] | null>(null);
  const relayEnvHydratedRef = useRef(false);
  const foregroundCatchUpRef = useRef<(() => void) | null>(null);
  const flushHostOutboxRef = useRef<((hostId: string) => Promise<unknown>) | null>(null);
  const loadGroupConversationRef = useRef<
    ((groupChatId: string, sessionId?: string) => Promise<string | undefined>) | null
  >(null);
  const hostSwitchEpochRef = useRef<number>(0);
  const pageRestoreLockRef = useRef<Map<string, number>>(new Map());
  const deferredPageWritesRef = useRef<Map<string, Array<() => Promise<void>>>>(new Map());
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
  const tryUpgradeLanRef = useRef<((hostId: string, preferredEndpoint?: string) => void) | null>(null);
  const lanDiscoveryRef = useRef<LanDiscoveryCoordinator | null>(null);
  const connectionsByHostRef = useRef<Map<string, ConnectedHostSession>>(new Map());
  const attentionCtrlsByHostRef = useRef<Map<string, ReturnType<typeof createAttentionController>>>(new Map());
  const chatCtrlRef = useRef<ReturnType<typeof createBotChatController> | null>(null);
  const chatCtrlHostIdRef = useRef<string | null>(null);
  const flowCtrlRef = useRef<ReturnType<typeof createFlowController> | null>(null);
  const runTargetRef = useRef<Map<string, RunTarget>>(new Map());
  const activeBotSessionRef = useRef<Map<string, string>>(new Map());
  const activeGroupSessionRef = useRef<Map<string, string>>(new Map());
  const convListSeqByBotRef = useRef<Map<string, number>>(new Map());
  const pairingAbortRef = useRef<AbortController | null>(null);

  const viewHelpers = useMemo(
    () =>
      createRemoteViewHelpers({
        storeSetters,
        storeRefs,
        durableOutbox,
        poolRef,
        runTargetRef,
        pendingAttentionIdsByHostRef,
      }),
    [storeRefs, storeSetters],
  );
  const {
    reconcileAttentionNotifications,
    appendSecurityEvent,
    setProjectedSessionMessages,
    setProjectedBotConversations,
    setProjectedGroupSessions,
    setProjectedGroupMessages,
    syncPoolView,
    registerRunTarget,
    clearRunTarget,
    removeQueuedRun,
  } = viewHelpers;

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
    // Restore boot defaults on mount and React Strict Mode effect replay after `resetAllRemoteStores()`.
    syncHostSessionBootDefaults({
      initialLanguage: readSyncInitialLanguage(),
      testEntryEnabled,
      gmsAvailable,
    });
    return () => {
      streamBatcherRef.current?.clear();
      resetAllRemoteStores();
    };
  }, [gmsAvailable, readSyncInitialLanguage, testEntryEnabled]);

  useEffect(() => {
    let mounted = true;
    void Promise.resolve(cacheStorage.getItem(LANGUAGE_STORAGE_KEY))
      .then((raw) => {
        if (!mounted) return;
        if (raw === 'en' || raw === 'zh-CN') {
          storeSetters.setLanguageState(raw);
        }
      })
      .catch(() => {
        // Best-effort persisted language hydration.
      });
    return () => {
      mounted = false;
    };
  }, [storeSetters]);

  const syncDemoLanguageRef = useRef<((next: MobileLanguage) => void) | null>(null);

  const setLanguage = useCallback(
    (next: MobileLanguage) => {
      storeSetters.setLanguageState(next);
      void Promise.resolve(cacheStorage.setItem(LANGUAGE_STORAGE_KEY, next)).catch(() => {
        // Best-effort language persistence.
      });
      syncDemoLanguageRef.current?.(next);
    },
    [storeSetters],
  );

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
      if (target?.kind === 'flow' && !isRunStatusActive(caught.status)) {
        clearRunTarget(runId);
        void rpc.unsubscribe([`run:${runId}` as RemoteTopic]).catch(() => {
          // Best-effort unsubscribe on terminal flow run.
        });
        if (flowCtrl) {
          void flowCtrl
            .listOverview()
            .then((nextOverview) => {
              if (activeHostRef.current?.hostId !== hostId) return;
              storeSetters.setFlows(nextOverview.flows);
              storeSetters.setSchedules(nextOverview.schedules);
            })
            .catch(() => {
              // Best-effort flow overview refresh.
            });
        }
        return;
      }
      reconcileCaughtTerminalRunTarget({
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
        setHasMoreBySession: storeSetters.setHasMoreBySession,
        setProjectedSessionMessages,
        setProjectedGroupMessages,
        setFlows: storeSetters.setFlows,
        setSchedules: storeSetters.setSchedules,
        clearRunTarget,
      });
    },
    [activeHostRef, clearRunTarget, setProjectedGroupMessages, setProjectedSessionMessages, storeSetters],
  );

  const deleteBatchedRun = useCallback((runId: string) => {
    streamBatcherRef.current?.delete(runId);
  }, []);

  const reconcileActiveCaughtTerminalRun = useCallback(
    (hostId: string, rpc: RemoteRpcClient, runId: string, caught: MobileActiveRunStream) => {
      if (chatCtrlRef.current) {
        reconcileCaughtTerminalRun(hostId, rpc, chatCtrlRef.current, flowCtrlRef.current, runId, caught);
      }
    },
    [reconcileCaughtTerminalRun],
  );

  const clearActiveWorkspaceView = useCallback(
    (options?: ClearWorkspaceViewOptions) => {
      resetActiveWorkspaceView(
        {
          streamBatcherRef,
          chatCtrlRef,
          chatCtrlHostIdRef,
          flowCtrlRef,
          runTargetRef,
          activeBotSessionRef,
          activeGroupSessionRef,
          nextBeforeSeqRef,
          pageEtagBySessionRef,
          hydrationStateRef,
        },
        options,
      );
    },
    [hydrationStateRef],
  );

  const { runPageCacheWrite, hydrateOfflinePagesLazy, hydrateOfflineSkeleton } = useOfflineCacheHydration({
    workspaceCache,
    draftStore,
    durableOutbox,
    durableReadQueue,
    activeHostRef,
    hostSwitchEpochRef,
    hydrationStateRef,
    syncCursorByHostRef,
    pageRestoreLockRef,
    deferredPageWritesRef,
    ...storeSetters,
  });

  const { demoHandleRef, enterDemoMode, exitDemoMode, syncDemoLanguage } = useDemoModeController({
    ...storeRefs,
    chatCtrlRef,
    chatCtrlHostIdRef,
    flowCtrlRef,
    attentionCtrlsByHostRef,
    runTargetRef,
    streamBatcherRef,
    clearActiveWorkspaceView,
    clearRunTarget,
    removeQueuedRun,
    setProjectedSessionMessages,
    ...storeSetters,
  });
  syncDemoLanguageRef.current = syncDemoLanguage;

  const refreshBotSessionPage = useCallback(
    (botId: string, sessionId: string) =>
      refreshActiveBotSessionPage({
        botId,
        sessionId,
        hostId: activeHostRef.current?.hostId,
        ctrl: chatCtrlRef.current,
        getCurrentHostId: () => activeHostRef.current?.hostId,
        getCurrentCtrl: () => chatCtrlRef.current,
        conversationsByBot: conversationsByBotRef.current,
        pageEtagBySession: pageEtagBySessionRef.current,
        nextBeforeSeq: nextBeforeSeqRef.current,
        setHasMoreBySession: storeSetters.setHasMoreBySession,
        setProjectedSessionMessages,
        runPageCacheWrite,
        workspaceCache,
      }),
    [activeHostRef, conversationsByBotRef, runPageCacheWrite, setProjectedSessionMessages, storeSetters],
  );

  const getActiveRpc = useCallback((): RemoteRpcClient | null => {
    if (demoModeRef.current && demoHandleRef.current) {
      return demoHandleRef.current.rpc;
    }
    const hostId = activeHostRef.current?.hostId;
    if (!hostId) return null;
    return connectionsByHostRef.current.get(hostId)?.rpc ?? null;
  }, [activeHostRef, demoHandleRef, demoModeRef]);

  const hydrateBotActiveRuns = useCallback(
    (
      botId: string,
      runs: readonly MobileHydratedActiveRun[] | undefined,
      fallbackSessionId?: string,
      rpcOverride?: RemoteRpcClient | null,
      options?: HydrateBotActiveRunsOptions,
    ) => {
      applyHydratedBotActiveRuns(
        {
          ctrl: chatCtrlRef.current,
          rpc: rpcOverride ?? getActiveRpc(),
          registerRunTarget,
          clearRunTarget,
          deleteBatchedRun,
          setQueuedBySession: storeSetters.setQueuedBySession,
        },
        botId,
        runs,
        fallbackSessionId,
        options,
      );
    },
    [clearRunTarget, deleteBatchedRun, getActiveRpc, registerRunTarget, storeSetters],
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
      chatCtrlHostIdRef.current = hostId;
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
        storeSetters.setAttentions(attCtrl.listAll());
      }

      const topicCtx: HostTopicEventContext = {
        hostId,
        rpc,
        chatCtrl,
        flowCtrl,
        attCtrl,
        activeHostRef,
        poolRef,
        activeBotSessionRef,
        activeGroupSessionRef,
        pageEtagBySessionRef,
        nextBeforeSeqRef,
        workspaceCache,
        ...resilienceDeps,
        hydrateBotActiveRuns,
        registerGroupRunStreamsRef,
        deleteBatchedRun,
        reconcileCaughtTerminalRun: (rid, caught) => {
          reconcileCaughtTerminalRun(hostId, rpc, chatCtrl, flowCtrl, rid, caught);
        },
        ...storeSetters,
        setProjectedBotConversations,
        setProjectedGroupSessions,
        setProjectedGroupMessages,
        setProjectedSessionMessages,
        runPageCacheWrite,
      };

      bindActiveHostTopicEvents({
        topicCtx,
        runTargetRef,
        streamBatcherRef,
        removeQueuedRun,
        clearRunTarget,
      });

      // Capture in-flight run cursors so reconnects catch up missed delta events via `afterSeq` (M15 P0-3).
      const activeRunCursors = new Map<string, number>();
      for (const [runId, stream] of Object.entries(useRunStreamStore.getState().activeRuns)) {
        if (isActiveStatus(stream.status) || runTargetRef.current.has(runId)) {
          activeRunCursors.set(runId, stream.lastSeq ?? 0);
        }
      }
      const initialTopics = buildReconnectInitialTopics({
        activeRunIds: activeRunCursors.keys(),
        subscribedBotIds: getSubscribedBotSessionsSnapshot().keys(),
        subscribedGroupIds: getSubscribedGroupSessionsSnapshot().keys(),
      });

      await runWithGuaranteedOutboxFlush({
        hostId,
        rpc,
        durableOutbox,
        getCurrentHostId: () => activeHostRef.current?.hostId,
        getCurrentRpc: getActiveRpc,
        flushOutbox: (targetHostId) => flushHostOutboxRef.current?.(targetHostId),
        flushProjectOfflineQueue: () => flushProjectOfflineQueueOnConnect(encryptedMetaStorage, hostId, rpc),
        hydrate: async () => {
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
            hasLocalWorkspaceState: hydrationStateRef.current !== 'empty',
          });
          await catchUpAndReconcileReconnectRuns({
            runIds: activeRunCursors.keys(),
            hostId,
            authoritativeActiveRunIds: fetched.activeRunIds,
            chatCtrl,
            rpc,
            getCurrentHostId: () => activeHostRef.current?.hostId,
            deleteBatchedRun,
            clearRunTarget,
            reconcileCaughtTerminalRun: (runId, caught) =>
              reconcileCaughtTerminalRun(hostId, rpc, chatCtrl, flowCtrl, runId, caught),
          });
          await Promise.all([
            durableOutbox.loadHost(hostId).catch(() => []),
            durableReadQueue.loadHost(hostId).catch(() => []),
          ]);
          await commitHostSnapshotAndOpenFirstBot({
            hostId,
            rpc,
            chatCtrl,
            fetched,
            ...storeRefs,
            poolRef,
            activeBotSessionRef,
            isReconnect: hydrationStateRef.current === 'live',
            syncCursorByHost: syncCursorByHostRef.current,
            onSettleStaleStreamingRows: (ids) =>
              storeSetters.setMessagesBySession((prev) => settleStaleStreamingRows(prev, ids)),
            pageEtagBySessionRef,
            nextBeforeSeqRef,
            secretStorage,
            nativePushSealBridge,
            workspaceCache,
            metaPersister,
            reconcileAttentionNotifications,
            hydrateBotActiveRuns,
            ...storeSetters,
            setProjectedSessionMessages,
            runPageCacheWrite,
          });
          reconcilePendingReadQueueOnConnect({
            hostId,
            activeHostId: activeHostRef.current?.hostId,
            durableReadQueue,
            chatCtrl,
            rpc,
            setBots: storeSetters.setBots,
            setGroupChats: storeSetters.setGroupChats,
          });
          if (activeHostRef.current?.hostId === hostId) {
            for (const [groupChatId, groupSessionId] of getSubscribedGroupSessionsSnapshot().entries()) {
              void loadGroupConversationRef.current?.(groupChatId, groupSessionId).catch(() => {
                // Best-effort active group conversation refresh after reconnect.
              });
            }
          }
        },
      });
    },
    [
      activeHostRef,
      clearRunTarget,
      deleteBatchedRun,
      getActiveRpc,
      hydrateBotActiveRuns,
      hydrationStateRef,
      reconcileAttentionNotifications,
      reconcileCaughtTerminalRun,
      removeQueuedRun,
      runPageCacheWrite,
      setProjectedBotConversations,
      setProjectedGroupMessages,
      setProjectedGroupSessions,
      setProjectedSessionMessages,
      storeRefs,
      storeSetters,
    ],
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
    chatCtrlRef,
    chatCtrlHostIdRef,
    flowCtrlRef,
    credsByHostRef,
    hostSwitchEpochRef,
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
    lanDiscoveryRef,
    ...storeRefs,
    ...storeSetters,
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
    hostSwitchEpochRef,
    relayEnvHydratedRef,
    pairingAbortRef,
    deferredPageWritesRef,
    syncCursorByHostRef,
    pendingAttentionIdsByHostRef,
    activeBotSessionRef,
    registerRunTarget,
    refreshBotSessionPage,
    deleteBatchedRun,
    reconcileCaughtTerminalRun: reconcileActiveCaughtTerminalRun,
    getActiveRpc,
    flushHostOutboxRef,
    rebuildMultiHostPool,
    clearActiveWorkspaceView,
    syncPoolView,
    hydrateOfflineSkeleton,
    hydrateOfflinePagesLazy,
    reconcileAttentionNotifications,
    ...storeRefs,
    ...storeSetters,
    onBeforeRealHostActivated: exitDemoMode,
  });
  const { switchHost, refreshWorkspace } = hostLifecycleActions;

  useOsAndPushLifecycle({
    testEntryEnabled,
    cacheStorage,
    setNonGmsKeepaliveModeState: storeSetters.setNonGmsKeepaliveModeState,
    secretStorage,
    nativePushSealBridge,
    metaPersister,
    draftStore,
    durableOutbox,
    hostManager,
    poolRef,
    connectionsByHostRef,
    credsByHostRef,
    ...storeRefs,
    networkKindRef,
    lanHintsByHostRef,
    tryUpgradeLanRef,
    lanDiscoveryRef,
    pageEtagBySessionRef,
    nextBeforeSeqRef,
    setMessagesBySession: storeSetters.setMessagesBySession,
    setPushStatus: storeSetters.setPushStatus,
    onForegroundActive: () => foregroundCatchUpRef.current?.(),
    onOpenDeepLink: (deepLink) => {
      const targetRoute = interceptIncomingDeepLink(deepLink);
      if (!targetRoute) return;
      try {
        const effectiveRoute =
          targetRoute === '/' ? (activeHostRef.current || demoModeRef.current ? '/(tabs)/bots' : '/pair') : targetRoute;
        if (isTabRouteHref(effectiveRoute)) {
          const navAction = resolveTabReturnAction(pathnameRef.current, router.canDismiss());
          if (navAction === 'dismissTo') router.dismissTo(effectiveRoute as never);
          else if (navAction === 'replace') router.replace(effectiveRoute as never);
          else router.navigate(effectiveRoute as never);
        } else if (targetRoute === '/') router.replace(effectiveRoute as never);
        else router.push(effectiveRoute as never);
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
      const activeConns = Array.from(connectionsByHostRef.current.values());
      connectionsByHostRef.current.clear();
      for (const conn of activeConns) {
        conn.close(1000, 'unmount');
      }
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
        storeSetters.setHasMoreBySession((prev) => ({ ...prev, [requestedSessionId]: page.hasMore }));
        storeSetters.setMessagesBySession((prev) => ({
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
      const preOpenBotRunIds = captureActiveBotRunIds(botId);
      const opened = await ctrl.openBot(botId, requestedSessionId, 30, etagOpts);
      if (capturedHostId && activeHostRef.current?.hostId !== capturedHostId) return opened.activeSessionId;
      const convs = opened.sessions;
      if (convListSeqByBotRef.current.get(botId) === listSeq) setProjectedBotConversations(botId, convs);
      const targetId = opened.activeSessionId;
      if (targetId) activeBotSessionRef.current.set(botId, targetId);
      if (opened.activeRuns) {
        hydrateBotActiveRuns(botId, opened.activeRuns, targetId, undefined, {
          preExistingBotRunIds: preOpenBotRunIds,
        });
      }
      if (targetId && opened.latestFailedRun !== undefined) {
        useRunStreamStore.getState().setSessionFailedRun(targetId, opened.latestFailedRun);
      }
      if (targetId && opened.pageUnchanged) {
        if (opened.etag) pageEtagBySessionRef.current.set(targetId, opened.etag);
      } else if (targetId && opened.page) {
        const page = opened.page;
        if (page.etag) pageEtagBySessionRef.current.set(targetId, page.etag);
        nextBeforeSeqRef.current[targetId] = page.nextBeforeSeq;
        storeSetters.setHasMoreBySession((prev) => ({ ...prev, [targetId]: page.hasMore }));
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
    [
      activeHostRef,
      conversationsByBotRef,
      hydrateBotActiveRuns,
      runPageCacheWrite,
      setProjectedBotConversations,
      setProjectedSessionMessages,
      storeSetters,
    ],
  );

  const { flushHostOutbox, ...botConversationActions } = useBotConversationActions({
    getActiveRpc,
    chatCtrlRef,
    chatCtrlHostIdRef,
    ...storeRefs,
    flushHostOutboxRef,
    ...resilienceDeps,
    convListSeqByBotRef,
    nextBeforeSeqRef,
    registerRunTarget,
    removeQueuedRun,
    runPageCacheWrite,
    workspaceCache,
    setProjectedBotConversations,
    setProjectedSessionMessages,
    ...storeSetters,
  });
  useOutboxAutoFlush({
    durableOutbox,
    activeHostRef,
    chatCtrlRef,
    chatCtrlHostIdRef,
    getActiveRpc,
    flushHostOutbox,
    flushHostOutboxRef,
  });

  const { createBotConversation, listBotConversations } = botConversationActions;
  const flowAndScheduleActions = useFlowAndScheduleActions({
    getActiveRpc,
    createBotConversation,
    listBotConversations,
    flowCtrlRef,
    registerRunTarget,
    setFlows: storeSetters.setFlows,
    setSchedules: storeSetters.setSchedules,
    setHostSummary: storeSetters.setHostSummary,
  });

  const { reconcileTerminalRun, registerGroupRunStreams } = useRunStreamControllers({
    chatCtrlRef,
    streamBatcherRef,
    activeGroupSessionRef,
    getActiveRpc,
    registerRunTarget,
    clearRunTarget,
  });
  registerGroupRunStreamsRef.current = registerGroupRunStreams;

  useEffect(() => {
    foregroundCatchUpRef.current = () => {
      const hostId = activeHostRef.current?.hostId;
      const rpc = getActiveRpc();
      const chatCtrl = chatCtrlRef.current;
      const flowCtrl = flowCtrlRef.current;
      runForegroundSessionCatchUp({
        hostId,
        rpc,
        chatCtrl,
        getCurrentHostId: () => activeHostRef.current?.hostId,
        runTargets: runTargetRef.current,
        deleteBatchedRun: (runId) => streamBatcherRef.current?.delete(runId),
        reconcileCaughtTerminalRun: (runId, caught) => {
          if (hostId && rpc && chatCtrl) {
            reconcileCaughtTerminalRun(hostId, rpc, chatCtrl, flowCtrl, runId, caught);
          }
        },
        viewedBotSessions: getSubscribedBotSessionsSnapshot(),
        viewedGroupSessions: getSubscribedGroupSessionsSnapshot(),
        loadBotConversation,
        loadGroupConversation: loadGroupConversationRef.current ?? undefined,
        flushOutbox: (targetHostId) => void flushHostOutboxRef.current?.(targetHostId),
      });
    };
    return () => {
      foregroundCatchUpRef.current = null;
    };
  }, [getActiveRpc, loadBotConversation, reconcileCaughtTerminalRun]);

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
    setBots: storeSetters.setBots,
    setGroupChats: storeSetters.setGroupChats,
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
      if (demoModeRef.current && demoHandleRef.current) {
        return { rpc: demoHandleRef.current.rpc, resolvedHostId: DEMO_HOST_ID };
      }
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
    [activeHostRef, demoHandleRef, demoModeRef, getActiveRpc],
  );

  const governanceAndInboxActions = useGovernanceAndInboxActions({
    getActiveRpc,
    resolveHostRpc,
    activeHostRef,
    chatCtrlRef,
    registerRunTarget,
    refreshBotSessionPage,
    setFlows: storeSetters.setFlows,
    setBots: storeSetters.setBots,
    setGroupChats: storeSetters.setGroupChats,
  });

  const botMemoryAndFollowUpActions = useBotMemoryAndFollowUpActions({
    getActiveRpc,
    refreshWorkspace,
    loadBotConversation,
    registerRunTarget,
    refreshBotSessionPage,
    setConversationsByBot: storeSetters.setConversationsByBot,
    chatCtrlRef,
  });

  // Single debounced write-back trigger for ALL live workspace metadata mutations
  // (groups, group chats, sidebar pins/order, BOTs, Flows, schedules, ACL, capabilities, and Inbox).
  useLiveMetaPersistence({
    metaPersister,
    ...storeRefs,
    syncCursorByHostRef,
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
    durableReadQueue,
    chatCtrlRef,
    flowCtrlRef,
    attentionCtrlsByHostRef,
    activeGroupSessionRef,
    ...storeRefs,
    ...storeSetters,
  });
  loadGroupConversationRef.current = groupChatAndRosterActions.loadGroupConversation;

  const capabilitiesAndOnboardingActions = useCapabilitiesAndOnboardingActions({
    getActiveRpc,
    refreshWorkspace,
    languageRef: storeRefs.languageRef,
  });

  const { setProjects } = storeSetters;
  const projectActions = useProjectActions({ getActiveRpc, encryptedMetaStorage, setProjects });

  const actionsValue = useMemo<RemoteAppActionsValue>(
    () => ({
      setLanguage,
      enterDemoMode,
      exitDemoMode,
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
      ...projectActions,
    }),
    [
      setLanguage,
      enterDemoMode,
      exitDemoMode,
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
      projectActions,
    ],
  );

  return (
    <RemoteActionsContext.Provider value={actionsValue}>
      <RemotePathnameTracker pathnameRef={pathnameRef} />
      {props.children}
    </RemoteActionsContext.Provider>
  );
}

export function useRemoteActions(): RemoteAppActionsValue {
  const ctx = useContext(RemoteActionsContext);
  if (!ctx) throw new Error('useRemoteActions must be called inside RemoteAppProvider');
  return ctx;
}
