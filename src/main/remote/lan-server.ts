import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import {
  isLoopbackHost,
  WS_MAX_PAYLOAD_BYTES,
  type DeviceCert,
  type RemoteLane,
  type TransportLink,
} from '@tidehand/remote-protocol';
import { RelayHttpError, RelayPairingExchange, RelayPeerStore } from '@tidehand/remote-relay';
import WebSocket, { WebSocketServer } from 'ws';
import { createLogger } from '../diagnostics/logger';
import { handleLocalHttpWebhookRequest } from '../platform/webhook-http';
import type { RemoteDeviceStore } from './devices';
import type { RemoteGateway } from './gateway';
import type { HostIdentity } from './identity';
import { classifyDirectPeerRoute } from './overlay-network';
import { attachHostSessionRunner, type HostSessionRunner } from './session-runner';

const lanServerLog = createLogger('remote:lan');

const POLL_TOKEN_HEADER = 'x-tidehand-poll-token';
const MAX_HTTP_BODY_BYTES = 64 * 1024;
export const DEFAULT_PREFERRED_LAN_PORT = 49218;

export interface LanServerOptions {
  /** Preserve verified LAN hints when the default port is occupied. */
  preferredPort?: number;
  host?: string;
  port?: number;
  advertiseMdns?: boolean;
  /**
   * When true, honors `X-Forwarded-For` / `X-Forwarded-Proto` headers strictly from
   * trusted reverse proxies (loopback by default, or `trustedProxyCidrs` when configured).
   */
  trustProxy?: boolean;
  /**
   * Optional list of trusted reverse-proxy IPs or IPv4/IPv6 CIDRs (e.g. `['127.0.0.0/8', '172.16.0.0/12']`).
   * Only active when `trustProxy` is true; defaults to loopback-only when omitted.
   */
  trustedProxyCidrs?: readonly string[];
  getIdentity: () => Promise<HostIdentity>;
  devices: RemoteDeviceStore;
  gateway: RemoteGateway;
  onLanPairSubmitted: (submission: {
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
  /** Optional provider returning active virtual overlay IPs (e.g. EasyTier / WireGuard) for inbound route classification. */
  getKnownOverlayAddresses?: () => readonly string[];
  onConnectionChange?: () => void;
  dispatchWebhook?: (input: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;
  now?: () => number;
}

export const LAN_PING_FRAME = '{"kind":"ping"}';
export const LAN_PONG_FRAME = '{"kind":"pong"}';

export function wrapWsAsTransportLink(ws: WebSocket, mode: 'lan' | 'overlay' | 'relay'): TransportLink {
  const openListeners = new Set<() => void>();
  const frameListeners = new Set<(data: string) => void>();
  const drainListeners = new Set<() => void>();
  const closeListeners = new Set<(code: number, reason: string) => void>();

  ws.on('open', () => {
    for (const fn of openListeners) fn();
  });
  ws.on('message', (raw) => {
    const text = raw.toString('utf8');
    if ((mode === 'lan' || mode === 'overlay') && text === LAN_PING_FRAME) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(LAN_PONG_FRAME);
      }
      return;
    }
    for (const fn of frameListeners) fn(text);
  });
  ws.on('close', (code, reason) => {
    const text = reason.toString('utf8');
    for (const fn of closeListeners) fn(code, text);
  });

  return {
    mode,
    send(_lane: RemoteLane, data: string) {
      if (ws.readyState !== WebSocket.OPEN) throw new Error('WS_NOT_OPEN');
      ws.send(data, () => {
        if (ws.bufferedAmount === 0) {
          for (const fn of drainListeners) fn();
        }
      });
    },
    bufferedAmount() {
      return ws.bufferedAmount;
    },
    close(code = 1000, reason = '') {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(code, reason);
      }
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

const VIRTUAL_IFACE_RE =
  /^(?:lo|utun|tun|tap|ppp|ipsec|bridge|awdl|llw|anpi|docker|veth|vmnet|vboxnet|tailscale|wg|zt|easytier|et(?=[0-9_-]|$)|feth)/i;

function isPrivateLanIpv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 192 && b === 168) return true;
  if (a === 10) return true;
  if (a === 172 && b! >= 16 && b! <= 31) return true;
  return false;
}

function isExcludedLanIpv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4) return true;
  const [a, b] = parts;
  // Exclude link-local (169.254.x.x), benchmark/proxy TUN (198.18-19.x.x), and CGNAT/Tailscale (100.64-127.x.x).
  if (a === 169 && b === 254) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 100 && b! >= 64 && b! <= 127) return true;
  return false;
}

/**
 * Ranks local IPv4 addresses for LAN direct access, prioritizing physical Wi-Fi /
 * Ethernet RFC1918 interfaces (`en0`, `en1`, `wlan*`, `eth*`) and excluding VPN/TUN/bridge NICs.
 */
export function selectRankedLanIpv4(interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): string[] {
  const scored: Array<{ address: string; priority: number }> = [];
  const seen = new Set<string>();
  for (const [ifaceName, entries] of Object.entries(interfaces)) {
    const isVirtual = VIRTUAL_IFACE_RE.test(ifaceName);
    const isPrimaryPhysical = /^(?:en0|en1|wlan0|wlp|eth0|enp)/i.test(ifaceName);
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (seen.has(entry.address) || isExcludedLanIpv4(entry.address)) continue;
      if (isVirtual) continue;
      seen.add(entry.address);
      const isRfc1918 = isPrivateLanIpv4(entry.address);
      const priority =
        (isPrimaryPhysical ? 100 : 50) + (isRfc1918 ? 20 : 0) + (ifaceName.toLowerCase() === 'en0' ? 10 : 0);
      scored.push({ address: entry.address, priority });
    }
  }
  scored.sort((a, b) => b.priority - a.priority);
  return scored.map((item) => item.address);
}

export function listLocalLanIpv4(): string[] {
  return selectRankedLanIpv4();
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(text)),
    'cache-control': 'no-store',
  });
  res.end(text);
}

async function readRawBody(req: IncomingMessage, maxBytes = 524_288, timeoutMs = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (err?: Error, body?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(body ?? '');
    };
    const timer = setTimeout(() => {
      req.destroy();
      finish(new RelayHttpError(408, 'REQUEST_TIMEOUT'));
    }, timeoutMs);
    req.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        req.destroy();
        finish(new RelayHttpError(413, 'PAYLOAD_TOO_LARGE'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => finish(undefined, Buffer.concat(chunks).toString('utf8')));
    req.on('error', (err) => finish(err instanceof Error ? err : new RelayHttpError(400, 'INVALID_INPUT')));
  });
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_HTTP_BODY_BYTES) throw new RelayHttpError(413, 'PAYLOAD_TOO_LARGE');
    chunks.push(buf);
  }
  if (!chunks.length) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new RelayHttpError(400, 'INVALID_INPUT');
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof RelayHttpError) throw error;
    throw new RelayHttpError(400, 'INVALID_INPUT');
  }
}

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

/**
 * Checks whether a remote peer IP matches the configured trusted reverse-proxy list.
 * Defaults strictly to loopback when `trustedCidrs` is empty or omitted.
 */
export function isTrustedProxyAddress(rawIp: string, trustedCidrs?: readonly string[]): boolean {
  const ip = rawIp
    .trim()
    .replace(/^::ffff:/i, '')
    .toLowerCase();
  if (!ip) return false;
  if (!trustedCidrs || trustedCidrs.length === 0) {
    return isLoopbackHost(ip);
  }
  const ipNum = ipv4ToUint32(ip);
  for (const rawEntry of trustedCidrs) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === 'loopback') {
      if (isLoopbackHost(ip)) return true;
      continue;
    }
    const slash = entry.indexOf('/');
    if (slash < 0) {
      if (entry.replace(/^::ffff:/i, '') === ip) return true;
      continue;
    }
    const base = entry.slice(0, slash).replace(/^::ffff:/i, '');
    const prefix = Number(entry.slice(slash + 1));
    if (!Number.isInteger(prefix) || prefix < 0) continue;
    if (base === '::1' && prefix === 128 && ip === '::1') return true;
    const baseNum = ipv4ToUint32(base);
    if (baseNum !== null && ipNum !== null && prefix <= 32) {
      const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
      if ((ipNum & mask) === (baseNum & mask)) return true;
    }
  }
  return false;
}

/**
 * Extracts the authoritative client IP from a reverse-proxied request by walking
 * `X-Forwarded-For` from **right to left** and skipping trusted proxy hops.
 * This prevents clients from spoofing left-side `X-Forwarded-For` entries to bypass
 * per-IP pairing rate limits.
 */
export function extractEffectiveClientIp(
  rawRemoteAddress: string | undefined,
  forwardedForHeader: string | string[] | undefined,
  options: { trustProxy?: boolean; trustedProxyCidrs?: readonly string[] },
): string {
  const rawSocketIp = (rawRemoteAddress ?? 'lan').trim().replace(/^::ffff:/i, '');
  if (!options.trustProxy || !isTrustedProxyAddress(rawSocketIp, options.trustedProxyCidrs)) {
    return rawSocketIp;
  }
  const headers = Array.isArray(forwardedForHeader)
    ? forwardedForHeader
    : typeof forwardedForHeader === 'string'
      ? [forwardedForHeader]
      : [];
  const hops: string[] = [];
  for (const h of headers) {
    for (const part of h.split(',')) {
      const cleaned = part.trim().replace(/^::ffff:/i, '');
      if (cleaned && cleaned.length <= 64) hops.push(cleaned);
    }
  }
  // Walk right-to-left: the rightmost untrusted IP was appended by our trusted edge proxy.
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = hops[i]!;
    if (!isTrustedProxyAddress(hop, options.trustedProxyCidrs)) {
      return hop;
    }
  }
  return hops[0] ?? rawSocketIp;
}

/**
 * Local LAN direct WebSocket & offline pairing server (M02 + M04).
 * Provides zero-relay encrypted sessions over the local Wi-Fi network and
 * optional macOS Bonjour/mDNS discovery (`_tidehand._tcp.local`).
 */
export async function startHostLanServer(options: LanServerOptions) {
  const now = options.now ?? Date.now;
  const identity = await options.getIdentity();
  const lanPairingStore = new RelayPeerStore();
  const lanPairing = new RelayPairingExchange(lanPairingStore, now, (_hostId, view) => {
    void options.onLanPairSubmitted(view);
  });
  const activeRunners = new Map<HostSessionRunner, 'lan' | 'overlay'>();

  function resolveEffectiveClientIp(req: IncomingMessage): string {
    return extractEffectiveClientIp(req.socket.remoteAddress, req.headers['x-forwarded-for'], {
      trustProxy: options.trustProxy,
      trustedProxyCidrs: options.trustedProxyCidrs,
    });
  }

  function resolveDirectPeerRoute(req: IncomingMessage): 'lan' | 'overlay' {
    const rawSocketIp = (req.socket.remoteAddress ?? '').trim().replace(/^::ffff:/i, '');
    const knownOverlay = options.getKnownOverlayAddresses?.();
    if (options.trustProxy && isTrustedProxyAddress(rawSocketIp, options.trustedProxyCidrs)) {
      const proto = req.headers['x-forwarded-proto'];
      const protoValue = Array.isArray(proto) ? proto[proto.length - 1] : proto;
      if (typeof protoValue === 'string' && protoValue.split(',').pop()?.trim().toLowerCase() === 'https') {
        return 'overlay';
      }
      const forwardedIp = resolveEffectiveClientIp(req);
      if (forwardedIp !== rawSocketIp && !isPrivateLanIpv4(forwardedIp) && !isLoopbackHost(forwardedIp)) {
        return 'overlay';
      }
      return classifyDirectPeerRoute(forwardedIp, knownOverlay);
    }
    return classifyDirectPeerRoute(req.socket.remoteAddress, knownOverlay);
  }

  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://lan.invalid');
    const method = (req.method ?? 'GET').toUpperCase();
    try {
      if (method === 'GET' && url.pathname === '/v1/health') {
        writeJson(res, 200, { ok: true, mode: 'lan', hid: identity.fingerprint });
        return;
      }
      if (method === 'POST' && url.pathname === '/v1/pair/short/resolve') {
        const body = await readJsonBody(req);
        const lookupHash = typeof body.lookupHash === 'string' ? body.lookupHash.trim().toLowerCase() : '';
        const result = lanPairing.resolveShortCode(lookupHash, resolveEffectiveClientIp(req));
        writeJson(res, 200, result);
        return;
      }
      if (method === 'POST' && url.pathname === '/v1/pair/submit') {
        const body = await readJsonBody(req);
        const result = lanPairing.submit(body, resolveEffectiveClientIp(req));
        writeJson(res, 202, result);
        return;
      }
      const pollMatch = /^\/v1\/pair\/poll\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
      if (method === 'GET' && pollMatch) {
        const pollToken =
          typeof req.headers[POLL_TOKEN_HEADER] === 'string' ? req.headers[POLL_TOKEN_HEADER].trim() : '';
        const waitMs = Number(url.searchParams.get('waitMs') ?? '0');
        const afterReveal = url.searchParams.get('afterReveal') === '1';
        const result = await lanPairing.poll(
          pollMatch[1]!,
          pollToken,
          Number.isFinite(waitMs) ? waitMs : 0,
          afterReveal,
        );
        writeJson(res, 200, result);
        return;
      }
      const webhookMatch = /^\/webhooks\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
      if (method === 'POST' && webhookMatch && options.dispatchWebhook) {
        const rawBody = await readRawBody(req, 524_288);
        await handleLocalHttpWebhookRequest({
          req,
          res,
          webhookId: webhookMatch[1]!,
          rawBody,
          waitId: url.searchParams.get('waitId') ?? undefined,
          dispatchWebhook: options.dispatchWebhook,
        });
        return;
      }
      writeJson(res, 404, { error: { code: 'NOT_FOUND' } });
    } catch (error) {
      if (error instanceof RelayHttpError) {
        writeJson(res, error.status, { error: { code: error.code } });
        return;
      }
      writeJson(res, 500, { error: { code: 'INTERNAL_ERROR' } });
    }
  }

  const server: Server = createServer((req, res) => void handleHttp(req, res));
  const wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD_BYTES });

  server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
    socket.on('error', () => undefined);
    const url = new URL(req.url ?? '/', 'http://lan.invalid');
    if (url.pathname !== '/v1/lan') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const peerRoute = resolveDirectPeerRoute(req);
      const link = wrapWsAsTransportLink(ws, peerRoute);
      const runner = attachHostSessionRunner({
        getIdentity: options.getIdentity,
        devices: options.devices,
        gateway: options.gateway,
        link,
        now,
        onAuthenticated: () => options.onConnectionChange?.(),
        onClosed: () => {
          activeRunners.delete(runner);
          options.onConnectionChange?.();
        },
      });
      activeRunners.set(runner, peerRoute);
    });
  });

  const explicitHost = options.host;
  let boundHost = explicitHost ?? '::';
  let dualStackIpv6 = false;

  const listenOnTarget = (port: number, host: string, ipv6Only?: boolean) =>
    new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      if (ipv6Only !== undefined) {
        server.listen({ port, host, ipv6Only }, onListening);
      } else {
        server.listen(port, host, onListening);
      }
    });

  const isIpv6UnavailableError = (err: unknown): boolean => {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT' || code === 'EINVAL';
  };

  const bindPort = async (port: number): Promise<void> => {
    if (explicitHost !== undefined) {
      await listenOnTarget(port, explicitHost, explicitHost === '::' ? false : undefined);
      boundHost = explicitHost;
      dualStackIpv6 = explicitHost === '::';
      return;
    }
    try {
      await listenOnTarget(port, '::', false);
      boundHost = '::';
      dualStackIpv6 = true;
    } catch (err) {
      if (!isIpv6UnavailableError(err)) throw err;
      lanServerLog.info('lan_listen_ipv4_fallback', {
        code: (err as NodeJS.ErrnoException)?.code ?? 'UNKNOWN',
        port,
      });
      await listenOnTarget(port, '0.0.0.0');
      boundHost = '0.0.0.0';
      dualStackIpv6 = false;
    }
  };

  if (options.port !== undefined) {
    await bindPort(options.port);
  } else {
    try {
      await bindPort(options.preferredPort ?? DEFAULT_PREFERRED_LAN_PORT);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EADDRINUSE' && code !== 'EACCES') throw err;
      await bindPort(0);
    }
  }

  const boundPort = (server.address() as AddressInfo).port;
  let mdnsProcess: ChildProcess | undefined;

  if (options.advertiseMdns && process.platform === 'darwin') {
    try {
      // Broadcast only non-sensitive metadata: version, 12-char host fingerprint, and port.
      mdnsProcess = spawn(
        '/usr/bin/dns-sd',
        [
          '-R',
          `th-${identity.fingerprint}`,
          '_tidehand._tcp',
          'local',
          String(boundPort),
          'v=1',
          `hid=${identity.fingerprint}`,
          `p=${boundPort}`,
        ],
        { stdio: 'ignore' },
      );
      mdnsProcess.on('error', () => {
        mdnsProcess = undefined;
      });
    } catch {
      mdnsProcess = undefined;
    }
  }

  const hostForLocalUrl =
    boundHost === '0.0.0.0' || boundHost === '::'
      ? '127.0.0.1'
      : boundHost.includes(':')
        ? `[${boundHost}]`
        : boundHost;
  const computeLanHints = (): string[] => {
    const addrs = listLocalLanIpv4();
    if (addrs.length > 0) return addrs.map((ip) => `${ip}:${boundPort}`);
    return [`${hostForLocalUrl}:${boundPort}`];
  };

  return {
    port: boundPort,
    dualStackIpv6,
    httpUrl: `http://${hostForLocalUrl}:${boundPort}`,
    wsUrl: `ws://${hostForLocalUrl}:${boundPort}/v1/lan`,
    get lanHint(): string {
      return computeLanHints()[0] ?? `127.0.0.1:${boundPort}`;
    },
    getLanHints: computeLanHints,
    registerLanJoinCode(joinCodeHash: string, ttlMs: number, shortCode?: { lookupHash: string; sealedOffer: string }) {
      lanPairing.createJoinCode(identity.hostId, joinCodeHash, ttlMs, shortCode);
    },
    cancelLanJoinCode(joinCodeHash: string) {
      lanPairing.cancelJoinCode(identity.hostId, joinCodeHash);
    },
    revealLanHostNonce(requestId: string, hostNonce: string) {
      lanPairing.revealHostNonce(identity.hostId, requestId, hostNonce);
    },
    decideLanPairing(requestId: string, approve: boolean, cert?: DeviceCert, relayToken?: string) {
      lanPairing.decide(identity.hostId, requestId, approve, cert, relayToken);
    },
    disconnectDevice(deviceId: string, code = 4410, reason = 'revoked') {
      for (const runner of [...activeRunners.keys()]) {
        if (runner.deviceId === deviceId) runner.close(code, reason);
      }
    },
    disconnectAll(code = 1000, reason = 'host_closed') {
      for (const runner of [...activeRunners.keys()]) {
        runner.close(code, reason);
      }
    },
    activeDeviceIds(): string[] {
      const ids: string[] = [];
      for (const runner of activeRunners.keys()) {
        if (runner.authenticated && runner.deviceId) ids.push(runner.deviceId);
      }
      return ids;
    },
    activePeerRoutes(): Array<{ deviceId: string; route: 'lan' | 'overlay' }> {
      const out: Array<{ deviceId: string; route: 'lan' | 'overlay' }> = [];
      for (const [runner, route] of activeRunners.entries()) {
        if (runner.authenticated && runner.deviceId) {
          out.push({ deviceId: runner.deviceId, route });
        }
      }
      return out;
    },
    async close() {
      lanPairing.wakeAll();
      for (const runner of [...activeRunners.keys()]) runner.close(1001, 'lan_server_stopped');
      activeRunners.clear();
      if (mdnsProcess && !mdnsProcess.killed) {
        mdnsProcess.kill('SIGTERM');
        mdnsProcess = undefined;
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export type HostLanServer = Awaited<ReturnType<typeof startHostLanServer>>;
