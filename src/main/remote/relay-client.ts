import {
  evaluateRelayInfoCompatibility,
  isValidSealedWebhookEnvelope,
  MAX_ADMIT_BATCH_PEERS,
  parseRetryAfterMs,
  RELAY_CLOSE_CONGESTED,
  RELAY_CLOSE_TOO_MANY_CONNECTIONS,
  RELAY_PING_FRAME,
  type DeviceCert,
  type RelayEnvelope,
  type RemoteLane,
  type SealedWebhookEnvelope,
  type TransportLink,
  type WebhookEndpointSyncEntry,
  type WebhookPendingDelivery,
  type WebhookRelayLimits,
  type WebhookSealKeyProof,
  type WebhookSyncReply,
} from '@tidehand/remote-protocol';
import WebSocket from 'ws';
import { createLogger } from '../diagnostics/logger';
import type { RemoteDeviceStore } from './devices';
import type { RemoteGateway } from './gateway';
import type { HostIdentity } from './identity';
import { createPinnedTlsAgent } from './pinned-tls-agent';
import {
  createRelayProxyAgent,
  isPrivateOrLoopbackHost,
  performRelayHttpRequest,
  resolveSystemProxyForUrl,
  type RelayProxyMode,
} from './proxy-agent';
import {
  attachHostSessionRunner,
  parseLoggableDeviceId,
  sanitizeLogReason,
  type HostSessionRunner,
} from './session-runner';

const DEFAULT_PING_INTERVAL_MS = 15_000;
const PEER_OFFLINE_LOG_COOLDOWN_MS = 10_000;
const DEFAULT_PONG_MISS_LIMIT = 2;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 12_000;
const DEFAULT_STABLE_RESET_MS = 10_000;
const DEFAULT_PEER_GRACE_MS = 5_000;
const DEFAULT_ADMIT_RETRY_BASE_MS = 3_000;
const DEFAULT_CONTROL_TIMEOUT_MS = 12_000;
const DEFAULT_RESUME_PROBE_TIMEOUT_MS = 3_000;
const MAX_ADMIT_RETRIES = 5;
const MAX_BUFFERED_CONTROL_FRAMES_PER_PEER = 64;
const FAST_FIRST_RECONNECT_BASE_MS = 300;
const RELAY_CLOSE_HEARTBEAT_TIMEOUT = 4000;

const relayLog = createLogger('remote:relay');

function redactRelayOrigin(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '<invalid-relay-url>';
  }
}

export interface HostRelayClientOptions {
  relayHttpUrl: string;
  relayWsUrl: string;
  /** Optional 43-char base64url SHA-256(SPKI) pin for self-signed custom IP:port relays. */
  relaySpkiPin?: string;
  hostToken: string;
  getIdentity: () => Promise<HostIdentity>;
  devices: RemoteDeviceStore;
  gateway: RemoteGateway;
  onPairSubmitted?: (request: {
    requestId: string;
    deviceId: string;
    deviceName: string;
    platform: string;
    devicePubKey: string;
    proof: string;
    mode?: 'qr' | 'short_code';
    deviceNonce?: string;
    createdAt: number;
    expiresAt: number;
  }) => Promise<unknown>;
  onStatusChange?: (status: 'stopped' | 'connecting' | 'online' | 'error') => void;
  onConnectionChange?: () => void;
  /** Telemetry hook invoked on unexpected outbound relay drops (e.g. proxy 300s hard-cuts). */
  onUnexpectedDisconnect?: (info: { uptimeMs: number; code: number; reason: string }) => void;
  /** Telemetry hook invoked when WebSocket upgrade handshake exceeds `handshakeTimeoutMs`. */
  onHandshakeTimeout?: () => void;
  /** Interval for static `RELAY_PING_FRAME` keepalives (default 20s). */
  pingIntervalMs?: number;
  /** Consecutive heartbeat intervals without any inbound frame before tearing down a zombie socket (default 2). */
  pongMissLimit?: number;
  /** Maximum time to wait for WebSocket upgrade handshake before aborting and retrying (default 12s). */
  handshakeTimeoutMs?: number;
  /** Minimum uptime required before resetting reconnect backoff attempt count (default 10s). */
  stableResetMs?: number;
  /** Grace window to preserve live E2EE peer sessions across transient outbound relay drops (default 5s). */
  peerGraceMs?: number;
  /** Base delay for retrying failed `/v1/peers/admit-batch` syncs (default 3s). */
  admitRetryBaseMs?: number;
  /** Maximum time to wait for Relay HTTP control-plane requests before aborting (default 12s). */
  controlTimeoutMs?: number;
  /** Controls whether outbound Relay WebSockets bypass or follow the OS system proxy (`direct` by default when omitted). */
  getProxyMode?: () => RelayProxyMode;
  /** Optional custom proxy URL resolver (e.g. Electron `session.defaultSession.resolveProxy`). */
  resolveSystemProxy?: (url: string) => Promise<string | undefined>;
  /** Invoked when the relay pushes a live edge-sealed public webhook over WSS. */
  onWebhookDeliver?: (delivery: {
    deliveryId: string;
    endpointId: string;
    relayReceivedAt: number;
    replyDeadlineMs: number;
    sealed: SealedWebhookEnvelope;
  }) => Promise<WebhookSyncReply | void> | WebhookSyncReply | void;
  /** Invoked when the relay `registered` frame announces buffered offline webhook deliveries. */
  onWebhookPendingDetected?: (pendingCount: number) => void;
  /** Invoked when the relay notifies that the daily public webhook quota was reached. */
  onWebhookQuotaExhausted?: (quota: { dailyUsed: number; dailyLimit: number; resetAt: number }) => void;
  now?: () => number;
}

interface PeerRunnerEntry {
  runner: HostSessionRunner;
  deliver: (data: string) => void;
  close: (code: number, reason: string) => void;
  bufferedFrames: RelayEnvelope[];
}

/**
 * Outbound Mac host WebSocket client to the zero-knowledge Relay (M02).
 * Multiplexes encrypted sessions per mobile `deviceId` over a single outbound
 * 443/WSS socket with:
 * - Static 20s keepalive pings + inbound liveness zombie detection;
 * - Fast first-hop reconnect (~300ms) + 5s E2EE peer grace window so transient
 *   proxy/NAT drops do not tear down active mobile sessions;
 * - Structured redacted diagnostics logging and bounded peer admission retries.
 */
export function createHostRelayClient(options: HostRelayClientOptions) {
  const now = options.now ?? Date.now;
  const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
  const pongMissLimit = options.pongMissLimit ?? DEFAULT_PONG_MISS_LIMIT;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const stableResetMs = options.stableResetMs ?? DEFAULT_STABLE_RESET_MS;
  const peerGraceMs = options.peerGraceMs ?? DEFAULT_PEER_GRACE_MS;
  const admitRetryBaseMs = options.admitRetryBaseMs ?? DEFAULT_ADMIT_RETRY_BASE_MS;
  const controlTimeoutMs = options.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
  const relayOrigin = redactRelayOrigin(options.relayHttpUrl);

  let ws: WebSocket | undefined;
  let wsAgent: ReturnType<typeof createRelayProxyAgent> | undefined;
  let status: 'stopped' | 'connecting' | 'online' | 'error' = 'stopped';
  let stopped = true;
  let attempt = 0;
  let retryAfterUntil = 0;
  let connectedAt = 0;
  let missedHeartbeats = 0;
  let initialPeersSynced = false;
  const readyWaiters = new Set<(ready: boolean) => void>();
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

  function resolveReadyWaiters(ready: boolean): void {
    if (readyWaiters.size === 0) return;
    const list = [...readyWaiters];
    readyWaiters.clear();
    for (const fn of list) fn(ready);
  }
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  let stableTimer: ReturnType<typeof setTimeout> | undefined;
  let peerGraceTimer: ReturnType<typeof setTimeout> | undefined;
  let admitRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let resumeProbeTimer: ReturnType<typeof setTimeout> | undefined;
  let admitRetryAttempt = 0;
  let connectSeq = 0;
  let autoUseSystemProxy = false;

  const peerRunners = new Map<string, PeerRunnerEntry>();
  const peerOfflineWarnAt = new Map<string, number>();

  function setStatus(next: typeof status): void {
    if (status === next) return;
    const prev = status;
    status = next;
    relayLog.info('Relay client status changed', { origin: relayOrigin, from: prev, to: next });
    options.onStatusChange?.(next);
  }

  function clearSocketTimers(): void {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = undefined;
    }
    if (handshakeTimer) {
      clearTimeout(handshakeTimer);
      handshakeTimer = undefined;
    }
    if (stableTimer) {
      clearTimeout(stableTimer);
      stableTimer = undefined;
    }
    if (admitRetryTimer) {
      clearTimeout(admitRetryTimer);
      admitRetryTimer = undefined;
    }
    if (resumeProbeTimer) {
      clearTimeout(resumeProbeTimer);
      resumeProbeTimer = undefined;
    }
  }

  function clearPeerGraceTimer(): void {
    if (peerGraceTimer) {
      clearTimeout(peerGraceTimer);
      peerGraceTimer = undefined;
    }
  }

  function teardownAllPeers(code: number, reason: string): void {
    clearPeerGraceTimer();
    for (const peer of [...peerRunners.values()]) {
      peer.bufferedFrames.length = 0;
      peer.close(code, reason);
    }
    peerRunners.clear();
  }

  function sendRelayEnvelope(env: RelayEnvelope, peerEntry?: PeerRunnerEntry): void {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(env));
      return;
    }
    // During the brief host-reconnect grace window, buffer control frames so
    // active E2EE sessions survive transient proxy/NAT drops without errors.
    if (
      !stopped &&
      peerGraceTimer &&
      peerEntry &&
      env.lane !== 'bulk' &&
      peerEntry.bufferedFrames.length < MAX_BUFFERED_CONTROL_FRAMES_PER_PEER
    ) {
      peerEntry.bufferedFrames.push(env);
      return;
    }
    throw new Error('RELAY_WS_NOT_OPEN');
  }

  function flushBufferedPeerFrames(): void {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    let flushed = 0;
    for (const entry of peerRunners.values()) {
      while (entry.bufferedFrames.length > 0 && ws && ws.readyState === WebSocket.OPEN) {
        const next = entry.bufferedFrames.shift()!;
        ws.send(JSON.stringify(next));
        flushed++;
      }
    }
    if (flushed > 0) {
      relayLog.info('Flushed buffered control frames after relay reconnect', {
        origin: relayOrigin,
        flushed,
        activePeers: peerRunners.size,
      });
    }
  }

  function ensurePeerRunner(deviceId: string): PeerRunnerEntry {
    const existing = peerRunners.get(deviceId);
    if (existing) return existing;

    const frameListeners = new Set<(data: string) => void>();
    const closeListeners = new Set<(code: number, reason: string) => void>();

    let entry!: PeerRunnerEntry;

    const virtualLink: TransportLink = {
      mode: 'relay',
      send(lane: RemoteLane, data: string) {
        sendRelayEnvelope(
          {
            v: 1,
            kind: 'forward',
            to: deviceId,
            lane,
            ciphertext: data,
          },
          entry,
        );
      },
      bufferedAmount() {
        return ws?.bufferedAmount ?? 0;
      },
      close(code = 1000, reason = '') {
        for (const fn of closeListeners) fn(code, reason);
        peerRunners.delete(deviceId);
      },
      onOpen() {
        return () => {};
      },
      onFrame(fn) {
        frameListeners.add(fn);
        return () => frameListeners.delete(fn);
      },
      onDrain() {
        return () => {};
      },
      onClose(fn) {
        closeListeners.add(fn);
        return () => closeListeners.delete(fn);
      },
    };

    const runner = attachHostSessionRunner({
      getIdentity: options.getIdentity,
      devices: options.devices,
      gateway: options.gateway,
      link: virtualLink,
      peerDeviceIdHint: deviceId,
      now,
      onAuthenticated: () => options.onConnectionChange?.(),
      onClosed: () => {
        peerRunners.delete(deviceId);
        options.onConnectionChange?.();
      },
    });

    entry = {
      runner,
      bufferedFrames: [],
      deliver(data: string) {
        for (const fn of frameListeners) fn(data);
      },
      close(code: number, reason: string) {
        entry.bufferedFrames.length = 0;
        runner.close(code, reason);
        peerRunners.delete(deviceId);
      },
    };
    peerRunners.set(deviceId, entry);
    return entry;
  }

  function scheduleReconnect(minDelayMs = 0): void {
    if (stopped || reconnectTimer) return;
    const maxCapMs = minDelayMs > 0 ? 60_000 : 30_000;
    const expMs =
      attempt === 0 && minDelayMs === 0
        ? FAST_FIRST_RECONNECT_BASE_MS
        : 1_000 * 2 ** Math.min(Math.max(attempt - 1, 0), 5);
    const baseMs = Math.max(minDelayMs, Math.min(maxCapMs, expMs));
    const jitter = Math.round(baseMs * (0.8 + Math.random() * 0.4));
    const retryWait = Math.max(0, retryAfterUntil - now());
    const delayMs = Math.max(jitter, retryWait);
    const nextAttempt = attempt + 1;
    attempt = nextAttempt;
    relayLog.info('Scheduled relay reconnect', {
      origin: relayOrigin,
      attempt: nextAttempt,
      delayMs,
      preservedPeers: peerRunners.size,
    });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      if (!stopped) connectOnce();
    }, delayMs);
    reconnectTimer.unref?.();
  }

  function scheduleAdmitRetry(socket: WebSocket): void {
    if (stopped || ws !== socket || socket.readyState !== WebSocket.OPEN) return;
    if (admitRetryAttempt >= MAX_ADMIT_RETRIES) {
      relayLog.warn('Exhausted relay peer admission sync retries', {
        origin: relayOrigin,
        attempts: admitRetryAttempt,
      });
      resolveReadyWaiters(false);
      return;
    }
    const delayMs = Math.min(30_000, admitRetryBaseMs * 2 ** admitRetryAttempt);
    admitRetryAttempt++;
    if (admitRetryTimer) clearTimeout(admitRetryTimer);
    admitRetryTimer = setTimeout(() => {
      admitRetryTimer = undefined;
      if (!stopped && ws === socket && socket.readyState === WebSocket.OPEN) {
        void syncActivePeers(socket);
      }
    }, delayMs);
    admitRetryTimer.unref?.();
  }

  async function syncActivePeers(socket: WebSocket): Promise<void> {
    const peers = options.devices.listActiveRelayPeers();
    if (peers.length === 0) {
      if (!stopped && ws === socket && socket.readyState === WebSocket.OPEN) {
        initialPeersSynced = true;
        resolveReadyWaiters(true);
      }
      return;
    }
    let failed = false;
    for (let i = 0; i < peers.length; i += MAX_ADMIT_BATCH_PEERS) {
      const slice = peers.slice(i, i + MAX_ADMIT_BATCH_PEERS);
      try {
        await relayPost('/v1/peers/admit-batch', { peers: slice });
      } catch (err) {
        if (err instanceof Error && err.message === 'RELAY_HTTP_404') {
          // Graceful fallback for older self-hosted relays without batch support.
          for (const peer of slice) {
            try {
              await relayPost('/v1/peers/admit', { deviceId: peer.deviceId, tokenHash: peer.tokenHash });
            } catch (singleErr) {
              failed = true;
              relayLog.warn('Failed to admit single relay peer on fallback', {
                origin: relayOrigin,
                deviceId: peer.deviceId,
                error: singleErr instanceof Error ? singleErr.message : String(singleErr),
              });
            }
          }
        } else {
          failed = true;
          relayLog.warn('Failed to sync active relay peers batch', {
            origin: relayOrigin,
            count: slice.length,
            attempt: admitRetryAttempt + 1,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    if (failed) {
      scheduleAdmitRetry(socket);
    } else {
      admitRetryAttempt = 0;
      if (!stopped && ws === socket && socket.readyState === WebSocket.OPEN) {
        initialPeersSynced = true;
        resolveReadyWaiters(true);
      }
    }
  }

  function openWebSocket(proxyUrl?: string): void {
    if (stopped) return;
    const startedAt = now();
    const usedProxy = Boolean(proxyUrl);
    const agent = proxyUrl
      ? createRelayProxyAgent(proxyUrl, options.relayWsUrl, { spkiPin: options.relaySpkiPin })
      : options.relaySpkiPin
        ? createPinnedTlsAgent(options.relaySpkiPin)
        : undefined;
    wsAgent?.destroy();
    wsAgent = agent;
    const socket = new WebSocket(options.relayWsUrl, {
      headers: { authorization: `Bearer ${options.hostToken}` },
      ...(agent ? { agent } : {}),
    });
    ws = socket;
    missedHeartbeats = 0;

    if (handshakeTimeoutMs > 0) {
      handshakeTimer = setTimeout(() => {
        handshakeTimer = undefined;
        if (ws !== socket || socket.readyState === WebSocket.OPEN) return;
        relayLog.warn('Relay WebSocket handshake timed out', {
          origin: relayOrigin,
          timeoutMs: handshakeTimeoutMs,
          attempt,
          viaProxy: usedProxy,
        });
        if (options.getProxyMode?.() === 'auto') {
          autoUseSystemProxy = !usedProxy;
        }
        options.onHandshakeTimeout?.();
        setStatus('error');
        if (wsAgent === agent) {
          wsAgent = undefined;
        }
        agent?.destroy();
        try {
          socket.terminate();
        } catch {
          socket.close();
        }
      }, handshakeTimeoutMs);
      handshakeTimer.unref?.();
    }

    socket.on('open', () => {
      if (ws !== socket) return;
      if (handshakeTimer) {
        clearTimeout(handshakeTimer);
        handshakeTimer = undefined;
      }
      connectedAt = now();
      missedHeartbeats = 0;
      admitRetryAttempt = 0;
      clearPeerGraceTimer();

      if (stableResetMs <= 0) {
        attempt = 0;
      } else {
        stableTimer = setTimeout(() => {
          stableTimer = undefined;
          if (ws === socket && socket.readyState === WebSocket.OPEN) {
            attempt = 0;
          }
        }, stableResetMs);
        stableTimer.unref?.();
      }

      relayLog.info('Relay WebSocket connected', {
        origin: relayOrigin,
        handshakeMs: Math.max(0, connectedAt - startedAt),
        preservedPeers: peerRunners.size,
        viaProxy: usedProxy,
      });

      setStatus('online');
      flushBufferedPeerFrames();

      // Sync active paired devices' SHA-256 relay token hashes so LAN-paired or
      // post-restart devices can roam seamlessly onto the relay without re-pairing.
      void syncActivePeers(socket);

      if (pingIntervalMs > 0) {
        pingTimer = setInterval(() => {
          if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
          if (pongMissLimit > 0 && missedHeartbeats >= pongMissLimit) {
            relayLog.warn('Relay heartbeat timed out; terminating zombie socket', {
              origin: relayOrigin,
              missedHeartbeats,
              uptimeMs: connectedAt > 0 ? Math.max(0, now() - connectedAt) : 0,
            });
            setStatus('error');
            try {
              socket.terminate();
            } catch {
              socket.close(RELAY_CLOSE_HEARTBEAT_TIMEOUT, 'heartbeat_timeout');
            }
            return;
          }
          missedHeartbeats++;
          // Canonical static keepalive frame matches Cloudflare DO `setWebSocketAutoResponse`
          // so idle hosts stay hibernated with zero isolate wakeups.
          try {
            socket.send(RELAY_PING_FRAME);
          } catch {
            // Close handler drives recovery.
          }
        }, pingIntervalMs);
        pingTimer.unref?.();
      }
    });

    socket.on('message', (raw) => {
      // Any valid inbound frame proves the socket path is alive.
      missedHeartbeats = 0;
      if (resumeProbeTimer) {
        clearTimeout(resumeProbeTimer);
        resumeProbeTimer = undefined;
      }
      let env: RelayEnvelope;
      try {
        env = JSON.parse(raw.toString('utf8')) as RelayEnvelope;
      } catch {
        return;
      }

      if (env.kind === 'registered') {
        const pendingCount = env.payload?.pendingWebhookCount;
        if (typeof pendingCount === 'number' && pendingCount > 0) {
          options.onWebhookPendingDetected?.(pendingCount);
        }
        return;
      }

      if (env.kind === 'webhook.deliver' && env.payload) {
        const deliveryId = typeof env.payload.deliveryId === 'string' ? env.payload.deliveryId : '';
        const endpointId = typeof env.payload.endpointId === 'string' ? env.payload.endpointId : '';
        const relayReceivedAt =
          typeof env.payload.relayReceivedAt === 'number' && Number.isFinite(env.payload.relayReceivedAt)
            ? env.payload.relayReceivedAt
            : now();
        const replyDeadlineMs =
          typeof env.payload.replyDeadlineMs === 'number' && Number.isFinite(env.payload.replyDeadlineMs)
            ? env.payload.replyDeadlineMs
            : 3_500;
        const sealed = env.payload.sealed;
        if (deliveryId && endpointId && isValidSealedWebhookEnvelope(sealed) && options.onWebhookDeliver) {
          void Promise.resolve(
            options.onWebhookDeliver({ deliveryId, endpointId, relayReceivedAt, replyDeadlineMs, sealed }),
          )
            .then((reply) => {
              if (reply && ws === socket && socket.readyState === WebSocket.OPEN) {
                socket.send(
                  JSON.stringify({
                    v: 1,
                    kind: 'webhook.reply',
                    payload: reply as unknown as Record<string, unknown>,
                  } satisfies RelayEnvelope),
                );
              }
            })
            .catch((err) => {
              relayLog.warn('Failed to process live relay webhook delivery', {
                origin: relayOrigin,
                deliveryId,
                error: err instanceof Error ? err.message : String(err),
              });
            });
        }
        return;
      }

      if (env.kind === 'webhook.quota' && env.payload) {
        const dailyUsed = typeof env.payload.dailyUsed === 'number' ? env.payload.dailyUsed : 0;
        const dailyLimit = typeof env.payload.dailyLimit === 'number' ? env.payload.dailyLimit : 0;
        const resetAt = typeof env.payload.resetAt === 'number' ? env.payload.resetAt : 0;
        options.onWebhookQuotaExhausted?.({ dailyUsed, dailyLimit, resetAt });
        return;
      }

      if (env.kind === 'presence' && env.payload?.event === 'pair.submitted' && env.payload.request) {
        void options.onPairSubmitted?.(
          env.payload.request as Parameters<NonNullable<HostRelayClientOptions['onPairSubmitted']>>[0],
        );
        return;
      }

      if (env.kind === 'presence' && typeof env.payload?.peerId === 'string' && env.payload.online === false) {
        const peer = peerRunners.get(env.payload.peerId);
        if (peer) {
          const safeDeviceId = parseLoggableDeviceId(env.payload.peerId);
          const safeReason = sanitizeLogReason(env.payload.reason);
          relayLog.info('Relay peer went offline', {
            origin: relayOrigin,
            ...(safeDeviceId ? { deviceId: safeDeviceId } : {}),
            ...(safeReason ? { reason: safeReason } : {}),
          });
          peer.close(1001, 'peer_offline');
        }
        return;
      }

      if (env.kind === 'error') {
        const errCode = typeof env.payload?.code === 'string' ? env.payload.code : 'UNKNOWN';
        if (errCode === 'PEER_OFFLINE' && typeof env.to === 'string' && env.to) {
          // Immediately close stale peer runner to stop streaming delta/event storms to an offline peer.
          const stalePeer = peerRunners.get(env.to);
          if (stalePeer) {
            peerRunners.delete(env.to);
            stalePeer.close(1001, 'peer_offline');
          }
          const ts = now();
          const lastWarn = peerOfflineWarnAt.get(env.to) ?? 0;
          if (ts - lastWarn < PEER_OFFLINE_LOG_COOLDOWN_MS) {
            return;
          }
          peerOfflineWarnAt.set(env.to, ts);
        }
        relayLog.warn('Relay returned error envelope to host', {
          origin: relayOrigin,
          code: errCode,
          to: env.to,
          maxBytes: typeof env.payload?.maxBytes === 'number' ? env.payload.maxBytes : undefined,
        });
        return;
      }

      if (env.kind === 'forward' && typeof env.from === 'string' && typeof env.ciphertext === 'string') {
        // When a mobile peer rapidly reconnects (e.g. Wi-Fi <-> 5G handoff or 4409 replacement),
        // a fresh `e2ee.client.init` may arrive before the previous socket's offline presence frame.
        // Tear down any stale runner so the new session gets a clean scheduler and cipher state.
        if (env.ciphertext.includes('"e2ee.client.init"')) {
          const stale = peerRunners.get(env.from);
          if (stale) {
            peerRunners.delete(env.from);
            stale.close(1000, 'replaced_by_new_handshake');
          }
        }
        const peer = ensurePeerRunner(env.from);
        peer.deliver(env.ciphertext);
      }
    });

    socket.on('unexpected-response', (_req, res) => {
      res.resume();
      if (ws !== socket) return;
      const statusCode = res.statusCode ?? 0;
      if (statusCode === 429) {
        const rawRetry = res.headers['retry-after'];
        const headerVal = Array.isArray(rawRetry) ? rawRetry[0] : rawRetry;
        const retryMs = parseRetryAfterMs(headerVal ?? null, now()) ?? 5_000;
        retryAfterUntil = Math.max(retryAfterUntil, now() + Math.min(retryMs, 10 * 60 * 1000));
        relayLog.warn('Relay WebSocket upgrade rate limited', {
          origin: relayOrigin,
          viaProxy: usedProxy,
          retryAfterMs: retryMs,
        });
      } else {
        relayLog.warn('Relay WebSocket unexpected HTTP response', {
          origin: relayOrigin,
          viaProxy: usedProxy,
          statusCode,
        });
        if (statusCode === 401 || statusCode === 403) {
          resolveReadyWaiters(false);
        }
      }
      setStatus('error');
      clearSocketTimers();
      ws = undefined;
      if (wsAgent === agent) {
        wsAgent = undefined;
      }
      agent?.destroy();
      try {
        socket.terminate();
      } catch {
        socket.close();
      }
      if (!stopped) {
        scheduleReconnect(statusCode === 429 ? 5_000 : 0);
      }
    });

    socket.on('error', (err) => {
      if (ws === socket) {
        relayLog.warn('Relay WebSocket error', {
          origin: relayOrigin,
          viaProxy: usedProxy,
          error: err instanceof Error ? err.message : String(err),
        });
        if (connectedAt === 0 && options.getProxyMode?.() === 'auto') {
          autoUseSystemProxy = !usedProxy;
        }
        setStatus('error');
      }
    });

    socket.on('close', (code, rawReason) => {
      if (ws !== socket) return;
      clearSocketTimers();
      ws = undefined;
      const reason = Buffer.isBuffer(rawReason) ? rawReason.toString('utf8') : String(rawReason ?? '');
      const uptimeMs = connectedAt > 0 ? Math.max(0, now() - connectedAt) : 0;
      connectedAt = 0;

      relayLog.info('Relay WebSocket closed', {
        origin: relayOrigin,
        code,
        reason: reason || undefined,
        uptimeMs,
        stopped,
        activePeers: peerRunners.size,
      });

      if (!stopped) {
        if (uptimeMs > 0) {
          options.onUnexpectedDisconnect?.({ uptimeMs, code, reason });
        }
        const congested = code === RELAY_CLOSE_TOO_MANY_CONNECTIONS || code === RELAY_CLOSE_CONGESTED;
        if (peerGraceMs > 0 && peerRunners.size > 0 && !congested) {
          if (!peerGraceTimer) {
            peerGraceTimer = setTimeout(() => {
              peerGraceTimer = undefined;
              if (!ws || ws.readyState !== WebSocket.OPEN) {
                relayLog.warn('Relay reconnect grace expired; closing active peer sessions', {
                  origin: relayOrigin,
                  closedPeers: peerRunners.size,
                });
                teardownAllPeers(1001, 'relay_disconnected');
              }
            }, peerGraceMs);
            peerGraceTimer.unref?.();
          }
        } else {
          teardownAllPeers(1001, 'relay_disconnected');
        }
        scheduleReconnect(congested ? 5_000 : 0);
      } else {
        teardownAllPeers(1001, 'relay_disconnected');
        setStatus('stopped');
      }
    });
  }

  function connectOnce(): void {
    if (stopped) return;
    const seq = ++connectSeq;
    clearSocketTimers();
    setStatus('connecting');
    const proxyMode = options.getProxyMode?.() ?? 'direct';
    let targetIsPrivate = false;
    try {
      targetIsPrivate = isPrivateOrLoopbackHost(new URL(options.relayWsUrl).hostname);
    } catch {
      targetIsPrivate = false;
    }
    const shouldResolveProxy =
      !targetIsPrivate && (proxyMode === 'system' || (proxyMode === 'auto' && autoUseSystemProxy));
    if (!shouldResolveProxy) {
      openWebSocket(undefined);
      return;
    }
    const resolver = options.resolveSystemProxy ?? ((url: string) => resolveSystemProxyForUrl(url));
    void resolver(options.relayWsUrl)
      .catch(() => undefined)
      .then((proxyUrl) => {
        if (stopped || seq !== connectSeq) return;
        openWebSocket(proxyUrl);
      });
  }

  async function resolveControlProxyUrl(forceSystemProxy = false): Promise<string | undefined> {
    const proxyMode = options.getProxyMode?.() ?? 'direct';
    let targetIsPrivate = false;
    try {
      targetIsPrivate = isPrivateOrLoopbackHost(new URL(options.relayHttpUrl).hostname);
    } catch {
      targetIsPrivate = false;
    }
    if (targetIsPrivate) return undefined;
    const shouldResolve = proxyMode === 'system' || (proxyMode === 'auto' && (forceSystemProxy || autoUseSystemProxy));
    if (!shouldResolve) return undefined;
    const resolver = options.resolveSystemProxy ?? ((url: string) => resolveSystemProxyForUrl(url));
    return resolver(options.relayHttpUrl).catch(() => undefined);
  }

  async function fetchRelayHttpWithProxyFallback(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    pathname: string,
    headers?: Record<string, string>,
    serializedBody?: string,
  ): Promise<Awaited<ReturnType<typeof performRelayHttpRequest>>> {
    const targetUrl = new URL(pathname, options.relayHttpUrl);
    const initialProxyUrl = await resolveControlProxyUrl(false);

    try {
      return await performRelayHttpRequest({
        url: targetUrl,
        method,
        headers,
        body: serializedBody,
        timeoutMs: controlTimeoutMs,
        proxyUrl: initialProxyUrl,
        ...(options.relaySpkiPin ? { spkiPin: options.relaySpkiPin } : {}),
      });
    } catch (err) {
      if (options.getProxyMode?.() !== 'auto') throw err;
      // In `auto` mode, support bidirectional fallback: direct -> system proxy on stalls,
      // and system proxy -> direct when the proxy was turned off or died.
      if (!initialProxyUrl) {
        const fallbackProxyUrl = await resolveControlProxyUrl(true);
        if (!fallbackProxyUrl) throw err;
        const res = await performRelayHttpRequest({
          url: targetUrl,
          method,
          headers,
          body: serializedBody,
          timeoutMs: controlTimeoutMs,
          proxyUrl: fallbackProxyUrl,
          ...(options.relaySpkiPin ? { spkiPin: options.relaySpkiPin } : {}),
        });
        autoUseSystemProxy = true;
        return res;
      }
      const res = await performRelayHttpRequest({
        url: targetUrl,
        method,
        headers,
        body: serializedBody,
        timeoutMs: controlTimeoutMs,
        ...(options.relaySpkiPin ? { spkiPin: options.relaySpkiPin } : {}),
      });
      autoUseSystemProxy = false;
      return res;
    }
  }

  async function relayRequest<T = Record<string, unknown>>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    pathname: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const headers: Record<string, string> = {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      authorization: `Bearer ${options.hostToken}`,
    };
    const serializedBody = body !== undefined ? JSON.stringify(body) : undefined;
    const res = await fetchRelayHttpWithProxyFallback(method, pathname, headers, serializedBody);

    if (res.status === 429) {
      const retryMs = parseRetryAfterMs(res.getHeader('retry-after'), now()) ?? 5_000;
      retryAfterUntil = Math.max(retryAfterUntil, now() + Math.min(retryMs, 10 * 60 * 1000));
      relayLog.warn('Relay control request rate limited', {
        origin: relayOrigin,
        pathname,
        retryAfterMs: retryMs,
      });
    }
    if (!res.ok) {
      throw new Error(`RELAY_HTTP_${res.status}`);
    }
    try {
      return (await res.json()) as T;
    } catch {
      return {} as T;
    }
  }

  async function relayPost(pathname: string, body: Record<string, unknown>): Promise<void> {
    await relayRequest('POST', pathname, body);
  }

  const getStatus = (): typeof status => status;

  function resetAndClosePeer(deviceId: string, code: number, reason: string): void {
    const peer = peerRunners.get(deviceId);
    if (peer && ws && ws.readyState === WebSocket.OPEN) {
      try {
        const ciphertext = JSON.stringify({ kind: 'session.reset', code, reason });
        ws.send(
          JSON.stringify({ v: 1, kind: 'forward', to: deviceId, lane: 'control', ciphertext } satisfies RelayEnvelope),
        );
      } catch {
        // Best-effort reset hint.
      }
    }
    peer?.close(code, reason);
  }

  return {
    get status() {
      return status;
    },
    start() {
      if (!stopped) return;
      stopped = false;
      attempt = 0;
      connectOnce();
    },
    async waitOnline(timeoutMs = 5_000): Promise<void> {
      if (getStatus() === 'online') return;
      const deadline = Date.now() + timeoutMs;
      while (getStatus() !== 'online' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      if (getStatus() !== 'online') throw new Error('RELAY_CONNECT_TIMEOUT');
    },
    async registerJoinCode(
      joinCodeHash: string,
      ttlMs: number,
      shortCode?: { shardKey: string; lookupHash: string; sealedOffer: string },
    ) {
      await relayPost('/v1/pair/create', {
        joinCodeHash,
        ttlMs,
        ...(shortCode
          ? {
              shortCodeShardKey: shortCode.shardKey,
              shortCodeLookupHash: shortCode.lookupHash,
              sealedOffer: shortCode.sealedOffer,
            }
          : {}),
      });
    },
    async cancelJoinCode(joinCodeHash: string) {
      await relayPost('/v1/pair/cancel', { joinCodeHash });
    },
    async revealHostNonce(requestId: string, hostNonce: string) {
      await relayPost('/v1/pair/reveal', { requestId, hostNonce });
    },
    async decidePairing(requestId: string, approve: boolean, cert?: DeviceCert, relayToken?: string) {
      await relayPost('/v1/pair/decide', {
        requestId,
        approve,
        ...(cert ? { cert } : {}),
        ...(relayToken ? { relayToken } : {}),
      });
    },
    disconnectDevice(deviceId: string, code = 4401, reason = 'disabled') {
      resetAndClosePeer(deviceId, code, reason);
    },
    disconnectAll(code = 1000, reason = 'host_closed') {
      teardownAllPeers(code, reason);
    },
    async admitPeer(deviceId: string, tokenHash: string) {
      await relayPost('/v1/peers/admit', { deviceId, tokenHash });
    },
    schedulePeerSync() {
      if (stopped || !ws || ws.readyState !== WebSocket.OPEN) return;
      admitRetryAttempt = 0;
      scheduleAdmitRetry(ws);
    },
    probeOrReconnect(reason = 'network_resume', probeTimeoutMs = DEFAULT_RESUME_PROBE_TIMEOUT_MS) {
      if (stopped) return;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        // Invalidate any in-flight async proxy resolution and detach stale CONNECTING/CLOSING sockets
        // before reconnecting so delayed close events cannot race or overwrite the fresh connection.
        connectSeq++;
        if (ws) {
          const stale = ws;
          const staleAgent = wsAgent;
          ws = undefined;
          wsAgent = undefined;
          clearSocketTimers();
          staleAgent?.destroy();
          try {
            stale.terminate();
          } catch {
            stale.close();
          }
        }
        const remainingCooldownMs = retryAfterUntil - now();
        if (remainingCooldownMs > 0) {
          if (!reconnectTimer) {
            reconnectTimer = setTimeout(() => {
              reconnectTimer = undefined;
              connectOnce();
            }, remainingCooldownMs);
            reconnectTimer.unref?.();
          }
          return;
        }
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = undefined;
        }
        attempt = 0;
        connectOnce();
        return;
      }
      if (resumeProbeTimer) return;
      const activeSocket = ws;
      resumeProbeTimer = setTimeout(() => {
        resumeProbeTimer = undefined;
        if (stopped || ws !== activeSocket || activeSocket.readyState !== WebSocket.OPEN) return;
        relayLog.warn('Relay resume liveness probe timed out; terminating stale socket', {
          origin: relayOrigin,
          reason,
          timeoutMs: probeTimeoutMs,
          uptimeMs: connectedAt > 0 ? Math.max(0, now() - connectedAt) : 0,
        });
        setStatus('error');
        try {
          activeSocket.terminate();
        } catch {
          activeSocket.close(RELAY_CLOSE_HEARTBEAT_TIMEOUT, 'resume_probe_timeout');
        }
      }, probeTimeoutMs);
      resumeProbeTimer.unref?.();
      try {
        activeSocket.send(RELAY_PING_FRAME);
      } catch {
        clearTimeout(resumeProbeTimer);
        resumeProbeTimer = undefined;
        try {
          activeSocket.terminate();
        } catch {
          activeSocket.close(RELAY_CLOSE_HEARTBEAT_TIMEOUT, 'resume_probe_send_failed');
        }
      }
    },
    async revokeDevice(deviceId: string) {
      peerRunners.get(deviceId)?.close(4410, 'revoked');
      await relayPost('/v1/peers/revoke', { deviceId }).catch((err) => {
        relayLog.warn('Failed to revoke peer on relay', {
          origin: relayOrigin,
          deviceId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    },
    async probeCapabilities(): Promise<string[]> {
      try {
        const res = await fetchRelayHttpWithProxyFallback('GET', '/v1/info');
        if (!res.ok) return [];
        const compat = evaluateRelayInfoCompatibility(await res.json());
        return compat.compatible ? compat.capabilities : [];
      } catch {
        return [];
      }
    },
    async registerWebhookSealKey(proof: WebhookSealKeyProof): Promise<boolean> {
      try {
        await relayRequest('PUT', '/v1/webhooks/seal-key', proof as unknown as Record<string, unknown>);
        return true;
      } catch (err) {
        if (err instanceof Error && err.message === 'RELAY_HTTP_404') return false;
        throw err;
      }
    },
    async syncWebhookEndpoints(
      endpoints: readonly WebhookEndpointSyncEntry[],
    ): Promise<{ synced: number; updated: number; limits?: WebhookRelayLimits } | null> {
      try {
        return await relayRequest<{ synced: number; updated: number; limits?: WebhookRelayLimits }>(
          'POST',
          '/v1/webhooks/endpoints/sync',
          { endpoints },
        );
      } catch (err) {
        if (err instanceof Error && err.message === 'RELAY_HTTP_404') return null;
        throw err;
      }
    },
    async deleteWebhookEndpoint(endpointId: string): Promise<void> {
      try {
        await relayRequest('DELETE', `/v1/webhooks/endpoints/${encodeURIComponent(endpointId)}`);
      } catch (err) {
        if (err instanceof Error && err.message === 'RELAY_HTTP_404') return;
        throw err;
      }
    },
    async fetchPendingWebhooks(limit = 20): Promise<{
      items: WebhookPendingDelivery[];
      remaining: number;
      droppedSinceLastDrain: number;
      dailyUsed: number;
      dailyLimit: number;
      dailyResetAt: number;
    } | null> {
      try {
        return await relayRequest('GET', `/v1/webhooks/pending?limit=${Math.max(1, Math.min(50, limit))}`);
      } catch (err) {
        if (err instanceof Error && err.message === 'RELAY_HTTP_404') return null;
        throw err;
      }
    },
    async ackWebhooks(deliveryIds: readonly string[]): Promise<number> {
      if (deliveryIds.length === 0) return 0;
      const res = await relayRequest<{ acked?: number }>('POST', '/v1/webhooks/ack', { deliveryIds });
      return typeof res.acked === 'number' ? res.acked : 0;
    },
    disconnectPeer(deviceId: string, code = 1000, reason = 'RELAY_MIGRATED') {
      resetAndClosePeer(deviceId, code, reason);
    },
    waitUntilReadyAndAdmitted(timeoutMs = 8_000): Promise<boolean> {
      if (stopped) return Promise.resolve(false);
      if (ws && ws.readyState === WebSocket.OPEN && initialPeersSynced) {
        return Promise.resolve(true);
      }
      return new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          readyWaiters.delete(finish);
          resolve(ok);
        };
        readyWaiters.add(finish);
        const timer = setTimeout(() => finish(false), Math.max(200, timeoutMs));
        timer.unref?.();
      });
    },
    activeDeviceIds(): string[] {
      const ids: string[] = [];
      for (const [id, entry] of peerRunners) {
        if (entry.runner.authenticated) ids.push(id);
      }
      return ids;
    },
    close() {
      stopped = true;
      initialPeersSynced = false;
      resolveReadyWaiters(false);
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      clearSocketTimers();
      const activePeers = peerRunners.size;
      const uptimeMs = connectedAt > 0 ? Math.max(0, now() - connectedAt) : 0;
      connectedAt = 0;
      teardownAllPeers(1000, 'host_closed');
      if (ws) {
        relayLog.info('Relay WebSocket closed', {
          origin: relayOrigin,
          code: 1000,
          reason: 'host_stopped',
          uptimeMs,
          stopped: true,
          activePeers,
        });
        ws.close(1000, 'host_stopped');
        ws = undefined;
      }
      wsAgent?.destroy();
      wsAgent = undefined;
      connectSeq++;
      setStatus('stopped');
    },
  };
}

export type HostRelayClient = ReturnType<typeof createHostRelayClient>;
