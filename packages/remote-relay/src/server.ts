import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import {
  isValidRelayHostId,
  MAX_ADMIT_BATCH_PEERS,
  RELAY_CLOSE_DEVICE_REMOVED,
  RELAY_PROTOCOL_CAPABILITIES,
  RELAY_TOKEN_HASH_PATTERN,
  REMOTE_PROTOCOL_VERSION,
  validatePushDispatchBody,
  verifyHostRegistrationProof,
  WS_MAX_PAYLOAD_BYTES,
  type DeviceCert,
  type RelayEnvelope,
  type SealedPushEnvelope,
} from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import { WebSocketServer } from 'ws';
import { DEFAULT_RELAY_HUB_LIMITS, RelayHub, type RelayHubLimits } from './hub';
import { RelayHttpError, RelayPairingExchange } from './pairing';
import { generateRelayToken, RelayPeerStore, sha256Hex } from './store';

const MAX_HTTP_BODY_BYTES = 64 * 1024;
const POLL_TOKEN_HEADER = 'x-tidehand-poll-token';

export interface RelayPushDispatch {
  hostId: string;
  deviceId: string;
  platform: 'ios' | 'android';
  pushToken: string;
  collapseId: string;
  sealedPayload: SealedPushEnvelope;
  apnsEnvironment?: 'production' | 'development';
}

export interface RelayServerOptions {
  host?: string;
  port?: number;
  dataDir?: string;
  tls?: { cert: string | Buffer; key: string | Buffer };
  limits?: Partial<RelayHubLimits>;
  now?: () => number;
  /** Optional hook used in automated audits to inspect forwarded envelopes. */
  onForwardAudit?: (envelope: RelayEnvelope) => void;
  /** Optional zero-knowledge push forwarding hook (APNs/FCM adapter or test sink). */
  onPushDispatch?: (dispatch: RelayPushDispatch) => Promise<void> | void;
  /** Optional upstream HTTPS webhook for forwarding sealed ciphertext-only push payloads. */
  upstreamPushUrl?: string;
  /** When true, `/v1/hosts/register` requires a valid Ed25519 host registration proof. */
  requireRegisterSignature?: boolean;
}

export interface RelayServerHandle {
  readonly port: number;
  readonly httpUrl: string;
  readonly wsUrl: string;
  readonly store: RelayPeerStore;
  readonly hub: RelayHub;
  readonly pairing: RelayPairingExchange;
  /** Registers or refreshes a Mac host's relay authentication token. */
  registerHost(hostId: string, hostToken?: string): { hostId: string; hostToken: string };
  close(options?: { retire?: boolean }): Promise<void>;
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

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_HTTP_BODY_BYTES) throw new RelayHttpError(413, 'PAYLOAD_TOO_LARGE');
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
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

function bearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  const token = header.slice('Bearer '.length).trim();
  return token || null;
}

/**
 * Starts the single-binary-ready zero-knowledge TideHand WebSocket relay server (M02/M03).
 */
export async function startRelayServer(options: RelayServerOptions = {}): Promise<RelayServerHandle> {
  const now = options.now ?? Date.now;
  const store = new RelayPeerStore(options.dataDir);
  const hub = new RelayHub(store, now, { ...DEFAULT_RELAY_HUB_LIMITS, ...options.limits }, options.onForwardAudit);
  const pairing = new RelayPairingExchange(store, now, (hostId, view) => {
    hub.notifyHost(hostId, { event: 'pair.submitted', request: view });
  });

  function requireHost(req: IncomingMessage) {
    const token = bearerToken(req);
    const peer = token ? store.findByToken(token) : undefined;
    if (!peer || peer.role !== 'host') {
      throw new RelayHttpError(401, 'UNAUTHORIZED');
    }
    return peer;
  }

  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://relay.invalid');
    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = url.pathname;

    try {
      if (method === 'GET' && (pathname === '/v1/health' || pathname === '/v1/info')) {
        writeJson(res, 200, {
          ok: true,
          product: 'TideHand-Relay',
          protocolVersion: REMOTE_PROTOCOL_VERSION,
          capabilities: [...RELAY_PROTOCOL_CAPABILITIES],
          onlinePeers: hub.onlineCount,
        });
        return;
      }

      if (method === 'POST' && pathname === '/v1/hosts/register') {
        const body = await readJsonBody(req);
        const hostId = typeof body.hostId === 'string' ? body.hostId.trim() : '';
        if (!isValidRelayHostId(hostId)) {
          throw new RelayHttpError(400, 'INVALID_INPUT');
        }
        const hasProofFields = 'hostPubKey' in body || 'sig' in body || 'ts' in body;
        let pubKeyHash: string | undefined;
        if (hasProofFields || options.requireRegisterSignature) {
          const verified = verifyHostRegistrationProof(nodeCryptoProvider, hostId, body, now());
          if (!verified) {
            throw new RelayHttpError(400, 'INVALID_SIGNATURE');
          }
          pubKeyHash = sha256Hex(verified.hostPubKey);
        }
        const existing = store.getPeer(hostId);
        if (existing) {
          const auth = bearerToken(req);
          const authed = auth ? store.findByToken(auth) : undefined;
          if (!authed || authed.peerId !== hostId) {
            throw new RelayHttpError(403, 'FORBIDDEN');
          }
          writeJson(res, 200, { hostId, registered: true });
          return;
        }
        const generated = generateRelayToken('th_h_', hostId);
        store.upsertPeer({
          peerId: hostId,
          hostId,
          role: 'host',
          tokenHash: generated.tokenHash,
          ...(pubKeyHash ? { pubKeyHash } : {}),
          revoked: false,
          createdAt: now(),
        });
        writeJson(res, 201, { hostId, hostToken: generated.token });
        return;
      }

      if (method === 'POST' && pathname === '/v1/pair/create') {
        const host = requireHost(req);
        const body = await readJsonBody(req);
        const joinCodeHash = typeof body.joinCodeHash === 'string' ? body.joinCodeHash.trim() : '';
        const ttlMs = typeof body.ttlMs === 'number' ? body.ttlMs : undefined;
        const result = pairing.createJoinCode(host.hostId, joinCodeHash, ttlMs);
        writeJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/v1/pair/submit') {
        const body = await readJsonBody(req);
        const sourceIp = req.socket.remoteAddress ?? 'unknown';
        const result = pairing.submit(body, sourceIp);
        writeJson(res, 202, result);
        return;
      }

      if (method === 'GET' && pathname === '/v1/pair/pending') {
        const host = requireHost(req);
        writeJson(res, 200, { requests: pairing.listPendingForHost(host.hostId) });
        return;
      }

      if (method === 'POST' && pathname === '/v1/pair/decide') {
        const host = requireHost(req);
        const body = await readJsonBody(req);
        const requestId = typeof body.requestId === 'string' ? body.requestId : '';
        const approve = body.approve === true;
        const cert = body.cert as DeviceCert | undefined;
        const relayToken = typeof body.relayToken === 'string' ? body.relayToken : undefined;
        pairing.decide(host.hostId, requestId, approve, cert, relayToken);
        writeJson(res, 200, { ok: true });
        return;
      }

      const pollMatch = /^\/v1\/pair\/poll\/([A-Za-z0-9_-]+)$/.exec(pathname);
      if (method === 'GET' && pollMatch) {
        const requestId = pollMatch[1]!;
        const pollToken =
          typeof req.headers[POLL_TOKEN_HEADER] === 'string' ? req.headers[POLL_TOKEN_HEADER].trim() : '';
        const waitParam = Number(url.searchParams.get('waitMs') ?? '0');
        const waitMs = Number.isFinite(waitParam) && waitParam > 0 ? waitParam : 0;
        const result = await pairing.poll(requestId, pollToken, waitMs);
        writeJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/v1/peers/admit') {
        const host = requireHost(req);
        const body = await readJsonBody(req);
        const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
        const tokenHash = typeof body.tokenHash === 'string' ? body.tokenHash.trim().toLowerCase() : '';
        if (!deviceId || deviceId.length > 128 || !RELAY_TOKEN_HASH_PATTERN.test(tokenHash)) {
          throw new RelayHttpError(400, 'INVALID_INPUT');
        }
        const existing = store.getPeer(deviceId);
        if (
          !existing ||
          existing.hostId !== host.hostId ||
          existing.role !== 'device' ||
          existing.tokenHash !== tokenHash ||
          existing.revoked
        ) {
          store.upsertPeer({
            peerId: deviceId,
            hostId: host.hostId,
            role: 'device',
            tokenHash,
            revoked: false,
            createdAt: existing?.createdAt ?? now(),
          });
        }
        writeJson(res, 200, { admitted: true });
        return;
      }

      if (method === 'POST' && pathname === '/v1/peers/admit-batch') {
        const host = requireHost(req);
        const body = await readJsonBody(req);
        if (!Array.isArray(body.peers) || body.peers.length > MAX_ADMIT_BATCH_PEERS) {
          throw new RelayHttpError(400, 'INVALID_INPUT');
        }
        const validated: Array<{ deviceId: string; tokenHash: string }> = [];
        for (const item of body.peers) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            throw new RelayHttpError(400, 'INVALID_INPUT');
          }
          const rec = item as Record<string, unknown>;
          const deviceId = typeof rec.deviceId === 'string' ? rec.deviceId.trim() : '';
          const tokenHash = typeof rec.tokenHash === 'string' ? rec.tokenHash.trim().toLowerCase() : '';
          if (!deviceId || deviceId.length > 128 || !RELAY_TOKEN_HASH_PATTERN.test(tokenHash)) {
            throw new RelayHttpError(400, 'INVALID_INPUT');
          }
          validated.push({ deviceId, tokenHash });
        }
        let written = 0;
        for (const entry of validated) {
          const existing = store.getPeer(entry.deviceId);
          if (
            !existing ||
            existing.hostId !== host.hostId ||
            existing.role !== 'device' ||
            existing.tokenHash !== entry.tokenHash ||
            existing.revoked
          ) {
            store.upsertPeer({
              peerId: entry.deviceId,
              hostId: host.hostId,
              role: 'device',
              tokenHash: entry.tokenHash,
              revoked: false,
              createdAt: existing?.createdAt ?? now(),
            });
            written++;
          }
        }
        writeJson(res, 200, { admitted: validated.length, updated: written });
        return;
      }

      if (method === 'POST' && pathname === '/v1/peers/revoke') {
        const host = requireHost(req);
        const body = await readJsonBody(req);
        const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
        if (!deviceId) throw new RelayHttpError(400, 'INVALID_INPUT');
        store.revokePeer(host.hostId, deviceId);
        hub.disconnectPeer(deviceId, RELAY_CLOSE_DEVICE_REMOVED, 'device revoked');
        writeJson(res, 200, { revoked: true });
        return;
      }

      if (method === 'POST' && pathname === '/v1/push/dispatch') {
        const host = requireHost(req);
        const body = await readJsonBody(req);
        const validated = validatePushDispatchBody(body);
        if (!validated.ok) {
          throw new RelayHttpError(validated.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, validated.code);
        }
        const { deviceId, platform, pushToken, collapseId, sealedPayload, apnsEnvironment } = validated.value;
        const peer = store.getPeer(deviceId);
        if (!peer || peer.hostId !== host.hostId || peer.role !== 'device' || peer.revoked) {
          throw new RelayHttpError(403, 'PEER_NOT_ADMITTED');
        }
        const dispatch: RelayPushDispatch = {
          hostId: host.hostId,
          deviceId,
          platform,
          pushToken,
          collapseId,
          sealedPayload,
          ...(apnsEnvironment ? { apnsEnvironment } : {}),
        };
        let forwarded = false;
        let unregistered = false;
        if (options.onPushDispatch) {
          await options.onPushDispatch(dispatch);
          forwarded = true;
        } else {
          const upstream = (options.upstreamPushUrl ?? process.env.TIDEHAND_UPSTREAM_PUSH_URL)?.trim();
          if (upstream) {
            const target = new URL(upstream);
            const isLoopback = target.hostname === '127.0.0.1' || target.hostname === 'localhost';
            if (target.protocol === 'https:' || (target.protocol === 'http:' && isLoopback)) {
              const upstreamRes = await fetch(target, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(dispatch),
                signal: AbortSignal.timeout(5_000),
              });
              if (upstreamRes.ok) {
                try {
                  const data = (await upstreamRes.json()) as { forwarded?: boolean; unregistered?: boolean };
                  forwarded = data.forwarded !== false;
                  unregistered = data.unregistered === true;
                } catch {
                  forwarded = true;
                }
              }
            }
          }
        }
        writeJson(res, 202, { accepted: true, forwarded, ...(unregistered ? { unregistered: true } : {}) });
        return;
      }

      writeJson(res, 404, { error: { code: 'NOT_FOUND' } });
    } catch (error) {
      if (error instanceof RelayHttpError) {
        writeJson(res, error.status, { error: { code: error.code, message: error.message } });
        return;
      }
      writeJson(res, 500, { error: { code: 'INTERNAL_ERROR' } });
    }
  }

  const server: Server = options.tls
    ? createHttpsServer({ cert: options.tls.cert, key: options.tls.key }, (req, res) => void handleHttp(req, res))
    : createHttpServer((req, res) => void handleHttp(req, res));
  server.requestTimeout = 0;
  server.headersTimeout = 30_000;

  const wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD_BYTES });
  server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
    socket.on('error', () => undefined);
    const url = new URL(req.url ?? '/', 'http://relay.invalid');
    if (url.pathname !== '/v1/ws') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const token = bearerToken(req) ?? url.searchParams.get('token');
    const peer = token ? store.findByToken(token) : undefined;
    if (!peer) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => hub.attach(ws, peer));
  });

  const listenHost = options.host ?? '127.0.0.1';
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, listenHost, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const boundPort = (server.address() as AddressInfo).port;
  const httpScheme = options.tls ? 'https' : 'http';
  const wsScheme = options.tls ? 'wss' : 'ws';
  const hostForUrl = listenHost.includes(':') ? `[${listenHost}]` : listenHost;

  let closing: Promise<void> | undefined;

  return {
    port: boundPort,
    httpUrl: `${httpScheme}://${hostForUrl}:${boundPort}`,
    wsUrl: `${wsScheme}://${hostForUrl}:${boundPort}/v1/ws`,
    store,
    hub,
    pairing,
    registerHost(hostId: string, providedToken?: string) {
      const generated = providedToken
        ? { token: providedToken, tokenHash: sha256Hex(providedToken) }
        : generateRelayToken('th_h_', hostId);
      store.upsertPeer({
        peerId: hostId,
        hostId,
        role: 'host',
        tokenHash: generated.tokenHash,
        revoked: false,
        createdAt: now(),
      });
      return { hostId, hostToken: generated.token };
    },
    close(closeOptions) {
      return (closing ??= (async () => {
        pairing.wakeAll();
        hub.closeAll(
          closeOptions?.retire ? RELAY_CLOSE_DEVICE_REMOVED : 1001,
          closeOptions?.retire ? 'relay retired' : 'relay shutting down',
        );
        await new Promise<void>((resolve) => wss.close(() => resolve()));
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      })());
    },
  };
}
