import type React from 'react';
import { useEffect } from 'react';
import { AppState, Platform } from 'react-native';
import * as Network from 'expo-network';
import type { MobileAppState, MobileNetworkKind, RelayEnvironment } from '@tidehand/remote-protocol';
import type { MobileChatMessage } from '../../features/bots/botChatStore';
import type { DurableOutboxStore } from '../../features/bots/durableOutbox';
import { resetRichContentCacheStats } from '../../features/bots/richContentCache';
import type { createDebouncedMetaPersister } from '../../features/cache/workspaceCacheBridge';
import type { bindSharedMobileDraftStore } from '../../features/composer/draftStore';
import type { createMultiHostPool } from '../../features/hosts/hostPool';
import { clearKatexRuntimeCache } from '../../features/media/katexRuntimeAsset';
import { clearMermaidRuntimeCache } from '../../features/media/mermaidRuntimeAsset';
import { clearPdfRuntimeCaches } from '../../features/media/pdfRuntimeAsset';
import { createMobileMemoryPressureController, pruneIdleSessionMessages } from '../../features/memory/memoryPressure';
import {
  useChatStore,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
} from '../../stores/remoteStores';
import {
  formatKeepaliveNotificationCopy,
  NON_GMS_KEEPALIVE_STORAGE_KEY,
  normalizeKeepaliveMode,
  shouldRunNonGmsKeepalive,
  type NonGmsKeepaliveMode,
} from '../../features/notifications/nonGmsKeepalive';
import { syncNativeKeepaliveService } from '../../features/updates/androidInstallerBridge';
import type { getSharedMobilePrefsStorage } from '../../transport/persistentStorage';
import {
  createHostPushRegistrationDeduplicator,
  type createNativePushSealBridge,
  resolveNativePushToken,
  subscribeNativePushTokenChanges,
} from '../../features/notifications/nativePushToken';
import {
  buildNativeNotificationPreferences,
  subscribeNotificationAvatarImageCached,
  syncHostNotificationAvatars,
} from '../../features/notifications/notificationAvatarSync';
import {
  presentLocalNotification,
  registerNotificationCategories,
  startNotificationResponseListener,
} from '../../features/notifications/notificationRuntime';
import { registerHostSealedPush, type PushRegistrationStatus } from '../../features/notifications/pushRegistration';
import { runBackgroundQuickApproval } from '../../features/notifications/quickApprovalRunner';
import type { createMobileHostManager } from '../../features/security/hostManager';
import { resolveMobileEffectiveRelayUrl } from '../../features/testing/testEnvironment';
import { clearFormatCaches, type MobileLanguage } from '../../i18n';
import { connectPairedHost, MOBILE_REMOTE_CAPABILITIES, type ConnectedHostSession } from '../../transport/connectHost';
import { createLanDiscoveryCoordinator, type LanDiscoveryCoordinator } from '../../transport/lanDiscovery';
import { resolveMobileDeviceIdentity } from '../../transport/deviceInfo';
import {
  clearPersistentFileStorageMemoryCache,
  type createMobileSecretStorage,
} from '../../transport/persistentStorage';
import type { PairedHostCredential } from '../../transport/secureStore';
import { subscribeEffectiveAppState, subscribeMemoryWarning } from './appForegroundState';
import { createMobileNetworkTransitionFilter, mapAppState, mapNetworkState } from './helpers';
import { getSubscribedBotSessionsSnapshot } from './hydrateHostSnapshot';

export function useOsAndPushLifecycle(params: {
  testEntryEnabled: boolean;
  cacheStorage: ReturnType<typeof getSharedMobilePrefsStorage>;
  setNonGmsKeepaliveModeState: (next: NonGmsKeepaliveMode) => void;
  secretStorage: ReturnType<typeof createMobileSecretStorage>;
  nativePushSealBridge: ReturnType<typeof createNativePushSealBridge>;
  metaPersister: ReturnType<typeof createDebouncedMetaPersister>;
  draftStore: ReturnType<typeof bindSharedMobileDraftStore>;
  durableOutbox: DurableOutboxStore;
  hostManager: ReturnType<typeof createMobileHostManager>;
  poolRef: { current: ReturnType<typeof createMultiHostPool> | null };
  connectionsByHostRef: { current: Map<string, ConnectedHostSession> };
  credsByHostRef: { current: Map<string, PairedHostCredential> };
  activeHostRef: { current: PairedHostCredential | null };
  relayEnvRef: { current: RelayEnvironment };
  networkKindRef: { current: MobileNetworkKind };
  lanHintsByHostRef: { current: Map<string, string[]> };
  tryUpgradeLanRef: { current: ((hostId: string, preferredEndpoint?: string) => void) | null };
  lanDiscoveryRef?: { current: LanDiscoveryCoordinator | null };
  languageRef: { current: MobileLanguage };
  pageEtagBySessionRef: { current: Map<string, string> };
  nextBeforeSeqRef: { current: Record<string, number | undefined> };
  setMessagesBySession: React.Dispatch<React.SetStateAction<Record<string, MobileChatMessage[]>>>;
  setPushStatus: (status: PushRegistrationStatus | null) => void;
  onAppStateQuietGrace?: (state: MobileAppState | 'active_settled') => void;
  onForegroundActive: () => void;
  onOpenDeepLink: (deepLink: string) => void;
}): void {
  const {
    testEntryEnabled,
    cacheStorage,
    setNonGmsKeepaliveModeState,
    secretStorage,
    nativePushSealBridge,
    metaPersister,
    draftStore,
    durableOutbox,
    hostManager,
    poolRef,
    connectionsByHostRef,
    credsByHostRef,
    activeHostRef,
    relayEnvRef,
    networkKindRef,
    lanHintsByHostRef,
    tryUpgradeLanRef,
    lanDiscoveryRef,
    languageRef,
    pageEtagBySessionRef,
    nextBeforeSeqRef,
    setMessagesBySession,
    setPushStatus,
    onAppStateQuietGrace,
    onForegroundActive,
    onOpenDeepLink,
  } = params;

  // Observe OS network transitions, AppState lifecycle, and native mDNS LAN discovery (M08 + M15 + #7A).
  useEffect(() => {
    let mounted = true;
    const lanDiscovery = createLanDiscoveryCoordinator({
      getExistingHints: (hostId) => lanHintsByHostRef.current.get(hostId),
      getVerifiedHint: (hostId) => credsByHostRef.current.get(hostId)?.lanHint,
      setHostHints: (hostId, hints) => {
        // Store unauthenticated mDNS candidates in the probe list only; never overwrite
        // the pool's primary `lanHint` until a pinned-key E2EE handshake succeeds.
        lanHintsByHostRef.current.set(hostId, hints);
      },
      onCandidateDiscovered: (hostId, endpoint) => {
        const currentConn = connectionsByHostRef.current.get(hostId);
        if (currentConn?.route === 'relay') {
          tryUpgradeLanRef.current?.(hostId, endpoint);
        } else if (!currentConn) {
          poolRef.current?.reconnectHostNow(hostId, 'mdns_lan_discovered');
        }
      },
    });
    if (lanDiscoveryRef) {
      lanDiscoveryRef.current = lanDiscovery;
    }
    lanDiscovery.setPairedHosts(credsByHostRef.current.values());
    lanDiscovery.setEnvironment({
      appState: mapAppState(AppState.currentState),
      networkKind: networkKindRef.current,
    });

    let latestMappedState = mapAppState(AppState.currentState);
    let lanUpgradeTimer: ReturnType<typeof setTimeout> | null = null;
    const clearLanUpgradeTimer = () => {
      if (lanUpgradeTimer !== null) {
        clearTimeout(lanUpgradeTimer);
        lanUpgradeTimer = null;
      }
    };

    const scheduleRelayToLanUpgradeIfEligible = () => {
      const hostId = activeHostRef.current?.hostId;
      if (!mounted || latestMappedState !== 'active') return;
      if (!hostId || networkKindRef.current !== 'wifi') return;
      if (connectionsByHostRef.current.get(hostId)?.route !== 'relay') return;
      if (lanDiscovery.isHostRateLimited(hostId)) return;
      clearLanUpgradeTimer();
      lanUpgradeTimer = setTimeout(() => {
        lanUpgradeTimer = null;
        const activeId = activeHostRef.current?.hostId;
        if (
          mounted &&
          latestMappedState === 'active' &&
          activeId === hostId &&
          networkKindRef.current === 'wifi' &&
          connectionsByHostRef.current.get(hostId)?.route === 'relay'
        ) {
          tryUpgradeLanRef.current?.(hostId);
        }
      }, 300);
    };

    const netFilter = createMobileNetworkTransitionFilter({
      initialKind: networkKindRef.current,
      offlineDebounceMs: 600,
      wakeDedupeMs: 500,
      onForward: (kind) => {
        networkKindRef.current = kind;
        lanDiscovery.setEnvironment({ networkKind: kind });
        void poolRef.current?.onNetworkChange(kind);
        if (kind === 'wifi') {
          scheduleRelayToLanUpgradeIfEligible();
        }
      },
    });

    const reconcileNetworkState = async (): Promise<void> => {
      try {
        const state = await Network.getNetworkStateAsync();
        if (!mounted) return;
        netFilter.handleNetworkKind(mapNetworkState(state));
      } catch {
        // Best-effort OS network state query on boot or foreground resume.
      }
    };

    void reconcileNetworkState();

    const netSub = Network.addNetworkStateListener((state) => {
      netFilter.handleNetworkKind(mapNetworkState(state));
    });

    let appStateSeq = 0;
    const memoryPressure = createMobileMemoryPressureController({
      getAppState: () => latestMappedState,
      onEvict: () => {
        // Release idle cached chat sessions while preserving every session with an active
        // viewer subscription, streaming run, queued run, or durable outbox entry.
        const protectedSessions = new Set<string>();
        for (const viewedSessionId of getSubscribedBotSessionsSnapshot().values()) {
          if (viewedSessionId) protectedSessions.add(viewedSessionId);
        }
        const runState = useRunStreamStore.getState();
        for (const target of Object.values(runState.runTargets)) {
          if ('sessionId' in target && typeof target.sessionId === 'string' && target.sessionId) {
            protectedSessions.add(target.sessionId);
          }
        }
        const chatState = useChatStore.getState();
        for (const [sessionId, queued] of Object.entries(chatState.queuedBySession)) {
          if (queued.length > 0) protectedSessions.add(sessionId);
        }
        const activeHostId = activeHostRef.current?.hostId;
        if (activeHostId) {
          for (const entry of durableOutbox.listHost(activeHostId)) {
            if (entry.sessionId) protectedSessions.add(entry.sessionId);
          }
        }
        setMessagesBySession((prev) => {
          const effectiveProtected = new Set(protectedSessions);
          for (const [sessionId, msgs] of Object.entries(prev)) {
            if (msgs.some((m) => m.pending || m.outboxEntryId)) {
              effectiveProtected.add(sessionId);
            }
          }
          const { next, evictedCount } = pruneIdleSessionMessages(prev, effectiveProtected);
          if (evictedCount > 0) {
            for (const sessionId of Object.keys(prev)) {
              if (!effectiveProtected.has(sessionId)) {
                pageEtagBySessionRef.current.delete(sessionId);
                delete nextBeforeSeqRef.current[sessionId];
              }
            }
          }
          return next;
        });
        resetRichContentCacheStats();
        clearPersistentFileStorageMemoryCache();
        clearPdfRuntimeCaches();
        clearMermaidRuntimeCache();
        clearKatexRuntimeCache();
      },
    });
    const offMemWarning = subscribeMemoryWarning(() => {
      memoryPressure.onMemoryWarning();
    });
    const offAppState = subscribeEffectiveAppState((next) => {
      const mapped = mapAppState(next);
      const seq = ++appStateSeq;
      latestMappedState = mapped;
      onAppStateQuietGrace?.(mapped);
      memoryPressure.onAppStateChange(mapped);
      lanDiscovery.setEnvironment({ appState: mapped });
      if (mapped === 'active') {
        netFilter.noteForegroundWake();
        clearFormatCaches();
        void (async () => {
          if (networkKindRef.current === 'none') {
            let wakeNetTimer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                reconcileNetworkState(),
                new Promise<void>((resolve) => {
                  wakeNetTimer = setTimeout(resolve, 200);
                }),
              ]);
            } finally {
              if (wakeNetTimer) clearTimeout(wakeNetTimer);
            }
            if (!mounted || seq !== appStateSeq || latestMappedState !== 'active') return;
          }
          const pool = poolRef.current;
          if (pool) {
            // Await active-host liveness probe / foreground reconnect before catching up tracked runs
            // so catch-up RPCs never fire against a stale background socket and fail silently.
            try {
              await pool.onAppStateChange(mapped);
            } catch {
              // Recovery errors are tracked directly by ConnectionRecoveryController state.
            }
            if (mounted && seq === appStateSeq && latestMappedState === 'active' && poolRef.current === pool) {
              onAppStateQuietGrace?.('active_settled');
              onForegroundActive();
            }
          } else {
            onAppStateQuietGrace?.('active_settled');
            onForegroundActive();
          }
          if (mounted && seq === appStateSeq && latestMappedState === 'active') {
            scheduleRelayToLanUpgradeIfEligible();
          }
        })();
      } else {
        if (mapped === 'background') {
          clearLanUpgradeTimer();
        }
        void metaPersister.flushAll().catch(() => {
          // Best-effort metadata cache flush before suspension.
        });
        void draftStore.flushAll().catch(() => {
          // Best-effort draft flush before suspension.
        });
        void poolRef.current?.onAppStateChange(mapped);
      }
    });

    return () => {
      mounted = false;
      clearLanUpgradeTimer();
      netFilter.dispose();
      netSub.remove();
      offMemWarning();
      offAppState();
      lanDiscovery.dispose();
      if (lanDiscoveryRef && lanDiscoveryRef.current === lanDiscovery) {
        lanDiscoveryRef.current = null;
      }
    };
  }, []);

  // Register interactive L2 approval categories whenever active language changes (M14).
  useEffect(() => {
    void registerNotificationCategories(useHostSessionStore.getState().language);
    return useHostSessionStore.subscribe((state, prev) => {
      if (state.language !== prev.language) {
        void registerNotificationCategories(state.language);
      }
    });
  }, []);

  // Hydrate and sync domestic non-GMS Android foreground keepalive service directly from Zustand.
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    let active = true;
    void Promise.resolve(cacheStorage.getItem(NON_GMS_KEEPALIVE_STORAGE_KEY))
      .then((raw) => {
        if (active && raw) setNonGmsKeepaliveModeState(normalizeKeepaliveMode(raw));
      })
      .catch(() => {
        // Best-effort keepalive preference hydration.
      });

    const syncKeepalive = () => {
      const state = useHostSessionStore.getState();
      const onlineCount = state.hostPoolEntries.filter((e) => e.connectionState.kind === 'online').length;
      const shouldRun = shouldRunNonGmsKeepalive({
        platform: 'android',
        gmsAvailable: state.gmsAvailable,
        mode: state.nonGmsKeepaliveMode,
        hasPairedHosts: state.hostPoolEntries.length > 0,
      });
      const copy = formatKeepaliveNotificationCopy(state.language, state.activeHost?.hostName, onlineCount);
      void syncNativeKeepaliveService({
        shouldRun,
        title: copy.title,
        body: copy.body,
      });
    };

    syncKeepalive();
    const unsubKeepalive = useHostSessionStore.subscribe((state, prev) => {
      if (
        state.activeHost?.hostName !== prev.activeHost?.hostName ||
        state.gmsAvailable !== prev.gmsAvailable ||
        state.hostPoolEntries !== prev.hostPoolEntries ||
        state.language !== prev.language ||
        state.nonGmsKeepaliveMode !== prev.nonGmsKeepaliveMode
      ) {
        syncKeepalive();
      }
    });
    return () => {
      active = false;
      unsubKeepalive();
    };
  }, [cacheStorage, setNonGmsKeepaliveModeState]);

  useEffect(() => {
    const { platform } = resolveMobileDeviceIdentity();
    const pushDedupe = createHostPushRegistrationDeduplicator();

    const syncNativePrefs = (language: MobileLanguage, pairedHostCount: number) => {
      void nativePushSealBridge
        .syncNotificationPreferences?.(buildNativeNotificationPreferences(language, pairedHostCount))
        .catch(() => {});
    };

    const initialState = useHostSessionStore.getState();
    syncNativePrefs(initialState.language, initialState.hostPoolEntries.length);

    const registerConnectedHosts = (
      token: string,
      apnsEnvironment?: 'production' | 'development',
      explicitLocale?: MobileLanguage,
    ) => {
      const connectedIds = new Set(connectionsByHostRef.current.keys());
      pushDedupe.retainHosts(connectedIds);
      const locale = explicitLocale ?? useHostSessionStore.getState().language;
      for (const [hostId, conn] of connectionsByHostRef.current.entries()) {
        if (!pushDedupe.shouldRegister(hostId, token, apnsEnvironment, locale)) continue;
        pushDedupe.markRegistered(hostId, token, apnsEnvironment, locale);
        void registerHostSealedPush({
          hostId,
          platform,
          rpc: conn.rpc,
          secrets: secretStorage,
          locale,
          pushTokenOverride: token,
          apnsEnvironmentOverride: apnsEnvironment,
          nativeSealSync: nativePushSealBridge,
        })
          .then((res) => {
            if (!res.registered) {
              pushDedupe.clearHost(hostId);
            }
            if (activeHostRef.current?.hostId === hostId) setPushStatus(res);
          })
          .catch(() => {
            pushDedupe.clearHost(hostId);
          });
      }
    };

    const offToken = subscribeNativePushTokenChanges((token, apnsEnvironment) => {
      registerConnectedHosts(token, apnsEnvironment);
    });

    const unsubPrefs = useHostSessionStore.subscribe((state, prev) => {
      if (state.language !== prev.language || state.hostPoolEntries.length !== prev.hostPoolEntries.length) {
        syncNativePrefs(state.language, state.hostPoolEntries.length);
      }
      if (state.language !== prev.language && connectionsByHostRef.current.size > 0) {
        const nextLocale = state.language;
        void resolveNativePushToken()
          .then((resolved) => {
            if (resolved.ok) registerConnectedHosts(resolved.token, resolved.apnsEnvironment, nextLocale);
          })
          .catch(() => {});
      }
    });

    let avatarSyncTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleActiveHostAvatarSync = () => {
      const activeHostId = activeHostRef.current?.hostId;
      if (!activeHostId) return;
      if (avatarSyncTimer) clearTimeout(avatarSyncTimer);
      avatarSyncTimer = setTimeout(() => {
        avatarSyncTimer = null;
        const currentHostId = activeHostRef.current?.hostId;
        if (!currentHostId || !connectionsByHostRef.current.has(currentHostId)) return;
        if (useHostSessionStore.getState().hydrationState !== 'live') return;
        const roster = useRosterStore.getState();
        const flowState = useFlowStore.getState();
        void syncHostNotificationAvatars({
          hostId: currentHostId,
          bots: roster.bots,
          flows: flowState.flows,
          groupChats: roster.groupChats,
          nativeSealSync: nativePushSealBridge,
        }).catch(() => {});
      }, 350);
    };

    const unsubRosterAvatars = useRosterStore.subscribe((state, prev) => {
      if (state.bots !== prev.bots || state.groupChats !== prev.groupChats) {
        scheduleActiveHostAvatarSync();
      }
    });
    const unsubFlowAvatars = useFlowStore.subscribe((state, prev) => {
      if (state.flows !== prev.flows) {
        scheduleActiveHostAvatarSync();
      }
    });
    const unsubAvatarImageCache = subscribeNotificationAvatarImageCached(() => {
      scheduleActiveHostAvatarSync();
    });

    const offResponse = startNotificationResponseListener((action) => {
      if (action.kind === 'open_deeplink') {
        onOpenDeepLink(action.deepLink);
        return;
      }

      void runBackgroundQuickApproval({
        hostId: action.hostId,
        attentionId: action.attentionId,
        decision: action.decision,
        requiresUnlock: action.requiresUnlock,
        requestId: action.requestId,
        language: languageRef.current,
        budgetMs: 12_000,
        getExistingRpc: (targetHostId) => connectionsByHostRef.current.get(targetHostId)?.rpc ?? null,
        connectEphemeralHost: async (targetHostId, timeoutMs) => {
          const cred =
            credsByHostRef.current.get(targetHostId) ??
            (await hostManager.listHosts().catch(() => [])).find((h) => h.hostId === targetHostId);
          if (!cred) return null;
          const effectiveCred: PairedHostCredential = {
            ...cred,
            relayUrl: resolveMobileEffectiveRelayUrl(cred.relayUrl, testEntryEnabled, relayEnvRef.current),
          };
          const session = await connectPairedHost({
            cred: effectiveCred,
            dynamicLanHints: lanHintsByHostRef.current.get(targetHostId),
            networkKind: networkKindRef.current,
            lanTimeoutMs: Math.min(timeoutMs, 1_400),
            handshakeTimeoutMs: timeoutMs,
            appVersion: '0.1.0',
            capabilities: MOBILE_REMOTE_CAPABILITIES,
          });
          return {
            rpc: session.rpc,
            close: (code, reason) => session.close(code, reason),
          };
        },
        notifyOutcome: (title, body) => presentLocalNotification(title, body),
      }).catch(() => {});
    });

    return () => {
      if (avatarSyncTimer) clearTimeout(avatarSyncTimer);
      offToken();
      unsubPrefs();
      unsubRosterAvatars();
      unsubFlowAvatars();
      unsubAvatarImageCache();
      offResponse();
    };
  }, []);
}
