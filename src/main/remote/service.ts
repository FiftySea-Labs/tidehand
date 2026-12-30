import {
  isOfficialRelayUrl,
  isRelayEnvironment,
  isValidRelaySpkiPin,
  OFFICIAL_PUSH_PROXY_URLS,
  OFFICIAL_RELAY_URLS,
  type RelayEnvironment,
} from '@tidehand/remote-protocol';
import type { RelayServerHandle } from '@tidehand/remote-relay';
import { createLogger } from '../diagnostics/logger';
import { createRemoteAclStore, type RemoteAclStore } from './acl';
import { createRemoteAuditStore, type RemoteAuditStore } from './audit';
import { createRemoteDeviceStore, type RemoteDeviceStore, type RemoteSettingsRecord } from './devices';
import { startHostLanServer, type HostLanServer } from './lan-server';
import { createOverlayDirectDiscovery, type OverlayDirectDiscovery } from './overlay-network';
import { createHostPairingCoordinator } from './pairing';
import { createRemotePairingBackend } from './pairing-backend';
import { resetCachedMacSystemProxy } from './proxy-agent';
import { createRelayProxyDiagnostics, type RelayProxyDiagnostics } from './proxy-diagnostics';
import { createHostRelayClient, type HostRelayClient } from './relay-client';
import { createRelayHostTokenResolver } from './relay-host-token';
import { createRelayMigrationCoordinator } from './relay-migration';
import {
  buildRelayEndpointDescriptor,
  resolveBlindPushEndpointUrl as resolveBlindPushUrlHelper,
  resolveEffectiveRelayEnv as resolveRelayEnvHelper,
  resolveEffectiveRelayHttpUrl,
} from './relay-mode-config';
import { createRemoteServiceHandlers } from './service/handlers';
import {
  buildRemoteDesktopState,
  createPowerBlockerController,
  resolveRemotePushDeliveryTarget,
} from './service/state';
import {
  DEFAULT_RELAY_HTTP_URL,
  normalizeRelayUrl,
  redactRelayOrigin,
  toWsUrl,
  type PowerBlocker,
  type PushDeliveryTarget,
  type RemoteActiveConnection,
  type RemoteDesktopState,
  type RemoteServiceOptions,
} from './service/types';
import { createRemoteWebhookRelay } from './service/webhook-relay';

export {
  DEFAULT_RELAY_HTTP_URL,
  type PowerBlocker,
  type PushDeliveryTarget,
  type RemoteActiveConnection,
  type RemoteDesktopState,
  type RemoteServiceOptions,
};

const remoteServiceLog = createLogger('remote:service');

/**
 * Desktop Remote Access control plane (M06).
 *
 * Owns:
 * - Master kill switch (`enabled`) managing LAN server + outbound Relay client;
 * - Electron `powerSaveBlocker('prevent-app-suspension')` lifecycle (`keepAwakeWhileConnected`);
 * - One-shot QR code pairing SVG generation and owner approval;
 * - Per-device disable, restore, rename, revoke (4410), and disconnect-all actions.
 *
 * Every handler exposed here is Tier D (desktop-only IPC) and never exposed through M01.
 */
export function createRemoteService(options: RemoteServiceOptions) {
  const now = options.now ?? Date.now;
  const devices: RemoteDeviceStore = createRemoteDeviceStore(options.store, now, options.gateway.accessRevisions);
  const aclStore: RemoteAclStore =
    options.aclStore ?? options.gateway.aclStore ?? createRemoteAclStore(options.store, now);
  const audit: RemoteAuditStore = options.audit ?? createRemoteAuditStore(options.store, now);
  const overlayDiscovery: OverlayDirectDiscovery = options.overlayDiscovery ?? createOverlayDirectDiscovery({ now });
  const relayDiagnostics: RelayProxyDiagnostics = options.relayDiagnostics ?? createRelayProxyDiagnostics({ now });

  let lanServer: HostLanServer | undefined;
  let previousLanPort: number | undefined;
  let relayClient: HostRelayClient | undefined;
  let localRelay: RelayServerHandle | undefined;
  let relayErrorCode: string | undefined;
  let activeRelayOrigin: string | undefined;
  let registerRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let registerAttempt = 0;
  let startListenersInFlight: Promise<void> | undefined;
  let lastNetworkResumeAt = 0;
  let paused = false;
  let closed = false;

  const hostTokenResolver = createRelayHostTokenResolver({
    relayConfig: options.relayConfig,
    getLocalRelay: () => localRelay,
    getIdentity: options.getIdentity,
    secrets: options.secrets,
    getRelaySpkiPin: (httpUrl) => {
      const current = devices.getSettings();
      if (current.relayMode === 'custom' && current.customRelayUrl === httpUrl && current.customRelaySpkiPin) {
        return current.customRelaySpkiPin;
      }
      return undefined;
    },
    getProxyMode: () => devices.getSettings().relayProxyMode ?? 'auto',
    resolveSystemProxy: options.resolveSystemProxy,
    now,
    onRateLimited: (retryMs) => scheduleRegisterRetry(retryMs),
  });

  function clearRegisterRetry(): void {
    if (registerRetryTimer) {
      clearTimeout(registerRetryTimer);
      registerRetryTimer = undefined;
    }
  }

  function scheduleRegisterRetry(minDelayMs = 0): void {
    if (closed || paused || registerRetryTimer || relayClient) return;
    const baseMs = Math.max(minDelayMs, Math.min(60_000, 5_000 * 2 ** Math.min(registerAttempt, 4)));
    const jitter = Math.round(baseMs * (0.85 + Math.random() * 0.3));
    registerAttempt++;
    registerRetryTimer = setTimeout(() => {
      registerRetryTimer = undefined;
      if (!closed && !paused && devices.getSettings().enabled && !relayClient) {
        void startListeners()
          .then(() => notifyChange())
          .catch(() => {
            // Retry loop re-schedules on subsequent failures.
          });
      }
    }, jitter);
    registerRetryTimer.unref?.();
  }

  function activeConnections(): RemoteActiveConnection[] {
    const byId = new Map<string, 'lan' | 'overlay' | 'relay'>();
    for (const id of relayClient?.activeDeviceIds() ?? []) byId.set(id, 'relay');
    for (const peer of lanServer?.activePeerRoutes() ?? []) byId.set(peer.deviceId, peer.route);
    return [...byId.entries()].map(([deviceId, route]) => ({ deviceId, route }));
  }

  const powerBlockerCtrl = createPowerBlockerController({
    powerBlocker: options.powerBlocker,
    devices,
    isActive: () => !closed && !paused,
    getActiveConnectionsCount: () => activeConnections().length,
    hasActiveRuns: options.hasActiveRuns,
  });

  function notifyChange(): void {
    powerBlockerCtrl.reconcile();
    options.onChange?.();
  }

  const pairing = createHostPairingCoordinator({
    getIdentity: options.getIdentity,
    devices,
    now,
    onChange: () => notifyChange(),
    backend: createRemotePairingBackend({
      getLanServer: () => lanServer,
      getRelayClient: () => relayClient,
      isActive: () => !closed && !paused,
      onInfo: (message, meta) => remoteServiceLog.info(message, meta),
      onWarn: (message, meta) => remoteServiceLog.warn(message, meta),
    }),
  });

  const testEntryEnabled = options.testEntryEnabled === true;
  const officialRelayUrls = options.officialRelayUrls ?? OFFICIAL_RELAY_URLS;
  const officialPushProxyUrls = options.officialPushProxyUrls ?? OFFICIAL_PUSH_PROXY_URLS;

  const resolveEffectiveRelayEnv = (settings: RemoteSettingsRecord): RelayEnvironment =>
    resolveRelayEnvHelper(settings, testEntryEnabled);
  const resolveOfficialRelayHttpUrl = (env: RelayEnvironment): string =>
    officialRelayUrls[env] ?? DEFAULT_RELAY_HTTP_URL;
  const resolveBlindPushEndpointUrl = (settings: RemoteSettingsRecord): string =>
    resolveBlindPushUrlHelper(settings, { testEntryEnabled, officialPushProxyUrls });
  const resolveRelayHttpUrl = (settings: RemoteSettingsRecord): string =>
    resolveEffectiveRelayHttpUrl(settings, {
      localRelayHttpUrl: localRelay?.httpUrl,
      relayConfigHttpUrl: options.relayConfig?.httpUrl,
      defaultRelayUrl: options.defaultRelayUrl,
      testEntryEnabled,
      officialRelayUrls,
    });
  const resolveRelayHostToken = hostTokenResolver.resolve;

  const relayMigration = createRelayMigrationCoordinator({
    devices,
    gateway: options.gateway,
    onChange: () => notifyChange(),
    now,
    ackBarrierMs: options.relayMigrationAckBarrierMs,
    bridgeTtlMs: options.relayMigrationBridgeTtlMs,
    preWarmTimeoutMs: options.relayPreWarmTimeoutMs,
  });
  options.gateway.setRelayMigrationHooks({
    getRelayEndpoint: () => buildRelayEndpointDescriptor(devices.getSettings(), resolveRelayHttpUrl, now),
    onRelayMigrationAck: (deviceId, ack) => relayMigration.handleDeviceAck(deviceId, ack),
  });

  const webhookRelay = createRemoteWebhookRelay({
    devices,
    getIdentity: options.getIdentity,
    dispatchWebhook: options.dispatchWebhook,
    listPublicWebhookEndpoints: options.listPublicWebhookEndpoints,
    onWebhookQuotaNotice: options.onWebhookQuotaNotice,
    getLanServer: () => lanServer,
    getRelayClient: () => relayClient,
    getActiveRelayOrigin: () => activeRelayOrigin,
    resolveRelayHttpUrl,
    notifyChange,
    log: remoteServiceLog,
    now,
  });

  function startListeners(): Promise<void> {
    if (startListenersInFlight) return startListenersInFlight;
    const run = startListenersInternal().finally(() => {
      if (startListenersInFlight === run) {
        startListenersInFlight = undefined;
      }
    });
    startListenersInFlight = run;
    return run;
  }

  async function startListenersInternal(): Promise<void> {
    if (closed || paused) return;
    const settings = devices.getSettings();
    if (!settings.enabled) return;

    if (!lanServer) {
      lanServer = await startHostLanServer({
        host: options.lanHost,
        port: options.lanPort,
        preferredPort: previousLanPort,
        advertiseMdns: options.advertiseMdns ?? true,
        trustProxy: options.trustProxy,
        trustedProxyCidrs: options.trustedProxyCidrs,
        getIdentity: options.getIdentity,
        devices,
        gateway: options.gateway,
        onLanPairSubmitted: (sub) => pairing.ingestSubmission(sub, 'lan'),
        getKnownOverlayAddresses: () => overlayDiscovery.getKnownOverlayAddresses(),
        onConnectionChange: () => notifyChange(),
        dispatchWebhook: options.dispatchWebhook,
        now,
      });
      previousLanPort = lanServer.port;
      if (settings.allowOverlayDirect !== false) {
        // Warm Tailscale / EasyTier discovery cache in the background on cold start
        // so early inbound overlay peers are classified accurately without blocking startup.
        void overlayDiscovery.refresh(false);
      }
    }

    // Strict zero-official-relay boundary: in `lan_only`, never dial any relay; in `custom`, ONLY dial `customRelayUrl`.
    if (settings.relayMode !== 'lan_only' && !relayClient) {
      let targetHttpUrl: string | undefined;
      let targetWsUrl: string | undefined;
      let targetSpkiPin: string | undefined;
      let hostToken: string | undefined;

      if (settings.relayMode === 'custom' && settings.customRelayUrl) {
        targetHttpUrl = settings.customRelayUrl;
        targetWsUrl = toWsUrl(settings.customRelayUrl);
        targetSpkiPin =
          settings.customRelaySpkiPin && isValidRelaySpkiPin(settings.customRelaySpkiPin)
            ? settings.customRelaySpkiPin
            : undefined;
        hostToken = await resolveRelayHostToken(targetHttpUrl).catch(() => undefined);
      } else if (settings.relayMode === 'default') {
        if (options.relayConfig) {
          targetHttpUrl = options.relayConfig.httpUrl;
          targetWsUrl = options.relayConfig.wsUrl || toWsUrl(options.relayConfig.httpUrl);
          hostToken = options.relayConfig.hostToken;
        } else if (localRelay) {
          targetHttpUrl = localRelay.httpUrl;
          targetWsUrl = localRelay.wsUrl;
          hostToken = await resolveRelayHostToken(targetHttpUrl).catch(() => undefined);
        } else if (options.defaultRelayUrl?.trim()) {
          try {
            const normalized = normalizeRelayUrl(options.defaultRelayUrl);
            targetHttpUrl =
              testEntryEnabled && isOfficialRelayUrl(normalized)
                ? resolveOfficialRelayHttpUrl(resolveEffectiveRelayEnv(settings))
                : normalized;
            targetWsUrl = toWsUrl(targetHttpUrl);
            hostToken = await resolveRelayHostToken(targetHttpUrl).catch(() => undefined);
          } catch {
            relayErrorCode = 'INVALID_RELAY_URL';
          }
        } else if (testEntryEnabled && isRelayEnvironment(settings.relayEnv)) {
          targetHttpUrl = resolveOfficialRelayHttpUrl(settings.relayEnv);
          targetWsUrl = toWsUrl(targetHttpUrl);
          hostToken = await resolveRelayHostToken(targetHttpUrl).catch(() => undefined);
        }
      }

      if (closed || paused || relayClient || !devices.getSettings().enabled) {
        return;
      }

      if (targetHttpUrl && targetWsUrl && hostToken) {
        clearRegisterRetry();
        registerAttempt = 0;
        relayErrorCode = undefined;
        activeRelayOrigin = targetHttpUrl;
        relayClient = createBoundRelayClient({
          httpUrl: targetHttpUrl,
          wsUrl: targetWsUrl,
          hostToken,
          spkiPin: targetSpkiPin,
        });
        relayClient.start();
      } else if (targetHttpUrl && !hostToken) {
        const regErr = hostTokenResolver.lastErrorCode;
        relayErrorCode = regErr ?? 'RELAY_UNREACHABLE';
        remoteServiceLog.warn('Relay host token unavailable; scheduling registration retry', {
          origin: redactRelayOrigin(targetHttpUrl),
          attempt: registerAttempt + 1,
          ...(regErr ? { errorCode: regErr } : {}),
        });
        scheduleRegisterRetry();
      }
    }

    powerBlockerCtrl.reconcile();
  }

  function createBoundRelayClient(params: {
    httpUrl: string;
    wsUrl: string;
    hostToken: string;
    spkiPin?: string;
  }): HostRelayClient {
    let client!: HostRelayClient;
    client = createHostRelayClient({
      relayHttpUrl: params.httpUrl,
      relayWsUrl: params.wsUrl,
      ...(params.spkiPin ? { relaySpkiPin: params.spkiPin } : {}),
      hostToken: params.hostToken,
      getIdentity: options.getIdentity,
      devices,
      gateway: options.gateway,
      onPairSubmitted: (sub) => pairing.ingestSubmission(sub, 'relay'),
      onStatusChange: (next) => {
        if (relayClient !== client) return;
        relayErrorCode = next === 'error' ? 'RELAY_UNREACHABLE' : undefined;
        if (next === 'online') {
          void webhookRelay
            .syncPublicWebhooksToRelay()
            .then(() => webhookRelay.drainPendingWebhooksFromRelay())
            .catch(() => undefined);
        }
        notifyChange();
      },
      onConnectionChange: () => notifyChange(),
      onWebhookDeliver: (delivery) => webhookRelay.openAndDispatchSealedWebhook(delivery, 'relay_live'),
      onWebhookPendingDetected: () => {
        if (relayClient !== client) return;
        void webhookRelay
          .syncPublicWebhooksToRelay()
          .then(() => webhookRelay.drainPendingWebhooksFromRelay())
          .catch(() => undefined);
      },
      onWebhookQuotaExhausted: (quota) => webhookRelay.handleQuotaExhausted(quota),
      onUnexpectedDisconnect: (info) => {
        if (relayClient !== client) return;
        relayDiagnostics.recordUnexpectedDisconnect(info);
        notifyChange();
      },
      onHandshakeTimeout: () => {
        if (relayClient !== client) return;
        relayDiagnostics.recordHandshakeTimeout();
        notifyChange();
      },
      getProxyMode: () => devices.getSettings().relayProxyMode ?? 'auto',
      resolveSystemProxy: options.resolveSystemProxy,
      now,
    });
    return client;
  }

  async function stopLocalRelayServer(): Promise<void> {
    if (!localRelay) return;
    const handle = localRelay;
    localRelay = undefined;
    await handle.close();
  }

  async function stopListeners(closeCode = 1000, closeReason = 'REMOTE_DISABLED'): Promise<void> {
    clearRegisterRetry();
    registerAttempt = 0;
    relayMigration.close();
    pairing.close();
    if (relayClient) {
      relayClient.disconnectAll(closeCode, closeReason);
      relayClient.close();
      relayClient = undefined;
    }
    activeRelayOrigin = undefined;
    webhookRelay.resetRelaySupport();
    if (lanServer) {
      lanServer.disconnectAll(closeCode, closeReason);
      const server = lanServer;
      lanServer = undefined;
      await server.close();
    }
    powerBlockerCtrl.release();
  }

  const getState = (): Promise<RemoteDesktopState> =>
    buildRemoteDesktopState({
      devices,
      aclStore,
      secrets: options.secrets,
      getIdentity: options.getIdentity,
      lanServer,
      relayClient,
      localRelay,
      relayErrorCode,
      overlayDiscovery,
      relayDiagnostics,
      migrationBridge: relayMigration.getBridgeStatus(),
      testEntryEnabled,
      activeConnections: activeConnections(),
      pendingPairings: pairing.listPending(),
      keepAwakeActive: powerBlockerCtrl.isKeepAwakeActive(),
      resolveEffectiveRelayEnv,
      resolveRelayHttpUrl,
    });

  const adoptRelayClient = (nextClient: HostRelayClient | undefined, nextOrigin?: string) => {
    clearRegisterRetry();
    registerAttempt = 0;
    relayClient = nextClient;
    activeRelayOrigin = nextOrigin;
    webhookRelay.resetRelaySupport();
    if (nextOrigin) relayErrorCode = undefined;
    if (nextClient?.status === 'online') {
      void webhookRelay
        .syncPublicWebhooksToRelay()
        .then(() => webhookRelay.drainPendingWebhooksFromRelay())
        .catch(() => undefined);
    }
  };

  const handlers = createRemoteServiceHandlers({
    store: options.store,
    secrets: options.secrets,
    devices,
    aclStore,
    audit,
    gateway: options.gateway,
    pushService: options.pushService,
    overlayDiscovery,
    pairing,
    hostTokenResolver,
    relayMigration,
    testEntryEnabled,
    localRelayDataDir: options.localRelayDataDir,
    hasPreconfiguredRelay: Boolean(options.relayConfig),
    resolveSystemProxy: options.resolveSystemProxy,
    now,
    getState,
    notifyChange,
    startListeners,
    stopListeners,
    clearRegisterRetryAndResetAttempts: () => {
      clearRegisterRetry();
      registerAttempt = 0;
    },
    isActive: () => !closed && !paused,
    getLanServer: () => lanServer,
    getRelayClient: () => relayClient,
    closeAndClearRelayClient: (disconnectCode, disconnectReason) => {
      if (!relayClient) return;
      if (disconnectCode !== undefined && disconnectReason !== undefined) {
        relayClient.disconnectAll(disconnectCode, disconnectReason);
      }
      relayClient.close();
      relayClient = undefined;
    },
    getLocalRelay: () => localRelay,
    setLocalRelay: (handle) => {
      localRelay = handle;
    },
    stopLocalRelayServer,
    getActiveRelayOrigin: () => activeRelayOrigin,
    resolveRelayHttpUrl,
    createBoundRelayClient,
    adoptRelayClient,
  });

  return {
    devices,
    acl: aclStore,
    pairing,
    handlers,
    getState,
    reconcilePowerBlocker: powerBlockerCtrl.reconcile,
    isKeepAwakeActive: powerBlockerCtrl.isKeepAwakeActive,
    getActiveRelayHttpUrl(): string | undefined {
      const settings = devices.getSettings();
      if (!settings.enabled || settings.relayMode === 'lan_only') return undefined;
      return resolveRelayHttpUrl(settings);
    },
    async getActiveRelayAuth(): Promise<{ httpUrl: string; hostToken?: string } | undefined> {
      const settings = devices.getSettings();
      if (!settings.enabled || settings.relayMode === 'lan_only') return undefined;
      const httpUrl = resolveRelayHttpUrl(settings);
      const hostToken = await resolveRelayHostToken(httpUrl).catch(() => undefined);
      return { httpUrl, ...(hostToken ? { hostToken } : {}) };
    },
    resolvePushDeliveryTarget: (): Promise<PushDeliveryTarget> =>
      resolveRemotePushDeliveryTarget({
        settings: devices.getSettings(),
        resolveBlindPushEndpointUrl,
        resolveRelayHttpUrl,
        resolveRelayHostToken,
      }),
    get lanServer() {
      return lanServer;
    },
    getActiveLanHints(): string[] {
      return lanServer?.getLanHints() ?? [];
    },
    getActiveOverlayHints(): string[] {
      const settings = devices.getSettings();
      if (!settings.enabled || settings.allowOverlayDirect === false) return [];
      return overlayDiscovery.getSnapshot({
        port: lanServer?.port,
        customEndpoints: settings.customDirectEndpoints,
        allowPublicIpv6Direct: settings.allowPublicIpv6Direct === true,
      }).endpoints;
    },
    get relayClient() {
      return relayClient;
    },
    getPublicWebhookRelayStatus: webhookRelay.getPublicWebhookRelayStatus,
    syncPublicWebhooks: (): Promise<void> => webhookRelay.syncPublicWebhooksToRelay(),
    deletePublicWebhook: (endpointId: string): Promise<void> => webhookRelay.deletePublicWebhook(endpointId),
    drainPendingWebhooks: (): Promise<void> => webhookRelay.drainPendingWebhooksFromRelay(),
    listPendingPairings() {
      return pairing.listPending();
    },
    async startIfEnabled(): Promise<void> {
      paused = false;
      if (devices.getSettings().enabled) {
        await startListeners();
        notifyChange();
      }
    },
    async pause(): Promise<void> {
      paused = true;
      await stopListeners(1001, 'host_sleeping');
      options.onChange?.();
    },
    async resume(): Promise<void> {
      paused = false;
      resetCachedMacSystemProxy();
      if (!closed && devices.getSettings().enabled) {
        const hadRelayClient = Boolean(relayClient);
        await startListeners();
        if (hadRelayClient) {
          relayClient?.probeOrReconnect('system_resume');
        }
      }
      notifyChange();
    },
    onNetworkResume(): void {
      if (closed || paused) return;
      const ts = now();
      // Coalesce bursty multi-window `online` notifications into a single resume wave.
      if (lastNetworkResumeAt > 0 && ts - lastNetworkResumeAt < 500) return;
      lastNetworkResumeAt = ts;
      resetCachedMacSystemProxy();
      const settings = devices.getSettings();
      if (!settings.enabled) return;
      if (settings.allowOverlayDirect !== false) {
        void overlayDiscovery.refresh(false);
      }
      if (relayClient) {
        relayClient.probeOrReconnect('network_resume');
        return;
      }
      if (settings.relayMode !== 'lan_only') {
        if (registerRetryTimer && hostTokenResolver.lastErrorCode === 'RATE_LIMITED') {
          return;
        }
        clearRegisterRetry();
        registerAttempt = 0;
        void startListeners()
          .then(() => notifyChange())
          .catch(() => {
            // Registration retry scheduler will retry on failure.
          });
      }
    },
    async close(): Promise<void> {
      closed = true;
      paused = true;
      await stopListeners(1001, 'host_closed');
      await stopLocalRelayServer();
    },
  };
}

export type RemoteService = ReturnType<typeof createRemoteService>;
