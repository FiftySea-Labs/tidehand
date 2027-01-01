import { useConversationAccessReset } from './useConversationAccessReset';
import type React from 'react';
import { useCallback, useEffect, useRef } from 'react';
import { Platform } from 'react-native';
import * as Network from 'expo-network';
import {
  computeAdaptiveRelayTimeouts,
  HOST_UPDATE_CAPABILITY,
  isIosAtsSafeDirectEndpoint,
  parseRemoteHostUpdateState,
  RemoteProtocolError,
  type EffectiveAclView,
  type MobileNetworkKind,
  type RelayEndpointDescriptor,
  type RelayEnvironment,
  type RemoteRpcClient,
  type UnifiedInboxSnapshot,
  type WorkspaceFrameCache,
} from '@tidehand/remote-protocol';
import { evaluateIncomingRelayEndpoint, parseRelayEndpointTopicEvent } from '@tidehand/remote-client';
import { clearAttachmentThumbnailCache } from '../../components/ChatAttachmentGallery';
import { clearPinnedProjectFileCache } from '../../features/projects/offlineCache';
import { clearMobileProjectFolderViewPrefsForHost } from '../../features/projects/projectFolderViewPrefs';
import { clearMobilePinnedProjectDirsForHost } from '../../features/projects/tree/projectPinnedDirsStore';
import { removeLocalModelPickerPrefsForHost } from '../../features/bots/mobileModelPickerPrefsStore';
import { getSharedProjectOfflineQueue } from '../../features/projects/projectOfflineQueueRuntime';
import { mobileToast } from '../../components/toast';
import { createAttentionController, type MobileAttentionItem } from '../../features/attention/attentionStore';
import type { createBotChatController, MobileModelCatalog } from '../../features/bots/botChatStore';
import type { createFlowController } from '../../features/flows/flowStore';
import { sharedModelSwitchWriteFence } from '../../features/bots/modelSelection';
import type { DurableOutboxStore } from '../../features/bots/durableOutbox';
import type { DurableReadQueueStore } from '../../features/inbox/durableReadQueue';
import type { createDebouncedMetaPersister, PersistedSyncCursor } from '../../features/cache/workspaceCacheBridge';
import type { bindSharedMobileDraftStore } from '../../features/composer/draftStore';
import { useRosterPrefsStore } from '../../features/groups/rosterPrefsStore';
import { useSessionsPrefsStore } from '../../features/sessions/sessionsPrefsStore';
import {
  createMultiHostPool,
  MAX_PAIRED_HOSTS,
  type HostPoolConnectionHandle,
  type HostPoolProfile,
} from '../../features/hosts/hostPool';
import type { ProjectOfflineCache } from '../../features/projects/projectOfflineCache';
import type { createNativePushSealBridge } from '../../features/notifications/nativePushToken';
import { dismissDeliveredNotificationsForHost } from '../../features/notifications/notificationRuntime';
import { unregisterHostSealedPush } from '../../features/notifications/pushRegistration';
import type { createMobileHostManager } from '../../features/security/hostManager';
import { loadMobileTestRelayEnv, resolveMobileEffectiveRelayUrl } from '../../features/testing/testEnvironment';
import { useHostUpdateStore } from '../../features/updates/hostUpdateStore';
import { canManageHostUpdatesOnHost } from '../../features/security/aclPermissions';
import { currentMobileI18n } from '../../i18n';
import { useAttentionStore, useHostSessionStore } from '../../stores/remoteStores';
import { connectPairedHost, MOBILE_REMOTE_CAPABILITIES, type ConnectedHostSession } from '../../transport/connectHost';
import type { LanDiscoveryCoordinator } from '../../transport/lanDiscovery';
import { isPinnedTransportAvailable } from '../../transport/pinnedTransport';
import type { createMobileSecretStorage, getSharedMobilePrefsStorage } from '../../transport/persistentStorage';
import type { PairedHostCredential } from '../../transport/secureStore';
import type { ClearWorkspaceViewOptions } from './clearWorkspaceView';
import { handleHostUpdateTopicEvent } from './hostTopicHandlers';
import {
  credToProfile,
  detachActiveHostConnection,
  mapNetworkState,
  resolveEligibleLanUpgradeCandidates,
  type HostAccessRevisionCache,
  type HostAccessRevisionTracker,
} from './helpers';

export interface MultiHostPoolDeps {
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
  chatCtrlRef?: React.MutableRefObject<ReturnType<typeof createBotChatController> | null>;
  chatCtrlHostIdRef?: React.MutableRefObject<string | null>;
  flowCtrlRef?: React.MutableRefObject<ReturnType<typeof createFlowController> | null>;
  credsByHostRef: React.MutableRefObject<Map<string, PairedHostCredential>>;
  activeHostRef: React.MutableRefObject<PairedHostCredential | null>;
  hostSwitchEpochRef: React.MutableRefObject<number>;
  relayEnvRef: React.MutableRefObject<RelayEnvironment>;
  relayEnvHydratedRef: React.MutableRefObject<boolean>;
  networkKindRef: React.MutableRefObject<MobileNetworkKind>;
  lanHintsByHostRef: React.MutableRefObject<Map<string, string[]>>;
  overlayHintsByHostRef: React.MutableRefObject<Map<string, string[]>>;
  probingTimeoutHostsRef: React.MutableRefObject<Set<string>>;
  lanUpgradeInFlightRef: React.MutableRefObject<Set<string>>;
  overlayUpgradeInFlightRef: React.MutableRefObject<Set<string>>;
  deferredPageWritesRef: React.MutableRefObject<Map<string, Array<() => Promise<void>>>>;
  syncCursorByHostRef: React.MutableRefObject<Map<string, PersistedSyncCursor>>;
  pendingAttentionIdsByHostRef: React.MutableRefObject<Map<string, Set<string>>>;
  tryUpgradeLanRef: React.MutableRefObject<((hostId: string, preferredEndpoint?: string) => void) | null>;
  lanDiscoveryRef?: React.MutableRefObject<LanDiscoveryCoordinator | null>;
  setRelayEnvState: React.Dispatch<React.SetStateAction<RelayEnvironment>>;
  setActiveHost: React.Dispatch<React.SetStateAction<PairedHostCredential | null>>;
  setBootReady: React.Dispatch<React.SetStateAction<boolean>>;
  setAttentions: React.Dispatch<React.SetStateAction<MobileAttentionItem[]>>;
  setEffectiveAcl: React.Dispatch<React.SetStateAction<EffectiveAclView | null>>;
  setHostCapabilities: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>;
  clearActiveWorkspaceView: (options?: ClearWorkspaceViewOptions) => void;
  syncPoolView: () => void;
  hydrateOfflineSkeleton: (hostId: string, epoch: number) => Promise<void>;
  hydrateOfflinePagesLazy: (hostId: string, epoch: number) => Promise<void>;
  hydrateActiveHostFull: (hostId: string, rpc: RemoteRpcClient) => Promise<void>;
  reconcileAttentionNotifications: (hostId: string, list: readonly MobileAttentionItem[]) => void;
  appendSecurityEvent: (hostId: string, route: string, event: string) => void;
}

export function useMultiHostPool(deps: MultiHostPoolDeps) {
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
    chatCtrlHostIdRef,
    flowCtrlRef,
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
    lanDiscoveryRef,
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
  } = deps;

  useConversationAccessReset();
  const poolBuildEpochRef = useRef(0);
  useEffect(() => {
    return () => {
      poolBuildEpochRef.current += 1;
    };
  }, []);

  const rebuildMultiHostPool = useCallback(
    async (preferredHostId?: string) => {
      const buildEpoch = ++poolBuildEpochRef.current;
      poolRef.current?.stopAll();
      chatCtrlRef?.current?.dispose();
      if (chatCtrlRef) chatCtrlRef.current = null;
      if (chatCtrlHostIdRef) chatCtrlHostIdRef.current = null;
      if (flowCtrlRef) flowCtrlRef.current = null;
      const prevConnections = [...connectionsByHostRef.current.entries()];
      connectionsByHostRef.current.clear();
      for (const [prevHostId, conn] of prevConnections) {
        hostAccessRevisions.bumpHost(prevHostId);
        conn.close(1000, 'pool_restart');
      }
      modelCatalogCache.clear();
      for (const att of attentionCtrlsByHostRef.current.values()) {
        att.dispose();
      }
      attentionCtrlsByHostRef.current.clear();

      if (!relayEnvHydratedRef.current) {
        const persistedEnv = await loadMobileTestRelayEnv(cacheStorage, testEntryEnabled);
        if (poolBuildEpochRef.current !== buildEpoch) return;
        relayEnvHydratedRef.current = true;
        relayEnvRef.current = persistedEnv;
        setRelayEnvState(persistedEnv);
      }

      const hostsPromise = hostManager.listHosts().catch(() => []);
      // Start OS network state lookup in parallel with SecureStore/MMKV boot reads so cold start never stalls 400ms.
      const networkReadyPromise = Promise.race([
        Network.getNetworkStateAsync()
          .then((netState) => {
            networkKindRef.current = mapNetworkState(netState);
          })
          .catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 400)),
      ]);

      const hosts = await hostsPromise;
      if (poolBuildEpochRef.current !== buildEpoch) return;
      credsByHostRef.current.clear();
      for (const h of hosts) credsByHostRef.current.set(h.hostId, h);
      lanDiscoveryRef?.current?.setPairedHosts(credsByHostRef.current.values());

      // Clean up any orphaned cache entries (meta/pages, collapse prefs, drafts, outbox) left behind by hosts no longer paired,
      // including when the final paired host is removed (`validHostIds === []`).
      const validHostIds = hosts.map((h) => h.hostId);
      void workspaceCache.retainHosts(validHostIds).catch(() => {});
      void useRosterPrefsStore
        .getState()
        .retainHosts(validHostIds)
        .catch(() => {});
      void useSessionsPrefsStore
        .getState()
        .retainHosts(validHostIds)
        .catch(() => {});
      void draftStore.retainHosts(validHostIds).catch(() => {
        // Best-effort orphan draft pruning.
      });
      void durableOutbox.retainHosts(validHostIds).catch(() => {
        // Best-effort orphan outbox pruning.
      });
      void durableReadQueue.retainHosts(validHostIds).catch(() => {
        // Best-effort orphan read queue pruning.
      });
      void getSharedProjectOfflineQueue()
        ?.retainHosts(validHostIds)
        .catch(() => {
          // Best-effort orphan project outbox pruning.
        });

      if (hosts.length === 0) {
        poolRef.current = null;
        clearActiveWorkspaceView({
          nextActiveHost: null,
          nextConnectionState: { kind: 'unpaired' },
        });
        syncPoolView();
        setBootReady(true);
        return;
      }

      const storedActive = await hostManager.getActiveHost().catch(() => null);
      if (poolBuildEpochRef.current !== buildEpoch) return;
      const targetCred =
        (preferredHostId ? credsByHostRef.current.get(preferredHostId) : undefined) ?? storedActive ?? hosts[0]!;

      await hostManager.switchActiveHost(targetCred.hostId).catch(() => {});
      if (poolBuildEpochRef.current !== buildEpoch) return;
      hostSwitchEpochRef.current += 1;
      const bootEpoch = hostSwitchEpochRef.current;
      const isHostChange = activeHostRef.current?.hostId !== targetCred.hostId;
      if (isHostChange) {
        clearActiveWorkspaceView({
          nextActiveHost: targetCred,
          nextConnectionState: { kind: 'connecting', attempt: 1 },
        });
      } else {
        useHostSessionStore.getState().patch({
          activeHost: targetCred,
          connectionState: { kind: 'connecting', attempt: 1 },
        });
      }
      // Hydrate fast workspace metadata (groups, BOTs, Flows, pins, ACL, Inbox) before flipping `bootReady`.
      await Promise.all([hydrateOfflineSkeleton(targetCred.hostId, bootEpoch), networkReadyPromise]);
      if (poolBuildEpochRef.current !== buildEpoch) return;
      lanDiscoveryRef?.current?.setEnvironment({ networkKind: networkKindRef.current });
      setBootReady(true);
      // Lazily restore heavier conversation & group message pages in the background without blocking first frame.
      void hydrateOfflinePagesLazy(targetCred.hostId, bootEpoch);

      const attachConnectedSession = async (
        poolInstance: ReturnType<typeof createMultiHostPool>,
        profile: HostPoolProfile,
        conn: ConnectedHostSession,
        mode: 'full' | 'presence',
        signal?: AbortSignal,
      ): Promise<HostPoolConnectionHandle> => {
        if (poolRef.current !== poolInstance || signal?.aborted) {
          conn.close(1000, 'connect_aborted');
          throw new Error('TRANSPORT_ABORTED');
        }
        const cred = credsByHostRef.current.get(profile.hostId);
        hostAccessRevisions.markActive(profile.hostId);
        modelCatalogCache.invalidateHost(profile.hostId);
        connectionsByHostRef.current.set(profile.hostId, conn);
        if (cred) workspaceCache.sessions?.connect(cred, conn.ready.effectiveAcl, conn.rpc);

        const commitUpdatedCred = (updated: PairedHostCredential | null): void => {
          if (!updated) return;
          credsByHostRef.current.set(updated.hostId, updated);
          if (activeHostRef.current?.hostId === updated.hostId) {
            activeHostRef.current = updated;
            setActiveHost(updated);
          }
        };

        // Sync fresh LAN endpoints advertised inside encrypted `session.ready` (P7).
        const freshLanHints = (
          conn.ready.lanHints?.length ? conn.ready.lanHints : conn.ready.lanHint ? [conn.ready.lanHint] : []
        ).filter((h) => typeof h === 'string' && h.trim().length > 0);
        const verifiedLanEndpoint =
          conn.route === 'lan' && typeof conn.endpoint === 'string' && conn.endpoint.trim().length > 0
            ? conn.endpoint.trim()
            : freshLanHints[0];
        if (freshLanHints.length > 0) {
          lanHintsByHostRef.current.set(profile.hostId, freshLanHints);
        }
        if (verifiedLanEndpoint) {
          lanDiscoveryRef?.current?.markEndpointVerified(profile.hostId, verifiedLanEndpoint);
          poolInstance.updateHostLanHint(profile.hostId, verifiedLanEndpoint);
          if (cred && cred.lanHint !== verifiedLanEndpoint) {
            void hostManager
              .updateHostLanHint(cred.hostId, verifiedLanEndpoint)
              .then(commitUpdatedCred)
              .catch(() => {});
          }
        }

        // Sync owner-scoped virtual LAN / overlay endpoints advertised inside encrypted `session.ready` (M02 §11).
        const freshOverlayHints = (conn.ready.overlayHints ?? []).filter(
          (h) => typeof h === 'string' && h.trim().length > 0,
        );
        if (freshOverlayHints.length > 0) {
          overlayHintsByHostRef.current.set(profile.hostId, freshOverlayHints);
          poolInstance.updateHostOverlayHints(profile.hostId, freshOverlayHints);
          if (cred) {
            void hostManager
              .updateHostOverlayHints(cred.hostId, freshOverlayHints)
              .then(commitUpdatedCred)
              .catch(() => {});
          }
        } else if (conn.ready.effectiveAcl && !conn.ready.effectiveAcl.isOwner) {
          overlayHintsByHostRef.current.delete(profile.hostId);
        }

        let relayMigrationQueue: Promise<void> = Promise.resolve();
        const applyMobileRelayEndpointUpdate = (
          incoming: RelayEndpointDescriptor,
          cutoverImminent: boolean,
        ): Promise<void> => {
          const step = relayMigrationQueue.then(async () => {
            if (poolRef.current !== poolInstance || connectionsByHostRef.current.get(profile.hostId) !== conn) {
              return;
            }
            const latestCred = credsByHostRef.current.get(profile.hostId) ?? cred;
            if (!latestCred) return;
            const outcome = evaluateIncomingRelayEndpoint(latestCred, incoming, {
              supportsPinnedTransport: isPinnedTransportAvailable(),
              currentRoute: conn.route,
              cutoverImminent,
            });
            if (outcome.decision === 'ignore_stale') return;
            if (outcome.decision === 'blocked') {
              if (outcome.reason === 'PINNED_TRANSPORT_UNAVAILABLE') {
                mobileToast.warning(currentMobileI18n().formatError('PINNED_TRANSPORT_UNAVAILABLE').message, {
                  id: `relay-migrate-upgrade-${profile.hostId}`,
                });
              }
              void conn.rpc
                .invoke('remote.ackRelayMigration', outcome.ack as unknown as Record<string, unknown>)
                .catch(() => {});
              return;
            }
            if (outcome.decision === 'noop') {
              if (outcome.credChanged) {
                const updated = await hostManager
                  .updateHostRelayEndpoint(latestCred.hostId, {
                    relayUrl: outcome.nextCred.relayUrl,
                    relayPin: outcome.nextCred.relayPin,
                    relayConfigRevision: incoming.revision,
                  })
                  .catch(() => null);
                if (!updated) return;
                commitUpdatedCred(updated);
              }
              void conn.rpc
                .invoke('remote.ackRelayMigration', outcome.ack as unknown as Record<string, unknown>)
                .catch(() => {});
              return;
            }
            const updated = await hostManager
              .updateHostRelayEndpoint(latestCred.hostId, {
                relayUrl: outcome.nextCred.relayUrl,
                relayPin: outcome.nextCred.relayPin,
                relayConfigRevision: incoming.revision,
              })
              .catch(() => null);
            // Never ACK `applied` or reconnect if persisting the migrated credential failed.
            if (!updated) return;
            commitUpdatedCred(updated);
            poolInstance.updateHostRelayEndpoint(profile.hostId, {
              relayUrl: updated.relayUrl,
              relayPin: updated.relayPin,
            });
            if (poolRef.current !== poolInstance || connectionsByHostRef.current.get(profile.hostId) !== conn) {
              return;
            }
            try {
              await conn.rpc.invoke('remote.ackRelayMigration', outcome.ack as unknown as Record<string, unknown>);
            } catch {
              // Best-effort ACK; host cutover barrier also bounds wait time.
            }
            if (
              outcome.shouldReconnectRelay &&
              poolRef.current === poolInstance &&
              connectionsByHostRef.current.get(profile.hostId) === conn
            ) {
              poolInstance.reconnectHostNow(profile.hostId, 'relay_migrated');
            }
          });
          relayMigrationQueue = step.catch(() => {});
          return step;
        };

        if (conn.ready.relayEndpoint) {
          void applyMobileRelayEndpointUpdate(conn.ready.relayEndpoint, conn.route === 'relay');
        }

        const updateReconnect = useHostUpdateStore
          .getState()
          .reconcileReconnectVersion(profile.hostId, conn.ready.hostVersion);
        const isBackgroundHost = activeHostRef.current?.hostId !== profile.hostId;
        const hostNamePrefix = isBackgroundHost && profile.alias ? `${profile.alias} · ` : '';
        if (updateReconnect.outcome === 'succeeded') {
          mobileToast.success(
            `${hostNamePrefix}${currentMobileI18n().t('mobile.settings.hostUpdateSucceededToast', {
              version: updateReconnect.newVersion,
            })}`,
            { id: `host-update-result:${profile.hostId}` },
          );
          if (
            canManageHostUpdatesOnHost(conn.ready.effectiveAcl) &&
            conn.rpc.hasNegotiatedCapability(HOST_UPDATE_CAPABILITY)
          ) {
            void conn.rpc
              .invoke<unknown>('hostUpdates.getState', {})
              .then((raw) => {
                const parsed = parseRemoteHostUpdateState(raw);
                if (parsed) useHostUpdateStore.getState().setHostState(profile.hostId, parsed);
              })
              .catch(() => {});
          }
        } else if (updateReconnect.outcome === 'unchanged') {
          mobileToast.error(
            `${hostNamePrefix}${currentMobileI18n().t('mobile.settings.hostUpdateUnchangedToast', {
              version: updateReconnect.fromVersion,
            })}`,
            { id: `host-update-result:${profile.hostId}` },
          );
          if (
            canManageHostUpdatesOnHost(conn.ready.effectiveAcl) &&
            conn.rpc.hasNegotiatedCapability(HOST_UPDATE_CAPABILITY)
          ) {
            void conn.rpc
              .invoke<unknown>('hostUpdates.getState', {})
              .then((raw) => {
                const parsed = parseRemoteHostUpdateState(raw);
                if (parsed) useHostUpdateStore.getState().setHostState(profile.hostId, parsed);
              })
              .catch(() => {});
          }
        }

        if (
          cred &&
          conn.ready.hostName &&
          conn.ready.hostName !== cred.hostName &&
          (!cred.hostName ||
            cred.hostName === cred.hostId ||
            cred.hostName === 'TideHand Mac' ||
            cred.hostName === 'TideHand Host' ||
            /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(cred.hostName.trim()))
        ) {
          const renamed = await hostManager.renameHost(cred.hostId, conn.ready.hostName).catch(() => null);
          if (
            poolRef.current !== poolInstance ||
            signal?.aborted ||
            connectionsByHostRef.current.get(profile.hostId) !== conn
          ) {
            conn.close(1000, 'attach_aborted');
            throw new Error('TRANSPORT_ABORTED');
          }
          if (renamed) {
            credsByHostRef.current.set(cred.hostId, renamed);
            profile.alias = renamed.hostName;
            if (activeHostRef.current?.hostId === cred.hostId) setActiveHost(renamed);
            syncPoolView();
          }
        }

        let presenceInboxRefreshTimer: ReturnType<typeof setTimeout> | null = null;
        const schedulePresenceInboxRefresh = () => {
          if (currentMode !== 'presence' || !conn.rpc.hasNegotiatedCapability('unified-inbox-v1')) return;
          if (presenceInboxRefreshTimer) return;
          presenceInboxRefreshTimer = setTimeout(() => {
            presenceInboxRefreshTimer = null;
            if (connectionsByHostRef.current.get(profile.hostId) !== conn) return;
            void conn.rpc
              .invoke<UnifiedInboxSnapshot>('inbox.snapshot', { includeResolved: false, limit: 1 })
              .then((snap) => {
                if (snap && typeof snap === 'object' && connectionsByHostRef.current.get(profile.hostId) === conn) {
                  useAttentionStore.getState().syncUnifiedInbox(profile.hostId, snap, activeHostRef.current?.hostId);
                }
              })
              .catch(() => {
                // Best-effort presence inbox badge sync.
              });
          }, 300);
        };
        const offPresenceInbox = conn.rpc.onTopicEvent((ev) => {
          if (ev.type === 'acl.updated' && cred && connectionsByHostRef.current.get(profile.hostId) === conn) {
            const acl = ev.payload.effectiveAcl as import('@tidehand/remote-protocol').EffectiveAclView | undefined;
            conn.ready.effectiveAcl = acl;
            workspaceCache.sessions?.connect(cred, acl, conn.rpc);
          }
          const hostLabel = activeHostRef.current?.hostId !== profile.hostId ? profile.alias : undefined;
          if (handleHostUpdateTopicEvent(profile.hostId, ev, hostLabel)) {
            return;
          }
          const relayUpdate = parseRelayEndpointTopicEvent(ev);
          if (relayUpdate) {
            void applyMobileRelayEndpointUpdate(relayUpdate.relayEndpoint, relayUpdate.cutoverImminent);
            return;
          }
          if (ev.topic === 'attention:inbox' && (ev.type === 'inbox.changed' || ev.type.startsWith('attention.'))) {
            schedulePresenceInboxRefresh();
          }
        });

        // Every online host maintains lightweight attention listener for presence badges & cross-host inbox.
        attentionCtrlsByHostRef.current.get(profile.hostId)?.dispose();
        const attCtrl = createAttentionController(conn.rpc);
        attentionCtrlsByHostRef.current.set(profile.hostId, attCtrl);
        attCtrl.subscribe(() => {
          const all = attCtrl.listAll();
          reconcileAttentionNotifications(profile.hostId, all);
          poolInstance.updateHostAttentions(profile.hostId, all);
          if (activeHostRef.current?.hostId === profile.hostId) {
            setAttentions(all);
          }
        });

        let currentMode: 'full' | 'presence' = mode;
        if (currentMode === 'full') {
          setEffectiveAcl(conn.ready.effectiveAcl ?? null);
          setHostCapabilities(new Set(conn.ready.capabilities ?? []));
          // Full mode subscribes & hydrates via `remote.syncSnapshot` in parallel without redundant presence RPCs.
          void hydrateActiveHostFull(profile.hostId, conn.rpc).catch(() => {
            // Hydration errors must not leak unhandled rejections; outbox flush runs inside `finally`.
          });
        } else {
          const [, attList, presenceInbox] = await Promise.all([
            conn.rpc.subscribe(['host:status', 'attention:inbox']).catch(() => {
              // Best-effort presence topic subscription.
            }),
            conn.rpc.invoke<MobileAttentionItem[]>('attention.list', {}).catch(() => [] as MobileAttentionItem[]),
            conn.rpc.hasNegotiatedCapability('unified-inbox-v1')
              ? conn.rpc
                  .invoke<UnifiedInboxSnapshot>('inbox.snapshot', { includeResolved: false, limit: 1 })
                  .catch(() => null)
              : Promise.resolve(null),
          ]);
          if (
            poolRef.current !== poolInstance ||
            signal?.aborted ||
            connectionsByHostRef.current.get(profile.hostId) !== conn
          ) {
            offPresenceInbox();
            if (presenceInboxRefreshTimer) {
              clearTimeout(presenceInboxRefreshTimer);
              presenceInboxRefreshTimer = null;
            }
            if (attentionCtrlsByHostRef.current.get(profile.hostId) === attCtrl) {
              attCtrl.dispose();
              attentionCtrlsByHostRef.current.delete(profile.hostId);
            }
            conn.close(1000, 'attach_aborted');
            throw new Error('TRANSPORT_ABORTED');
          }
          attCtrl.hydrate(attList);
          reconcileAttentionNotifications(profile.hostId, attList);
          poolInstance.updateHostAttentions(profile.hostId, attList);
          if (presenceInbox && typeof presenceInbox === 'object') {
            useAttentionStore.getState().syncUnifiedInbox(profile.hostId, presenceInbox, activeHostRef.current?.hostId);
          }
        }

        const handle: HostPoolConnectionHandle = {
          get mode() {
            return currentMode;
          },
          route: conn.route,
          endpoint: conn.endpoint,
          probeAlive: (timeoutMs) => conn.probeAlive(timeoutMs),
          setHeartbeatPaused: (paused) => conn.setHeartbeatPaused?.(paused),
          async promoteToFull() {
            currentMode = 'full';
            setEffectiveAcl(conn.ready.effectiveAcl ?? null);
            setHostCapabilities(new Set(conn.ready.capabilities ?? []));
            await hydrateActiveHostFull(profile.hostId, conn.rpc);
          },
          async demoteToPresence() {
            currentMode = 'presence';
          },
          close(reason) {
            offPresenceInbox();
            if (presenceInboxRefreshTimer) {
              clearTimeout(presenceInboxRefreshTimer);
              presenceInboxRefreshTimer = null;
            }
            const closeReason = reason ?? 'pool_close';
            const detached = detachActiveHostConnection({
              hostId: profile.hostId,
              connectionsByHost: connectionsByHostRef.current,
              expectedConn: conn,
              hostAccessRevisions,
              modelCatalogCache,
              reason: closeReason,
            });
            if (!detached) {
              conn.close(1000, closeReason);
            }
          },
        };
        appendSecurityEvent(profile.hostId, conn.route, `connected:${mode}`);
        return handle;
      };

      const probeHostResponsivenessAfterTimeout = (hostId: string, connRef: ConnectedHostSession) => {
        if (connectionsByHostRef.current.get(hostId) !== connRef || probingTimeoutHostsRef.current.has(hostId)) {
          return;
        }
        probingTimeoutHostsRef.current.add(hostId);
        // Single-flight 5s liveness probe on RPC_TIMEOUT: tears down half-open Relay sockets fast.
        void connRef.rpc
          .invoke('remote.hostSummary', {}, 5_000)
          .catch(() => {
            if (connectionsByHostRef.current.get(hostId) === connRef) {
              appendSecurityEvent(hostId, connRef.route, 'rpc_timeout_probe_failed');
              connRef.close(1001, 'rpc_timeout_recovery');
            }
          })
          .finally(() => {
            probingTimeoutHostsRef.current.delete(hostId);
          });
      };

      const tryUpgradeRelayToLan = async (
        poolInstance: ReturnType<typeof createMultiHostPool>,
        hostId: string,
        preferredEndpoint?: string,
      ) => {
        if (poolRef.current !== poolInstance || networkKindRef.current !== 'wifi') return;
        if (lanUpgradeInFlightRef.current.has(hostId)) return;
        const currentConn = connectionsByHostRef.current.get(hostId);
        const cred = credsByHostRef.current.get(hostId);
        const entry = poolInstance.getSnapshot().find((e) => e.profile.hostId === hostId);
        if (currentConn?.route !== 'relay' || !cred || !entry) return;
        const lanDiscovery = lanDiscoveryRef?.current;
        const eligible = resolveEligibleLanUpgradeCandidates({
          hostId,
          preferredEndpoint,
          dynamicLanHints: lanHintsByHostRef.current.get(hostId),
          profileDynamicLanHint: entry.profile.dynamicLanHint,
          credLanHint: cred.lanHint,
          isHostRateLimited: (id) => lanDiscovery?.isHostRateLimited(id) ?? false,
          isEndpointBackedOff: (id, ep) => lanDiscovery?.isEndpointBackedOff(id, ep) ?? false,
        });
        if (!eligible) return;
        const { primaryHint, candidates: dynamicLanHints } = eligible;

        lanUpgradeInFlightRef.current.add(hostId);
        try {
          const effectiveCred: PairedHostCredential = {
            ...cred,
            relayUrl: resolveMobileEffectiveRelayUrl(cred.relayUrl, testEntryEnabled, relayEnvRef.current),
          };
          let lanConnRef: ConnectedHostSession | undefined;
          let lanClosedBeforeBind = false;
          const lanConn = await connectPairedHost({
            cred: effectiveCred,
            dynamicLanHint: primaryHint,
            dynamicLanHints,
            networkKind: 'wifi',
            forceLanOnly: true,
            lanTimeoutMs: 1_500,
            appVersion: '0.1.0',
            capabilities: MOBILE_REMOTE_CAPABILITIES,
            onRpcTimeout: () => {
              if (lanConnRef) probeHostResponsivenessAfterTimeout(hostId, lanConnRef);
            },
            onClosed: (code, reason) => {
              if (!lanConnRef) {
                lanClosedBeforeBind = true;
                return;
              }
              if (connectionsByHostRef.current.get(hostId) === lanConnRef) {
                hostAccessRevisions.bumpHost(hostId);
                modelCatalogCache.invalidateHost(hostId);
                connectionsByHostRef.current.delete(hostId);
                poolInstance.reportHostClosed(hostId, code, reason);
              }
            },
          });
          lanConnRef = lanConn;
          if (
            lanClosedBeforeBind ||
            poolRef.current !== poolInstance ||
            connectionsByHostRef.current.get(hostId) !== currentConn
          ) {
            lanConn.close(1000, lanClosedBeforeBind ? 'upgrade_closed_before_bind' : 'upgrade_superseded');
            return;
          }
          const verifiedEndpoint =
            (typeof lanConn.endpoint === 'string' && lanConn.endpoint.trim()) ||
            lanConn.ready.lanHint?.trim() ||
            lanConn.ready.lanHints?.[0]?.trim() ||
            primaryHint;
          if (verifiedEndpoint) {
            poolInstance.updateHostLanHint(hostId, verifiedEndpoint);
            lanDiscoveryRef?.current?.markEndpointVerified(hostId, verifiedEndpoint);
          }
          const mode: 'full' | 'presence' = poolInstance.activeHostId === hostId ? 'full' : 'presence';
          let upgradedHandle: HostPoolConnectionHandle;
          try {
            upgradedHandle = await attachConnectedSession(poolInstance, entry.profile, lanConn, mode);
          } catch (attachErr) {
            if (connectionsByHostRef.current.get(hostId) !== currentConn) {
              currentConn.close(1000, 'upgrade_failed_cleanup');
            }
            throw attachErr;
          }
          if (poolRef.current !== poolInstance || connectionsByHostRef.current.get(hostId) !== lanConn) {
            upgradedHandle.close('upgrade_closed_during_attach');
            if (connectionsByHostRef.current.get(hostId) !== currentConn) {
              currentConn.close(1000, 'upgrade_failed_cleanup');
            }
            return;
          }
          poolInstance.replaceHostHandle(hostId, upgradedHandle);
          syncPoolView();
        } catch {
          // Record all failed LAN upgrade candidates in the 60s negative backoff cache
          // while escalating the host's aggregate exponential backoff once for this attempt.
          const failedCandidates = new Set<string>();
          if (preferredEndpoint?.trim()) failedCandidates.add(preferredEndpoint.trim());
          if (primaryHint?.trim()) failedCandidates.add(primaryHint.trim());
          for (const hint of dynamicLanHints ?? []) {
            const trimmed = hint.trim();
            if (trimmed) failedCandidates.add(trimmed);
          }
          let escalated = false;
          for (const candidate of failedCandidates) {
            lanDiscoveryRef?.current?.markEndpointFailed(hostId, candidate, {
              escalateHostBackoff: !escalated,
            });
            escalated = true;
          }
          // LAN still unreachable (e.g. different subnet or iOS Local Network denied) — stay smoothly on relay.
        } finally {
          lanUpgradeInFlightRef.current.delete(hostId);
        }
      };

      const tryUpgradeRelayToOverlay = async (poolInstance: ReturnType<typeof createMultiHostPool>, hostId: string) => {
        if (poolRef.current !== poolInstance) return;
        if (networkKindRef.current === 'none') return;
        if (overlayUpgradeInFlightRef.current.has(hostId)) return;
        const currentConn = connectionsByHostRef.current.get(hostId);
        if (currentConn?.route !== 'relay') return;
        const cred = credsByHostRef.current.get(hostId);
        if (!cred) return;
        const dynamicOverlayHints = overlayHintsByHostRef.current.get(hostId) ?? cred.overlayHints;
        if (!dynamicOverlayHints?.length) return;
        const entry = poolInstance.getSnapshot().find((e) => e.profile.hostId === hostId);
        if (!entry) return;

        overlayUpgradeInFlightRef.current.add(hostId);
        try {
          const effectiveCred: PairedHostCredential = {
            ...cred,
            relayUrl: resolveMobileEffectiveRelayUrl(cred.relayUrl, testEntryEnabled, relayEnvRef.current),
          };
          let overlayConnRef: ConnectedHostSession | undefined;
          let overlayClosedBeforeBind = false;
          const overlayConn = await connectPairedHost({
            cred: effectiveCred,
            dynamicOverlayHints,
            filterOverlayHint: Platform.OS === 'ios' ? isIosAtsSafeDirectEndpoint : undefined,
            networkKind: networkKindRef.current,
            forceOverlayOnly: true,
            overlayTimeoutMs: 1_500,
            appVersion: '0.1.0',
            capabilities: MOBILE_REMOTE_CAPABILITIES,
            onRpcTimeout: () => {
              if (overlayConnRef) probeHostResponsivenessAfterTimeout(hostId, overlayConnRef);
            },
            onClosed: (code, reason) => {
              if (!overlayConnRef) {
                overlayClosedBeforeBind = true;
                return;
              }
              if (connectionsByHostRef.current.get(hostId) === overlayConnRef) {
                hostAccessRevisions.bumpHost(hostId);
                modelCatalogCache.invalidateHost(hostId);
                connectionsByHostRef.current.delete(hostId);
                poolInstance.reportHostClosed(hostId, code, reason);
              }
            },
          });
          overlayConnRef = overlayConn;
          if (
            overlayClosedBeforeBind ||
            poolRef.current !== poolInstance ||
            connectionsByHostRef.current.get(hostId) !== currentConn
          ) {
            overlayConn.close(1000, overlayClosedBeforeBind ? 'upgrade_closed_before_bind' : 'upgrade_superseded');
            return;
          }
          const mode: 'full' | 'presence' = poolInstance.activeHostId === hostId ? 'full' : 'presence';
          let upgradedHandle: HostPoolConnectionHandle;
          try {
            upgradedHandle = await attachConnectedSession(poolInstance, entry.profile, overlayConn, mode);
          } catch (attachErr) {
            if (connectionsByHostRef.current.get(hostId) !== currentConn) {
              currentConn.close(1000, 'upgrade_failed_cleanup');
            }
            throw attachErr;
          }
          if (poolRef.current !== poolInstance || connectionsByHostRef.current.get(hostId) !== overlayConn) {
            upgradedHandle.close('upgrade_closed_during_attach');
            if (connectionsByHostRef.current.get(hostId) !== currentConn) {
              currentConn.close(1000, 'upgrade_failed_cleanup');
            }
            return;
          }
          poolInstance.replaceHostHandle(hostId, upgradedHandle);
          syncPoolView();
        } catch {
          // Overlay virtual LAN unreachable (e.g. Tailscale/WireGuard not active on phone) — stay smoothly on relay.
        } finally {
          overlayUpgradeInFlightRef.current.delete(hostId);
        }
      };

      const pool = createMultiHostPool({
        workspaceCache,
        onChange: () => syncPoolView(),
        onHostRevoked: async (revokedHostId) => {
          hostAccessRevisions.markRevoked(revokedHostId);
          modelCatalogCache.invalidateHost(revokedHostId);
          sharedModelSwitchWriteFence.clearHost(revokedHostId);
          metaPersister.cancelHost(revokedHostId);
          workspaceCache.invalidateHost(revokedHostId);
          projectOfflineCache?.invalidateHost(revokedHostId);
          deferredPageWritesRef.current.delete(revokedHostId);
          const revokedConn = connectionsByHostRef.current.get(revokedHostId);
          connectionsByHostRef.current.delete(revokedHostId);
          revokedConn?.close(1000, 'revoked');
          attentionCtrlsByHostRef.current.get(revokedHostId)?.dispose();
          attentionCtrlsByHostRef.current.delete(revokedHostId);
          credsByHostRef.current.delete(revokedHostId);
          lanDiscoveryRef?.current?.setPairedHosts(credsByHostRef.current.values());
          syncCursorByHostRef.current.delete(revokedHostId);
          pendingAttentionIdsByHostRef.current.delete(revokedHostId);
          useAttentionStore.getState().syncUnifiedInbox(revokedHostId, null, activeHostRef.current?.hostId);
          clearAttachmentThumbnailCache(revokedHostId);
          clearPinnedProjectFileCache(revokedHostId);
          clearMobileProjectFolderViewPrefsForHost(revokedHostId);
          clearMobilePinnedProjectDirsForHost(revokedHostId);
          removeLocalModelPickerPrefsForHost(revokedHostId);
          void dismissDeliveredNotificationsForHost(revokedHostId).catch(() => {
            // Best-effort notification cleanup on revocation.
          });
          await Promise.all([
            hostManager.wipeRevokedHost(revokedHostId),
            projectOfflineCache?.wipeHost(revokedHostId).catch(() => {}) ?? Promise.resolve(),
            useRosterPrefsStore.getState().wipeHost(revokedHostId),
            useSessionsPrefsStore.getState().wipeHost(revokedHostId),
            draftStore.wipeHost(revokedHostId),
            durableOutbox.clearHost(revokedHostId),
            durableReadQueue.clearHost(revokedHostId),
            getSharedProjectOfflineQueue()
              ?.clearHost(revokedHostId)
              .catch(() => {}) ?? Promise.resolve(),
          ]);
          await unregisterHostSealedPush({
            hostId: revokedHostId,
            secrets: secretStorage,
            nativeSealSync: nativePushSealBridge,
          });
          if (activeHostRef.current?.hostId === revokedHostId) {
            const nextCred = await hostManager.getActiveHost().catch(() => null);
            hostSwitchEpochRef.current += 1;
            const nextEpoch = hostSwitchEpochRef.current;
            clearActiveWorkspaceView({
              nextActiveHost: nextCred,
              nextConnectionState: nextCred ? { kind: 'connecting', attempt: 1 } : { kind: 'unpaired' },
            });
            if (nextCred) {
              void hydrateOfflineSkeleton(nextCred.hostId, nextEpoch).then(() => {
                void hydrateOfflinePagesLazy(nextCred.hostId, nextEpoch);
              });
              void pool.switchActiveHost(nextCred.hostId).catch(() => {});
            }
          }
          syncPoolView();
        },
        connectHost: async (profile, mode, _reason, signal, context) => {
          if (poolRef.current !== pool || signal?.aborted) {
            throw new Error('TRANSPORT_ABORTED');
          }
          const cred = credsByHostRef.current.get(profile.hostId);
          if (!cred) throw new RemoteProtocolError('HOST_NOT_FOUND');
          const effectiveCred: PairedHostCredential = {
            ...cred,
            relayUrl: resolveMobileEffectiveRelayUrl(cred.relayUrl, testEntryEnabled, relayEnvRef.current),
          };
          const knownLanHints = lanHintsByHostRef.current.get(profile.hostId);
          const attemptedLanHints = Array.from(
            new Set(
              [profile.dynamicLanHint, ...(knownLanHints ?? []), cred.lanHint]
                .map((h) => (typeof h === 'string' ? h.trim() : ''))
                .filter((h) => h.length > 0),
            ),
          );
          const knownOverlayHints = overlayHintsByHostRef.current.get(profile.hostId);
          const adaptiveTimeouts = computeAdaptiveRelayTimeouts(context?.retryIndex ?? 0);

          detachActiveHostConnection({
            hostId: profile.hostId,
            connectionsByHost: connectionsByHostRef.current,
            hostAccessRevisions,
            modelCatalogCache,
            reason: 'replacing',
          });
          let connRef: ConnectedHostSession | undefined;
          let closedBeforeBind = false;
          let conn: ConnectedHostSession;
          try {
            conn = await connectPairedHost({
              cred: effectiveCred,
              dynamicLanHint: profile.dynamicLanHint,
              dynamicLanHints: knownLanHints,
              dynamicOverlayHints: knownOverlayHints,
              filterOverlayHint: Platform.OS === 'ios' ? isIosAtsSafeDirectEndpoint : undefined,
              networkKind: networkKindRef.current,
              appVersion: '0.1.0',
              capabilities: MOBILE_REMOTE_CAPABILITIES,
              relayConnectTimeoutMs: adaptiveTimeouts.relayConnectTimeoutMs,
              handshakeTimeoutMs: adaptiveTimeouts.handshakeTimeoutMs,
              overallTimeoutMs: adaptiveTimeouts.overallTimeoutMs,
              signal,
              onRetryAfter: (delayMs) => {
                pool.reportHostRetryAfter(profile.hostId, delayMs);
                appendSecurityEvent(profile.hostId, 'relay', `rate_limited:${Math.ceil(delayMs / 1000)}s`);
              },
              onHostOfflineStandby: (standby) => {
                pool.attachHostStandby(profile.hostId, standby);
              },
              onRpcTimeout: () => {
                if (connRef) {
                  probeHostResponsivenessAfterTimeout(profile.hostId, connRef);
                }
              },
              onClosed: (code, reason) => {
                if (!connRef) {
                  closedBeforeBind = true;
                  return;
                }
                if (connectionsByHostRef.current.get(profile.hostId) === connRef) {
                  hostAccessRevisions.bumpHost(profile.hostId);
                  modelCatalogCache.invalidateHost(profile.hostId);
                  connectionsByHostRef.current.delete(profile.hostId);
                  appendSecurityEvent(profile.hostId, connRef.route, `closed:${code}:${reason || 'eof'}`);
                  pool.reportHostClosed(profile.hostId, code, reason);
                }
              },
            });
          } catch (err) {
            const rawCode =
              err instanceof RemoteProtocolError
                ? err.code
                : err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
                  ? (err as { code: string }).code
                  : 'CONNECT_FAILED';
            const safeCode = /^[A-Za-z0-9_.:-]{1,64}$/.test(rawCode) ? rawCode : 'CONNECT_FAILED';
            if (safeCode !== 'TRANSPORT_ABORTED') {
              const errDetails =
                err instanceof RemoteProtocolError && err.details && typeof err.details === 'object'
                  ? err.details
                  : undefined;
              const rawDetailReason =
                typeof errDetails?.reason === 'string' && /^[A-Za-z0-9_.:-]{1,48}$/.test(errDetails.reason)
                  ? errDetails.reason
                  : '';
              const detailReason = rawDetailReason && rawDetailReason !== safeCode ? `:${rawDetailReason}` : '';
              const rawDetailCode = errDetails?.code;
              const detailCode =
                typeof rawDetailCode === 'number' &&
                Number.isInteger(rawDetailCode) &&
                rawDetailCode >= 0 &&
                rawDetailCode <= 9999
                  ? `:${rawDetailCode}`
                  : '';
              appendSecurityEvent(profile.hostId, 'none', `connect_failed:${safeCode}${detailCode}${detailReason}`);
              if (networkKindRef.current === 'wifi' && attemptedLanHints.length > 0 && !signal?.aborted) {
                let escalated = false;
                for (const candidate of attemptedLanHints) {
                  lanDiscoveryRef?.current?.markEndpointFailed(profile.hostId, candidate, {
                    escalateHostBackoff: !escalated,
                  });
                  escalated = true;
                }
              }
            }
            throw err;
          }
          connRef = conn;
          if (closedBeforeBind) {
            conn.close(1000, 'closed_before_bind');
            throw new RemoteProtocolError('TRANSPORT_CLOSED');
          }
          if (poolRef.current !== pool || signal?.aborted) {
            conn.close(1000, 'connect_aborted');
            throw new Error('TRANSPORT_ABORTED');
          }

          const handle = await attachConnectedSession(pool, profile, conn, mode, signal);
          if (poolRef.current !== pool || signal?.aborted) {
            handle.close('connect_aborted');
            throw new Error('TRANSPORT_ABORTED');
          }
          if (connectionsByHostRef.current.get(profile.hostId) !== conn) {
            handle.close('closed_during_attach');
            throw new RemoteProtocolError('TRANSPORT_CLOSED');
          }

          // Feed failed LAN direct candidates back into mDNS negative backoff when Wi-Fi fell back to relay.
          if (conn.route === 'relay' && networkKindRef.current === 'wifi' && attemptedLanHints.length > 0) {
            const authenticatedHints = new Set(
              [conn.ready.lanHint, ...(conn.ready.lanHints ?? [])]
                .map((h) => (typeof h === 'string' ? h.trim() : ''))
                .filter((h) => h.length > 0),
            );
            const failedCandidates = attemptedLanHints.filter((hint) => !authenticatedHints.has(hint));
            let escalated = false;
            for (const candidate of failedCandidates) {
              lanDiscoveryRef?.current?.markEndpointFailed(profile.hostId, candidate, {
                escalateHostBackoff: !escalated,
              });
              escalated = true;
            }
          }

          // If we connected over relay while on Wi-Fi and learned a fresh LAN address, silently upgrade to LAN (P7).
          if (
            conn.route === 'relay' &&
            networkKindRef.current === 'wifi' &&
            (conn.ready.lanHint || conn.ready.lanHints?.length)
          ) {
            setTimeout(() => {
              void tryUpgradeRelayToLan(pool, profile.hostId);
            }, 150);
          } else if (conn.route === 'relay' && conn.ready.overlayHints?.length) {
            setTimeout(() => {
              void tryUpgradeRelayToOverlay(pool, profile.hostId);
            }, 150);
          }

          return handle;
        },
      });

      const orderedHosts = [targetCred, ...hosts.filter((h) => h.hostId !== targetCred.hostId)].slice(
        0,
        MAX_PAIRED_HOSTS,
      );
      for (let idx = 0; idx < orderedHosts.length; idx += 1) {
        const cred = orderedHosts[idx]!;
        pool.addHost(
          credToProfile(
            {
              ...cred,
              relayUrl: resolveMobileEffectiveRelayUrl(cred.relayUrl, testEntryEnabled, relayEnvRef.current),
            },
            idx,
          ),
        );
      }
      poolRef.current = pool;
      tryUpgradeLanRef.current = (hostId: string, preferredEndpoint?: string) => {
        void tryUpgradeRelayToLan(pool, hostId, preferredEndpoint);
      };
      pool.start(targetCred.hostId);
      syncPoolView();
    },
    [
      activeHostRef,
      appendSecurityEvent,
      attentionCtrlsByHostRef,
      cacheStorage,
      chatCtrlHostIdRef,
      chatCtrlRef,
      clearActiveWorkspaceView,
      connectionsByHostRef,
      credsByHostRef,
      deferredPageWritesRef,
      draftStore,
      durableOutbox,
      durableReadQueue,
      flowCtrlRef,
      hostAccessRevisions,
      modelCatalogCache,
      hostManager,
      hostSwitchEpochRef,
      hydrateActiveHostFull,
      hydrateOfflinePagesLazy,
      hydrateOfflineSkeleton,
      lanHintsByHostRef,
      lanUpgradeInFlightRef,
      metaPersister,
      nativePushSealBridge,
      networkKindRef,
      overlayHintsByHostRef,
      overlayUpgradeInFlightRef,
      pendingAttentionIdsByHostRef,
      poolRef,
      probingTimeoutHostsRef,
      reconcileAttentionNotifications,
      relayEnvHydratedRef,
      relayEnvRef,
      secretStorage,
      setActiveHost,
      setAttentions,
      setBootReady,
      setEffectiveAcl,
      setHostCapabilities,
      setRelayEnvState,
      syncCursorByHostRef,
      syncPoolView,
      testEntryEnabled,
      tryUpgradeLanRef,
      lanDiscoveryRef,
      workspaceCache,
      projectOfflineCache,
    ],
  );

  // App-wide on-demand timeout watcher for restarting hosts (active only while a host is restarting).
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;
    const syncTimer = () => {
      const hasRestarting = Object.values(useHostUpdateStore.getState().byHost).some(
        (entry) => entry.restartTracker?.status === 'restarting',
      );
      if (hasRestarting && !timer) {
        timer = setInterval(() => {
          useHostUpdateStore.getState().checkTimeouts();
        }, 5_000);
      } else if (!hasRestarting && timer) {
        clearInterval(timer);
        timer = null;
      }
    };
    syncTimer();
    const unsub = useHostUpdateStore.subscribe(syncTimer);
    return () => {
      unsub();
      if (timer) clearInterval(timer);
    };
  }, []);

  return { rebuildMultiHostPool };
}
