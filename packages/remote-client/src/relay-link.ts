import {
  RELAY_CLOSE_DEVICE_REMOVED,
  RELAY_PING_FRAME,
  RemoteProtocolError,
  validateRelayBaseUrl,
  type RelayEnvelope,
  type RemoteLane,
  type TransportLink,
} from '@tidehand/remote-protocol';
import type { WebSocketFactory, WebSocketLike } from './types';

const DEFAULT_RELAY_HEARTBEAT_MS = 15_000;
const DEFAULT_PONG_MISS_LIMIT = 2;
const DEFAULT_CONNECT_TIMEOUT_MS = 8_000;
const DEFAULT_HOST_OFFLINE_GRACE_MS = 5_000;
const DEFAULT_RATE_LIMIT_RETRY_AFTER_MS = 15_000;
const RELAY_CLOSE_HEARTBEAT_TIMEOUT = 4000;

export type RelaySocketErrorCategory =
  | 'rate_limited'
  | 'auth_rejected'
  | 'http_upgrade_rejected'
  | 'proxy_or_gateway'
  | 'tls_failed'
  | 'dns_failed'
  | 'timeout'
  | 'network_unreachable'
  | 'transport_error';

export interface RelaySocketErrorClassification {
  category: RelaySocketErrorCategory;
  httpStatus?: number;
  retryAfterMs?: number;
}

function extractSocketErrorMessage(event: unknown): string {
  if (typeof event === 'string') return event;
  if (event instanceof Error) return event.message;
  if (!event || typeof event !== 'object') return '';
  const rec = event as { message?: unknown; error?: unknown };
  if (typeof rec.message === 'string' && rec.message.trim()) return rec.message;
  if (rec.error instanceof Error && rec.error.message.trim()) return rec.error.message;
  if (rec.error && typeof rec.error === 'object' && typeof (rec.error as { message?: unknown }).message === 'string') {
    return (rec.error as { message: string }).message;
  }
  return '';
}

/**
 * Classifies a native WebSocket `onerror` payload into a strictly redacted,
 * bounded category (never leaking relay URLs, tokens, or raw hostnames).
 */
export function classifyRelaySocketError(event: unknown): RelaySocketErrorClassification {
  const raw = extractSocketErrorMessage(event).toLowerCase();
  if (!raw) return { category: 'transport_error' };

  // Strip URLs and IPv6 literal segments before matching 3-digit HTTP status codes
  // so addresses like `[2606:4700:401::1]:443` or `[2606:4700:429::1]:443` never false-positive.
  const scrubbedForStatus = raw
    .replace(/(?:https?|wss?):\/\/\S+/g, ' ')
    .replace(/\[[0-9a-f:.]+\](?::\d+)?/g, ' ')
    .replace(/\b(?:[0-9a-f]{1,4}:){2,}[0-9a-f:.]*\b/g, ' ');

  if (
    /(?:^|\b(?:http(?:\/[0-9.]+)?|status|code|response|returned|got|error)\D{0,12})\b429\b|\b429\b\s+(?:too\s+many|rate)/.test(
      scrubbedForStatus,
    ) ||
    raw.includes('too many requests') ||
    raw.includes('rate limit')
  ) {
    return { category: 'rate_limited', httpStatus: 429, retryAfterMs: DEFAULT_RATE_LIMIT_RETRY_AFTER_MS };
  }
  if (
    /(?:^|\b(?:http(?:\/[0-9.]+)?|status|code|response|returned|got|error)\D{0,12})\b401\b|\b401\b\s+unauthorized/.test(
      scrubbedForStatus,
    ) ||
    raw.includes('unauthorized')
  ) {
    return { category: 'auth_rejected', httpStatus: 401 };
  }
  const proxyStatusMatch =
    /(?:(?:^|\b(?:http(?:\/[0-9.]+)?|status|code|response|returned|got|error)\D{0,12})\b(403|407|502|503|504)\b|\b(403|407|502|503|504)\b\s+(?:forbidden|proxy|bad\s+gateway|service\s+unavailable|gateway\s+timeout))/.exec(
      scrubbedForStatus,
    );
  const matchedProxyStatus = proxyStatusMatch ? Number(proxyStatusMatch[1] ?? proxyStatusMatch[2]) : undefined;
  if (
    matchedProxyStatus !== undefined ||
    raw.includes('proxy') ||
    raw.includes('bad gateway') ||
    raw.includes('service unavailable') ||
    raw.includes('gateway timeout') ||
    raw.includes('forbidden')
  ) {
    return {
      category: 'proxy_or_gateway',
      ...(matchedProxyStatus !== undefined ? { httpStatus: matchedProxyStatus } : {}),
    };
  }
  if (
    raw.includes('tls') ||
    raw.includes('ssl') ||
    raw.includes('certificate') ||
    raw.includes('secure connection') ||
    raw.includes('cert_') ||
    /-120[0-6]\b/.test(raw)
  ) {
    return { category: 'tls_failed' };
  }
  if (
    raw.includes('enotfound') ||
    raw.includes('eai_again') ||
    raw.includes('dns') ||
    raw.includes('cannot find host') ||
    raw.includes('hostname') ||
    /-1003\b/.test(raw)
  ) {
    return { category: 'dns_failed' };
  }
  if (raw.includes('timeout') || raw.includes('timed out') || raw.includes('etimedout') || /-1001\b/.test(raw)) {
    return { category: 'timeout' };
  }
  if (raw.includes('-1011') || raw.includes('bad server response') || raw.includes('unexpected server response')) {
    return { category: 'http_upgrade_rejected' };
  }
  if (
    raw.includes('offline') ||
    raw.includes('enetunreach') ||
    raw.includes('ehostunreach') ||
    raw.includes('econnrefused') ||
    raw.includes('econnreset') ||
    raw.includes('cannot connect') ||
    raw.includes('network connection was lost') ||
    /-100[459]\b/.test(raw)
  ) {
    return { category: 'network_unreachable' };
  }
  return { category: 'transport_error' };
}

export interface RelayTransportLink extends TransportLink {
  readonly hostOnline: boolean;
  probeAlive(timeoutMs?: number): Promise<boolean>;
}

/**
 * Hibernation-friendly standby handle kept open when a relay reports
 * `hostOnline: false`. Static `RELAY_PING_FRAME` keepalives are answered by
 * Cloudflare's edge with zero Durable Object wakeups until the host reconnects
 * and broadcasts `presence { online: true }`.
 */
export interface RelayStandbyHandle {
  onHostOnline(fn: () => void): () => void;
  onClose(fn: (code: number, reason: string) => void): () => void;
  close(code?: number, reason?: string): void;
}

export interface CreateRelayTransportLinkOptions {
  relayUrl: string;
  /** Optional 43-char base64url SHA-256(SPKI) pin for self-signed custom IP:port relays. */
  relayPin?: string;
  relayToken: string;
  hostId: string;
  connectTimeoutMs?: number;
  /** Interval for static `RELAY_PING_FRAME` keepalives (default 20s). */
  heartbeatIntervalMs?: number;
  /** Consecutive heartbeat intervals without any inbound frame before tearing down a zombie socket (default 2). */
  pongMissLimit?: number;
  /**
   * Grace window to keep an active relay socket open across transient
   * `host_offline` blips (e.g. proxy/NAT 300s drops where the host reconnects
   * in ~1s). Explicit sleep/disable reasons still close immediately. Default 5s.
   */
  hostOfflineGraceMs?: number;
  signal?: AbortSignal;
  createSocket?: WebSocketFactory;
  onRetryAfter?: (delayMs: number) => void;
  /**
   * Invoked when the host returns (`presence { online: true }`) within the
   * transient `host_offline` grace window so upper layers can verify session liveness.
   */
  onHostRecovered?: () => void;
  /**
   * When supplied and the relay reports `hostOnline: false`, keeps the
   * authenticated WebSocket open in zero-wakeup standby instead of closing and
   * polling every 30s, passing a standby handle before rejecting `HOST_OFFLINE`
   * with `{ standbyActive: true }`.
   */
  onHostOfflineStandby?: (standby: RelayStandbyHandle) => void;
}

function isImmediateHostOfflineReason(reason: string): boolean {
  return reason === 'host_sleeping' || reason === 'REMOTE_DISABLED' || reason === 'host_closed';
}

/**
 * Converts an HTTP(S)/WS(S) relay base URL into a `/v1/ws?token=...&hostId=...`
 * endpoint compatible with both Node `ws` and React Native WebSocket.
 */
export function buildRelayWsUrl(relayUrl: string, relayToken: string, hostId?: string): string {
  const normalizedBase = validateRelayBaseUrl(relayUrl);
  const parsed = new URL(normalizedBase);
  if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
  else if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
  parsed.pathname = '/v1/ws';
  parsed.search = '';
  parsed.searchParams.set('token', relayToken);
  if (hostId) {
    parsed.searchParams.set('hostId', hostId);
  }
  return parsed.toString();
}

function readSocketText(data: unknown): string {
  if (typeof data === 'string') return data;
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  return '';
}

/**
 * Client TransportLink over the zero-knowledge WebSocket Relay (M02 / M19).
 */
export async function createRelayTransportLink(options: CreateRelayTransportLinkOptions): Promise<RelayTransportLink> {
  if (!options.relayToken) {
    throw new RemoteProtocolError('DEVICE_REVOKED', { reason: 'missing_relay_token' });
  }
  if (options.signal?.aborted) {
    throw new RemoteProtocolError('TRANSPORT_ABORTED');
  }

  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_RELAY_HEARTBEAT_MS;
  const pongMissLimit = options.pongMissLimit ?? DEFAULT_PONG_MISS_LIMIT;
  const hostOfflineGraceMs = options.hostOfflineGraceMs ?? DEFAULT_HOST_OFFLINE_GRACE_MS;

  const wsUrl = buildRelayWsUrl(options.relayUrl, options.relayToken, options.hostId);
  const factory: WebSocketFactory = options.createSocket ?? ((url) => new WebSocket(url) as unknown as WebSocketLike);
  const ws = factory(wsUrl, options.relayPin ? { spkiPin: options.relayPin } : undefined);

  const openListeners = new Set<() => void>();
  const frameListeners = new Set<(data: string) => void>();
  const drainListeners = new Set<() => void>();
  const closeListeners = new Set<(code: number, reason: string) => void>();
  const standbyHostOnlineListeners = new Set<() => void>();
  const standbyCloseListeners = new Set<(code: number, reason: string) => void>();
  const pendingPongs = new Map<string, () => void>();
  const pendingProbeWaiters = new Set<(alive: boolean) => void>();

  let hostOnline = true;
  let closed = false;
  let standbyMode = false;
  let heartbeatPaused = false;
  let missedHeartbeats = 0;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let hostOfflineGraceTimer: ReturnType<typeof setTimeout> | undefined;

  function flushProbeWaiters(alive: boolean): void {
    if (pendingProbeWaiters.size === 0) return;
    const waiters = [...pendingProbeWaiters];
    pendingProbeWaiters.clear();
    for (const done of waiters) done(alive);
  }

  function clearHeartbeat(): void {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  }

  function startHeartbeat(): void {
    clearHeartbeat();
    if (heartbeatPaused || heartbeatIntervalMs <= 0 || closed || ws.readyState !== 1) return;
    heartbeatTimer = setInterval(() => {
      if (closed || heartbeatPaused || ws.readyState !== 1) return;
      if (pongMissLimit > 0 && missedHeartbeats >= pongMissLimit) {
        ws.close(RELAY_CLOSE_HEARTBEAT_TIMEOUT, 'heartbeat_timeout');
        emitClose(RELAY_CLOSE_HEARTBEAT_TIMEOUT, 'heartbeat_timeout');
        return;
      }
      missedHeartbeats++;
      try {
        ws.send(RELAY_PING_FRAME);
      } catch {
        // Close handler drives recovery.
      }
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();
  }

  function clearHostOfflineGrace(): void {
    if (hostOfflineGraceTimer) {
      clearTimeout(hostOfflineGraceTimer);
      hostOfflineGraceTimer = undefined;
    }
  }

  function closeStandbyQuietly(code = 1000, reason = 'standby_closed'): void {
    if (closed) return;
    closed = true;
    standbyMode = false;
    clearHeartbeat();
    clearHostOfflineGrace();
    flushProbeWaiters(false);
    standbyHostOnlineListeners.clear();
    standbyCloseListeners.clear();
    if (ws.readyState === 0 || ws.readyState === 1) {
      ws.close(code, reason);
    }
  }

  function emitClose(code: number, reason: string): void {
    if (closed) return;
    closed = true;
    clearHeartbeat();
    clearHostOfflineGrace();
    pendingPongs.clear();
    flushProbeWaiters(false);
    if (standbyMode) {
      standbyMode = false;
      const listeners = [...standbyCloseListeners];
      standbyHostOnlineListeners.clear();
      standbyCloseListeners.clear();
      for (const fn of listeners) fn(code, reason);
      return;
    }
    for (const fn of closeListeners) fn(code, reason);
  }

  function sendEnvelope(env: RelayEnvelope): void {
    if (closed || ws.readyState !== 1) throw new Error('WS_NOT_OPEN');
    ws.send(JSON.stringify(env));
    if (ws.bufferedAmount === 0) {
      for (const fn of drainListeners) fn();
    }
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const timeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      clearHeartbeat();
      cleanupAbort();
      ws.close(1000, 'connect_timeout');
      reject(new RemoteProtocolError('RELAY_CONNECT_TIMEOUT'));
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearHeartbeat();
      ws.close(1000, 'aborted');
      reject(new RemoteProtocolError('TRANSPORT_ABORTED'));
    };

    const cleanupAbort = () => {
      options.signal?.removeEventListener('abort', onAbort);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    ws.onopen = () => {
      missedHeartbeats = 0;
      startHeartbeat();
    };

    ws.onerror = (ev) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearHeartbeat();
      cleanupAbort();
      const classified = classifyRelaySocketError(ev);
      if (classified.category === 'rate_limited') {
        const retryAfterMs = classified.retryAfterMs ?? DEFAULT_RATE_LIMIT_RETRY_AFTER_MS;
        options.onRetryAfter?.(retryAfterMs);
        reject(new RemoteProtocolError('RATE_LIMITED', { code: 429, reason: 'http_429', retryAfterMs }));
        return;
      }
      reject(
        new RemoteProtocolError('RELAY_CONNECT_ERROR', {
          reason: classified.category,
          ...(classified.httpStatus !== undefined ? { code: classified.httpStatus } : {}),
        }),
      );
    };

    ws.onclose = (ev) => {
      const code = typeof ev?.code === 'number' ? ev.code : 1006;
      const reason = typeof ev?.reason === 'string' ? ev.reason : '';
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        clearHeartbeat();
        cleanupAbort();
        if (code === RELAY_CLOSE_DEVICE_REMOVED || reason === 'DEVICE_REVOKED') {
          reject(new RemoteProtocolError('DEVICE_REVOKED', { code, reason }));
        } else {
          reject(new RemoteProtocolError('RELAY_CLOSED', { code, reason }));
        }
        return;
      }
      emitClose(code, reason);
    };

    ws.onmessage = (ev) => {
      const text = readSocketText(ev?.data);
      if (!text) return;
      // Any inbound frame proves the WebSocket transport path is alive.
      missedHeartbeats = 0;
      let env: RelayEnvelope;
      try {
        env = JSON.parse(text) as RelayEnvelope;
      } catch {
        return;
      }

      if (env.kind === 'registered') {
        hostOnline = env.payload?.hostOnline !== false;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          cleanupAbort();
          if (!hostOnline) {
            if (options.onHostOfflineStandby) {
              // Keep the authenticated socket open in zero-wakeup standby so static
              // pings are answered by Cloudflare's edge without waking the DO until
              // the host reconnects and broadcasts `presence { online: true }`.
              standbyMode = true;
              const standbyHandle: RelayStandbyHandle = {
                onHostOnline(fn) {
                  standbyHostOnlineListeners.add(fn);
                  return () => standbyHostOnlineListeners.delete(fn);
                },
                onClose(fn) {
                  standbyCloseListeners.add(fn);
                  return () => standbyCloseListeners.delete(fn);
                },
                close(code = 1000, reason = 'standby_closed') {
                  closeStandbyQuietly(code, reason);
                },
              };
              options.onHostOfflineStandby(standbyHandle);
              reject(new RemoteProtocolError('HOST_OFFLINE', { standbyActive: true }));
              return;
            }
            ws.close(1001, 'host_offline');
            reject(new RemoteProtocolError('HOST_OFFLINE'));
            return;
          }
          for (const fn of openListeners) fn();
          resolve();
        } else if (hostOnline) {
          flushProbeWaiters(true);
        }
        return;
      }

      if (env.kind === 'pong') {
        if (typeof env.msgId === 'string') {
          const cb = pendingPongs.get(env.msgId);
          if (cb) {
            pendingPongs.delete(env.msgId);
            cb();
          }
        }
        flushProbeWaiters(true);
        return;
      }

      if (env.kind === 'presence' && env.payload?.peerId === options.hostId) {
        const nextOnline = env.payload.online === true;
        if (standbyMode) {
          hostOnline = nextOnline;
          if (hostOnline) {
            const listeners = [...standbyHostOnlineListeners];
            closeStandbyQuietly(1000, 'host_online');
            for (const fn of listeners) fn();
          }
          return;
        }
        if (nextOnline) {
          const wasInGrace = Boolean(hostOfflineGraceTimer);
          clearHostOfflineGrace();
          hostOnline = true;
          flushProbeWaiters(true);
          if (wasInGrace) {
            options.onHostRecovered?.();
          }
          return;
        }
        hostOnline = false;
        const reason =
          typeof env.payload.reason === 'string' && env.payload.reason ? env.payload.reason : 'host_offline';
        if (hostOfflineGraceMs <= 0 || isImmediateHostOfflineReason(reason)) {
          ws.close(1001, reason);
          emitClose(1001, reason);
          return;
        }
        if (!hostOfflineGraceTimer) {
          hostOfflineGraceTimer = setTimeout(() => {
            hostOfflineGraceTimer = undefined;
            if (!closed && !hostOnline) {
              ws.close(1001, reason);
              emitClose(1001, reason);
            }
          }, hostOfflineGraceMs);
          hostOfflineGraceTimer.unref?.();
        }
        return;
      }

      if (standbyMode) {
        return;
      }

      if (env.kind === 'error') {
        const code = typeof env.payload?.code === 'string' ? env.payload.code : '';
        if (code === 'PEER_OFFLINE') {
          hostOnline = false;
          // Reuse the same transient host-offline grace window as `presence { online: false }`
          // so a brief host relay reconnect does not unnecessarily tear down the client link.
          if (hostOfflineGraceMs > 0) {
            if (!hostOfflineGraceTimer) {
              hostOfflineGraceTimer = setTimeout(() => {
                hostOfflineGraceTimer = undefined;
                if (!closed && !hostOnline) {
                  ws.close(1001, 'host_offline');
                  emitClose(1001, 'host_offline');
                }
              }, hostOfflineGraceMs);
              hostOfflineGraceTimer.unref?.();
            }
            return;
          }
          ws.close(1001, 'host_offline');
          emitClose(1001, 'host_offline');
        } else if (code === 'RATE_LIMITED' && typeof env.payload?.retryAfterMs === 'number') {
          options.onRetryAfter?.(env.payload.retryAfterMs);
        }
        return;
      }

      if (env.kind === 'forward' && typeof env.ciphertext === 'string') {
        flushProbeWaiters(true);
        for (const fn of frameListeners) fn(env.ciphertext);
      }
    };
  });

  return {
    mode: 'relay',
    get hostOnline() {
      return hostOnline;
    },
    send(lane: RemoteLane, data: string) {
      sendEnvelope({
        v: 1,
        kind: 'forward',
        to: options.hostId,
        lane,
        ciphertext: data,
      });
    },
    bufferedAmount() {
      return ws.bufferedAmount;
    },
    async probeAlive(timeoutMs = 2_000): Promise<boolean> {
      if (closed || ws.readyState !== 1) return false;
      return new Promise<boolean>((resolve) => {
        const done = (alive: boolean) => {
          clearTimeout(timer);
          pendingProbeWaiters.delete(done);
          resolve(alive);
        };
        const timer = setTimeout(() => done(false), timeoutMs);
        timer.unref?.();
        pendingProbeWaiters.add(done);
        try {
          ws.send(RELAY_PING_FRAME);
        } catch {
          // Send failed on closing socket; treat probe as dead immediately.
          done(false);
        }
      });
    },
    setHeartbeatPaused(paused: boolean) {
      if (paused) {
        heartbeatPaused = true;
        missedHeartbeats = 0;
        clearHeartbeat();
        return;
      }
      if (!heartbeatPaused) return;
      heartbeatPaused = false;
      missedHeartbeats = 0;
      if (!closed && ws.readyState === 1) {
        startHeartbeat();
      }
    },
    close(code = 1000, reason = '') {
      clearHostOfflineGrace();
      if (ws.readyState === 0 || ws.readyState === 1) {
        ws.close(code, reason);
      }
      emitClose(code, reason);
    },
    onOpen(fn) {
      openListeners.add(fn);
      return () => openListeners.delete(fn);
    },
    onFrame(fn) {
      frameListeners.add(fn);
      return () => frameListeners.delete(fn);
    },
    onDrain(fn) {
      drainListeners.add(fn);
      return () => drainListeners.delete(fn);
    },
    onClose(fn) {
      closeListeners.add(fn);
      return () => closeListeners.delete(fn);
    },
  };
}
