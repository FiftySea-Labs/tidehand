import {
  createClientHandshake,
  decodeBase64Url,
  DEFAULT_LAN_HEAD_START_MS,
  DEFAULT_LAN_PROBE_TIMEOUT_MS,
  DEFAULT_OVERLAY_HEAD_START_MS,
  DEFAULT_OVERLAY_PROBE_TIMEOUT_MS,
  DualLaneScheduler,
  normalizeDirectEndpointHint,
  RELAY_CLOSE_DEVICE_REMOVED,
  RemoteProtocolError,
  RemoteRpcClient,
  selectBestTransport,
  type MobileNetworkKind,
  type RemoteCompressionProvider,
  type RemoteCryptoProvider,
  type SessionReadyInfo,
  type TransportLink,
  type TransportMode,
  type WirePacket,
} from '@tidehand/remote-protocol';
import { createLanTransportLink, type DirectTransportLink } from './lan-link';
import { createRelayTransportLink, type RelayStandbyHandle, type RelayTransportLink } from './relay-link';
import type { PairedHostCredential, WebSocketFactory } from './types';

export interface ConnectedHostSession {
  route: TransportMode;
  /** Winning endpoint address for display (LAN IP:port, overlay hostname/URL, or relay URL). */
  endpoint?: string;
  link: TransportLink;
  rpc: RemoteRpcClient;
  ready: SessionReadyInfo;
  probeAlive(timeoutMs?: number): Promise<boolean>;
  setHeartbeatPaused?(paused: boolean): void;
  close(code?: number, reason?: string): void;
}

export interface ConnectPairedHostOptions {
  crypto: RemoteCryptoProvider;
  /** Optional pre-E2EE raw DEFLATE compression provider enabled when the host negotiates `compress-v1`. */
  compression?: RemoteCompressionProvider;
  cred: PairedHostCredential;
  /** Optional dynamically discovered LAN endpoint (e.g. from mDNS or session.ready) overriding static `cred.lanHint`. */
  dynamicLanHint?: string;
  /** Optional prioritized list of LAN `ip:port` candidates to probe before falling back to relay. */
  dynamicLanHints?: readonly string[];
  /** Optional owner-scoped virtual LAN / overlay direct endpoints (Tailscale, WireGuard, custom wss://). */
  dynamicOverlayHints?: readonly string[];
  /** Optional platform filter for overlay candidates (e.g. iOS ATS exclusion of raw 100.64.0.0/10 cleartext IPs). */
  filterOverlayHint?: (hint: string) => boolean;
  networkKind: MobileNetworkKind;
  appVersion?: string;
  capabilities?: readonly string[];
  lanTimeoutMs?: number;
  lanHeadStartMs?: number;
  overlayTimeoutMs?: number;
  overlayHeadStartMs?: number;
  /** Optional WebSocket connect timeout override for the Relay leg (defaults to 8s in `createRelayTransportLink`). */
  relayConnectTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  /** Overall hard deadline covering transport selection, E2EE handshake, and session.hello (default 15s). */
  overallTimeoutMs?: number;
  /** Optional abort signal cancelling transport dialing, handshake, and session.hello immediately. */
  signal?: AbortSignal;
  /** When true, attempts ONLY direct physical LAN connection (used for silent Relay->LAN upgrade probes). */
  forceLanOnly?: boolean;
  /** When true, attempts ONLY direct overlay connection (used for silent Relay->Overlay upgrade probes). */
  forceOverlayOnly?: boolean;
  createSocket?: WebSocketFactory;
  onRetryAfter?: (delayMs: number) => void;
  onHostOfflineStandby?: (standby: RelayStandbyHandle) => void;
  onRpcTimeout?: (info: { action: string; id: string }) => void;
  onClosed?: (code: number, reason: string) => void;
}

const LAN_NEGATIVE_CACHE_TTL_MS = 60_000;
const lanNegativeCache = new Map<string, { failedAt: number; candidatesKey: string }>();

/**
 * Clears cached off-network LAN failure entries so the next connection gives
 * LAN probes the full head-start again (e.g. after switching Wi-Fi networks or
 * discovering a new mDNS LAN hint).
 */
export function clearLanFailureCache(hostId?: string): void {
  if (hostId) {
    lanNegativeCache.delete(hostId);
  } else {
    lanNegativeCache.clear();
  }
}

function hasRecentLanFailure(hostId: string, candidatesKey: string, now = Date.now()): boolean {
  const entry = lanNegativeCache.get(hostId);
  if (!entry) return false;
  if (entry.candidatesKey !== candidatesKey || now - entry.failedAt >= LAN_NEGATIVE_CACHE_TTL_MS) {
    lanNegativeCache.delete(hostId);
    return false;
  }
  return true;
}

function isRelayLink(link: TransportLink): link is RelayTransportLink {
  return link.mode === 'relay' && typeof (link as RelayTransportLink).probeAlive === 'function';
}

function isDirectLink(link: TransportLink): link is DirectTransportLink {
  return (link.mode === 'lan' || link.mode === 'overlay') && typeof (link as DirectTransportLink).endpoint === 'string';
}

/**
 * Establishes a complete authenticated E2EE session to a paired TideHand host (M02 + M05 + M19).
 */
export async function connectPairedHost(options: ConnectPairedHostOptions): Promise<ConnectedHostSession> {
  const { crypto, cred } = options;
  if (options.signal?.aborted) {
    throw new RemoteProtocolError('TRANSPORT_ABORTED');
  }
  const hostPubKey = decodeBase64Url(cred.hostPubKey);
  const deviceSeed = decodeBase64Url(cred.deviceSeedB64u);
  if (!hostPubKey || !deviceSeed) {
    throw new RemoteProtocolError('INVALID_CREDENTIAL');
  }

  const attemptAbort = new AbortController();
  const overallTimeoutMs = options.overallTimeoutMs ?? 18_000;
  let timedOutOverall = false;
  const onOuterAbort = () => {
    if (!attemptAbort.signal.aborted) attemptAbort.abort();
  };
  options.signal?.addEventListener('abort', onOuterAbort, { once: true });
  const overallTimer =
    overallTimeoutMs > 0
      ? setTimeout(() => {
          timedOutOverall = true;
          if (!attemptAbort.signal.aborted) attemptAbort.abort();
        }, overallTimeoutMs)
      : undefined;
  overallTimer?.unref?.();

  const cleanupAttemptGuard = () => {
    if (overallTimer) clearTimeout(overallTimer);
    options.signal?.removeEventListener('abort', onOuterAbort);
  };

  const lanCandidates: string[] = [];
  const pushLanCandidate = (hint?: string) => {
    const normalized = hint ? normalizeDirectEndpointHint(hint) : null;
    if (normalized && !lanCandidates.includes(normalized)) lanCandidates.push(normalized);
  };
  for (const h of options.dynamicLanHints ?? []) pushLanCandidate(h);
  pushLanCandidate(options.dynamicLanHint);
  pushLanCandidate(cred.lanHint);

  const preferLan = !options.forceOverlayOnly && options.networkKind === 'wifi' && lanCandidates.length > 0;

  const overlayCandidates: string[] = [];
  const pushOverlayCandidate = (hint?: string) => {
    const normalized = hint ? normalizeDirectEndpointHint(hint) : null;
    if (!normalized) return;
    if (options.filterOverlayHint && !options.filterOverlayHint(normalized)) return;
    if (!overlayCandidates.includes(normalized) && (!preferLan || !lanCandidates.includes(normalized))) {
      overlayCandidates.push(normalized);
    }
  };
  for (const h of options.dynamicOverlayHints ?? []) pushOverlayCandidate(h);
  for (const h of cred.overlayHints ?? []) pushOverlayCandidate(h);

  const hasOverlay = !options.forceLanOnly && overlayCandidates.length > 0;
  const hasRelay = !options.forceLanOnly && !options.forceOverlayOnly && Boolean(cred.relayUrl && cred.relayToken);

  if (!preferLan && !hasOverlay && !hasRelay && lanCandidates.length === 0) {
    cleanupAttemptGuard();
    deviceSeed.fill(0);
    throw new RemoteProtocolError('HOST_OFFLINE', { reason: 'no_route_configured' });
  }

  const connectAnyDirectCandidate = async (
    candidates: readonly string[],
    mode: 'lan' | 'overlay',
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<DirectTransportLink> => {
    if (candidates.length === 1) {
      return createLanTransportLink({
        lanHint: candidates[0]!,
        mode,
        connectTimeoutMs: timeoutMs,
        signal,
        createSocket: options.createSocket,
      });
    }
    const perCandidateAborts = candidates.map(() => new AbortController());
    const onOuterAbort = () => perCandidateAborts.forEach((ctrl) => ctrl.abort());
    signal?.addEventListener('abort', onOuterAbort, { once: true });
    try {
      let winnerIdx = -1;
      const attempts = candidates.map((hint, idx) =>
        createLanTransportLink({
          lanHint: hint,
          mode,
          connectTimeoutMs: timeoutMs,
          signal: perCandidateAborts[idx]!.signal,
          createSocket: options.createSocket,
        }).then((link) => {
          if (winnerIdx === -1) {
            winnerIdx = idx;
            perCandidateAborts.forEach((ctrl, i) => {
              if (i !== idx) ctrl.abort();
            });
            return link;
          }
          link.close(1000, `${mode}_race_lost`);
          throw new RemoteProtocolError('TRANSPORT_ABORTED');
        }),
      );
      return await Promise.any(attempts);
    } catch {
      throw new RemoteProtocolError(mode === 'overlay' ? 'OVERLAY_CONNECT_TIMEOUT' : 'LAN_CONNECT_TIMEOUT');
    } finally {
      signal?.removeEventListener('abort', onOuterAbort);
    }
  };

  let selectedLink: TransportLink;
  let selectedRoute: TransportMode;
  let activeRpc: RemoteRpcClient | undefined;
  let verifyingHostRecovery = false;

  const verifyRecoveredHostSession = (): void => {
    const rpcRef = activeRpc;
    if (!rpcRef || verifyingHostRecovery) return;
    verifyingHostRecovery = true;
    // Confirm the existing E2EE session is still accepted after a transient host relay
    // reconnect. Same-process hosts pass immediately; restarted hosts fail fast and rebuild.
    void rpcRef
      .invoke('remote.hostSummary', {}, 5_000)
      .catch(() => {
        if (activeRpc === rpcRef) {
          rpcRef.close(1001, 'host_session_reset');
        }
      })
      .finally(() => {
        verifyingHostRecovery = false;
      });
  };

  try {
    if (options.forceOverlayOnly) {
      if (overlayCandidates.length === 0) throw new RemoteProtocolError('HOST_OFFLINE', { reason: 'no_overlay_hint' });
      selectedLink = await connectAnyDirectCandidate(
        overlayCandidates,
        'overlay',
        attemptAbort.signal,
        options.overlayTimeoutMs ?? DEFAULT_OVERLAY_PROBE_TIMEOUT_MS,
      );
      selectedRoute = 'overlay';
    } else if (hasRelay) {
      const lanTimeoutMs = options.lanTimeoutMs ?? DEFAULT_LAN_PROBE_TIMEOUT_MS;
      const overlayTimeoutMs = options.overlayTimeoutMs ?? DEFAULT_OVERLAY_PROBE_TIMEOUT_MS;
      const lanCandidatesKey = lanCandidates.join('|');
      const skipLanHeadStart =
        preferLan && options.lanHeadStartMs === undefined && hasRecentLanFailure(cred.hostId, lanCandidatesKey);
      const effectiveLanHeadStartMs = skipLanHeadStart ? 0 : (options.lanHeadStartMs ?? DEFAULT_LAN_HEAD_START_MS);
      const selected = await selectBestTransport({
        preferLan,
        lanTimeoutMs,
        lanHeadStartMs: effectiveLanHeadStartMs,
        connectLan:
          lanCandidates.length > 0
            ? (signal) =>
                connectAnyDirectCandidate(lanCandidates, 'lan', signal, lanTimeoutMs).catch((err) => {
                  if (!attemptAbort.signal.aborted) {
                    lanNegativeCache.set(cred.hostId, {
                      failedAt: Date.now(),
                      candidatesKey: lanCandidatesKey,
                    });
                  }
                  throw err;
                })
            : undefined,
        overlayTimeoutMs,
        overlayHeadStartMs: options.overlayHeadStartMs ?? DEFAULT_OVERLAY_HEAD_START_MS,
        connectOverlay: hasOverlay
          ? (signal) => connectAnyDirectCandidate(overlayCandidates, 'overlay', signal, overlayTimeoutMs)
          : undefined,
        connectRelay: (signal) =>
          createRelayTransportLink({
            relayUrl: cred.relayUrl,
            ...(cred.relayPin ? { relayPin: cred.relayPin } : {}),
            relayToken: cred.relayToken!,
            hostId: cred.hostId,
            connectTimeoutMs: options.relayConnectTimeoutMs,
            signal,
            createSocket: options.createSocket,
            onRetryAfter: options.onRetryAfter,
            onHostOfflineStandby: options.onHostOfflineStandby,
            onHostRecovered: verifyRecoveredHostSession,
          }),
        signal: attemptAbort.signal,
      });
      if (selected.mode === 'lan') {
        lanNegativeCache.delete(cred.hostId);
      } else if (preferLan && lanCandidates.length > 0 && selected.mode === 'relay') {
        lanNegativeCache.set(cred.hostId, {
          failedAt: Date.now(),
          candidatesKey: lanCandidatesKey,
        });
      }
      selectedLink = selected.link;
      selectedRoute = selected.mode;
    } else {
      // LAN-only / no-relay mode: prefer LAN on Wi-Fi, with overlay direct fallback (or overlay-only on cellular).
      if (preferLan && hasOverlay) {
        const lanTimeoutMs = options.lanTimeoutMs ?? 4_000;
        const overlayTimeoutMs = options.overlayTimeoutMs ?? 4_000;
        const selected = await selectBestTransport({
          preferLan: true,
          lanTimeoutMs,
          lanHeadStartMs: options.lanHeadStartMs ?? DEFAULT_LAN_HEAD_START_MS,
          connectLan: (signal) => connectAnyDirectCandidate(lanCandidates, 'lan', signal, lanTimeoutMs),
          connectRelay: (signal) => connectAnyDirectCandidate(overlayCandidates, 'overlay', signal, overlayTimeoutMs),
          signal: attemptAbort.signal,
        });
        selectedLink = selected.link;
        selectedRoute = isDirectLink(selectedLink) ? selectedLink.mode : selected.mode;
      } else if (preferLan || (!hasOverlay && lanCandidates.length > 0)) {
        selectedLink = await connectAnyDirectCandidate(
          lanCandidates,
          'lan',
          attemptAbort.signal,
          options.lanTimeoutMs ?? 4_000,
        );
        selectedRoute = 'lan';
      } else if (hasOverlay) {
        selectedLink = await connectAnyDirectCandidate(
          overlayCandidates,
          'overlay',
          attemptAbort.signal,
          options.overlayTimeoutMs ?? 4_000,
        );
        selectedRoute = 'overlay';
      } else {
        throw new RemoteProtocolError('HOST_OFFLINE', { reason: 'no_lan_hint' });
      }
    }
  } catch (err) {
    cleanupAttemptGuard();
    deviceSeed.fill(0);
    if (timedOutOverall && !options.signal?.aborted) {
      throw new RemoteProtocolError('CONNECT_TIMEOUT');
    }
    throw err;
  }

  const hs = createClientHandshake({
    crypto,
    hostId: cred.hostId,
    hostPubKey,
    deviceId: cred.deviceId,
    deviceSeed,
    cert: cred.cert,
  });

  let session: ReturnType<typeof hs.complete>['session'];
  try {
    session = await new Promise<ReturnType<typeof hs.complete>['session']>((resolve, reject) => {
      if (attemptAbort.signal.aborted) {
        reject(new RemoteProtocolError(timedOutOverall ? 'CONNECT_TIMEOUT' : 'TRANSPORT_ABORTED'));
        return;
      }
      const scheduler = new DualLaneScheduler();
      scheduler.attachLink(selectedLink);

      const cleanup = () => {
        clearTimeout(timer);
        attemptAbort.signal.removeEventListener('abort', onAbort);
        offFrame();
        offClose();
        scheduler.detachLink(false);
      };

      const onAbort = () => {
        cleanup();
        reject(new RemoteProtocolError(timedOutOverall ? 'CONNECT_TIMEOUT' : 'TRANSPORT_ABORTED'));
      };
      attemptAbort.signal.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        cleanup();
        reject(new RemoteProtocolError('HANDSHAKE_TIMEOUT'));
      }, options.handshakeTimeoutMs ?? 8_000);
      timer.unref?.();

      const offClose = selectedLink.onClose((code, reason) => {
        cleanup();
        if (code === RELAY_CLOSE_DEVICE_REMOVED || reason === 'DEVICE_REVOKED') {
          reject(new RemoteProtocolError('DEVICE_REVOKED', { code, reason }));
        } else if (reason === 'DEVICE_DISABLED') {
          reject(new RemoteProtocolError('DEVICE_DISABLED', { code, reason }));
        } else if (reason === 'REMOTE_DISABLED') {
          reject(new RemoteProtocolError('REMOTE_DISABLED', { code, reason }));
        } else if (reason === 'host_offline' || reason === 'host_sleeping') {
          reject(new RemoteProtocolError('HOST_OFFLINE', { code, reason }));
        } else {
          reject(new RemoteProtocolError('E2EE_HANDSHAKE_FAILED', { code, reason }));
        }
      });

      const offFrame = selectedLink.onFrame((raw) => {
        try {
          const packet = JSON.parse(raw) as WirePacket;
          if (packet.kind === 'session.reset') {
            cleanup();
            // Unauthenticated reset frames over Relay must never wipe credentials (`DEVICE_REVOKED`);
            // fail fast instead of waiting for `HANDSHAKE_TIMEOUT`.
            const resetCode =
              packet.reason === 'CLOCK_SKEW' || packet.reason === 'DEVICE_DISABLED'
                ? packet.reason
                : 'E2EE_HANDSHAKE_FAILED';
            reject(new RemoteProtocolError(resetCode, { code: packet.code, reason: packet.reason }));
            return;
          }
          if (packet.kind === 'handshake' && packet.message.kind === 'e2ee.host.accept') {
            const done = hs.complete(packet.message);
            scheduler.enqueue({
              id: 'hs:confirm',
              lane: 'control',
              data: JSON.stringify({ kind: 'handshake', message: done.confirmMessage } satisfies WirePacket),
            });
            cleanup();
            resolve(done.session);
          }
        } catch (err) {
          cleanup();
          reject(err);
        }
      });

      scheduler.enqueue({
        id: 'hs:init',
        lane: 'control',
        data: JSON.stringify({ kind: 'handshake', message: hs.initMessage } satisfies WirePacket),
      });
    });
  } catch (err) {
    cleanupAttemptGuard();
    selectedLink.close(1000, 'handshake_failed');
    throw err;
  } finally {
    deviceSeed.fill(0);
  }

  // Pipeline encrypted `session.hello` immediately after `e2ee.client.confirm`:
  // WebSocket preserves frame order and the host session runner serializes inbound frames.
  let sessionClosed = false;
  const rpc = new RemoteRpcClient({
    session,
    link: selectedLink,
    compression: options.compression,
    appVersion: options.appVersion ?? '0.1.0',
    capabilities: options.capabilities ?? ['diff-v1'],
    onRpcTimeout: options.onRpcTimeout,
    onClosed: (code, reason) => {
      sessionClosed = true;
      if (activeRpc === rpc) activeRpc = undefined;
      options.onClosed?.(code, reason);
    },
  });
  activeRpc = rpc;

  let ready: SessionReadyInfo;
  try {
    ready = await rpc.hello(options.handshakeTimeoutMs ?? 8_000, attemptAbort.signal);
    if (attemptAbort.signal.aborted) {
      throw new RemoteProtocolError(timedOutOverall ? 'CONNECT_TIMEOUT' : 'TRANSPORT_ABORTED');
    }
  } catch (err) {
    rpc.close(1000, 'hello_failed');
    if (timedOutOverall && !options.signal?.aborted) {
      throw new RemoteProtocolError('CONNECT_TIMEOUT');
    }
    throw err;
  } finally {
    cleanupAttemptGuard();
  }

  const endpoint = isDirectLink(selectedLink) ? selectedLink.endpoint : cred.relayUrl || undefined;

  return {
    route: selectedRoute,
    endpoint,
    link: selectedLink,
    rpc,
    ready,
    async probeAlive(timeoutMs = 2_000): Promise<boolean> {
      if (isRelayLink(selectedLink)) {
        return selectedLink.probeAlive(timeoutMs);
      }
      if (isDirectLink(selectedLink)) {
        if (selectedLink.supportsFastProbe) {
          return selectedLink.probeAlive(timeoutMs);
        }
        const fastWindowMs = Math.min(timeoutMs, 300);
        const fastOk = await selectedLink.probeAlive(fastWindowMs);
        if (fastOk) return true;
        if (sessionClosed) return false;
        try {
          await rpc.invoke('remote.hostSummary', {}, Math.max(250, timeoutMs - fastWindowMs));
          return true;
        } catch {
          // Legacy host without LAN pong support failed the fallback RPC liveness probe.
          return false;
        }
      }
      try {
        await rpc.invoke('remote.hostSummary', {}, timeoutMs);
        return true;
      } catch {
        // Fallback RPC liveness probe failed.
        return false;
      }
    },
    setHeartbeatPaused(paused: boolean) {
      selectedLink.setHeartbeatPaused?.(paused);
    },
    close(code = 1000, reason = 'client_closed') {
      rpc.close(code, reason);
    },
  };
}
