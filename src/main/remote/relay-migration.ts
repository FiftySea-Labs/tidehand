import { randomUUID } from 'node:crypto';
import type { RelayEndpointDescriptor, RelayMigrationAckPayload } from '@tidehand/remote-protocol';
import { HostError, type Data } from '../../shared/host';
import { createLogger } from '../diagnostics/logger';
import type { RemoteDeviceStore, RemoteSettingsRecord } from './devices';
import type { RemoteGateway } from './gateway';
import type { SecretVault } from './identity';
import type { HostRelayClient } from './relay-client';
import {
  applyRelayRegisterSecretMutation,
  buildRelayEndpointDescriptor,
  parseSetRelayModeMutation,
} from './relay-mode-config';

const migrationLog = createLogger('remote:relay-migration');

export const DEFAULT_MIGRATION_ACK_BARRIER_MS = 1_500;
export const DEFAULT_MIGRATION_BRIDGE_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_PREWARM_TIMEOUT_MS = 8_000;
const RPC_ACK_FLUSH_GRACE_MS = 60;

export interface RelayMigrationBridgeStatus {
  active: true;
  targetRevision: number;
  remainingDeviceCount: number;
  expiresAt: number;
}

export interface RelayMigrationCoordinatorOptions {
  devices: RemoteDeviceStore;
  gateway: RemoteGateway;
  onChange: () => void;
  now?: () => number;
  ackBarrierMs?: number;
  bridgeTtlMs?: number;
  preWarmTimeoutMs?: number;
}

/**
 * Coordinates Make-Before-Break seamless relay endpoint migration across paired
 * Mobile and Desktop-to-Desktop clients:
 *
 * 1. Broadcasts authenticated E2EE `relay.endpointUpdated` events over all active
 *    sessions (old relay, LAN, and overlay) after the new relay is pre-warmed and
 *    existing devices have been admitted via `/v1/peers/admit-batch`.
 * 2. Waits up to `ackBarrierMs` (default 1.5s) for online clients to persist the
 *    new `{ relayUrl, relayPin }` and ACK via `remote.ackRelayMigration`.
 * 3. For `lan_only`, closes the old relay immediately (0ms bridge, M17 §3.1).
 * 4. For `default` / `custom`, if offline paired devices remain unsynced, keeps
 *    the old relay alive as a time-boxed, self-terminating Migration Bridge
 *    (default 15m TTL) that auto-closes the instant the last offline device wakes
 *    up and ACKs (or on manual Stop / next migration / shutdown).
 */
export function createRelayMigrationCoordinator(options: RelayMigrationCoordinatorOptions) {
  const now = options.now ?? Date.now;
  const ackBarrierMs = options.ackBarrierMs ?? DEFAULT_MIGRATION_ACK_BARRIER_MS;
  const bridgeTtlMs = options.bridgeTtlMs ?? DEFAULT_MIGRATION_BRIDGE_TTL_MS;
  const preWarmTimeoutMs = options.preWarmTimeoutMs ?? DEFAULT_PREWARM_TIMEOUT_MS;

  let migrationEpoch = 0;
  let switchQueue: Promise<void> = Promise.resolve();
  let pendingBarrier:
    | {
        epoch: number;
        revision: number;
        waitingDeviceIds: Set<string>;
        resolve: () => void;
        timer: ReturnType<typeof setTimeout>;
      }
    | undefined;

  let activeBridge:
    | {
        epoch: number;
        client: HostRelayClient;
        targetRevision: number;
        expiresAt: number;
        timer: ReturnType<typeof setTimeout>;
      }
    | undefined;
  const deferredClosures = new Set<{ timer: ReturnType<typeof setTimeout>; run: () => void }>();

  function scheduleDeferred(run: () => void, delayMs = RPC_ACK_FLUSH_GRACE_MS): void {
    const entry: { timer: ReturnType<typeof setTimeout>; run: () => void } = {
      run,
      timer: setTimeout(() => {
        deferredClosures.delete(entry);
        try {
          run();
        } catch {
          // Best-effort deferred teardown.
        }
      }, delayMs),
    };
    entry.timer.unref?.();
    deferredClosures.add(entry);
  }

  function flushDeferredClosures(): void {
    for (const entry of [...deferredClosures]) {
      clearTimeout(entry.timer);
      deferredClosures.delete(entry);
      try {
        entry.run();
      } catch {
        // Best-effort teardown.
      }
    }
  }

  function clearPendingBarrier(): void {
    if (!pendingBarrier) return;
    clearTimeout(pendingBarrier.timer);
    const resolve = pendingBarrier.resolve;
    pendingBarrier = undefined;
    resolve();
  }

  function stopBridge(reason = 'RELAY_MIGRATION_BRIDGE_CLOSED', deferSocketCloseMs = 0): boolean {
    if (!activeBridge) return false;
    const bridge = activeBridge;
    activeBridge = undefined;
    clearTimeout(bridge.timer);
    const closeSocket = () => {
      try {
        bridge.client.disconnectAll(1000, reason);
        bridge.client.close();
      } catch {
        // Best-effort teardown.
      }
    };
    if (deferSocketCloseMs > 0) {
      scheduleDeferred(closeSocket, deferSocketCloseMs);
    } else {
      closeSocket();
    }
    migrationLog.info('Closed old-relay migration bridge', {
      reason,
      targetRevision: bridge.targetRevision,
    });
    options.onChange();
    return true;
  }

  function runSerializedSwitch<T>(work: () => Promise<T>): Promise<T> {
    const next = switchQueue.then(work, work);
    switchQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function handleDeviceAck(deviceId: string, ack: RelayMigrationAckPayload): void {
    let changed = false;
    if (ack.status === 'applied') {
      changed = options.devices.markDeviceRelayMigrationStatus(deviceId, { status: 'applied', revision: ack.revision });
    } else if (ack.reason === 'PINNED_TRANSPORT_UNAVAILABLE') {
      changed = options.devices.markDeviceRelayMigrationStatus(deviceId, {
        status: 'blocked',
        reason: 'PINNED_TRANSPORT_UNAVAILABLE',
      });
    } else if (ack.reason === 'INVALID_ENDPOINT') {
      // Do not misclassify an endpoint validation failure as a legacy client requiring QR re-pair.
      migrationLog.warn('Peer rejected relay endpoint migration as invalid', { deviceId, revision: ack.revision });
    } else {
      changed = options.devices.markDeviceRelayMigrationStatus(deviceId, {
        status: 'blocked',
        reason: 'LEGACY_CLIENT',
      });
    }

    if (pendingBarrier && ack.revision >= pendingBarrier.revision) {
      pendingBarrier.waitingDeviceIds.delete(deviceId);
      if (pendingBarrier.waitingDeviceIds.size === 0) {
        const barrierEpoch = pendingBarrier.epoch;
        // Let the gateway flush `rpc.res` for `remote.ackRelayMigration` before closing the old relay.
        scheduleDeferred(() => {
          if (pendingBarrier?.epoch === barrierEpoch) {
            clearPendingBarrier();
          }
        });
      }
    }

    if (activeBridge && ack.revision >= activeBridge.targetRevision) {
      const bridgeClient = activeBridge.client;
      const remaining = options.devices.listUnsyncedActiveDeviceIds(activeBridge.targetRevision);
      if (remaining.length === 0) {
        // Logical bridge ends immediately; defer physical socket close briefly so `rpc.res` flushes cleanly.
        stopBridge('RELAY_MIGRATION_ALL_SYNCED', RPC_ACK_FLUSH_GRACE_MS);
        return;
      }
      if (ack.status === 'applied') {
        // Disconnect this freshly-migrated device from the old relay bridge after its RPC ACK flushes.
        scheduleDeferred(() => {
          bridgeClient.disconnectPeer(deviceId, 1000, 'RELAY_MIGRATED');
        });
      }
    }

    if (changed) {
      options.onChange();
    }
  }

  async function executeCutover(params: {
    targetEndpoint: RelayEndpointDescriptor;
    oldRelayClient?: HostRelayClient;
    allowMigrationBridge?: boolean;
  }): Promise<{
    notifiedOnlineCount: number;
    legacyOnlineCount: number;
    bridgeActive: boolean;
  }> {
    const epoch = ++migrationEpoch;
    clearPendingBarrier();
    // Always tear down any prior bridge before installing a new one so bridges never stack.
    stopBridge('RELAY_MIGRATION_SUPERSEDED');

    const migrationId = `rmig-${randomUUID().slice(0, 8)}`;
    const cutoverImminent = Boolean(params.oldRelayClient);
    const { notifiedDeviceIds, legacyDeviceIds } = options.gateway.notifyRelayEndpointChanged(
      params.targetEndpoint,
      migrationId,
      cutoverImminent,
    );

    for (const legacyId of legacyDeviceIds) {
      options.devices.markDeviceRelayMigrationStatus(legacyId, {
        status: 'blocked',
        reason: 'LEGACY_CLIENT',
      });
    }

    // Wait briefly for currently online clients to persist the new endpoint and ACK.
    if (notifiedDeviceIds.length > 0 && ackBarrierMs > 0) {
      await new Promise<void>((resolve) => {
        const waitingDeviceIds = new Set(notifiedDeviceIds);
        const timer = setTimeout(() => {
          if (pendingBarrier?.epoch === epoch) {
            pendingBarrier = undefined;
            resolve();
          }
        }, ackBarrierMs);
        timer.unref?.();
        pendingBarrier = {
          epoch,
          revision: params.targetEndpoint.revision,
          waitingDeviceIds,
          resolve,
          timer,
        };
      });
    }

    // Superseded by a newer relay switch while awaiting ACKs: tear down our old client safely.
    if (epoch !== migrationEpoch) {
      if (params.oldRelayClient) {
        params.oldRelayClient.disconnectAll(1000, 'RELAY_MIGRATION_SUPERSEDED');
        params.oldRelayClient.close();
      }
      return {
        notifiedOnlineCount: notifiedDeviceIds.length,
        legacyOnlineCount: legacyDeviceIds.length,
        bridgeActive: Boolean(activeBridge),
      };
    }

    if (!params.oldRelayClient) {
      return {
        notifiedOnlineCount: notifiedDeviceIds.length,
        legacyOnlineCount: legacyDeviceIds.length,
        bridgeActive: false,
      };
    }

    // Strict zero-relay boundary (M17 §3.1): never retain any bridge when entering `lan_only`
    // or when the previous relay client itself is no longer healthy/online.
    const unsyncedOffline = options.devices.listUnsyncedActiveDeviceIds(params.targetEndpoint.revision);
    const shouldKeepBridge =
      params.targetEndpoint.mode !== 'lan_only' &&
      params.oldRelayClient.status === 'online' &&
      params.allowMigrationBridge !== false &&
      bridgeTtlMs > 0 &&
      unsyncedOffline.length > 0;

    if (!shouldKeepBridge) {
      params.oldRelayClient.disconnectAll(1000, 'RELAY_MIGRATED');
      params.oldRelayClient.close();
      return {
        notifiedOnlineCount: notifiedDeviceIds.length,
        legacyOnlineCount: legacyDeviceIds.length,
        bridgeActive: false,
      };
    }

    // Disconnect already-migrated online peers on the old relay immediately so they hop to the new relay,
    // while keeping the old relay open as a short-lived migration bridge for sleeping/offline devices.
    const unsyncedSet = new Set(unsyncedOffline);
    for (const activeId of params.oldRelayClient.activeDeviceIds()) {
      if (!unsyncedSet.has(activeId)) {
        params.oldRelayClient.disconnectPeer(activeId, 1000, 'RELAY_MIGRATED');
      }
    }

    const expiresAt = now() + bridgeTtlMs;
    const timer = setTimeout(() => {
      if (activeBridge?.epoch === epoch) {
        stopBridge('RELAY_MIGRATION_BRIDGE_EXPIRED');
      }
    }, bridgeTtlMs);
    timer.unref?.();

    activeBridge = {
      epoch,
      client: params.oldRelayClient,
      targetRevision: params.targetEndpoint.revision,
      expiresAt,
      timer,
    };

    migrationLog.info('Activated short-lived old-relay migration bridge', {
      targetRevision: params.targetEndpoint.revision,
      unsyncedCount: unsyncedOffline.length,
      ttlMs: bridgeTtlMs,
    });
    options.onChange();

    return {
      notifiedOnlineCount: notifiedDeviceIds.length,
      legacyOnlineCount: legacyDeviceIds.length,
      bridgeActive: true,
    };
  }

  function getBridgeStatus(): RelayMigrationBridgeStatus | undefined {
    if (!activeBridge) return undefined;
    const remainingDeviceCount = options.devices.listUnsyncedActiveDeviceIds(activeBridge.targetRevision).length;
    if (remainingDeviceCount === 0) {
      stopBridge('RELAY_MIGRATION_ALL_SYNCED');
      return undefined;
    }
    return {
      active: true,
      targetRevision: activeBridge.targetRevision,
      remainingDeviceCount,
      expiresAt: activeBridge.expiresAt,
    };
  }

  async function preWarmRelayClient(params: {
    targetHttpUrl: string;
    targetWsUrl: string;
    targetSpkiPin?: string;
    registerSecretOverride?: string;
    resolveHostToken: (
      httpUrl: string,
      overrides?: { spkiPin?: string; registerSecret?: string; forceFresh?: boolean; persist?: boolean },
    ) => Promise<string | undefined>;
    getLastRegisterErrorCode: () => string | undefined;
    createClient: (opts: { httpUrl: string; wsUrl: string; hostToken: string; spkiPin?: string }) => HostRelayClient;
  }): Promise<{ client: HostRelayClient; hostToken: string }> {
    let hostToken: string | undefined;
    try {
      hostToken = await params.resolveHostToken(params.targetHttpUrl, {
        ...(params.targetSpkiPin !== undefined ? { spkiPin: params.targetSpkiPin } : {}),
        ...(params.registerSecretOverride !== undefined ? { registerSecret: params.registerSecretOverride } : {}),
        forceFresh: true,
        persist: false,
      });
    } catch {
      throw new HostError(params.getLastRegisterErrorCode() ?? 'RELAY_UNREACHABLE');
    }
    if (!hostToken) {
      throw new HostError(params.getLastRegisterErrorCode() ?? 'RELAY_UNREACHABLE');
    }
    const candidate = params.createClient({
      httpUrl: params.targetHttpUrl,
      wsUrl: params.targetWsUrl,
      hostToken,
      spkiPin: params.targetSpkiPin,
    });
    candidate.start();
    const ready = await candidate.waitUntilReadyAndAdmitted(preWarmTimeoutMs);
    if (!ready) {
      candidate.close();
      throw new HostError('RELAY_UNREACHABLE');
    }
    return { client: candidate, hostToken };
  }

  async function executeSetRelayMode(params: {
    input: Data;
    expectedVersion?: number;
    secrets?: SecretVault;
    getActiveRelayOrigin: () => string | undefined;
    getCurrentRelayClient: () => HostRelayClient | undefined;
    canCommitSwitch: () => boolean;
    resolveRelayHttpUrl: (s: RemoteSettingsRecord) => string;
    toWsUrl: (httpUrl: string) => string;
    resolveHostToken: (
      httpUrl: string,
      overrides?: { spkiPin?: string; registerSecret?: string; forceFresh?: boolean; persist?: boolean },
    ) => Promise<string | undefined>;
    persistHostToken: (httpUrl: string, token: string) => Promise<void>;
    getLastRegisterErrorCode: () => string | undefined;
    deleteCachedHostToken: (httpUrl: string) => void;
    createClient: (opts: { httpUrl: string; wsUrl: string; hostToken: string; spkiPin?: string }) => HostRelayClient;
    adoptRelayClient: (client: HostRelayClient | undefined, origin?: string) => void;
    startListenersIfEnabled: () => Promise<void>;
  }): Promise<{ migratedOnlineCount: number; bridgeActive: boolean }> {
    return runSerializedSwitch(async () => {
      const prevSettings = options.devices.getSettings();
      if (params.expectedVersion !== undefined && prevSettings.version !== params.expectedVersion) {
        throw new HostError('VERSION_CONFLICT');
      }
      const mutation = parseSetRelayModeMutation(params.input, prevSettings);
      const prevHttpUrl = prevSettings.relayMode === 'lan_only' ? '' : params.resolveRelayHttpUrl(prevSettings);
      const nextHttpUrl =
        mutation.mode === 'lan_only'
          ? ''
          : mutation.mode === 'custom' && mutation.customRelayUrl
            ? mutation.customRelayUrl
            : params.resolveRelayHttpUrl({ ...prevSettings, relayMode: 'default' });
      const nextSpkiPin =
        mutation.mode === 'custom'
          ? mutation.shouldUpdatePin
            ? mutation.customRelaySpkiPin
            : prevSettings.customRelaySpkiPin
          : undefined;

      const currentClientAtStart = params.getCurrentRelayClient();
      const isNoOp =
        mutation.mode === prevSettings.relayMode &&
        nextHttpUrl === prevHttpUrl &&
        nextSpkiPin === prevSettings.customRelaySpkiPin &&
        !mutation.registerSecretAction;
      if (
        isNoOp &&
        (!prevSettings.enabled || mutation.mode === 'lan_only' || currentClientAtStart?.status === 'online')
      ) {
        return { migratedOnlineCount: 0, bridgeActive: Boolean(activeBridge) };
      }

      const activeOriginAtStart = params.getActiveRelayOrigin();
      let preWarmed: { client: HostRelayClient; hostToken: string } | undefined;
      if (
        prevSettings.enabled &&
        params.canCommitSwitch() &&
        currentClientAtStart?.status === 'online' &&
        mutation.mode !== 'lan_only' &&
        nextHttpUrl &&
        (nextHttpUrl !== activeOriginAtStart ||
          nextSpkiPin !== prevSettings.customRelaySpkiPin ||
          Boolean(mutation.registerSecretAction))
      ) {
        preWarmed = await preWarmRelayClient({
          targetHttpUrl: nextHttpUrl,
          targetWsUrl: params.toWsUrl(nextHttpUrl),
          targetSpkiPin: nextSpkiPin,
          registerSecretOverride:
            mutation.registerSecretAction?.kind === 'set'
              ? mutation.registerSecretAction.value
              : mutation.registerSecretAction?.kind === 'clear'
                ? ''
                : undefined,
          resolveHostToken: params.resolveHostToken,
          getLastRegisterErrorCode: params.getLastRegisterErrorCode,
          createClient: params.createClient,
        });
      }

      if (preWarmed && (!params.canCommitSwitch() || !options.devices.getSettings().enabled)) {
        preWarmed.client.close();
        preWarmed = undefined;
      }

      let saved: RemoteSettingsRecord;
      try {
        saved = options.devices.updateSettings(
          {
            relayMode: mutation.mode,
            ...(mutation.customRelayUrl ? { customRelayUrl: mutation.customRelayUrl } : {}),
            ...(mutation.shouldUpdatePin ? { customRelaySpkiPin: mutation.customRelaySpkiPin } : {}),
          },
          params.expectedVersion,
        );
        await applyRelayRegisterSecretMutation(mutation, params.secrets);
        if (preWarmed) {
          await params.persistHostToken(nextHttpUrl, preWarmed.hostToken);
        }
      } catch (err) {
        preWarmed?.client.close();
        throw err;
      }

      if (mutation.mode === 'custom' && mutation.customRelayUrl && !preWarmed) {
        params.deleteCachedHostToken(mutation.customRelayUrl);
      }

      const liveOldRelay = params.getCurrentRelayClient();
      if (preWarmed && params.canCommitSwitch() && options.devices.getSettings().enabled) {
        params.adoptRelayClient(preWarmed.client, nextHttpUrl);
      } else {
        preWarmed?.client.close();
        params.adoptRelayClient(undefined, undefined);
      }

      const cutover = await executeCutover({
        targetEndpoint: buildRelayEndpointDescriptor(saved, params.resolveRelayHttpUrl, now),
        oldRelayClient: liveOldRelay,
        allowMigrationBridge: params.input.allowMigrationBridge !== false,
      });

      if (!preWarmed && params.canCommitSwitch() && options.devices.getSettings().enabled) {
        await params.startListenersIfEnabled();
      }
      return {
        migratedOnlineCount: cutover.notifiedOnlineCount,
        bridgeActive: cutover.bridgeActive,
      };
    });
  }

  async function executeSetRelayEnv(params: {
    relayEnv: NonNullable<RemoteSettingsRecord['relayEnv']>;
    allowMigrationBridge?: boolean;
    expectedVersion?: number;
    getActiveRelayOrigin: () => string | undefined;
    getCurrentRelayClient: () => HostRelayClient | undefined;
    canCommitSwitch: () => boolean;
    resolveRelayHttpUrl: (s: RemoteSettingsRecord) => string;
    toWsUrl: (httpUrl: string) => string;
    resolveHostToken: (
      httpUrl: string,
      overrides?: { spkiPin?: string; registerSecret?: string; forceFresh?: boolean; persist?: boolean },
    ) => Promise<string | undefined>;
    persistHostToken: (httpUrl: string, token: string) => Promise<void>;
    getLastRegisterErrorCode: () => string | undefined;
    createClient: (opts: { httpUrl: string; wsUrl: string; hostToken: string; spkiPin?: string }) => HostRelayClient;
    adoptRelayClient: (client: HostRelayClient | undefined, origin?: string) => void;
    startListenersIfEnabled: () => Promise<void>;
  }): Promise<{ migratedOnlineCount: number; bridgeActive: boolean }> {
    return runSerializedSwitch(async () => {
      const prevSettings = options.devices.getSettings();
      if (params.expectedVersion !== undefined && prevSettings.version !== params.expectedVersion) {
        throw new HostError('VERSION_CONFLICT');
      }
      const nextHttpUrl = params.resolveRelayHttpUrl({
        ...prevSettings,
        relayMode: 'default',
        relayEnv: params.relayEnv,
      });
      const currentClientAtStart = params.getCurrentRelayClient();
      const isNoOp =
        prevSettings.relayMode === 'default' &&
        (prevSettings.relayEnv ?? 'production') === params.relayEnv &&
        (!prevSettings.enabled || currentClientAtStart?.status === 'online');
      if (isNoOp) {
        return { migratedOnlineCount: 0, bridgeActive: Boolean(activeBridge) };
      }

      let preWarmed: { client: HostRelayClient; hostToken: string } | undefined;
      if (
        prevSettings.enabled &&
        params.canCommitSwitch() &&
        currentClientAtStart?.status === 'online' &&
        nextHttpUrl &&
        nextHttpUrl !== params.getActiveRelayOrigin()
      ) {
        preWarmed = await preWarmRelayClient({
          targetHttpUrl: nextHttpUrl,
          targetWsUrl: params.toWsUrl(nextHttpUrl),
          resolveHostToken: params.resolveHostToken,
          getLastRegisterErrorCode: params.getLastRegisterErrorCode,
          createClient: params.createClient,
        });
      }

      if (preWarmed && (!params.canCommitSwitch() || !options.devices.getSettings().enabled)) {
        preWarmed.client.close();
        preWarmed = undefined;
      }

      let saved: RemoteSettingsRecord;
      try {
        saved = options.devices.updateSettings(
          { relayEnv: params.relayEnv, relayMode: 'default' },
          params.expectedVersion,
        );
        if (preWarmed) {
          await params.persistHostToken(nextHttpUrl, preWarmed.hostToken);
        }
      } catch (err) {
        preWarmed?.client.close();
        throw err;
      }

      const liveOldRelay = params.getCurrentRelayClient();
      if (preWarmed && params.canCommitSwitch() && options.devices.getSettings().enabled) {
        params.adoptRelayClient(preWarmed.client, nextHttpUrl);
      } else {
        preWarmed?.client.close();
        params.adoptRelayClient(undefined, undefined);
      }

      const cutover = await executeCutover({
        targetEndpoint: buildRelayEndpointDescriptor(saved, params.resolveRelayHttpUrl, now),
        oldRelayClient: liveOldRelay,
        allowMigrationBridge: params.allowMigrationBridge !== false,
      });

      if (!preWarmed && params.canCommitSwitch() && options.devices.getSettings().enabled) {
        await params.startListenersIfEnabled();
      }
      return {
        migratedOnlineCount: cutover.notifiedOnlineCount,
        bridgeActive: cutover.bridgeActive,
      };
    });
  }

  function handleDeviceDisabled(deviceId: string): void {
    if (!activeBridge) return;
    activeBridge.client.disconnectDevice(deviceId, 4401, 'DEVICE_DISABLED');
    if (options.devices.listUnsyncedActiveDeviceIds(activeBridge.targetRevision).length === 0) {
      stopBridge('RELAY_MIGRATION_ALL_SYNCED');
    }
  }

  async function handleDeviceRevoked(deviceId: string): Promise<void> {
    if (!activeBridge) return;
    await activeBridge.client.revokeDevice(deviceId).catch(() => {});
    if (activeBridge && options.devices.listUnsyncedActiveDeviceIds(activeBridge.targetRevision).length === 0) {
      stopBridge('RELAY_MIGRATION_ALL_SYNCED');
    }
  }

  function close(): void {
    migrationEpoch++;
    clearPendingBarrier();
    stopBridge('HOST_STOPPED');
    flushDeferredClosures();
  }

  return {
    preWarmTimeoutMs,
    preWarmRelayClient,
    executeSetRelayMode,
    executeSetRelayEnv,
    handleDeviceAck,
    handleDeviceDisabled,
    handleDeviceRevoked,
    executeCutover,
    stopBridgeNow: () => stopBridge('USER_STOPPED_BRIDGE'),
    getBridgeStatus,
    close,
  };
}

export type RelayMigrationCoordinator = ReturnType<typeof createRelayMigrationCoordinator>;
