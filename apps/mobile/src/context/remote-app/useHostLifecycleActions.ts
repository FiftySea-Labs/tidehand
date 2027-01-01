import type React from 'react';
import { useCallback, useMemo } from 'react';
import {
  OFFICIAL_RELAY_URLS,
  RemoteProtocolError,
  type ActiveEntityRunSummary,
  type PairUriPayload,
  type RelayEnvironment,
  type RemoteRpcClient,
  type UnifiedInboxSnapshot,
  type WorkspaceFrameCache,
} from '@tidehand/remote-protocol';
import { clearAttachmentThumbnailCache } from '../../components/ChatAttachmentGallery';
import { DEMO_HOST_ID } from '../../features/demo/demoFixtures';
import type { createAttentionController, MobileAttentionItem } from '../../features/attention/attentionStore';
import type {
  createBotChatController,
  MobileActiveRunStream,
  MobileBotSummary,
  MobileConversationItem,
  MobileModelCatalog,
} from '../../features/bots/botChatStore';
import { sharedModelSwitchWriteFence } from '../../features/bots/modelSelection';
import type { DurableOutboxStore } from '../../features/bots/durableOutbox';
import type { DurableReadQueueStore } from '../../features/inbox/durableReadQueue';
import type { createDebouncedMetaPersister, PersistedSyncCursor } from '../../features/cache/workspaceCacheBridge';
import type { bindSharedMobileDraftStore } from '../../features/composer/draftStore';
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
import { useSessionsPrefsStore } from '../../features/sessions/sessionsPrefsStore';
import type { createMultiHostPool } from '../../features/hosts/hostPool';
import { applyInboxUnreadToRosterSetters } from '../../features/inbox/unreadSyncHelpers';
import { clearSessionLocationGrantsForHost } from '../../features/location/locationPreferences';
import { useHostUpdateStore } from '../../features/updates/hostUpdateStore';
import { clearMobileAvatarMemoryCache } from '../../features/media/avatarCache';
import { clearAllOfflineMediaDirs } from '../../features/media/hostMediaCache';
import { clearPinnedProjectFileCache } from '../../features/projects/offlineCache';
import { clearMobileProjectFolderViewPrefsForHost } from '../../features/projects/projectFolderViewPrefs';
import { clearMobilePinnedProjectDirsForHost } from '../../features/projects/tree/projectPinnedDirsStore';
import { removeLocalModelPickerPrefsForHost } from '../../features/bots/mobileModelPickerPrefsStore';
import { clearProjectMediaDiskCache } from '../../features/projects/projectMediaClient';
import { clearPdfBase64MemoryCache } from '../../components/rich-content/pdfBase64MemoryCache';
import { clearProjectPdfDiskCache } from '../../features/projects/useProjectPdfCitations';
import { stopMobileSpeechTts } from '../../features/media/mobileSpeechTts';
import type { createNativePushSealBridge } from '../../features/notifications/nativePushToken';
import {
  NON_GMS_KEEPALIVE_STORAGE_KEY,
  normalizeKeepaliveMode,
  type NonGmsKeepaliveMode,
} from '../../features/notifications/nonGmsKeepalive';
import { dismissDeliveredNotificationsForHost } from '../../features/notifications/notificationRuntime';
import { unregisterHostSealedPush } from '../../features/notifications/pushRegistration';
import type { createMobileHostManager } from '../../features/security/hostManager';
import {
  probeMobileOfficialRelay,
  resolveMobileEffectiveRelayUrl,
  saveMobileTestRelayEnv,
  type MobileRelayProbeResult,
} from '../../features/testing/testEnvironment';
import { useAttentionStore, useHostSessionStore, useRunStreamStore } from '../../stores/remoteStores';
import type { MobileProjectSummary } from '../../features/projects/projectClient';
import type { ProjectOfflineCache } from '../../features/projects/projectOfflineCache';
import type { ConnectedHostSession } from '../../transport/connectHost';
import { resolveMobileDeviceIdentity } from '../../transport/deviceInfo';
import { executePairingSubmission, executeShortCodePairing } from '../../transport/pairingClient';
import type { createMobileSecretStorage, getSharedMobilePrefsStorage } from '../../transport/persistentStorage';
import type { PairedHostCredential } from '../../transport/secureStore';
import { detachActiveHostConnection, type HostAccessRevisionCache, type HostAccessRevisionTracker } from './helpers';
import {
  catchUpAndReconcileRun,
  resolveBotRunFromSwitchOfferResponse,
  resolveTargetContextForAttention,
  seedOptimisticActiveRun,
  trackTriggeredBotRun,
} from './activeRunSyncHelpers';
import type { ClearWorkspaceViewOptions } from './clearWorkspaceView';
import type { HostSummarySnapshot, PairingProgressState, RunTarget } from './types';

export interface HostLifecycleActionDeps {
  testEntryEnabled: boolean;
  cacheStorage: ReturnType<typeof getSharedMobilePrefsStorage>;
  secretStorage: ReturnType<typeof createMobileSecretStorage>;
  nativePushSealBridge: ReturnType<typeof createNativePushSealBridge>;
  workspaceCache: WorkspaceFrameCache;
  projectOfflineCache?: ProjectOfflineCache;
  draftStore: ReturnType<typeof bindSharedMobileDraftStore>;
  durableOutbox: DurableOutboxStore;
  durableReadQueue: DurableReadQueueStore;
  hostAccessRevisions: HostAccessRevisionTracker;
  modelCatalogCache: HostAccessRevisionCache<MobileModelCatalog>;
  metaPersister: ReturnType<typeof createDebouncedMetaPersister>;
  hostManager: ReturnType<typeof createMobileHostManager>;
  poolRef: React.MutableRefObject<ReturnType<typeof createMultiHostPool> | null>;
  connectionsByHostRef: React.MutableRefObject<Map<string, ConnectedHostSession>>;
  attentionCtrlsByHostRef: React.MutableRefObject<Map<string, ReturnType<typeof createAttentionController>>>;
  chatCtrlRef: React.MutableRefObject<ReturnType<typeof createBotChatController> | null>;
  flowCtrlRef: React.MutableRefObject<ReturnType<typeof createFlowController> | null>;
  credsByHostRef: React.MutableRefObject<Map<string, PairedHostCredential>>;
  activeHostRef: React.MutableRefObject<PairedHostCredential | null>;
  hostSwitchEpochRef: React.MutableRefObject<number>;
  relayEnvRef: React.MutableRefObject<RelayEnvironment>;
  relayEnvHydratedRef: React.MutableRefObject<boolean>;
  pairingAbortRef: React.MutableRefObject<AbortController | null>;
  deferredPageWritesRef: React.MutableRefObject<Map<string, Array<() => Promise<void>>>>;
  syncCursorByHostRef: React.MutableRefObject<Map<string, PersistedSyncCursor>>;
  pendingAttentionIdsByHostRef: React.MutableRefObject<Map<string, Set<string>>>;
  conversationsByBotRef?: React.MutableRefObject<Record<string, MobileConversationItem[]>>;
  activeBotSessionRef?: React.MutableRefObject<Map<string, string>>;
  registerRunTarget?: (runId: string, target: RunTarget) => void;
  refreshBotSessionPage?: (botId: string, sessionId: string) => Promise<void>;
  deleteBatchedRun?: (runId: string) => void;
  reconcileCaughtTerminalRun?: (
    hostId: string,
    rpc: RemoteRpcClient,
    runId: string,
    caught: MobileActiveRunStream,
  ) => void;
  getActiveRpc: () => RemoteRpcClient | null;
  flushHostOutboxRef?: React.MutableRefObject<((hostId: string) => Promise<unknown>) | null>;
  onBeforeRealHostActivated?: () => void;
  rebuildMultiHostPool: (preferredHostId?: string) => Promise<void>;
  clearActiveWorkspaceView: (options?: ClearWorkspaceViewOptions) => void;
  syncPoolView: () => void;
  hydrateOfflineSkeleton: (hostId: string, epoch: number) => Promise<void>;
  hydrateOfflinePagesLazy: (hostId: string, epoch: number) => Promise<void>;
  reconcileAttentionNotifications: (hostId: string, list: readonly MobileAttentionItem[]) => void;
  setRelayEnvState: React.Dispatch<React.SetStateAction<RelayEnvironment>>;
  setNonGmsKeepaliveModeState: React.Dispatch<React.SetStateAction<NonGmsKeepaliveMode>>;
  setActiveHost: React.Dispatch<React.SetStateAction<PairedHostCredential | null>>;
  setPairingState: React.Dispatch<React.SetStateAction<PairingProgressState>>;
  setHostSummary: React.Dispatch<React.SetStateAction<HostSummarySnapshot | null>>;
  setBots: React.Dispatch<React.SetStateAction<MobileBotSummary[]>>;
  setBotGroups: React.Dispatch<React.SetStateAction<MobileBotGroup[]>>;
  setFlowGroups: React.Dispatch<React.SetStateAction<MobileFlowGroup[]>>;
  setSidebarPrefs: React.Dispatch<React.SetStateAction<MobileSidebarPrefs | null>>;
  setGroupChats: React.Dispatch<React.SetStateAction<MobileGroupChat[]>>;
  setProjects?: React.Dispatch<React.SetStateAction<MobileProjectSummary[]>>;
  setFlows: React.Dispatch<React.SetStateAction<MobileFlowSummary[]>>;
  setSchedules: React.Dispatch<React.SetStateAction<MobileScheduleSummary[]>>;
  setAttentions: React.Dispatch<React.SetStateAction<MobileAttentionItem[]>>;
}

export function useHostLifecycleActions(deps: HostLifecycleActionDeps) {
  const {
    testEntryEnabled,
    cacheStorage,
    secretStorage,
    nativePushSealBridge,
    workspaceCache,
    projectOfflineCache,
    draftStore,
    durableOutbox,
    durableReadQueue,
    hostAccessRevisions,
    modelCatalogCache,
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
    conversationsByBotRef,
    activeBotSessionRef,
    registerRunTarget,
    refreshBotSessionPage,
    deleteBatchedRun,
    reconcileCaughtTerminalRun,
    getActiveRpc,
    flushHostOutboxRef,
    onBeforeRealHostActivated,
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
    setProjects,
    setFlows,
    setSchedules,
    setAttentions,
  } = deps;

  const setRelayEnv = useCallback(
    async (nextEnv: RelayEnvironment) => {
      if (!testEntryEnabled) return;
      relayEnvHydratedRef.current = true;
      relayEnvRef.current = nextEnv;
      setRelayEnvState(nextEnv);
      await saveMobileTestRelayEnv(cacheStorage, nextEnv).catch(() => {});
      await rebuildMultiHostPool(activeHostRef.current?.hostId);
    },
    [
      activeHostRef,
      cacheStorage,
      rebuildMultiHostPool,
      relayEnvHydratedRef,
      relayEnvRef,
      setRelayEnvState,
      testEntryEnabled,
    ],
  );

  const probeRelayEnv = useCallback(
    async (env?: RelayEnvironment): Promise<MobileRelayProbeResult> => {
      const target = env ?? relayEnvRef.current;
      return probeMobileOfficialRelay(testEntryEnabled ? target : 'production');
    },
    [relayEnvRef, testEntryEnabled],
  );

  const setNonGmsKeepaliveMode = useCallback(
    (next: NonGmsKeepaliveMode) => {
      const normalized = normalizeKeepaliveMode(next);
      setNonGmsKeepaliveModeState(normalized);
      void Promise.resolve(cacheStorage.setItem(NON_GMS_KEEPALIVE_STORAGE_KEY, normalized)).catch(() => {});
    },
    [cacheStorage, setNonGmsKeepaliveModeState],
  );

  const switchHost = useCallback(
    async (hostId: string) => {
      const cred = credsByHostRef.current.get(hostId);
      if (!cred) return;
      const prevHostId = activeHostRef.current?.hostId;
      // Same-host deep links (e.g. tapping a push notification for the already-active online host)
      // must not wipe live workspace state and fall back to the stripped offline cache while the
      // pool reuses the existing full connection without re-hydrating.
      if (
        prevHostId === hostId &&
        connectionsByHostRef.current.has(hostId) &&
        useHostSessionStore.getState().connectionState.kind === 'online'
      ) {
        await poolRef.current?.switchActiveHost(hostId).catch(() => {});
        syncPoolView();
        return;
      }
      if (prevHostId && prevHostId !== hostId) {
        stopMobileSpeechTts();
        hostAccessRevisions.bumpHost(prevHostId);
        modelCatalogCache.invalidateHost(prevHostId);
        sharedModelSwitchWriteFence.clearHost(prevHostId);
        void metaPersister.flushHost(prevHostId).catch(() => {
          // Best-effort flush before host switch.
        });
        void draftStore.flushAll().catch(() => {
          // Best-effort draft flush before host switch.
        });
      }
      hostAccessRevisions.bumpHost(hostId);
      modelCatalogCache.invalidateHost(hostId);
      sharedModelSwitchWriteFence.clearHost(hostId);
      hostSwitchEpochRef.current += 1;
      const switchEpoch = hostSwitchEpochRef.current;
      await hostManager.switchActiveHost(hostId).catch(() => {});
      if (hostSwitchEpochRef.current !== switchEpoch) return;
      clearActiveWorkspaceView({
        nextActiveHost: cred,
        nextConnectionState: { kind: 'connecting', attempt: 1 },
      });
      void hydrateOfflineSkeleton(hostId, switchEpoch).then(() => {
        void hydrateOfflinePagesLazy(hostId, switchEpoch);
      });
      await poolRef.current?.switchActiveHost(hostId).catch(() => {});
      syncPoolView();
    },
    [
      activeHostRef,
      clearActiveWorkspaceView,
      credsByHostRef,
      draftStore,
      hostAccessRevisions,
      hostManager,
      hostSwitchEpochRef,
      hydrateOfflinePagesLazy,
      hydrateOfflineSkeleton,
      metaPersister,
      modelCatalogCache,
      poolRef,
      syncPoolView,
    ],
  );

  const cancelPairing = useCallback(() => {
    pairingAbortRef.current?.abort();
    pairingAbortRef.current = null;
    setPairingState({ phase: 'idle' });
  }, [pairingAbortRef, setPairingState]);

  const pairWithPayload = useCallback(
    async (payload: PairUriPayload, options?: { method?: 'qr' | 'manual' }): Promise<boolean> => {
      pairingAbortRef.current?.abort();
      const abort = new AbortController();
      pairingAbortRef.current = abort;

      const effectivePayload: PairUriPayload = {
        ...payload,
        relayUrl: resolveMobileEffectiveRelayUrl(payload.relayUrl, testEntryEnabled, relayEnvRef.current),
      };
      const { deviceName, platform } = resolveMobileDeviceIdentity();
      const pairExpiresAt = effectivePayload.expiresAt;
      const defaultHostHint = effectivePayload.lanHint || effectivePayload.directUrl || effectivePayload.relayUrl;
      setPairingState({
        phase: 'submitting',
        hostHint: defaultHostHint,
        expiresAt: pairExpiresAt,
      });

      try {
        const result = await executePairingSubmission({
          payload: effectivePayload,
          deviceName,
          platform,
          method: options?.method ?? 'qr',
          signal: abort.signal,
          onPhase: (phase, info) => {
            if (abort.signal.aborted) return;
            setPairingState({
              phase,
              method: options?.method ?? 'qr',
              verifyCode: info.verifyCode,
              hostHint: info.endpoint,
              expiresAt: info.expiresAt ?? pairExpiresAt,
            });
          },
        });

        if (abort.signal.aborted) return false;
        setPairingState({
          phase: 'connecting',
          method: options?.method ?? 'qr',
          hostHint: defaultHostHint,
        });

        await hostManager.registerPairedHost(result.credential, { setActive: false });
        if (abort.signal.aborted) return false;
        onBeforeRealHostActivated?.();
        await rebuildMultiHostPool(result.credential.hostId);
        if (abort.signal.aborted) return false;
        setPairingState({
          phase: 'connected',
          method: options?.method ?? 'qr',
          hostHint: defaultHostHint,
        });
        return true;
      } catch (err) {
        if (abort.signal.aborted) return false;
        if (err instanceof RemoteProtocolError && err.code === 'PAIR_CANCELLED') {
          setPairingState({ phase: 'idle' });
          return false;
        }
        const code = err instanceof RemoteProtocolError ? err.code : err instanceof Error ? err.message : 'PAIR_FAILED';
        setPairingState({ phase: 'error', method: options?.method ?? 'qr', errorCode: code });
        return false;
      } finally {
        if (pairingAbortRef.current === abort) pairingAbortRef.current = null;
      }
    },
    [
      hostManager,
      onBeforeRealHostActivated,
      pairingAbortRef,
      rebuildMultiHostPool,
      relayEnvRef,
      setPairingState,
      testEntryEnabled,
    ],
  );

  const pairWithShortCode = useCallback(
    async (shortCode: string, options?: { customEndpoint?: string }): Promise<boolean> => {
      pairingAbortRef.current?.abort();
      const abort = new AbortController();
      pairingAbortRef.current = abort;

      const { deviceName, platform } = resolveMobileDeviceIdentity();
      const officialRelayUrl = OFFICIAL_RELAY_URLS[testEntryEnabled ? relayEnvRef.current : 'production'];
      const customEndpoint = options?.customEndpoint?.trim();
      // Never fall back to the official relay when the user specified a custom or LAN endpoint (M17 §3.1).
      const resolveEndpoints = customEndpoint ? [customEndpoint] : [officialRelayUrl];

      setPairingState({
        phase: 'resolving',
        method: 'short_code',
        hostHint: customEndpoint || officialRelayUrl,
      });

      try {
        const result = await executeShortCodePairing({
          shortCode,
          resolveEndpoints,
          deviceName,
          platform,
          signal: abort.signal,
          onPhase: (phase, info) => {
            if (abort.signal.aborted) return;
            setPairingState({
              phase,
              method: 'short_code',
              verifyCode: info.verifyCode,
              hostHint: info.endpoint,
              expiresAt: info.expiresAt,
            });
          },
        });

        if (abort.signal.aborted) return false;
        setPairingState({
          phase: 'connecting',
          method: 'short_code',
          hostHint: result.credential.lanHint || result.credential.relayUrl,
        });

        await hostManager.registerPairedHost(result.credential, { setActive: false });
        if (abort.signal.aborted) return false;
        onBeforeRealHostActivated?.();
        await rebuildMultiHostPool(result.credential.hostId);
        if (abort.signal.aborted) return false;
        setPairingState({
          phase: 'connected',
          method: 'short_code',
          hostHint: result.credential.lanHint || result.credential.relayUrl,
        });
        return true;
      } catch (err) {
        if (abort.signal.aborted) return false;
        if (err instanceof RemoteProtocolError && err.code === 'PAIR_CANCELLED') {
          setPairingState({ phase: 'idle' });
          return false;
        }
        const code = err instanceof RemoteProtocolError ? err.code : err instanceof Error ? err.message : 'PAIR_FAILED';
        setPairingState({ phase: 'error', method: 'short_code', errorCode: code });
        return false;
      } finally {
        if (pairingAbortRef.current === abort) pairingAbortRef.current = null;
      }
    },
    [
      hostManager,
      onBeforeRealHostActivated,
      pairingAbortRef,
      rebuildMultiHostPool,
      relayEnvRef,
      setPairingState,
      testEntryEnabled,
    ],
  );

  const renameHost = useCallback(
    async (hostId: string, alias: string) => {
      const updated = await hostManager.renameHost(hostId, alias);
      if (!updated) return;
      credsByHostRef.current.set(hostId, updated);
      if (activeHostRef.current?.hostId === hostId) setActiveHost(updated);
      await rebuildMultiHostPool(activeHostRef.current?.hostId ?? hostId);
    },
    [activeHostRef, credsByHostRef, hostManager, rebuildMultiHostPool, setActiveHost],
  );

  const removeHost = useCallback(
    async (hostId: string): Promise<boolean> => {
      hostAccessRevisions.markRevoked(hostId);
      modelCatalogCache.invalidateHost(hostId);
      sharedModelSwitchWriteFence.clearHost(hostId);
      metaPersister.cancelHost(hostId);
      workspaceCache.invalidateHost(hostId);
      projectOfflineCache?.invalidateHost(hostId);
      deferredPageWritesRef.current.delete(hostId);
      clearSessionLocationGrantsForHost(hostId);
      useHostUpdateStore.getState().resetHost(hostId);
      const connBeforeUnregister = connectionsByHostRef.current.get(hostId);
      await unregisterHostSealedPush({
        hostId,
        rpc: connBeforeUnregister?.rpc,
        secrets: secretStorage,
        nativeSealSync: nativePushSealBridge,
      });
      const currentConn = connectionsByHostRef.current.get(hostId);
      stopMobileSpeechTts();
      detachActiveHostConnection({
        hostId,
        connectionsByHost: connectionsByHostRef.current,
        hostAccessRevisions,
        modelCatalogCache,
        reason: 'user_unpair',
      });
      if (connBeforeUnregister && connBeforeUnregister !== currentConn) {
        connBeforeUnregister.close(1000, 'user_unpair');
      }
      attentionCtrlsByHostRef.current.get(hostId)?.dispose();
      attentionCtrlsByHostRef.current.delete(hostId);
      syncCursorByHostRef.current.delete(hostId);
      pendingAttentionIdsByHostRef.current.delete(hostId);
      useAttentionStore.getState().syncUnifiedInbox(hostId, null, activeHostRef.current?.hostId);
      clearAttachmentThumbnailCache(hostId);
      clearPinnedProjectFileCache(hostId);
      clearMobileProjectFolderViewPrefsForHost(hostId);
      clearMobilePinnedProjectDirsForHost(hostId);
      removeLocalModelPickerPrefsForHost(hostId);
      void dismissDeliveredNotificationsForHost(hostId).catch(() => {
        // Best-effort notification cleanup on host removal.
      });
      await Promise.all([
        hostManager.wipeRevokedHost(hostId),
        projectOfflineCache?.wipeHost(hostId).catch(() => {}) ?? Promise.resolve(),
        useRosterPrefsStore.getState().wipeHost(hostId),
        useSessionsPrefsStore.getState().wipeHost(hostId),
        draftStore.wipeHost(hostId),
        durableOutbox.clearHost(hostId),
        durableReadQueue.clearHost(hostId),
      ]);
      clearPdfBase64MemoryCache();
      const remaining = await hostManager.listHosts().catch(() => []);
      if (remaining.length === 0) {
        await Promise.all([
          clearAllOfflineMediaDirs().catch(() => {}),
          clearProjectPdfDiskCache().catch(() => {}),
          clearProjectMediaDiskCache().catch(() => {}),
        ]);
        clearMobileAvatarMemoryCache();
        clearAttachmentThumbnailCache();
        clearPinnedProjectFileCache();
        useAttentionStore.getState().clearAllUnifiedInbox();
        poolRef.current?.stopAll();
        poolRef.current = null;
        clearActiveWorkspaceView({
          nextActiveHost: null,
          nextConnectionState: { kind: 'unpaired' },
        });
        syncPoolView();
        setPairingState({ phase: 'idle' });
        return true;
      }
      await rebuildMultiHostPool(
        activeHostRef.current?.hostId === hostId ? remaining[0]!.hostId : activeHostRef.current?.hostId,
      );
      return false;
    },
    [
      activeHostRef,
      attentionCtrlsByHostRef,
      clearActiveWorkspaceView,
      connectionsByHostRef,
      deferredPageWritesRef,
      draftStore,
      durableOutbox,
      durableReadQueue,
      hostAccessRevisions,
      modelCatalogCache,
      hostManager,
      metaPersister,
      nativePushSealBridge,
      pendingAttentionIdsByHostRef,
      poolRef,
      projectOfflineCache,
      rebuildMultiHostPool,
      secretStorage,
      setPairingState,
      syncCursorByHostRef,
      syncPoolView,
      workspaceCache,
    ],
  );

  const refreshWorkspace = useCallback(async () => {
    const hostId = activeHostRef.current?.hostId;
    if (hostId) {
      hostAccessRevisions.bumpHost(hostId);
      modelCatalogCache.invalidateHost(hostId);
    }
    const rpc = getActiveRpc();
    const chatCtrl = chatCtrlRef.current;
    const attCtrl = hostId ? attentionCtrlsByHostRef.current.get(hostId) : undefined;
    const flowCtrl = flowCtrlRef.current;
    if (hostId && rpc && chatCtrl && attCtrl && flowCtrl) {
      void Promise.resolve(flushHostOutboxRef?.current?.(hostId)).catch(() => {
        // Best-effort outbox flush on manual workspace refresh.
      });
      // Fast-path incremental revision sync (`sync-v1`, P2-2): 1 RTT or 304-like no-op.
      const prevCursor = syncCursorByHostRef.current.get(hostId);
      const canUseCursor = Boolean(
        prevCursor &&
          prevCursor.revision > 0 &&
          typeof prevCursor.syncEpoch === 'string' &&
          prevCursor.syncEpoch.trim(),
      );
      try {
        const delta = await rpc.invoke<{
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
          sinceRevision: canUseCursor ? prevCursor!.revision : 0,
          sinceAclVersion: canUseCursor ? prevCursor!.aclVersion : -1,
          ...(canUseCursor ? { sinceEpoch: prevCursor!.syncEpoch!.trim() } : {}),
        });
        if (delta && typeof delta.revision === 'number') {
          if (activeHostRef.current?.hostId !== hostId) return;
          const nextSyncEpoch =
            typeof delta.syncEpoch === 'string' && delta.syncEpoch.trim()
              ? delta.syncEpoch.trim()
              : prevCursor?.syncEpoch;
          if (nextSyncEpoch) {
            syncCursorByHostRef.current.set(hostId, {
              revision: delta.revision,
              aclVersion: typeof delta.aclVersion === 'number' ? delta.aclVersion : (prevCursor?.aclVersion ?? 0),
              syncEpoch: nextSyncEpoch,
            });
          } else {
            syncCursorByHostRef.current.delete(hostId);
          }
          if (delta.unchanged) {
            if (Array.isArray(delta.attentions)) {
              attCtrl.hydrate(delta.attentions);
              reconcileAttentionNotifications(hostId, delta.attentions);
              setAttentions(delta.attentions);
              poolRef.current?.updateHostAttentions(hostId, delta.attentions);
            }
            if (Array.isArray(delta.activeEntityRuns)) {
              useRunStreamStore.getState().setActiveEntityRuns(delta.activeEntityRuns);
            }
            return;
          }
          if (delta.hostSummary) setHostSummary(delta.hostSummary);
          if (Array.isArray(delta.bots)) setBots(sharedModelSwitchWriteFence.reconcileBotList(delta.bots, hostId));
          if (Array.isArray(delta.botGroups)) setBotGroups(delta.botGroups);
          if (Array.isArray(delta.flowGroups)) setFlowGroups(delta.flowGroups);
          if (delta.sidebarPrefs) setSidebarPrefs(delta.sidebarPrefs);
          if (Array.isArray(delta.groupChats)) setGroupChats(delta.groupChats);
          if (Array.isArray(delta.projects)) setProjects?.(delta.projects);
          if (Array.isArray(delta.flows)) setFlows(normalizeMobileFlowList(delta.flows));
          if (delta.schedules !== undefined) setSchedules(normalizeScheduleList(delta.schedules));
          if (Array.isArray(delta.attentions)) {
            attCtrl.hydrate(delta.attentions);
            reconcileAttentionNotifications(hostId, delta.attentions);
            setAttentions(delta.attentions);
            poolRef.current?.updateHostAttentions(hostId, delta.attentions);
          }
          if (delta.inboxSnapshot && typeof delta.inboxSnapshot === 'object') {
            const activeId = activeHostRef.current?.hostId;
            useAttentionStore.getState().syncUnifiedInbox(hostId, delta.inboxSnapshot, activeId, { force: true });
            applyInboxUnreadToRosterSetters({
              targetHostId: hostId,
              activeHostId: activeId,
              snapshot: delta.inboxSnapshot,
              setBots,
              setGroupChats,
            });
          } else if (delta.inboxSnapshot === null) {
            useAttentionStore.getState().syncUnifiedInbox(hostId, null, activeHostRef.current?.hostId, { force: true });
          }
          if (Array.isArray(delta.activeEntityRuns)) {
            useRunStreamStore.getState().setActiveEntityRuns(delta.activeEntityRuns);
          }
          return;
        }
      } catch {
        // Older host without `sync-v1` capability: fall back seamlessly to parallel list calls.
      }
      const [summary, botList, attList, overview] = await Promise.all([
        rpc.invoke<HostSummarySnapshot>('remote.hostSummary', {}),
        chatCtrl.listBots(),
        attCtrl.sync(),
        flowCtrl.listOverview(),
      ]);
      if (activeHostRef.current?.hostId !== hostId) return;
      setHostSummary(summary);
      setBots(sharedModelSwitchWriteFence.reconcileBotList(botList, hostId));
      reconcileAttentionNotifications(hostId, attList);
      setAttentions(attList);
      poolRef.current?.updateHostAttentions(hostId, attList);
      setFlows(overview.flows);
      setSchedules(overview.schedules);
      return;
    }
    if (hostId) {
      if (poolRef.current?.retryHost(hostId)) {
        return;
      }
      await rebuildMultiHostPool(hostId);
    }
  }, [
    activeHostRef,
    attentionCtrlsByHostRef,
    chatCtrlRef,
    flowCtrlRef,
    flushHostOutboxRef,
    getActiveRpc,
    hostAccessRevisions,
    modelCatalogCache,
    poolRef,
    rebuildMultiHostPool,
    reconcileAttentionNotifications,
    setAttentions,
    setBotGroups,
    setBots,
    setFlowGroups,
    setFlows,
    setGroupChats,
    setHostSummary,
    setSchedules,
    setSidebarPrefs,
    syncCursorByHostRef,
  ]);

  const respondHostAttention = useCallback(
    async (
      hostId: string,
      attentionId: string,
      decision: 'allow' | 'deny',
      options?: {
        answer?: string;
        confirmedHighRisk?: boolean;
        rememberForRun?: boolean;
        rememberForSession?: boolean;
      },
    ) => {
      const attCtrl = attentionCtrlsByHostRef.current.get(hostId);
      if (!attCtrl) return;
      const targetAttention = attCtrl.listAll().find((item) => item.id === attentionId);
      await attCtrl.respond({
        attentionId,
        decision,
        answer: options?.answer,
        confirmedHighRisk: options?.confirmedHighRisk ?? false,
        ...(options?.rememberForRun === true ? { rememberForRun: true } : {}),
        ...(options?.rememberForSession === true ? { rememberForSession: true } : {}),
      });
      const all = attCtrl.listAll();
      poolRef.current?.updateHostAttentions(hostId, all);
      const isDemoHost = !activeHostRef.current && hostId === DEMO_HOST_ID;
      if (activeHostRef.current?.hostId === hostId || isDemoHost) {
        setAttentions(all);
        const rpc = isDemoHost ? getActiveRpc() : connectionsByHostRef.current.get(hostId)?.rpc;
        if (rpc && targetAttention?.runId && registerRunTarget) {
          const runState = useRunStreamStore.getState();
          const ctx = resolveTargetContextForAttention({
            item: targetAttention,
            conversationsByBot: conversationsByBotRef?.current ?? {},
            runTargets: runState.runTargets,
            activeBotSessions: activeBotSessionRef?.current,
          });
          const isNonBlockingInput = targetAttention.kind === 'input' && targetAttention.details?.nonBlocking === true;
          const getCurrentHostId = () => activeHostRef.current?.hostId ?? (isDemoHost ? DEMO_HOST_ID : undefined);
          if (isNonBlockingInput) {
            if (decision === 'allow' && ctx.botId && ctx.sessionId) {
              void rpc.subscribe([`bot:${ctx.botId}:sessions`]).catch(() => {});
              if (refreshBotSessionPage) {
                void refreshBotSessionPage(ctx.botId, ctx.sessionId).catch(() => {});
              }
            }
          } else if (ctx.botId && ctx.sessionId) {
            trackTriggeredBotRun({
              rpc,
              botId: ctx.botId,
              sessionId: ctx.sessionId,
              runId: targetAttention.runId,
              registerRunTarget,
              seedActiveRun: (rid, snap) => seedOptimisticActiveRun(chatCtrlRef.current, rid, snap),
            });
            void catchUpAndReconcileRun({
              runId: targetAttention.runId,
              hostId,
              chatCtrl: chatCtrlRef.current,
              getCurrentHostId,
              deleteBatchedRun,
              reconcileCaughtTerminalRun: (rid, caught) => reconcileCaughtTerminalRun?.(hostId, rpc, rid, caught),
            }).catch(() => {});
          } else if (ctx.groupChatId && ctx.groupSessionId) {
            registerRunTarget(targetAttention.runId, {
              kind: 'group',
              groupChatId: ctx.groupChatId,
              groupSessionId: ctx.groupSessionId,
              ...(ctx.botId ? { botId: ctx.botId } : {}),
              ...(ctx.groupRoundId ? { roundId: ctx.groupRoundId } : {}),
            });
            void rpc.subscribe([`run:${targetAttention.runId}`, `group:${ctx.groupChatId}:sessions`]).catch(() => {});
            void catchUpAndReconcileRun({
              runId: targetAttention.runId,
              hostId,
              chatCtrl: chatCtrlRef.current,
              getCurrentHostId,
              deleteBatchedRun,
              reconcileCaughtTerminalRun: (rid, caught) => reconcileCaughtTerminalRun?.(hostId, rpc, rid, caught),
            }).catch(() => {});
          }
        }
        if (rpc) {
          const sum = await rpc.invoke<HostSummarySnapshot>('remote.hostSummary', {}).catch(() => null);
          if (sum && (activeHostRef.current?.hostId === hostId || (!activeHostRef.current && isDemoHost))) {
            setHostSummary(sum);
          }
        }
      }
    },
    [
      activeBotSessionRef,
      activeHostRef,
      attentionCtrlsByHostRef,
      chatCtrlRef,
      connectionsByHostRef,
      conversationsByBotRef,
      deleteBatchedRun,
      getActiveRpc,
      poolRef,
      reconcileCaughtTerminalRun,
      refreshBotSessionPage,
      registerRunTarget,
      setAttentions,
      setHostSummary,
    ],
  );

  const respondAttention = useCallback(
    async (
      attentionId: string,
      decision: 'allow' | 'deny',
      options?: {
        answer?: string;
        confirmedHighRisk?: boolean;
        rememberForRun?: boolean;
        rememberForSession?: boolean;
      },
    ) => {
      const hostId =
        activeHostRef.current?.hostId ?? (attentionCtrlsByHostRef.current.has(DEMO_HOST_ID) ? DEMO_HOST_ID : undefined);
      if (!hostId) return;
      await respondHostAttention(hostId, attentionId, decision, options);
    },
    [activeHostRef, attentionCtrlsByHostRef, respondHostAttention],
  );

  const getAttentionFullPayload = useCallback(
    async (attentionId: string, hostId?: string) => {
      const resolvedHostId =
        hostId ??
        activeHostRef.current?.hostId ??
        (attentionCtrlsByHostRef.current.has(DEMO_HOST_ID) ? DEMO_HOST_ID : undefined);
      if (!resolvedHostId) return null;
      const attCtrl = attentionCtrlsByHostRef.current.get(resolvedHostId);
      if (!attCtrl) return null;
      return attCtrl.getFullPayload(attentionId).catch(() => null);
    },
    [activeHostRef, attentionCtrlsByHostRef],
  );

  const cancelAttentionRequest = useCallback(
    async (attentionId: string, hostId?: string) => {
      const resolvedHostId =
        hostId ??
        activeHostRef.current?.hostId ??
        (attentionCtrlsByHostRef.current.has(DEMO_HOST_ID) ? DEMO_HOST_ID : undefined);
      if (!resolvedHostId) return undefined;
      const attCtrl = attentionCtrlsByHostRef.current.get(resolvedHostId);
      if (!attCtrl) return undefined;
      const result = await attCtrl.cancelRequest(attentionId);
      if (
        activeHostRef.current?.hostId === resolvedHostId ||
        (!activeHostRef.current && resolvedHostId === DEMO_HOST_ID)
      ) {
        setAttentions(attCtrl.listAll());
      }
      return result;
    },
    [activeHostRef, attentionCtrlsByHostRef, setAttentions],
  );

  const respondSwitchOffer = useCallback(
    async (params: { runId: string; accept: boolean; candidateIndex?: number }) => {
      const hostId = activeHostRef.current?.hostId;
      const attCtrl = hostId ? attentionCtrlsByHostRef.current.get(hostId) : undefined;
      if (!attCtrl) return;
      const rpc = getActiveRpc();
      const res = await attCtrl.respondSwitchOffer(params);
      if (params.accept && rpc && registerRunTarget) {
        const resolved = resolveBotRunFromSwitchOfferResponse({
          response: res,
          originalRunId: params.runId,
          attentions: attCtrl.listAll(),
          conversationsByBot: conversationsByBotRef?.current ?? {},
          runTargets: useRunStreamStore.getState().runTargets,
        });
        if (resolved.runId && resolved.botId && resolved.sessionId) {
          trackTriggeredBotRun({
            rpc,
            botId: resolved.botId,
            sessionId: resolved.sessionId,
            runId: resolved.runId,
            registerRunTarget,
            clearFailedRun: (sid) => useRunStreamStore.getState().setSessionFailedRun(sid, null),
            seedActiveRun: (rid, snap) => seedOptimisticActiveRun(chatCtrlRef.current, rid, snap),
            refreshSessionPage: refreshBotSessionPage,
          });
        }
      }
      await attCtrl.sync().catch(() => {});
    },
    [
      activeHostRef,
      attentionCtrlsByHostRef,
      chatCtrlRef,
      conversationsByBotRef,
      getActiveRpc,
      refreshBotSessionPage,
      registerRunTarget,
    ],
  );

  const clearLocalOfflineCache = useCallback(async () => {
    const knownHostIds = new Set<string>(credsByHostRef.current.keys());
    if (activeHostRef.current?.hostId) knownHostIds.add(activeHostRef.current.hostId);
    for (const hid of syncCursorByHostRef.current.keys()) knownHostIds.add(hid);
    for (const hid of knownHostIds) {
      hostAccessRevisions.bumpHost(hid);
      metaPersister.cancelHost(hid);
      deferredPageWritesRef.current.delete(hid);
      syncCursorByHostRef.current.delete(hid);
    }
    syncCursorByHostRef.current.clear();
    modelCatalogCache.clear();
    metaPersister.resetSignatures();
    await Promise.all([
      ...[...knownHostIds].map((hid) => workspaceCache.wipeHost(hid).catch(() => {})),
      ...[...knownHostIds].map((hid) => projectOfflineCache?.wipeHost(hid).catch(() => {}) ?? Promise.resolve()),
      useRosterPrefsStore
        .getState()
        .clearAll()
        .catch(() => {}),
      useSessionsPrefsStore
        .getState()
        .clearAll()
        .catch(() => {}),
      // Drafts and pending sends are user data, not disposable cache entries.
      clearAllOfflineMediaDirs().catch(() => {}),
      clearProjectPdfDiskCache().catch(() => {}),
      clearProjectMediaDiskCache().catch(() => {}),
    ]);
    clearMobileAvatarMemoryCache();
    clearAttachmentThumbnailCache();
    clearPinnedProjectFileCache();
    for (const hid of knownHostIds) {
      clearMobileProjectFolderViewPrefsForHost(hid);
      clearMobilePinnedProjectDirsForHost(hid);
      removeLocalModelPickerPrefsForHost(hid);
    }
    clearPdfBase64MemoryCache();
    useAttentionStore.getState().clearAllUnifiedInbox();
    const activeId = activeHostRef.current?.hostId;
    if (activeId && connectionsByHostRef.current.has(activeId)) {
      await refreshWorkspace().catch(() => {});
    } else {
      useAttentionStore.getState().syncAttentions([], []);
      if (activeId) {
        clearActiveWorkspaceView();
      }
    }
  }, [
    activeHostRef,
    clearActiveWorkspaceView,
    connectionsByHostRef,
    credsByHostRef,
    deferredPageWritesRef,
    draftStore,
    hostAccessRevisions,
    metaPersister,
    modelCatalogCache,
    projectOfflineCache,
    refreshWorkspace,
    syncCursorByHostRef,
    workspaceCache,
  ]);

  const disconnectAndReset = useCallback(async () => {
    const activeId = activeHostRef.current?.hostId;
    if (activeId) {
      await removeHost(activeId);
    }
  }, [activeHostRef, removeHost]);

  return useMemo(
    () => ({
      setRelayEnv,
      probeRelayEnv,
      setNonGmsKeepaliveMode,
      switchHost,
      cancelPairing,
      pairWithPayload,
      pairWithShortCode,
      renameHost,
      removeHost,
      refreshWorkspace,
      respondHostAttention,
      respondAttention,
      getAttentionFullPayload,
      cancelAttentionRequest,
      respondSwitchOffer,
      clearLocalOfflineCache,
      disconnectAndReset,
    }),
    [
      cancelAttentionRequest,
      cancelPairing,
      clearLocalOfflineCache,
      disconnectAndReset,
      getAttentionFullPayload,
      pairWithPayload,
      pairWithShortCode,
      probeRelayEnv,
      refreshWorkspace,
      removeHost,
      renameHost,
      respondAttention,
      respondHostAttention,
      respondSwitchOffer,
      setNonGmsKeepaliveMode,
      setRelayEnv,
      switchHost,
    ],
  );
}
