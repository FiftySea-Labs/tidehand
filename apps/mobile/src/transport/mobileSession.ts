import {
  ConnectionRecoveryController,
  reconcileAfterReconnect,
  WorkspaceFrameCache,
  type ConnectionState,
  type MobileAppState,
  type MobileNetworkKind,
  type TransportMode,
} from '@tidehand/remote-protocol';

export interface MobileSessionControllerOptions {
  hostId: string;
  cacheStorage: ConstructorParameters<typeof WorkspaceFrameCache>[0];
  connectTransport: (reason: 'initial' | 'retry' | 'foreground' | 'network_moved') => Promise<{ route: TransportMode }>;
  disconnectTransport: (reason: string) => void;
  probeAlive?: (timeoutMs: number) => Promise<boolean>;
  onRevokedCleanup?: () => Promise<void>;
  onStateChange?: (state: ConnectionState) => void;
  reconcile?: {
    syncSummaryAndAttention: () => Promise<void>;
    catchUpActiveView?: () => Promise<void>;
    refreshBackgroundLists?: () => Promise<void>;
  };
}

/**
 * Mobile connection & offline-cache coordinator uniting M15 recovery rules
 * with M07 app lifecycle and M04/M06 revocation cleanup.
 */
export function createMobileSessionController(options: MobileSessionControllerOptions) {
  const cache = new WorkspaceFrameCache(options.cacheStorage);

  const recovery = new ConnectionRecoveryController({
    connect: async (reason) => {
      const result = await options.connectTransport(reason);
      if (options.reconcile) {
        await reconcileAfterReconnect(options.reconcile);
      }
      return result;
    },
    disconnect: options.disconnectTransport,
    probeAlive: options.probeAlive,
    onStateChange: options.onStateChange,
    onRevoked: async () => {
      await cache.wipeHost(options.hostId);
      await options.onRevokedCleanup?.();
    },
  });

  return {
    cache,
    get state(): ConnectionState {
      return recovery.currentState;
    },
    start() {
      recovery.start();
    },
    stop() {
      recovery.stop();
    },
    onAppStateChange(state: MobileAppState) {
      return recovery.onAppStateChange(state);
    },
    onNetworkChange(kind: MobileNetworkKind) {
      return recovery.onNetworkChange(kind);
    },
    onTransportClosed(code: number, reason?: string) {
      recovery.onTransportClosed(code, reason);
    },
    applyRetryAfter(delayMs: number) {
      recovery.applyRetryAfter(delayMs);
    },
  };
}
