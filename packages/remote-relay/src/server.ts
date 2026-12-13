import { randomBytes } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import {
  createWebhookReplyTracker,
  CUSTOM_WEBHOOK_HEADER_PATTERN,
  decodeBase64Url,
  encodeStandardBase64,
  extractBearerToken,
  filterWebhookHeaders,
  filterWebhookQuery,
  isValidRelayHostId,
  matchRelayControlRoute,
  MAX_ADMIT_BATCH_PEERS,
  MAX_WEBHOOK_EXTRA_HEADERS,
  normalizeRelayRegisterSecret,
  parseSelfRoutingWebhookToken,
  RELAY_CLOSE_DEVICE_REMOVED,
  RELAY_CLOSE_REPLACED,
  RELAY_PROTOCOL_CAPABILITIES,
  RELAY_REGISTER_SECRET_HEADER,
  RELAY_TOKEN_HASH_PATTERN,
  REMOTE_PROTOCOL_VERSION,
  SELF_HOSTED_RELAY_CAPABILITIES,
  sealWebhookEnvelope,
  validatePushDispatchBody,
  verifyHostRegistrationProof,
  verifyWebhookSealKeyRegistration,
  WS_MAX_PAYLOAD_BYTES,
  type DeviceCert,
  type RelayEnvelope,
  type RelayTlsMode,
  type SealedPushEnvelope,
  type WebhookEndpointSyncEntry,
} from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import { WebSocketServer } from 'ws';
import { computeCertSpkiPin, loadOrCreateAutoTlsMaterial } from './auto-tls';
import { DEFAULT_RELAY_HUB_LIMITS, RelayHub, type RelayHubLimits } from './hub';
import { RelayHttpError, RelayPairingExchange } from './pairing';
import { generateRelayToken, RelayPeerStore, safeEqualHex, sha256Hex } from './store';
import { DEFAULT_SELF_HOSTED_WEBHOOK_LIMITS, RelayWebhookStore, type RelayWebhookLimits } from './webhook-store';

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
  /** Automatically generates & persists a 10-year ECDSA P-256 self-signed TLS cert in `dataDir` for bare IP:port use. */
  autoTls?: boolean;
  /** Optional IP/DNS SANs included in the `--auto-tls` self-signed certificate. */
  autoTlsSans?: readonly string[];
  /** Optional access secret guarding new host registrations (`POST /v1/hosts/register`). */
  registerSecret?: string;
  /** Optional pre-hashed SHA-256 hex digest of the access secret (used when persisted via `--register-secret auto`). */
  registerSecretHash?: string;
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
  /** Optional limits for public webhook ingress on this self-hosted relay. */
  webhookLimits?: Partial<RelayWebhookLimits>;
  /** When false, disables public webhook ingress (`503`). Defaults to true. */
  webhookIngressEnabled?: boolean;
  /** Opt-in Prometheus `GET /metrics` endpoint for self-hosted operators (default false). */
  metricsEnabled?: boolean;
  /** Optional static Bearer token guarding `GET /metrics` when `metricsEnabled` is true. */
  metricsToken?: string;
}

export interface RelayServerHandle {
  readonly port: number;
  readonly httpUrl: string;
  readonly wsUrl: string;
  readonly tlsMode: RelayTlsMode;
  readonly spkiPin?: string;
  readonly shortFingerprint?: string;
  readonly registrationSecretRequired: boolean;
  readonly store: RelayPeerStore;
  readonly webhooks: RelayWebhookStore;
  readonly hub: RelayHub;
  readonly pairing: RelayPairingExchange;
  /** Registers or refreshes a Mac host's relay authentication token. */
  registerHost(hostId: string, hostToken?: string): { hostId: string; hostToken: string };
  close(options?: { retire?: boolean }): Promise<void>;
}

function writeJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  if (res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    'content-length': String(Buffer.byteLength(text)),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(text);
}

const MAX_RAW_BODY_READ_TIMEOUT_MS = 10_000;

async function readRawBuffer(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs = MAX_RAW_BODY_READ_TIMEOUT_MS,
): Promise<Buffer> {
  const contentLength = Number(req.headers['content-length'] ?? '0');
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new RelayHttpError(413, 'PAYLOAD_TOO_LARGE');
  }
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => {
        req.destroy();
        reject(new RelayHttpError(408, 'REQUEST_TIMEOUT'));
      });
    }, timeoutMs);
    timer.unref?.();
    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        finish(() => {
          req.destroy();
          reject(new RelayHttpError(413, 'PAYLOAD_TOO_LARGE'));
        });
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => finish(() => resolve(Buffer.concat(chunks)));
    const onError = (err: Error) => finish(() => reject(err));
    const onAborted = () => finish(() => reject(new RelayHttpError(400, 'REQUEST_ABORTED')));
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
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
  return extractBearerToken(req.headers.authorization) ?? null;
}

/**
 * Starts the single-binary-ready zero-knowledge TideHand WebSocket relay server (M02/M03).
 */
export async function startRelayServer(options: RelayServerOptions = {}): Promise<RelayServerHandle> {
  if (options.tls && options.autoTls) {
    throw new Error('CONFLICTING_TLS_OPTIONS');
  }
  const now = options.now ?? Date.now;
  let effectiveTls = options.tls;
  let tlsMode: RelayTlsMode = options.tls ? 'external' : 'none';
  let spkiPin: string | undefined;
  let shortFingerprint: string | undefined;

  if (options.autoTls) {
    const autoMaterial = loadOrCreateAutoTlsMaterial({
      dataDir: options.dataDir,
      sans: options.autoTlsSans,
      now,
    });
    effectiveTls = { cert: autoMaterial.certPem, key: autoMaterial.keyPem };
    tlsMode = 'auto_self_signed';
    spkiPin = autoMaterial.spkiPin;
    shortFingerprint = autoMaterial.shortFingerprint;
  } else if (options.tls) {
    try {
      const info = computeCertSpkiPin(options.tls.cert);
      spkiPin = info.spkiPin;
      shortFingerprint = info.shortFingerprint;
    } catch {
      // Non-standard PEM or test stub: leave optional SPKI metadata unset.
    }
  }

  let registerSecretHash: string | undefined;
  if (options.registerSecretHash && RELAY_TOKEN_HASH_PATTERN.test(options.registerSecretHash.trim().toLowerCase())) {
    registerSecretHash = options.registerSecretHash.trim().toLowerCase();
  } else if (options.registerSecret !== undefined) {
    const normalized = normalizeRelayRegisterSecret(options.registerSecret);
    if (normalized) {
      registerSecretHash = sha256Hex(normalized);
    }
  }
  const registrationSecretRequired = Boolean(registerSecretHash);

  const REGISTER_SECRET_FAIL_WINDOW_MS = 10 * 60 * 1000;
  const MAX_REGISTER_SECRET_FAILS_PER_IP = 10;
  const MAX_TRACKED_REGISTER_SECRET_IPS = 10_000;
  const registerSecretFailsByIp = new Map<string, number[]>();

  function pruneRegisterSecretFailMap(ts: number): void {
    if (registerSecretFailsByIp.size <= MAX_TRACKED_REGISTER_SECRET_IPS) return;
    for (const [ip, timestamps] of registerSecretFailsByIp) {
      const recent = timestamps.filter((t) => ts - t < REGISTER_SECRET_FAIL_WINDOW_MS);
      if (recent.length === 0) {
        registerSecretFailsByIp.delete(ip);
      } else {
        registerSecretFailsByIp.set(ip, recent);
      }
    }
    while (registerSecretFailsByIp.size > MAX_TRACKED_REGISTER_SECRET_IPS) {
      const oldestKey = registerSecretFailsByIp.keys().next().value;
      if (oldestKey === undefined) break;
      registerSecretFailsByIp.delete(oldestKey);
    }
  }

  function checkRegisterSecretRateLimit(sourceIp: string, ts: number): number | null {
    const existing = registerSecretFailsByIp.get(sourceIp);
    if (!existing || existing.length === 0) return null;
    const recent = existing.filter((t) => ts - t < REGISTER_SECRET_FAIL_WINDOW_MS);
    if (recent.length === 0) {
      registerSecretFailsByIp.delete(sourceIp);
      return null;
    }
    registerSecretFailsByIp.set(sourceIp, recent);
    if (recent.length >= MAX_REGISTER_SECRET_FAILS_PER_IP) {
      return Math.max(1, Math.ceil((recent[0]! + REGISTER_SECRET_FAIL_WINDOW_MS - ts) / 1000));
    }
    return null;
  }

  function recordRegisterSecretFailure(sourceIp: string, ts: number): void {
    const existing = registerSecretFailsByIp.get(sourceIp) ?? [];
    const recent = existing.filter((t) => ts - t < REGISTER_SECRET_FAIL_WINDOW_MS);
    recent.push(ts);
    registerSecretFailsByIp.delete(sourceIp);
    registerSecretFailsByIp.set(sourceIp, recent);
    pruneRegisterSecretFailMap(ts);
  }

  function extractProvidedRegisterSecret(req: IncomingMessage, body: Record<string, unknown>): string | undefined {
    const rawHeader = req.headers[RELAY_REGISTER_SECRET_HEADER];
    const headerVal = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (typeof headerVal === 'string' && headerVal.trim()) {
      return headerVal.trim();
    }
    if (typeof body.registerSecret === 'string' && body.registerSecret.trim()) {
      return body.registerSecret.trim();
    }
    return undefined;
  }

  function enforceRegistrationSecret(req: IncomingMessage, body: Record<string, unknown>): void {
    if (!registerSecretHash) return;
    const sourceIp = req.socket.remoteAddress ?? 'unknown';
    const ts = now();
    const retryAfterSec = checkRegisterSecretRateLimit(sourceIp, ts);
    if (retryAfterSec !== null) {
      throw new RelayHttpError(429, 'RATE_LIMITED', `retry after ${retryAfterSec}s`, {
        'retry-after': String(retryAfterSec),
      });
    }
    const provided = extractProvidedRegisterSecret(req, body);
    if (!provided) {
      throw new RelayHttpError(403, 'REGISTER_SECRET_REQUIRED');
    }
    if (!safeEqualHex(sha256Hex(provided), registerSecretHash)) {
      recordRegisterSecretFailure(sourceIp, ts);
      throw new RelayHttpError(403, 'REGISTER_SECRET_INVALID');
    }
  }

  const store = new RelayPeerStore(options.dataDir);
  const webhooks = new RelayWebhookStore(options.dataDir);
  const webhookLimits: RelayWebhookLimits = {
    ...DEFAULT_SELF_HOSTED_WEBHOOK_LIMITS,
    ...options.webhookLimits,
  };
  const webhookIngressEnabled = options.webhookIngressEnabled !== false;
  const webhookReplyTrackers = new Map<string, ReturnType<typeof createWebhookReplyTracker>>();
  const getReplyTracker = (hostId: string) => {
    let tracker = webhookReplyTrackers.get(hostId);
    if (!tracker) {
      tracker = createWebhookReplyTracker();
      webhookReplyTrackers.set(hostId, tracker);
    }
    return tracker;
  };
  const hub = new RelayHub(store, now, { ...DEFAULT_RELAY_HUB_LIMITS, ...options.limits }, options.onForwardAudit, {
    getPendingWebhookCount: (hostId) => webhooks.getInboxStats(hostId, now()).count,
    onHostWebhookReply: (hostId, reply) => {
      webhookReplyTrackers.get(hostId)?.resolve(reply);
    },
  });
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

  const metricsEnabled = options.metricsEnabled === true;
  const metricsToken = options.metricsToken?.trim() || undefined;
  const startedAtMs = now();
  const metricCounters = {
    http2xx: 0,
    http4xx: 0,
    http5xx: 0,
    wsUpgrades: 0,
    wsAuthFailures: 0,
  };

  function recordStatus(status: number): void {
    if (status >= 200 && status < 300) metricCounters.http2xx += 1;
    else if (status >= 400 && status < 500) metricCounters.http4xx += 1;
    else if (status >= 500) metricCounters.http5xx += 1;
  }

  function renderPrometheusMetrics(): string {
    const uptimeSec = Math.max(0, Math.floor((now() - startedAtMs) / 1000));
    const rssBytes = process.memoryUsage().rss;
    return [
      '# HELP tidehand_relay_online_peers Current connected peers on this self-hosted relay',
      '# TYPE tidehand_relay_online_peers gauge',
      `tidehand_relay_online_peers ${hub.onlineCount}`,
      '# HELP tidehand_relay_http_requests_total Total HTTP requests handled by status class',
      '# TYPE tidehand_relay_http_requests_total counter',
      `tidehand_relay_http_requests_total{status="2xx"} ${metricCounters.http2xx}`,
      `tidehand_relay_http_requests_total{status="4xx"} ${metricCounters.http4xx}`,
      `tidehand_relay_http_requests_total{status="5xx"} ${metricCounters.http5xx}`,
      '# HELP tidehand_relay_ws_upgrades_total Total WebSocket upgrades accepted',
      '# TYPE tidehand_relay_ws_upgrades_total counter',
      `tidehand_relay_ws_upgrades_total ${metricCounters.wsUpgrades}`,
      '# HELP tidehand_relay_ws_auth_failures_total Total WebSocket upgrade auth rejections',
      '# TYPE tidehand_relay_ws_auth_failures_total counter',
      `tidehand_relay_ws_auth_failures_total ${metricCounters.wsAuthFailures}`,
      '# HELP tidehand_relay_uptime_seconds Relay process uptime in seconds',
      '# TYPE tidehand_relay_uptime_seconds gauge',
      `tidehand_relay_uptime_seconds ${uptimeSec}`,
      '# HELP tidehand_relay_process_resident_memory_bytes Resident set size in bytes',
      '# TYPE tidehand_relay_process_resident_memory_bytes gauge',
      `tidehand_relay_process_resident_memory_bytes ${rssBytes}`,
      '',
    ].join('\n');
  }

  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://relay.invalid');
    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = url.pathname;
    const route = matchRelayControlRoute(pathname);
    res.once('finish', () => recordStatus(res.statusCode));

    try {
      if (method === 'GET' && pathname === '/metrics') {
        if (!metricsEnabled) {
          writeJson(res, 404, { error: { code: 'NOT_FOUND' } });
          return;
        }
        if (metricsToken) {
          const provided = bearerToken(req);
          if (!provided || !safeEqualHex(sha256Hex(provided), sha256Hex(metricsToken))) {
            writeJson(res, 401, { error: { code: 'UNAUTHORIZED' } });
            return;
          }
        }
        const body = renderPrometheusMetrics();
        res.writeHead(200, {
          'content-type': 'text/plain; version=0.0.4; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': String(Buffer.byteLength(body)),
        });
        res.end(body);
        return;
      }

      if (method === 'GET' && (route.kind === 'health' || pathname === '/v1/info')) {
        writeJson(res, 200, {
          ok: true,
          product: 'TideHand-Relay',
          protocolVersion: REMOTE_PROTOCOL_VERSION,
          capabilities: [...RELAY_PROTOCOL_CAPABILITIES, ...SELF_HOSTED_RELAY_CAPABILITIES],
          onlinePeers: hub.onlineCount,
          registrationSecretRequired,
          tlsMode,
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
        let verifiedTs: number | undefined;
        if (hasProofFields || options.requireRegisterSignature) {
          const verified = verifyHostRegistrationProof(nodeCryptoProvider, hostId, body, now());
          if (!verified) {
            throw new RelayHttpError(400, 'INVALID_SIGNATURE');
          }
          pubKeyHash = sha256Hex(verified.hostPubKey);
          verifiedTs = verified.ts;
        }
        const existing = store.getPeer(hostId);
        if (existing) {
          if (existing.revoked || existing.role !== 'host') {
            throw new RelayHttpError(403, 'FORBIDDEN');
          }
          const auth = bearerToken(req);
          const authed = auth ? store.findByToken(auth) : undefined;
          if (authed && authed.peerId === hostId) {
            writeJson(res, 200, { hostId, registered: true });
            return;
          }
          // Allow cryptographic recovery when a host lost its relay token (e.g. first-register timeout
          // or local secret vault write failure) by proving ownership of the exact pinned Ed25519 key
          // with a strictly newer proof timestamp (`verifiedTs > existing.lastRegisterTs`) to prevent replay.
          if (
            existing.pubKeyHash &&
            pubKeyHash &&
            verifiedTs !== undefined &&
            safeEqualHex(existing.pubKeyHash, pubKeyHash) &&
            (existing.lastRegisterTs === undefined || verifiedTs > existing.lastRegisterTs)
          ) {
            enforceRegistrationSecret(req, body);
            const rotated = generateRelayToken('th_h_', hostId);
            store.upsertPeer({
              ...existing,
              tokenHash: rotated.tokenHash,
              pubKeyHash,
              lastRegisterTs: verifiedTs,
              revoked: false,
            });
            hub.disconnectPeer(hostId, RELAY_CLOSE_REPLACED, 'host token rotated');
            writeJson(res, 200, { hostId, hostToken: rotated.token, rotated: true });
            return;
          }
          throw new RelayHttpError(403, 'FORBIDDEN');
        }
        enforceRegistrationSecret(req, body);
        const generated = generateRelayToken('th_h_', hostId);
        store.upsertPeer({
          peerId: hostId,
          hostId,
          role: 'host',
          tokenHash: generated.tokenHash,
          ...(pubKeyHash ? { pubKeyHash } : {}),
          ...(verifiedTs !== undefined ? { lastRegisterTs: verifiedTs } : {}),
          revoked: false,
          createdAt: now(),
        });
        writeJson(res, 201, { hostId, hostToken: generated.token });
        return;
      }

      if (method === 'POST' && route.kind === 'pair_create') {
        const host = requireHost(req);
        const body = await readJsonBody(req);
        const joinCodeHash = typeof body.joinCodeHash === 'string' ? body.joinCodeHash.trim() : '';
        const ttlMs = typeof body.ttlMs === 'number' ? body.ttlMs : undefined;
        const shortCodeLookupHash =
          typeof body.shortCodeLookupHash === 'string' ? body.shortCodeLookupHash.trim().toLowerCase() : '';
        const sealedOffer = typeof body.sealedOffer === 'string' ? body.sealedOffer.trim() : '';
        const shortCode =
          shortCodeLookupHash && sealedOffer ? { lookupHash: shortCodeLookupHash, sealedOffer } : undefined;
        const result = pairing.createJoinCode(host.hostId, joinCodeHash, ttlMs, shortCode);
        writeJson(res, 200, result);
        return;
      }

      if (method === 'POST' && route.kind === 'pair_cancel') {
        const host = requireHost(req);
        const body = await readJsonBody(req);
        const joinCodeHash = typeof body.joinCodeHash === 'string' ? body.joinCodeHash.trim().toLowerCase() : '';
        if (!RELAY_TOKEN_HASH_PATTERN.test(joinCodeHash)) {
          throw new RelayHttpError(400, 'INVALID_INPUT', 'joinCodeHash must be 64-char sha256 hex');
        }
        pairing.cancelJoinCode(host.hostId, joinCodeHash);
        writeJson(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && route.kind === 'pair_short_resolve') {
        const body = await readJsonBody(req);
        const lookupHash = typeof body.lookupHash === 'string' ? body.lookupHash.trim().toLowerCase() : '';
        const sourceIp = req.socket.remoteAddress ?? 'unknown';
        const result = pairing.resolveShortCode(lookupHash, sourceIp);
        writeJson(res, 200, result);
        return;
      }

      if (method === 'POST' && route.kind === 'pair_reveal') {
        const host = requireHost(req);
        const body = await readJsonBody(req);
        const requestId = typeof body.requestId === 'string' ? body.requestId : '';
        const hostNonce = typeof body.hostNonce === 'string' ? body.hostNonce.trim() : '';
        pairing.revealHostNonce(host.hostId, requestId, hostNonce);
        writeJson(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && route.kind === 'pair_submit') {
        const body = await readJsonBody(req);
        const sourceIp = req.socket.remoteAddress ?? 'unknown';
        const result = pairing.submit(body, sourceIp);
        writeJson(res, 202, result);
        return;
      }

      if (method === 'GET' && route.kind === 'pair_pending') {
        const host = requireHost(req);
        writeJson(res, 200, { requests: pairing.listPendingForHost(host.hostId) });
        return;
      }

      if (method === 'POST' && route.kind === 'pair_decide') {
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
        const afterReveal = url.searchParams.get('afterReveal') === '1';
        const result = await pairing.poll(requestId, pollToken, waitMs, afterReveal);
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
        hub.disconnectPeer(deviceId, RELAY_CLOSE_DEVICE_REMOVED, 'device revoked', 'revoked');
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

      // --- Public Webhook Ingress Host Control APIs (100% parity with services/relay-cf) ---

      if (method === 'PUT' && route.kind === 'webhooks_seal_key') {
        const host = requireHost(req);
        const body = await readJsonBody(req);
        const verified = verifyWebhookSealKeyRegistration(nodeCryptoProvider, host.hostId, body, now());
        if (!verified) {
          throw new RelayHttpError(400, 'INVALID_SIGNATURE');
        }
        if (host.pubKeyHash && !safeEqualHex(host.pubKeyHash, sha256Hex(verified.hostPubKey))) {
          throw new RelayHttpError(403, 'HOST_KEY_MISMATCH');
        }
        webhooks.setSealKey(host.hostId, verified.keyId, verified.sealPubKey, now());
        writeJson(res, 200, { ok: true, keyId: verified.keyId });
        return;
      }

      if (method === 'POST' && route.kind === 'webhooks_endpoints_sync') {
        const host = requireHost(req);
        const body = await readJsonBody(req);
        if (!Array.isArray(body.endpoints) || body.endpoints.length > webhookLimits.maxEndpoints) {
          throw new RelayHttpError(400, 'INVALID_INPUT');
        }
        const validated: WebhookEndpointSyncEntry[] = [];
        const seenIds = new Set<string>();
        for (const item of body.endpoints) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            throw new RelayHttpError(400, 'INVALID_INPUT');
          }
          const rec = item as Record<string, unknown>;
          const endpointId = typeof rec.endpointId === 'string' ? rec.endpointId.trim() : '';
          const tokenHash = typeof rec.tokenHash === 'string' ? rec.tokenHash.trim().toLowerCase() : '';
          const offlinePolicy = rec.offlinePolicy === 'reject_503' ? 'reject_503' : 'buffer_202';
          if (
            !endpointId ||
            !/^[A-Za-z0-9._:-]{1,128}$/.test(endpointId) ||
            seenIds.has(endpointId) ||
            !RELAY_TOKEN_HASH_PATTERN.test(tokenHash)
          ) {
            throw new RelayHttpError(400, 'INVALID_INPUT');
          }
          seenIds.add(endpointId);
          const extraHeaders = Array.isArray(rec.extraHeaders)
            ? rec.extraHeaders
                .filter(
                  (h): h is string =>
                    typeof h === 'string' && CUSTOM_WEBHOOK_HEADER_PATTERN.test(h.trim().toLowerCase()),
                )
                .map((h) => h.trim().toLowerCase())
                .slice(0, MAX_WEBHOOK_EXTRA_HEADERS)
            : [];
          validated.push({
            endpointId,
            tokenHash,
            enabled: rec.enabled !== false,
            offlinePolicy,
            maxBodyBytes:
              typeof rec.maxBodyBytes === 'number' && Number.isFinite(rec.maxBodyBytes)
                ? Math.min(webhookLimits.maxBodyBytes, Math.max(1024, Math.floor(rec.maxBodyBytes)))
                : webhookLimits.maxBodyBytes,
            allowSyncReply: rec.allowSyncReply !== false,
            allowAuthorizationHeader: rec.allowAuthorizationHeader === true,
            extraHeaders,
          });
        }
        const syncResult = webhooks.syncEndpoints(host.hostId, validated, webhookLimits.maxBodyBytes, now());
        writeJson(res, 200, {
          ...syncResult,
          limits: {
            maxEndpoints: webhookLimits.maxEndpoints,
            dailyQuota: webhookLimits.dailyQuota,
            maxBodyBytes: webhookLimits.maxBodyBytes,
            inboxMaxItems: webhookLimits.inboxMaxItems,
            inboxMaxBytes: webhookLimits.inboxMaxBytes,
            inboxTtlMs: webhookLimits.inboxTtlMs,
          },
        });
        return;
      }

      const deleteWhMatch = /^\/v1\/webhooks\/endpoints\/([A-Za-z0-9._:-]{1,128})$/.exec(pathname);
      if (method === 'DELETE' && deleteWhMatch) {
        const host = requireHost(req);
        const delResult = webhooks.deleteEndpoint(host.hostId, deleteWhMatch[1]!);
        writeJson(res, 200, delResult);
        return;
      }

      if (method === 'GET' && route.kind === 'webhooks_pending') {
        const host = requireHost(req);
        const ts = now();
        const limitParam = Number.parseInt(url.searchParams.get('limit') ?? '20', 10);
        const page = webhooks.listPending(host.hostId, Number.isFinite(limitParam) ? limitParam : 20, ts);
        const droppedSinceLastDrain = webhooks.consumeDroppedSinceDrain(host.hostId);
        const quota = webhooks.getDailyQuotaStatus(host.hostId, ts, webhookLimits.dailyQuota);
        writeJson(res, 200, {
          items: page.items,
          remaining: page.remaining,
          droppedSinceLastDrain,
          dailyUsed: quota.used,
          dailyLimit: quota.limit,
          dailyResetAt: quota.resetAt,
        });
        return;
      }

      if (method === 'POST' && route.kind === 'webhooks_ack') {
        const host = requireHost(req);
        const body = await readJsonBody(req);
        if (!Array.isArray(body.deliveryIds) || body.deliveryIds.length > 100) {
          throw new RelayHttpError(400, 'INVALID_INPUT');
        }
        const ids = body.deliveryIds.filter(
          (x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 160,
        );
        const acked = webhooks.ackDeliveries(host.hostId, ids);
        writeJson(res, 200, { acked });
        return;
      }

      // --- Public Webhook External Ingress (`POST /v1/wh/:ingressToken`) ---
      if (route.kind === 'webhook_ingress' && pathname.startsWith('/v1/wh/')) {
        if (method !== 'POST') {
          writeJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED' } }, { allow: 'POST' });
          return;
        }
        if (!webhookIngressEnabled) {
          writeJson(res, 503, { error: { code: 'WEBHOOK_INGRESS_DISABLED' } }, { 'retry-after': '60' });
          return;
        }
        const ingressToken = route.endpointId;
        const parsedToken = parseSelfRoutingWebhookToken(ingressToken);
        if (!parsedToken) {
          writeJson(res, 404, { error: { code: 'NOT_FOUND' } });
          return;
        }
        const endpoint = webhooks.findActiveEndpointByTokenHash(parsedToken.hostId, sha256Hex(ingressToken));
        if (!endpoint) {
          writeJson(res, 404, { error: { code: 'NOT_FOUND' } });
          return;
        }
        const sealKey = webhooks.getSealKey(parsedToken.hostId);
        if (!sealKey) {
          writeJson(res, 503, { error: { code: 'HOST_SEAL_KEY_MISSING' } }, { 'retry-after': '60' });
          return;
        }
        const sealPubKeyBytes = decodeBase64Url(sealKey.sealPubKey);
        if (!sealPubKeyBytes || sealPubKeyBytes.byteLength !== 32) {
          writeJson(res, 503, { error: { code: 'HOST_SEAL_KEY_INVALID' } }, { 'retry-after': '60' });
          return;
        }

        const maxBytes = Math.min(webhookLimits.maxBodyBytes, endpoint.maxBodyBytes);
        const rawBuf = await readRawBuffer(req, maxBytes);
        if (rawBuf.byteLength === 0) {
          writeJson(res, 400, { error: { code: 'EMPTY_BODY' } });
          return;
        }

        const ts = now();
        const quota = webhooks.consumeDailyQuota(parsedToken.hostId, ts, webhookLimits.dailyQuota);
        if (!quota.allowed) {
          if (quota.firstTimeExhausted) {
            hub.sendHostEnvelope(parsedToken.hostId, {
              v: 1,
              kind: 'webhook.quota',
              payload: { dailyUsed: quota.used, dailyLimit: quota.limit, resetAt: quota.resetAt },
            });
          }
          const retryAfterSec = Math.max(60, Math.ceil((quota.resetAt - ts) / 1000));
          writeJson(
            res,
            429,
            { error: { code: 'WEBHOOK_DAILY_QUOTA_EXCEEDED', resetAt: quota.resetAt } },
            { 'retry-after': String(retryAfterSec) },
          );
          return;
        }

        const deliveryId = `whd_${randomBytes(12).toString('hex')}`;
        const filteredHeaders = filterWebhookHeaders(req.headers, {
          allowAuthorization: endpoint.allowAuthorizationHeader,
          extraHeaders: endpoint.extraHeaders,
        });
        const filteredQuery = filterWebhookQuery(url.searchParams);
        const contentType = filteredHeaders['content-type'];

        const sealed = sealWebhookEnvelope(
          nodeCryptoProvider,
          sealPubKeyBytes,
          {
            hostId: parsedToken.hostId,
            endpointId: endpoint.endpointId,
            deliveryId,
            relayReceivedAt: ts,
            keyId: sealKey.keyId,
          },
          {
            method: 'POST',
            query: filteredQuery,
            headers: filteredHeaders,
            rawBodyB64: encodeStandardBase64(rawBuf),
            ...(contentType ? { contentType } : {}),
          },
        );

        if (hub.isOnline(parsedToken.hostId) && endpoint.allowSyncReply) {
          const tracker = getReplyTracker(parsedToken.hostId);
          const replyPromise = tracker.wait(deliveryId, webhookLimits.syncTimeoutMs);

          const sent = hub.sendHostEnvelope(parsedToken.hostId, {
            v: 1,
            kind: 'webhook.deliver',
            payload: {
              deliveryId,
              endpointId: endpoint.endpointId,
              relayReceivedAt: ts,
              replyDeadlineMs: webhookLimits.syncTimeoutMs,
              sealed,
            },
          });

          if (sent) {
            const reply = await replyPromise;
            if (reply) {
              const outBody = reply.body ?? JSON.stringify({ accepted: reply.status < 400, deliveryId });
              res.writeHead(reply.status, {
                'content-type': reply.contentType ?? 'application/json; charset=utf-8',
                'x-content-type-options': 'nosniff',
                'content-length': String(Buffer.byteLength(outBody)),
                'cache-control': 'no-store',
              });
              res.end(outBody);
              return;
            }
          } else {
            tracker.cancel(deliveryId);
          }
        }

        if (endpoint.offlinePolicy === 'reject_503') {
          writeJson(
            res,
            503,
            { error: { code: 'HOST_OFFLINE', message: 'target host is currently offline' } },
            { 'retry-after': '60' },
          );
          return;
        }

        const enqueued = webhooks.enqueueDelivery({
          hostId: parsedToken.hostId,
          deliveryId,
          endpointId: endpoint.endpointId,
          relayReceivedAt: ts,
          expiresAt: ts + webhookLimits.inboxTtlMs,
          sealed,
          maxItems: webhookLimits.inboxMaxItems,
          maxBytes: webhookLimits.inboxMaxBytes,
        });
        if (enqueued === 'overflow') {
          writeJson(
            res,
            429,
            { error: { code: 'WEBHOOK_INBOX_FULL', message: 'offline buffer full; retry later' } },
            { 'retry-after': '300' },
          );
          return;
        }
        writeJson(res, 202, { accepted: true, queued: true, deliveryId });
        return;
      }

      writeJson(res, 404, { error: { code: 'NOT_FOUND' } });
    } catch (error) {
      if (error instanceof RelayHttpError) {
        writeJson(res, error.status, { error: { code: error.code, message: error.message } }, error.headers);
        return;
      }
      console.error(
        JSON.stringify({
          ts: new Date(now()).toISOString(),
          level: 'error',
          scope: 'remote-relay',
          method,
          pathname,
          status: 500,
          code: 'INTERNAL_ERROR',
          error: error instanceof Error ? error.name : 'UnknownError',
        }),
      );
      writeJson(res, 500, { error: { code: 'INTERNAL_ERROR' } });
    }
  }

  const server: Server = effectiveTls
    ? createHttpsServer({ cert: effectiveTls.cert, key: effectiveTls.key }, (req, res) => void handleHttp(req, res))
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
    const matchedPeer = token ? store.findByTokenIncludingRevoked(token) : undefined;
    if (!matchedPeer) {
      metricCounters.wsAuthFailures += 1;
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    if (matchedPeer.revoked) {
      if (matchedPeer.role === 'device') {
        wss.handleUpgrade(req, socket, head, (ws) => {
          ws.on('error', () => undefined);
          ws.close(RELAY_CLOSE_DEVICE_REMOVED, 'DEVICE_REVOKED');
          const closeGuard = setTimeout(() => ws.terminate(), 2_000);
          closeGuard.unref?.();
          ws.once('close', () => clearTimeout(closeGuard));
        });
        return;
      }
      metricCounters.wsAuthFailures += 1;
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    metricCounters.wsUpgrades += 1;
    wss.handleUpgrade(req, socket, head, (ws) => hub.attach(ws, matchedPeer));
  });

  const requestedHost = options.host ?? '127.0.0.1';
  let boundHost = requestedHost;
  const listenOnHost = (host: string, ipv6Only?: boolean) =>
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
        server.listen({ port: options.port ?? 0, host, ipv6Only }, onListening);
      } else {
        server.listen(options.port ?? 0, host, onListening);
      }
    });

  if (requestedHost === '::') {
    try {
      await listenOnHost('::', false);
      boundHost = '::';
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EADDRNOTAVAIL' && code !== 'EAFNOSUPPORT' && code !== 'EINVAL') throw err;
      await listenOnHost('0.0.0.0');
      boundHost = '0.0.0.0';
    }
  } else {
    await listenOnHost(requestedHost);
  }

  const boundPort = (server.address() as AddressInfo).port;
  const httpScheme = effectiveTls ? 'https' : 'http';
  const wsScheme = effectiveTls ? 'wss' : 'ws';
  const hostForUrl =
    boundHost === '::' || boundHost === '0.0.0.0'
      ? '127.0.0.1'
      : boundHost.includes(':')
        ? `[${boundHost}]`
        : boundHost;

  let closing: Promise<void> | undefined;

  return {
    port: boundPort,
    httpUrl: `${httpScheme}://${hostForUrl}:${boundPort}`,
    wsUrl: `${wsScheme}://${hostForUrl}:${boundPort}/v1/ws`,
    tlsMode,
    ...(spkiPin ? { spkiPin } : {}),
    ...(shortFingerprint ? { shortFingerprint } : {}),
    registrationSecretRequired,
    store,
    webhooks,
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
