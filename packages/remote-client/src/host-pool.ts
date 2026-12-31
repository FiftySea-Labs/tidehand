import {
  ConnectionRecoveryController,
  type ConnectionState,
  type MobileAppState,
  type MobileNetworkKind,
  type RecoveryConnectContext,
  type TransportMode,
  type WorkspaceFrameCache,
} from '@tidehand/remote-protocol';
import { clearLanFailureCache } from './connect-host';
import type { RelayStandbyHandle } from './relay-link';
import type { RemoteAttentionSummary } from './types';

export const MAX_PAIRED_HOSTS = 8;
export const SECONDARY_HOST_STAGGER_MS = 3_000;

export interface HostPoolProfile {
  hostId: string;
  alias: string;
  hostPubKey: string;
  relayUrl: string;
  relayPin?: string;
  lanHint?: string;
  dynamicLanHint?: string;
  overlayHints?: string[];
  activeEndpoint?: string;
  lastConnectedAt?: number;
  order: number;
}

export interface HostPoolConnectionHandle {
  mode: 'full' | 'presence';
  route: TransportMode;
  endpoint?: string;
  probeAlive?(timeoutMs?: number): Promise<boolean>;
  setHeartbeatPaused?(paused: boolean): void;
  promoteToFull(): Promise<void>;
  demoteToPresence(): Promise<void>;
  close(reason?: string): void;
}

export interface HostPoolEntryState<TAttention extends RemoteAttentionSummary = RemoteAttentionSummary> {
  profile: HostPoolProfile;
  connectionState: ConnectionState;
  subscriptionMode: 'full' | 'presence' | 'disconnected';
  pendingAttentionCount: number;
  pendingAttentions: TAttention[];
}

export interface MultiHostPoolOptions {
  workspaceCache: WorkspaceFrameCache;
  connectHost(
    profile: HostPoolProfile,
    mode: 'full' | 'presence',
    reason: 'initial' | 'retry' | 'foreground' | 'network_moved',
    signal?: AbortSignal,
    context?: RecoveryConnectContext,
  ): Promise<HostPoolConnectionHandle>;
  onHostRevoked?(hostId: string): Promise<void>;
  onChange?(): void;
  staggerMs?: number;
  now?: () => number;
  monotonicNow?: () => number;
}

/**
 * Shared multi-host connection pool for up to 8 paired TideHand hosts (M08 / M19).
 * Supports 1 active `full` host + up to 7 `presence` hosts, instant zero-rehandshake
 * switching, isolated fault radius, and dynamic mDNS `lanHint` updates.
 */
export function createMultiHostPool<TAttention extends RemoteAttentionSummary = RemoteAttentionSummary>(
  options: MultiHostPoolOptions,
) {
  const staggerMs = options.staggerMs ?? SECONDARY_HOST_STAGGER_MS;
  const now = options.now ?? Date.now;
  const mono = options.monotonicNow ?? (() => performance.now());

  const profiles = new Map<string, HostPoolProfile>();
  const controllers = new Map<string, ConnectionRecoveryController>();
  const handles = new Map<string, HostPoolConnectionHandle>();
  const standbyHandles = new Map<string, RelayStandbyHandle>();
  const attentionsByHost = new Map<string, TAttention[]>();
  let activeHostId: string | null = null;
  let staggerTimer: ReturnType<typeof setTimeout> | undefined;
  let secondaryStarted = false;
  let currentAppState: MobileAppState = 'active';

  function clearStandby(hostId: string, reason = 'standby_replaced'): void {
    const existing = standbyHandles.get(hostId);
    if (!existing) return;
    standbyHandles.delete(hostId);
    existing.close(1000, reason);
  }

  function attachHostStandby(hostId: string, standby: RelayStandbyHandle): void {
    clearStandby(hostId, 'standby_replaced');
    standbyHandles.set(hostId, standby);
    standby.onHostOnline(() => {
      if (standbyHandles.get(hostId) !== standby) return;
      standbyHandles.delete(hostId);
      controllers.get(hostId)?.notifyHostOnline();
    });
    standby.onClose((code, reason) => {
      if (standbyHandles.get(hostId) !== standby) return;
      standbyHandles.delete(hostId);
      controllers.get(hostId)?.onTransportClosed(code, reason || 'standby_closed');
    });
  }

  function emit() {
    options.onChange?.();
  }

  function clearStaggerTimer() {
    if (staggerTimer) {
      clearTimeout(staggerTimer);
      staggerTimer = undefined;
    }
  }

  function startSecondaryHosts() {
    if (secondaryStarted) return;
    secondaryStarted = true;
    clearStaggerTimer();
    for (const [hostId, controller] of controllers) {
      if (hostId !== activeHostId && controller.currentState.kind === 'unpaired') {
        controller.start();
      }
    }
  }

  function ensureController(profile: HostPoolProfile): ConnectionRecoveryController {
    const existing = controllers.get(profile.hostId);
    if (existing) return existing;

    const controller = new ConnectionRecoveryController({
      now,
      monotonicNow: mono,
      connect: async (reason, signal, context) => {
        clearStandby(profile.hostId, 'reconnecting');
        const latestProfile = profiles.get(profile.hostId) ?? profile;
        const mode: 'full' | 'presence' = latestProfile.hostId === activeHostId ? 'full' : 'presence';
        const handle = await options.connectHost(latestProfile, mode, reason, signal, context);
        if (signal?.aborted) {
          handle.close('connect_aborted');
          throw new Error('TRANSPORT_ABORTED');
        }
        handles.set(latestProfile.hostId, handle);
        if (currentAppState === 'background') {
          handle.setHeartbeatPaused?.(true);
        }
        latestProfile.activeEndpoint = handle.endpoint;
        latestProfile.lastConnectedAt = now();
        if (latestProfile.hostId === activeHostId) {
          startSecondaryHosts();
        }
        return { route: handle.route };
      },
      disconnect: (reason) => {
        clearStandby(profile.hostId, reason);
        const handle = handles.get(profile.hostId);
        if (handle) {
          handles.delete(profile.hostId);
          handle.close(reason);
        }
      },
      probeAlive: async (timeoutMs) => {
        const handle = handles.get(profile.hostId);
        if (!handle) return false;
        if (!handle.probeAlive) return true;
        try {
          return await handle.probeAlive(timeoutMs);
        } catch {
          return false;
        }
      },
      onStateChange: () => emit(),
      onRevoked: async () => {
        await options.workspaceCache.wipeHost(profile.hostId);
        attentionsByHost.delete(profile.hostId);
        await options.onHostRevoked?.(profile.hostId);
        emit();
      },
    });
    controllers.set(profile.hostId, controller);
    return controller;
  }

  function addHost(profile: HostPoolProfile): void {
    if (!profiles.has(profile.hostId) && profiles.size >= MAX_PAIRED_HOSTS) {
      throw new Error('MAX_PAIRED_HOSTS_REACHED');
    }
    profiles.set(profile.hostId, { ...profile });
    ensureController(profiles.get(profile.hostId)!);
    if (!activeHostId) activeHostId = profile.hostId;
    emit();
  }

  function updateHostLanHint(hostId: string, dynamicLanHint: string): boolean {
    const profile = profiles.get(hostId);
    if (!profile || profile.dynamicLanHint === dynamicLanHint) return false;
    profile.dynamicLanHint = dynamicLanHint;
    clearLanFailureCache(hostId);
    emit();
    return true;
  }

  function updateHostOverlayHints(hostId: string, overlayHints: readonly string[]): boolean {
    const profile = profiles.get(hostId);
    if (!profile) return false;
    const next = [...new Set(overlayHints.map((h) => h.trim()).filter(Boolean))];
    const prev = profile.overlayHints ?? [];
    if (prev.length === next.length && prev.every((item, idx) => item === next[idx])) {
      return false;
    }
    profile.overlayHints = next;
    emit();
    return true;
  }

  function updateHostRelayEndpoint(hostId: string, endpoint: { relayUrl: string; relayPin?: string }): boolean {
    const profile = profiles.get(hostId);
    if (!profile) return false;
    const nextUrl = endpoint.relayUrl.trim();
    const nextPin = endpoint.relayPin?.trim() || undefined;
    if (profile.relayUrl === nextUrl && profile.relayPin === nextPin) {
      return false;
    }
    profile.relayUrl = nextUrl;
    if (nextPin) profile.relayPin = nextPin;
    else delete profile.relayPin;
    emit();
    return true;
  }

  /**
   * Immediately closes any current handle/standby for `hostId` and restarts
   * connection recovery using the updated `HostPoolProfile` (e.g. after live
   * relay endpoint migration).
   */
  function reconnectHostNow(hostId: string, reason = 'relay_migrated'): boolean {
    const controller = controllers.get(hostId);
    if (!controller) return false;
    const kind = controller.currentState.kind;
    if (kind === 'revoked' || kind === 'protocol_incompatible') return false;
    clearStandby(hostId, reason);
    const prev = handles.get(hostId);
    handles.delete(hostId);
    prev?.close(reason);
    controller.stop();
    controller.start();
    emit();
    return true;
  }

  function replaceHostHandle(hostId: string, nextHandle: HostPoolConnectionHandle): void {
    clearStandby(hostId, 'route_upgraded');
    const prev = handles.get(hostId);
    handles.set(hostId, nextHandle);
    if (currentAppState === 'background') {
      nextHandle.setHeartbeatPaused?.(true);
    }
    const profile = profiles.get(hostId);
    if (profile) {
      profile.activeEndpoint = nextHandle.endpoint;
    }
    if (prev && prev !== nextHandle) {
      prev.close('route_upgraded');
    }
    emit();
  }

  function start(selectedHostId?: string): void {
    if (selectedHostId && profiles.has(selectedHostId)) {
      activeHostId = selectedHostId;
    } else if (!activeHostId) {
      activeHostId = profiles.keys().next().value ?? null;
    }
    secondaryStarted = false;
    clearStaggerTimer();

    if (activeHostId) {
      controllers.get(activeHostId)?.start();
    }
    staggerTimer = setTimeout(() => startSecondaryHosts(), staggerMs);
    staggerTimer.unref?.();
    emit();
  }

  async function switchActiveHost(nextHostId: string): Promise<{ reusedConnection: boolean }> {
    if (!profiles.has(nextHostId)) throw new Error('HOST_NOT_FOUND');
    if (nextHostId === activeHostId) {
      const existingHandle = handles.get(nextHostId);
      if (existingHandle) {
        if (existingHandle.mode !== 'full') {
          void existingHandle.promoteToFull().catch(() => {});
          emit();
        }
        return { reusedConnection: true };
      }
      const ctrl = controllers.get(nextHostId);
      if (
        ctrl &&
        (ctrl.currentState.kind === 'unpaired' ||
          ctrl.currentState.kind === 'reconnecting' ||
          ctrl.currentState.kind === 'host_offline')
      ) {
        ctrl.start();
      }
      emit();
      return { reusedConnection: false };
    }

    const prevHostId = activeHostId;
    activeHostId = nextHostId;

    if (prevHostId) {
      const prevHandle = handles.get(prevHostId);
      if (prevHandle && prevHandle.mode === 'full') {
        // Never block host switching on remote unsubscribe/subscribe RPCs.
        void prevHandle.demoteToPresence().catch(() => {});
      }
    }

    const nextHandle = handles.get(nextHostId);
    if (nextHandle) {
      void nextHandle.promoteToFull().catch(() => {});
      emit();
      return { reusedConnection: true };
    }

    controllers.get(nextHostId)?.start();
    emit();
    return { reusedConnection: false };
  }

  async function demoteAllToPresence(demoteOptions?: { cancelConnecting?: boolean }): Promise<void> {
    const prevHostId = activeHostId;
    activeHostId = null;
    if (prevHostId) {
      const prev = handles.get(prevHostId);
      if (prev && prev.mode === 'full') {
        // Fire-and-forget: returning to local mode must never await remote RPCs.
        void prev.demoteToPresence().catch(() => {});
      } else if (demoteOptions?.cancelConnecting !== false) {
        controllers.get(prevHostId)?.cancelInFlightConnect('switched_to_local');
      }
      emit();
    }
  }

  function cancelConnecting(hostId: string, reason = 'connect_cancelled'): void {
    controllers.get(hostId)?.cancelInFlightConnect(reason);
  }

  /**
   * Triggers a manual reconnect on an existing host controller without tearing
   * down the pool, preserving adaptive slow-network floor memory and active
   * `Retry-After` cooldowns. Returns `false` if the host is not tracked or is in
   * a terminal state requiring a full pool rebuild.
   */
  function retryHost(hostId: string): boolean {
    const controller = controllers.get(hostId);
    if (!controller) return false;
    const kind = controller.currentState.kind;
    if (kind === 'revoked' || kind === 'protocol_incompatible') return false;
    if (kind === 'connecting') return true;
    controller.start();
    emit();
    return true;
  }

  function updateHostAttentions(hostId: string, items: TAttention[]): void {
    attentionsByHost.set(hostId, items);
    emit();
  }

  function listAggregatedPendingAttention(
    scope: 'active' | 'all' = 'active',
  ): Array<TAttention & { hostId: string; hostAlias: string }> {
    const out: Array<TAttention & { hostId: string; hostAlias: string }> = [];
    for (const [hostId, list] of attentionsByHost) {
      if (scope === 'active' && hostId !== activeHostId) continue;
      const alias = profiles.get(hostId)?.alias ?? hostId;
      for (const item of list) {
        if (item.status === 'pending') {
          out.push({ ...item, hostId, hostAlias: alias });
        }
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  function reportHostClosed(hostId: string, code: number, reason = ''): void {
    const hadHandle = handles.delete(hostId);
    const controller = controllers.get(hostId);
    const prevState = controller?.currentState;
    controller?.onTransportClosed(code, reason);
    // Background socket closes intentionally preserve `connectionState` until foreground resume;
    // emit only when `onTransportClosed` did not already emit a state transition.
    if (hadHandle && controller?.currentState === prevState) emit();
  }

  function reportHostRetryAfter(hostId: string, delayMs: number): void {
    controllers.get(hostId)?.applyRetryAfter(delayMs);
  }

  async function onAppStateChange(state: MobileAppState): Promise<void> {
    if (state === 'background' || state === 'active') {
      currentAppState = state;
      const paused = state === 'background';
      for (const handle of handles.values()) {
        handle.setHeartbeatPaused?.(paused);
      }
    }
    if (state === 'active' && activeHostId) {
      const activeCtrl = controllers.get(activeHostId);
      // Kick off secondary host recovery concurrently without letting an offline secondary host
      // head-of-line block foreground catch-up for the active host.
      for (const [hostId, ctrl] of controllers) {
        if (hostId !== activeHostId) {
          void ctrl.onAppStateChange(state).catch(() => {});
        }
      }
      if (activeCtrl) {
        await activeCtrl.onAppStateChange(state);
      }
      return;
    }
    await Promise.all([...controllers.values()].map((c) => c.onAppStateChange(state)));
  }

  async function onNetworkChange(kind: MobileNetworkKind): Promise<void> {
    clearLanFailureCache();
    await Promise.all([...controllers.values()].map((c) => c.onNetworkChange(kind)));
  }

  function getSnapshot(): HostPoolEntryState<TAttention>[] {
    return [...profiles.values()]
      .sort((a, b) => a.order - b.order)
      .map((profile) => {
        const controller = controllers.get(profile.hostId);
        const handle = handles.get(profile.hostId);
        const pending = (attentionsByHost.get(profile.hostId) ?? []).filter(
          (a) =>
            a.status === 'pending' &&
            a.approvalViewMode !== 'readonly_waiting' &&
            !(a.kind !== 'input' && a.delegatedToOwner === true),
        );
        const baseState = controller?.currentState ?? { kind: 'unpaired' as const };
        const connectionState: ConnectionState =
          baseState.kind === 'online' && handle ? { ...baseState, route: handle.route } : baseState;
        return {
          profile: { ...profile },
          connectionState,
          subscriptionMode: handle ? handle.mode : 'disconnected',
          pendingAttentionCount: pending.length,
          pendingAttentions: pending,
        };
      });
  }

  function removeHost(hostId: string): void {
    clearStandby(hostId, 'host_removed');
    controllers.get(hostId)?.stop();
    controllers.delete(hostId);
    handles.get(hostId)?.close('host_removed');
    handles.delete(hostId);
    profiles.delete(hostId);
    attentionsByHost.delete(hostId);
    if (activeHostId === hostId) {
      activeHostId = profiles.keys().next().value ?? null;
    }
    emit();
  }

  function stopAll(): void {
    clearStaggerTimer();
    for (const hostId of [...standbyHandles.keys()]) clearStandby(hostId, 'pool_stopped');
    for (const c of controllers.values()) c.stop();
    for (const h of handles.values()) h.close('pool_stopped');
    handles.clear();
  }

  return {
    get activeHostId() {
      return activeHostId;
    },
    addHost,
    updateHostLanHint,
    updateHostOverlayHints,
    updateHostRelayEndpoint,
    reconnectHostNow,
    replaceHostHandle,
    attachHostStandby,
    removeHost,
    start,
    switchActiveHost,
    demoteAllToPresence,
    cancelConnecting,
    retryHost,
    updateHostAttentions,
    listAggregatedPendingAttention,
    reportHostClosed,
    reportHostRetryAfter,
    onAppStateChange,
    onNetworkChange,
    getSnapshot,
    stopAll,
  };
}

export type MultiHostPool<TAttention extends RemoteAttentionSummary = RemoteAttentionSummary> = ReturnType<
  typeof createMultiHostPool<TAttention>
>;
