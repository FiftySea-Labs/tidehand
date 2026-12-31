import { buildDirectWsUrl, RemoteProtocolError, type RemoteLane, type TransportLink } from '@tidehand/remote-protocol';
import type { WebSocketFactory, WebSocketLike } from './types';

const LAN_PING_FRAME = '{"kind":"ping"}';
const LAN_PONG_FRAME = '{"kind":"pong"}';
const DEFAULT_LAN_HEARTBEAT_MS = 15_000;
const DEFAULT_LAN_PONG_MISS_LIMIT = 2;
const LAN_CLOSE_HEARTBEAT_TIMEOUT = 4000;

export interface DirectTransportLink extends TransportLink {
  readonly mode: 'lan' | 'overlay';
  readonly endpoint: string;
  readonly supportsFastProbe: boolean;
  probeAlive(timeoutMs?: number): Promise<boolean>;
  setHeartbeatPaused(paused: boolean): void;
}

export interface CreateLanTransportLinkOptions {
  lanHint: string;
  /** Route classification: `'lan'` for physical LAN or `'overlay'` for virtual LAN (Tailscale / WireGuard / custom). */
  mode?: 'lan' | 'overlay';
  connectTimeoutMs?: number;
  /** Interval for optional LAN ping frames (default 15s; 0 disables). */
  heartbeatIntervalMs?: number;
  /** Consecutive missed heartbeats before closing once peer pong support is observed (default 2). */
  pongMissLimit?: number;
  signal?: AbortSignal;
  createSocket?: WebSocketFactory;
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
 * Direct LAN WebSocket TransportLink connecting to a TideHand host `/v1/lan` endpoint (M02 / M19).
 * Sends lightweight `{"kind":"ping"}` frames every 15s and activates zombie-socket timeout
 * detection automatically once the host acknowledges with `{"kind":"pong"}` (100% compatible
 * with older hosts that ignore unknown packet kinds).
 */
export async function createLanTransportLink(options: CreateLanTransportLinkOptions): Promise<DirectTransportLink> {
  if (options.signal?.aborted) {
    throw new RemoteProtocolError('TRANSPORT_ABORTED');
  }

  const mode = options.mode ?? 'lan';
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_LAN_HEARTBEAT_MS;
  const pongMissLimit = options.pongMissLimit ?? DEFAULT_LAN_PONG_MISS_LIMIT;

  let wsUrl: string;
  try {
    wsUrl = buildDirectWsUrl(options.lanHint);
  } catch {
    throw new RemoteProtocolError('LAN_CONNECT_ERROR', { endpoint: options.lanHint });
  }
  const factory: WebSocketFactory = options.createSocket ?? ((url) => new WebSocket(url) as unknown as WebSocketLike);
  const ws = factory(wsUrl);

  const openListeners = new Set<() => void>();
  const frameListeners = new Set<(data: string) => void>();
  const drainListeners = new Set<() => void>();
  const closeListeners = new Set<(code: number, reason: string) => void>();
  const pendingProbeWaiters = new Set<(alive: boolean) => void>();
  let closed = false;
  let peerSupportsPong = false;
  let heartbeatPaused = false;
  let missedHeartbeats = 0;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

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
      if (peerSupportsPong && pongMissLimit > 0 && missedHeartbeats >= pongMissLimit) {
        ws.close(LAN_CLOSE_HEARTBEAT_TIMEOUT, 'lan_heartbeat_timeout');
        emitClose(LAN_CLOSE_HEARTBEAT_TIMEOUT, 'lan_heartbeat_timeout');
        return;
      }
      if (peerSupportsPong) {
        missedHeartbeats++;
      }
      try {
        ws.send(LAN_PING_FRAME);
      } catch {
        // Close handler drives recovery.
      }
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();
  }

  function emitClose(code: number, reason: string): void {
    if (closed) return;
    closed = true;
    clearHeartbeat();
    flushProbeWaiters(false);
    for (const fn of closeListeners) fn(code, reason);
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const timeoutMs = options.connectTimeoutMs ?? 3_000;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      ws.close(1000, 'lan_timeout');
      reject(new RemoteProtocolError('LAN_CONNECT_TIMEOUT'));
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.close(1000, 'aborted');
      reject(new RemoteProtocolError('TRANSPORT_ABORTED'));
    };

    const cleanupAbort = () => {
      options.signal?.removeEventListener('abort', onAbort);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    ws.onopen = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupAbort();
      missedHeartbeats = 0;
      startHeartbeat();
      for (const fn of openListeners) fn();
      resolve();
    };

    ws.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupAbort();
      reject(new RemoteProtocolError('LAN_CONNECT_ERROR'));
    };

    ws.onclose = (ev) => {
      const code = typeof ev?.code === 'number' ? ev.code : 1006;
      const reason = typeof ev?.reason === 'string' ? ev.reason : '';
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        cleanupAbort();
        reject(new RemoteProtocolError('LAN_CLOSED', { code, reason }));
        return;
      }
      emitClose(code, reason);
    };

    ws.onmessage = (ev) => {
      const text = readSocketText(ev?.data);
      if (!text) return;
      missedHeartbeats = 0;
      if (text === LAN_PONG_FRAME) {
        peerSupportsPong = true;
        flushProbeWaiters(true);
        return;
      }
      flushProbeWaiters(true);
      for (const fn of frameListeners) fn(text);
    };
  });

  return {
    mode,
    endpoint: options.lanHint,
    get supportsFastProbe() {
      return peerSupportsPong;
    },
    send(_lane: RemoteLane, data: string) {
      if (closed || ws.readyState !== 1) throw new Error('WS_NOT_OPEN');
      ws.send(data);
      if (ws.bufferedAmount === 0) {
        for (const fn of drainListeners) fn();
      }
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
          ws.send(LAN_PING_FRAME);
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
      clearHeartbeat();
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
