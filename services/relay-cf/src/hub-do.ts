import { DurableObject } from 'cloudflare:workers';
import {
  buildPresenceEnvelope,
  buildRegisteredEnvelope,
  createWebhookReplyTracker,
  CUSTOM_WEBHOOK_HEADER_PATTERN,
  decodeBase64Url,
  encodeStandardBase64,
  evaluateRelayBurstWindow,
  filterWebhookHeaders,
  filterWebhookQuery,
  formatSelfRoutingRequestId,
  isValidRelayHostId,
  MAX_ADMIT_BATCH_PEERS,
  MAX_FRAME_BYTES,
  MAX_SEALED_SHORT_OFFER_BYTES,
  MAX_WEBHOOK_EXTRA_HEADERS,
  OFFICIAL_WEBHOOK_DAILY_QUOTA,
  OFFICIAL_WEBHOOK_INBOX_MAX_BYTES,
  OFFICIAL_WEBHOOK_INBOX_MAX_ITEMS,
  OFFICIAL_WEBHOOK_INBOX_TTL_MS,
  OFFICIAL_WEBHOOK_MAX_BODY_BYTES,
  OFFICIAL_WEBHOOK_MAX_ENDPOINTS,
  RELAY_CLOSE_CONGESTED,
  RELAY_CLOSE_DEVICE_REMOVED,
  RELAY_CLOSE_REPLACED,
  RELAY_CLOSE_TOO_MANY_CONNECTIONS,
  RELAY_PING_FRAME,
  RELAY_PONG_FRAME,
  RELAY_TOKEN_HASH_PATTERN,
  routeRelayInboundFrame,
  sealWebhookEnvelopeWebCrypto,
  validatePushDispatchBody,
  WEBHOOK_SYNC_REPLY_TIMEOUT_MS,
  type DeviceCert,
  type RelayBurstBucket,
  type RelayEnvelope,
  type WebhookEndpointSyncEntry,
} from '@tidehand/remote-protocol';
import {
  extractBearerToken,
  mintHostToken,
  randomBase64Url,
  randomHex,
  safeEqualHex,
  sha256Hex,
  verifyEd25519HostRegistration,
  verifyEd25519WebhookSealKeyRegistration,
} from './auth';
import { RelayHostStorage, type PendingPairPublicView, type StoredPeer } from './storage';
import {
  INTERNAL_HOST_ID_HEADER,
  MAX_HTTP_BODY_BYTES,
  POLL_TOKEN_HEADER,
  RelayHttpError,
  type Env,
  type RelaySocketAttachment,
} from './types';

const DEFAULT_PAIR_TTL_MS = 5 * 60 * 1000;
const MAX_ACTIVE_JOIN_CODES = 3;
const MAX_PENDING_REQUESTS = 5;
const MAX_LONG_POLL_WAIT_MS = 25_000;
const DEFAULT_MAX_CONNECTIONS_PER_HOST = 10;

// Per-socket active-window burst guard (resets naturally after hibernation).
const BURST_WINDOW_MS = 1_000;
const MAX_BULK_FRAMES_PER_SEC = 60;
const MAX_HARD_FRAMES_PER_SEC = 200;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function peerTag(peerId: string): string {
  return `p:${peerId}`;
}

function roleTag(role: 'host' | 'device'): string {
  return `r:${role}`;
}

function jsonResponse(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

async function readBoundedRequestBody(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (encoder.encode(text).byteLength > MAX_HTTP_BODY_BYTES) {
    throw new RelayHttpError(413, 'PAYLOAD_TOO_LARGE');
  }
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new RelayHttpError(400, 'INVALID_INPUT');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof RelayHttpError) throw err;
    throw new RelayHttpError(400, 'INVALID_INPUT');
  }
}

/**
 * Per-host sharded Durable Object implementing TideHand's zero-knowledge
 * WebSocket relay and pairing exchange using Cloudflare WebSocket Hibernation.
 *
 * Hibernation invariants:
 * - Static keepalive (`{"v":1,"kind":"ping"}` -> `{"v":1,"kind":"pong"}`) is
 *   answered directly by Cloudflare's edge via `setWebSocketAutoResponse`
 *   with zero DO wakeups and zero GB-s duration charges.
 * - Per-socket metadata lives in `ws.serializeAttachment()` and live sockets
 *   are queried through `ctx.getWebSockets(tag)`, never authoritative in-memory Maps.
 * - Hot-path `forward` frames perform zero SQLite reads and zero SQLite writes.
 */
export class RelayHostHub extends DurableObject<Env> {
  private readonly storage: RelayHostStorage;
  /** Ephemeral in-memory long-poll wakeups (pairing state itself lives in SQLite). */
  private readonly pollWaiters = new Map<string, Set<() => void>>();
  /** Ephemeral in-memory waiters for short (<=3.5s) synchronous online webhook replies. */
  private readonly webhookReplies = createWebhookReplyTracker();
  /** Ephemeral active-window frame rate buckets (cleared naturally on hibernation). */
  private readonly burstBuckets = new Map<string, RelayBurstBucket>();
  /** Non-production diagnostic counters used to verify zero-wakeup auto-responses. */
  private messageHandledCount = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Register static keepalive auto-response on every isolate construction/wakeup.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(RELAY_PING_FRAME, RELAY_PONG_FRAME));
    this.storage = new RelayHostStorage(this.ctx.storage.sql);
    this.ctx.blockConcurrencyWhile(async () => {
      this.storage.initSchema();
    });
  }

  private maxConnections(): number {
    const raw = Number.parseInt(this.env.MAX_CONNECTIONS_PER_HOST ?? '', 10);
    return Number.isInteger(raw) && raw >= 2 && raw <= 64 ? raw : DEFAULT_MAX_CONNECTIONS_PER_HOST;
  }

  private webhookLimits() {
    const maxEndpoints = Number.parseInt(this.env.WEBHOOK_MAX_ENDPOINTS ?? '', 10);
    const dailyQuota = Number.parseInt(this.env.WEBHOOK_DAILY_QUOTA ?? '', 10);
    const maxBodyBytes = Number.parseInt(this.env.WEBHOOK_MAX_BODY_BYTES ?? '', 10);
    const syncTimeoutMs = Number.parseInt(this.env.WEBHOOK_SYNC_TIMEOUT_MS ?? '', 10);
    return {
      maxEndpoints:
        Number.isInteger(maxEndpoints) && maxEndpoints >= 1 && maxEndpoints <= 256
          ? maxEndpoints
          : OFFICIAL_WEBHOOK_MAX_ENDPOINTS,
      dailyQuota:
        Number.isInteger(dailyQuota) && dailyQuota >= 1 && dailyQuota <= 1_000_000
          ? dailyQuota
          : OFFICIAL_WEBHOOK_DAILY_QUOTA,
      maxBodyBytes:
        Number.isInteger(maxBodyBytes) && maxBodyBytes >= 4096 && maxBodyBytes <= 1024 * 1024
          ? maxBodyBytes
          : OFFICIAL_WEBHOOK_MAX_BODY_BYTES,
      syncTimeoutMs:
        Number.isInteger(syncTimeoutMs) && syncTimeoutMs >= 100 && syncTimeoutMs <= 10_000
          ? syncTimeoutMs
          : WEBHOOK_SYNC_REPLY_TIMEOUT_MS,
      inboxMaxItems: OFFICIAL_WEBHOOK_INBOX_MAX_ITEMS,
      inboxMaxBytes: OFFICIAL_WEBHOOK_INBOX_MAX_BYTES,
      inboxTtlMs: OFFICIAL_WEBHOOK_INBOX_TTL_MS,
    };
  }

  private sendHostEnvelope(envelope: RelayEnvelope): boolean {
    let sent = false;
    for (const socket of this.ctx.getWebSockets(roleTag('host'))) {
      const att = this.getAttachment(socket);
      if (!att || att.replaced) continue;
      if (this.sendEnvelope(socket, envelope)) sent = true;
    }
    return sent;
  }

  private getAttachment(ws: WebSocket): RelaySocketAttachment | null {
    const raw = ws.deserializeAttachment() as Partial<RelaySocketAttachment> | null;
    if (!raw || raw.v !== 1 || typeof raw.peerId !== 'string' || typeof raw.hostId !== 'string') {
      return null;
    }
    return raw as RelaySocketAttachment;
  }

  private async requireHost(request: Request, expectedHostId: string): Promise<StoredPeer> {
    const token = extractBearerToken(request);
    if (!token) throw new RelayHttpError(401, 'UNAUTHORIZED');
    const hash = await sha256Hex(token);
    const peer = this.storage.findActivePeerByTokenHash(hash);
    if (!peer || peer.role !== 'host' || peer.peerId !== expectedHostId) {
      throw new RelayHttpError(401, 'UNAUTHORIZED');
    }
    return peer;
  }

  private async scheduleExpiryAlarm(): Promise<void> {
    const next = this.storage.nextExpiryTimestamp();
    if (next !== null) {
      await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 1_000));
    }
  }

  private wakePollers(requestId: string): void {
    const set = this.pollWaiters.get(requestId);
    if (!set) return;
    this.pollWaiters.delete(requestId);
    for (const done of [...set]) done();
  }

  private sendEnvelope(ws: WebSocket, envelope: RelayEnvelope): boolean {
    try {
      ws.send(JSON.stringify(envelope));
      return true;
    } catch {
      return false;
    }
  }

  private broadcastPresence(changedPeerId: string, online: boolean, reason?: string, excludeConnId?: string): void {
    const envelope = buildPresenceEnvelope({ peerId: changedPeerId, online, reason });
    for (const socket of this.ctx.getWebSockets()) {
      const att = this.getAttachment(socket);
      if (!att || att.replaced) continue;
      if (att.peerId === changedPeerId || (excludeConnId && att.connId === excludeConnId)) continue;
      this.sendEnvelope(socket, envelope);
    }
  }

  private notifyHost(payload: Record<string, unknown>): void {
    const envelope: RelayEnvelope = { v: 1, kind: 'presence', payload };
    for (const socket of this.ctx.getWebSockets(roleTag('host'))) {
      const att = this.getAttachment(socket);
      if (!att || att.replaced) continue;
      this.sendEnvelope(socket, envelope);
    }
  }

  private disconnectPeer(peerId: string, code: number, reason: string, broadcastReason?: string): void {
    let disconnected = false;
    for (const socket of this.ctx.getWebSockets(peerTag(peerId))) {
      const att = this.getAttachment(socket);
      if (att && !att.replaced) {
        socket.serializeAttachment({ ...att, replaced: true } satisfies RelaySocketAttachment);
        disconnected = true;
      }
      try {
        socket.close(code, reason);
      } catch {
        // Ignore already-closed sockets.
      }
    }
    if (disconnected && broadcastReason) {
      this.broadcastPresence(peerId, false, broadcastReason);
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const pathname = url.pathname;
    const hostId = request.headers.get(INTERNAL_HOST_ID_HEADER)?.trim() ?? '';

    try {
      // Non-production hibernation diagnostics for automated staging verification (AC-CF-2).
      if (method === 'GET' && pathname === '/v1/_diag/hibernation' && this.env.RELAY_ENV !== 'production') {
        const sockets = this.ctx.getWebSockets();
        const autoResponseTimestamps = sockets.map((ws) => ({
          peerId: this.getAttachment(ws)?.peerId ?? 'unknown',
          lastAutoResponseAt: this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? null,
        }));
        return jsonResponse(200, {
          hostId,
          activeSockets: sockets.length,
          messageHandledCount: this.messageHandledCount,
          peerCount: this.storage.peerCount(),
          autoResponseTimestamps,
        });
      }

      if (!isValidRelayHostId(hostId)) {
        throw new RelayHttpError(400, 'INVALID_INPUT');
      }

      if (pathname === '/v1/ws') {
        return await this.handleWebSocketUpgrade(request, url, hostId);
      }

      if (method === 'POST' && pathname === '/v1/hosts/register') {
        const body = await readJsonBody(request);
        const bodyHostId = typeof body.hostId === 'string' ? body.hostId.trim() : '';
        if (bodyHostId !== hostId) {
          throw new RelayHttpError(400, 'INVALID_INPUT');
        }
        const hasProofFields = 'hostPubKey' in body || 'sig' in body || 'ts' in body;
        const requireSig = this.env.REQUIRE_REGISTER_SIGNATURE === 'true';
        let verifiedPubKeyHash: string | null = null;
        if (hasProofFields || requireSig) {
          const verified = await verifyEd25519HostRegistration(hostId, body, Date.now());
          if (!verified) {
            throw new RelayHttpError(400, 'INVALID_SIGNATURE');
          }
          verifiedPubKeyHash = verified.pubKeyHash;
        }

        const existing = this.storage.getPeer(hostId);
        if (existing) {
          const token = extractBearerToken(request);
          const tokenHash = token ? await sha256Hex(token) : null;
          if (!tokenHash || existing.revoked || !safeEqualHex(existing.tokenHash, tokenHash)) {
            throw new RelayHttpError(403, 'FORBIDDEN');
          }
          return jsonResponse(200, { hostId, registered: true });
        }

        const minted = await mintHostToken(hostId);
        this.storage.upsertPeerIfChanged({
          peerId: hostId,
          role: 'host',
          tokenHash: minted.tokenHash,
          pubKeyHash: verifiedPubKeyHash,
          now: Date.now(),
        });
        return jsonResponse(201, { hostId, hostToken: minted.token });
      }

      if (method === 'POST' && pathname === '/v1/pair/create') {
        await this.requireHost(request, hostId);
        const now = Date.now();
        for (const expiredId of this.storage.pruneExpired(now)) this.wakePollers(expiredId);

        const body = await readJsonBody(request);
        const joinCodeHash = typeof body.joinCodeHash === 'string' ? body.joinCodeHash.trim().toLowerCase() : '';
        if (!RELAY_TOKEN_HASH_PATTERN.test(joinCodeHash)) {
          throw new RelayHttpError(400, 'INVALID_INPUT', 'joinCodeHash must be 64-char sha256 hex');
        }
        const shortShard =
          typeof body.shortCodeShardKey === 'string' ? body.shortCodeShardKey.trim().toUpperCase() : '';
        const shortLookup =
          typeof body.shortCodeLookupHash === 'string' ? body.shortCodeLookupHash.trim().toLowerCase() : '';
        const sealedOffer = typeof body.sealedOffer === 'string' ? body.sealedOffer.trim() : '';
        const hasShort = Boolean(shortShard || shortLookup || sealedOffer);
        if (
          hasShort &&
          (!/^[0-9A-HJKMNP-TV-Z]$/.test(shortShard) ||
            !RELAY_TOKEN_HASH_PATTERN.test(shortLookup) ||
            !sealedOffer ||
            sealedOffer.length > MAX_SEALED_SHORT_OFFER_BYTES)
        ) {
          throw new RelayHttpError(400, 'INVALID_INPUT', 'invalid short code offer');
        }
        if (this.storage.countActiveJoinCodes(now) >= MAX_ACTIVE_JOIN_CODES) {
          throw new RelayHttpError(429, 'RATE_LIMITED', 'too many active join codes', 30);
        }
        const ttlRaw = typeof body.ttlMs === 'number' ? body.ttlMs : DEFAULT_PAIR_TTL_MS;
        const clampedTtl = Math.min(Math.max(ttlRaw, 10_000), DEFAULT_PAIR_TTL_MS);
        const expiresAt = now + clampedTtl;
        this.storage.insertJoinCode(
          joinCodeHash,
          expiresAt,
          hasShort ? { shardKey: shortShard, lookupHash: shortLookup } : undefined,
        );
        if (hasShort && this.env.PAIR_CODE_INDEX) {
          const indexStub = this.env.PAIR_CODE_INDEX.get(this.env.PAIR_CODE_INDEX.idFromName(`shard-${shortShard}`));
          const regRes = await indexStub.fetch('https://internal/internal/short-code/register', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ lookupHash: shortLookup, hostId, sealedOffer, expiresAt }),
          });
          if (!regRes.ok) {
            throw new RelayHttpError(502, 'SHORT_CODE_REGISTER_FAILED');
          }
        }
        await this.scheduleExpiryAlarm();
        return jsonResponse(200, { expiresAt });
      }

      if (method === 'POST' && pathname === '/v1/pair/submit') {
        const now = Date.now();
        for (const expiredId of this.storage.pruneExpired(now)) this.wakePollers(expiredId);

        const body = await readJsonBody(request);
        const bodyHostId = typeof body.hostId === 'string' ? body.hostId.trim() : '';
        const joinCode = typeof body.joinCode === 'string' ? body.joinCode.trim() : '';
        const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
        const deviceName = typeof body.deviceName === 'string' ? body.deviceName.trim().slice(0, 80) : '';
        const platform = typeof body.platform === 'string' ? body.platform.trim().slice(0, 32) : 'unknown';
        const devicePubKey = typeof body.devicePubKey === 'string' ? body.devicePubKey.trim() : '';
        const proof = typeof body.proof === 'string' ? body.proof.trim() : '';
        const mode: 'qr' | 'short_code' = body.mode === 'short_code' ? 'short_code' : 'qr';
        const deviceNonce = typeof body.deviceNonce === 'string' ? body.deviceNonce.trim() : null;

        if (bodyHostId !== hostId || !joinCode || !deviceId || !deviceName || !devicePubKey || !proof) {
          throw new RelayHttpError(400, 'INVALID_INPUT');
        }
        if (mode === 'short_code' && (!deviceNonce || !/^[A-Za-z0-9_-]{43}$/.test(deviceNonce))) {
          throw new RelayHttpError(400, 'INVALID_INPUT', 'short_code submission requires a valid deviceNonce');
        }

        const codeHash = await sha256Hex(joinCode);
        const consumed = this.storage.consumeJoinCode(codeHash, now);
        if (consumed.shortCode && this.env.PAIR_CODE_INDEX) {
          const indexStub = this.env.PAIR_CODE_INDEX.get(
            this.env.PAIR_CODE_INDEX.idFromName(`shard-${consumed.shortCode.shardKey}`),
          );
          await indexStub
            .fetch('https://internal/internal/short-code/delete', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ lookupHash: consumed.shortCode.lookupHash }),
            })
            .catch(() => {});
        }
        if (consumed.status === 'invalid') throw new RelayHttpError(400, 'PAIR_CODE_INVALID');
        if (consumed.status === 'expired') throw new RelayHttpError(410, 'PAIR_EXPIRED');

        if (this.storage.countPendingPairRequests(now) >= MAX_PENDING_REQUESTS) {
          throw new RelayHttpError(429, 'RATE_LIMITED', 'too many pending pairing requests', 30);
        }

        const requestId = formatSelfRoutingRequestId(hostId, randomHex(12));
        const pollToken = randomBase64Url(24);
        const pollTokenHash = await sha256Hex(pollToken);
        const expiresAt = now + DEFAULT_PAIR_TTL_MS;

        this.storage.insertPairRequest({
          requestId,
          pollTokenHash,
          deviceId,
          deviceName,
          platform,
          devicePubKey,
          proof,
          mode,
          deviceNonce,
          hostNonce: null,
          status: 'pending',
          certJson: null,
          oneTimeToken: null,
          createdAt: now,
          expiresAt,
        });
        await this.scheduleExpiryAlarm();

        const view: PendingPairPublicView = {
          requestId,
          hostId,
          deviceId,
          deviceName,
          platform,
          devicePubKey,
          proof,
          mode,
          ...(deviceNonce ? { deviceNonce } : {}),
          createdAt: now,
          expiresAt,
        };
        this.notifyHost({ event: 'pair.submitted', request: view });
        return jsonResponse(202, { requestId, pollToken, expiresAt });
      }

      if (method === 'GET' && pathname === '/v1/pair/pending') {
        await this.requireHost(request, hostId);
        const now = Date.now();
        for (const expiredId of this.storage.pruneExpired(now)) this.wakePollers(expiredId);
        return jsonResponse(200, { requests: this.storage.listPendingPairRequests(hostId, now) });
      }

      if (method === 'POST' && pathname === '/v1/pair/reveal') {
        await this.requireHost(request, hostId);
        const now = Date.now();
        for (const expiredId of this.storage.pruneExpired(now)) this.wakePollers(expiredId);

        const body = await readJsonBody(request);
        const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';
        const hostNonce = typeof body.hostNonce === 'string' ? body.hostNonce.trim() : '';
        if (!requestId || !/^[A-Za-z0-9_-]{43}$/.test(hostNonce)) {
          throw new RelayHttpError(400, 'INVALID_INPUT');
        }
        const ok = this.storage.setPairRequestHostNonce(requestId, hostNonce);
        if (!ok) throw new RelayHttpError(404, 'PAIR_REQUEST_NOT_FOUND');
        this.wakePollers(requestId);
        return jsonResponse(200, { ok: true });
      }

      if (method === 'POST' && pathname === '/v1/pair/decide') {
        await this.requireHost(request, hostId);
        const now = Date.now();
        for (const expiredId of this.storage.pruneExpired(now)) this.wakePollers(expiredId);

        const body = await readJsonBody(request);
        const requestId = typeof body.requestId === 'string' ? body.requestId : '';
        const approve = body.approve === true;
        const cert = body.cert as DeviceCert | undefined;
        const relayToken = typeof body.relayToken === 'string' ? body.relayToken : undefined;

        const entry = this.storage.getPairRequest(requestId);
        if (!entry || entry.status !== 'pending') {
          throw new RelayHttpError(404, 'PAIR_REQUEST_NOT_FOUND');
        }
        if (approve) {
          if (!cert || cert.deviceId !== entry.deviceId || cert.hostId !== hostId) {
            throw new RelayHttpError(400, 'INVALID_INPUT', 'approval requires matching device cert');
          }
          if (relayToken) {
            this.storage.upsertPeerIfChanged({
              peerId: entry.deviceId,
              role: 'device',
              tokenHash: await sha256Hex(relayToken),
              now,
            });
          }
        }

        this.storage.decidePairRequest({
          requestId,
          approve,
          cert: approve ? cert : undefined,
          oneTimeToken: approve ? relayToken : undefined,
          expiresAt: now + DEFAULT_PAIR_TTL_MS,
        });
        await this.scheduleExpiryAlarm();
        this.wakePollers(requestId);
        return jsonResponse(200, { ok: true });
      }

      const pollMatch = /^\/v1\/pair\/poll\/([A-Za-z0-9_-]+)$/.exec(pathname);
      if (method === 'GET' && pollMatch) {
        const requestId = pollMatch[1]!;
        const pollToken = request.headers.get(POLL_TOKEN_HEADER)?.trim() ?? '';
        const waitParam = Number(url.searchParams.get('waitMs') ?? '0');
        const waitMs = Number.isFinite(waitParam) && waitParam > 0 ? Math.min(waitParam, MAX_LONG_POLL_WAIT_MS) : 0;
        const afterReveal = url.searchParams.get('afterReveal') === '1';

        const now = Date.now();
        for (const expiredId of this.storage.pruneExpired(now)) this.wakePollers(expiredId);

        const entry = this.storage.getPairRequest(requestId);
        if (!entry) return jsonResponse(200, { status: 'expired' });
        if (!pollToken || !safeEqualHex(await sha256Hex(pollToken), entry.pollTokenHash)) {
          throw new RelayHttpError(403, 'FORBIDDEN');
        }

        const shouldWait = entry.status === 'pending' && waitMs > 0 && (afterReveal || !entry.hostNonce);
        if (shouldWait) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(done, waitMs);
            let set = this.pollWaiters.get(requestId);
            if (!set) {
              set = new Set();
              this.pollWaiters.set(requestId, set);
            }
            function done() {
              clearTimeout(timer);
              set?.delete(done);
              resolve();
            }
            set.add(done);
          });
        }

        for (const expiredId of this.storage.pruneExpired(Date.now())) this.wakePollers(expiredId);
        const current = this.storage.getPairRequest(requestId);
        if (!current) return jsonResponse(200, { status: 'expired' });
        if (current.status === 'pending') {
          return jsonResponse(200, {
            status: 'pending',
            expiresAt: current.expiresAt,
            ...(current.hostNonce ? { hostNonce: current.hostNonce } : {}),
          });
        }

        // One-time retrieval: remove pairing row immediately after delivering decision.
        this.storage.deletePairRequest(requestId);
        if (current.status === 'rejected') {
          return jsonResponse(200, { status: 'rejected' });
        }

        const cert = current.certJson ? (JSON.parse(current.certJson) as DeviceCert) : undefined;
        return jsonResponse(200, {
          status: 'approved',
          cert,
          deviceId: current.deviceId,
          ...(current.oneTimeToken ? { relayToken: current.oneTimeToken } : {}),
        });
      }

      if (method === 'POST' && pathname === '/v1/peers/admit') {
        await this.requireHost(request, hostId);
        const body = await readJsonBody(request);
        const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
        const tokenHash = typeof body.tokenHash === 'string' ? body.tokenHash.trim().toLowerCase() : '';
        if (!deviceId || deviceId.length > 128 || !RELAY_TOKEN_HASH_PATTERN.test(tokenHash)) {
          throw new RelayHttpError(400, 'INVALID_INPUT');
        }
        this.storage.upsertPeerIfChanged({
          peerId: deviceId,
          role: 'device',
          tokenHash,
          now: Date.now(),
        });
        return jsonResponse(200, { admitted: true });
      }

      if (method === 'POST' && pathname === '/v1/peers/admit-batch') {
        await this.requireHost(request, hostId);
        const body = await readJsonBody(request);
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
        const now = Date.now();
        let updated = 0;
        for (const entry of validated) {
          if (
            this.storage.upsertPeerIfChanged({
              peerId: entry.deviceId,
              role: 'device',
              tokenHash: entry.tokenHash,
              now,
            })
          ) {
            updated++;
          }
        }
        return jsonResponse(200, { admitted: validated.length, updated });
      }

      if (method === 'POST' && pathname === '/v1/peers/revoke') {
        await this.requireHost(request, hostId);
        const body = await readJsonBody(request);
        const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
        if (!deviceId) throw new RelayHttpError(400, 'INVALID_INPUT');
        this.storage.revokePeer(deviceId, Date.now());
        this.disconnectPeer(deviceId, RELAY_CLOSE_DEVICE_REMOVED, 'device revoked', 'revoked');
        return jsonResponse(200, { revoked: true });
      }

      if (method === 'POST' && pathname === '/v1/push/dispatch') {
        await this.requireHost(request, hostId);
        const body = await readJsonBody(request);
        const validated = validatePushDispatchBody(body);
        if (!validated.ok) {
          throw new RelayHttpError(validated.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, validated.code);
        }
        const { deviceId, platform, pushToken, collapseId, sealedPayload, apnsEnvironment } = validated.value;
        const peer = this.storage.getPeer(deviceId);
        if (!peer || peer.role !== 'device' || peer.revoked) {
          throw new RelayHttpError(403, 'PEER_NOT_ADMITTED');
        }
        let forwarded = false;
        let unregistered = false;
        let outcome: string | undefined;
        if (this.env.PUSH_GATEWAY) {
          const upstreamRes = await this.env.PUSH_GATEWAY.fetch('https://push-gateway.internal/v1/push/dispatch', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              hostId,
              deviceId,
              platform,
              pushToken,
              collapseId,
              sealedPayload,
              ...(apnsEnvironment ? { apnsEnvironment } : {}),
            }),
          });
          if (upstreamRes.ok) {
            try {
              const upstreamBody = (await upstreamRes.json()) as {
                forwarded?: boolean;
                unregistered?: boolean;
                outcome?: string;
              };
              forwarded = upstreamBody.forwarded === true;
              unregistered = upstreamBody.unregistered === true;
              outcome = typeof upstreamBody.outcome === 'string' ? upstreamBody.outcome : undefined;
            } catch {
              forwarded = true;
            }
          }
        }
        return jsonResponse(202, {
          accepted: true,
          forwarded,
          ...(unregistered ? { unregistered: true } : {}),
          ...(outcome ? { outcome } : {}),
        });
      }

      // --- Public Webhook Ingress Host Control APIs ---

      if (method === 'PUT' && pathname === '/v1/webhooks/seal-key') {
        const hostPeer = await this.requireHost(request, hostId);
        const body = await readJsonBody(request);
        const verified = await verifyEd25519WebhookSealKeyRegistration(hostId, body, Date.now());
        if (!verified) {
          throw new RelayHttpError(400, 'INVALID_SIGNATURE');
        }
        if (hostPeer.pubKeyHash && !safeEqualHex(hostPeer.pubKeyHash, verified.hostPubKeyHash)) {
          throw new RelayHttpError(403, 'HOST_KEY_MISMATCH');
        }
        this.storage.setWebhookSealKey(verified.keyId, verified.sealPubKey, Date.now());
        return jsonResponse(200, { ok: true, keyId: verified.keyId });
      }

      if (method === 'POST' && pathname === '/v1/webhooks/endpoints/sync') {
        await this.requireHost(request, hostId);
        const limits = this.webhookLimits();
        const body = await readJsonBody(request);
        if (!Array.isArray(body.endpoints) || body.endpoints.length > limits.maxEndpoints) {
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
                ? Math.min(limits.maxBodyBytes, Math.max(1024, Math.floor(rec.maxBodyBytes)))
                : limits.maxBodyBytes,
            allowSyncReply: rec.allowSyncReply !== false,
            allowAuthorizationHeader: rec.allowAuthorizationHeader === true,
            extraHeaders,
          });
        }
        const res = this.storage.syncWebhookEndpoints(validated, limits.maxBodyBytes, Date.now());
        return jsonResponse(200, {
          ...res,
          limits: {
            maxEndpoints: limits.maxEndpoints,
            dailyQuota: limits.dailyQuota,
            maxBodyBytes: limits.maxBodyBytes,
            inboxMaxItems: limits.inboxMaxItems,
            inboxMaxBytes: limits.inboxMaxBytes,
            inboxTtlMs: limits.inboxTtlMs,
          },
        });
      }

      const deleteWebhookMatch = /^\/v1\/webhooks\/endpoints\/([A-Za-z0-9._:-]{1,128})$/.exec(pathname);
      if (method === 'DELETE' && deleteWebhookMatch) {
        await this.requireHost(request, hostId);
        const res = this.storage.deleteWebhookEndpoint(deleteWebhookMatch[1]!);
        return jsonResponse(200, res);
      }

      if (method === 'GET' && pathname === '/v1/webhooks/pending') {
        await this.requireHost(request, hostId);
        const now = Date.now();
        const limits = this.webhookLimits();
        const limitParam = Number.parseInt(url.searchParams.get('limit') ?? '20', 10);
        const page = this.storage.listPendingWebhookDeliveries(Number.isFinite(limitParam) ? limitParam : 20, now);
        const droppedSinceLastDrain = this.storage.consumeDroppedSinceDrain();
        const quota = this.storage.getDailyWebhookQuotaStatus(now, limits.dailyQuota);
        return jsonResponse(200, {
          items: page.items,
          remaining: page.remaining,
          droppedSinceLastDrain,
          dailyUsed: quota.used,
          dailyLimit: quota.limit,
          dailyResetAt: quota.resetAt,
        });
      }

      if (method === 'POST' && pathname === '/v1/webhooks/ack') {
        await this.requireHost(request, hostId);
        const body = await readJsonBody(request);
        if (!Array.isArray(body.deliveryIds) || body.deliveryIds.length > 100) {
          throw new RelayHttpError(400, 'INVALID_INPUT');
        }
        const ids = body.deliveryIds.filter(
          (x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 160,
        );
        const acked = this.storage.ackWebhookDeliveries(ids);
        return jsonResponse(200, { acked });
      }

      // --- Public Webhook External Ingress (`POST /v1/wh/:ingressToken`) ---
      const whMatch = /^\/v1\/wh\/([A-Za-z0-9_-]+)$/.exec(pathname);
      if (method === 'POST' && whMatch) {
        return await this.handlePublicWebhookIngress(request, url, hostId, whMatch[1]!);
      }

      return jsonResponse(404, { error: { code: 'NOT_FOUND' } });
    } catch (error) {
      if (error instanceof RelayHttpError) {
        return jsonResponse(
          error.status,
          { error: { code: error.code, message: error.message } },
          error.retryAfterSec ? { 'retry-after': String(error.retryAfterSec) } : undefined,
        );
      }
      return jsonResponse(500, { error: { code: 'INTERNAL_ERROR' } });
    }
  }

  private async handleWebSocketUpgrade(request: Request, url: URL, hostId: string): Promise<Response> {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      throw new RelayHttpError(426, 'UPGRADE_REQUIRED');
    }
    const token = extractBearerToken(request) ?? url.searchParams.get('token')?.trim() ?? null;
    if (!token) throw new RelayHttpError(401, 'UNAUTHORIZED');

    const tokenHash = await sha256Hex(token);
    const peer = this.storage.findActivePeerByTokenHash(tokenHash);
    if (!peer) throw new RelayHttpError(401, 'UNAUTHORIZED');

    const existingSamePeer = this.ctx.getWebSockets(peerTag(peer.peerId));
    const allSockets = this.ctx.getWebSockets();
    const activeNonReplacedCount = allSockets.filter((s) => !this.getAttachment(s)?.replaced).length;
    if (activeNonReplacedCount >= this.maxConnections() && existingSamePeer.length === 0) {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server, [peerTag(peer.peerId), roleTag(peer.role)]);
      server.serializeAttachment({
        v: 1,
        peerId: peer.peerId,
        hostId,
        role: peer.role,
        connId: crypto.randomUUID(),
        connectedAt: Date.now(),
        replaced: true,
      } satisfies RelaySocketAttachment);
      server.close(RELAY_CLOSE_TOO_MANY_CONNECTIONS, 'too many connections');
      return new Response(null, { status: 101, webSocket: client });
    }

    const connId = crypto.randomUUID();
    // Mark and close older connections for the same peerId BEFORE accepting the replacement
    // so `webSocketClose` never broadcasts a spurious offline presence event.
    for (const oldSocket of existingSamePeer) {
      const oldAtt = this.getAttachment(oldSocket);
      if (oldAtt && !oldAtt.replaced) {
        oldSocket.serializeAttachment({ ...oldAtt, replaced: true } satisfies RelaySocketAttachment);
      }
      try {
        oldSocket.close(RELAY_CLOSE_REPLACED, 'replaced by newer connection');
      } catch {
        // Ignore already-closed sockets.
      }
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server, [peerTag(peer.peerId), roleTag(peer.role)]);
    const attachment: RelaySocketAttachment = {
      v: 1,
      peerId: peer.peerId,
      hostId,
      role: peer.role,
      connId,
      connectedAt: Date.now(),
      replaced: false,
    };
    server.serializeAttachment(attachment);

    const hostOnline = this.ctx.getWebSockets(roleTag('host')).some((s) => !this.getAttachment(s)?.replaced);
    const pendingWebhookCount = peer.role === 'host' ? this.storage.getInboxStats(Date.now()).count : undefined;

    this.sendEnvelope(
      server,
      buildRegisteredEnvelope({
        peerId: peer.peerId,
        hostId,
        role: peer.role,
        hostOnline,
        pendingWebhookCount,
      }),
    );

    this.broadcastPresence(peer.peerId, true, undefined, connId);
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Hibernation WebSocket message handler.
   * Only woken for non-keepalive business frames; static `RELAY_PING_FRAME`
   * never triggers this callback.
   */
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.messageHandledCount++;
    const sender = this.getAttachment(ws);
    if (!sender || sender.replaced) return;

    const byteLength = typeof message === 'string' ? encoder.encode(message).byteLength : message.byteLength;
    const rawText =
      byteLength <= MAX_FRAME_BYTES ? (typeof message === 'string' ? message : decoder.decode(message)) : '';
    let resolvedTargetSocket: WebSocket | undefined;

    const decision = routeRelayInboundFrame({
      sender: { peerId: sender.peerId, hostId: sender.hostId, role: sender.role },
      byteLength,
      rawText,
      checkBurst: (lane) =>
        evaluateRelayBurstWindow(this.burstBuckets, sender.connId, lane, Date.now(), {
          windowMs: BURST_WINDOW_MS,
          maxBulkFramesPerWindow: MAX_BULK_FRAMES_PER_SEC,
          maxHardFramesPerWindow: MAX_HARD_FRAMES_PER_SEC,
        }),
      resolveTarget: (targetId) => {
        resolvedTargetSocket = this.ctx.getWebSockets(peerTag(targetId)).find((s) => {
          const att = this.getAttachment(s);
          return Boolean(att && !att.replaced && att.hostId === sender.hostId);
        });
        return { exists: Boolean(resolvedTargetSocket) };
      },
    });

    if (decision.action === 'reply') {
      this.sendEnvelope(ws, decision.envelope);
    } else if (decision.action === 'close') {
      ws.close(decision.code, decision.reason);
    } else if (decision.action === 'webhook_reply') {
      this.webhookReplies.resolve(decision.reply);
    } else if (decision.action === 'forward' && resolvedTargetSocket) {
      if (!this.sendEnvelope(resolvedTargetSocket, decision.envelope)) {
        resolvedTargetSocket.close(RELAY_CLOSE_CONGESTED, 'relay congested');
      }
    }
  }

  private handleSocketDisconnect(ws: WebSocket): void {
    const att = this.getAttachment(ws);
    if (!att) return;
    this.burstBuckets.delete(att.connId);
    if (att.replaced) return;

    const stillActive = this.ctx.getWebSockets(peerTag(att.peerId)).some((other) => {
      if (other === ws) return false;
      const otherAtt = this.getAttachment(other);
      return Boolean(otherAtt && !otherAtt.replaced);
    });
    if (stillActive) return;

    this.broadcastPresence(att.peerId, false, att.role === 'host' ? 'host_offline' : 'device_offline', att.connId);
  }

  async webSocketClose(ws: WebSocket, _code: number, _reason: string, _wasClean: boolean): Promise<void> {
    this.handleSocketDisconnect(ws);
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    this.handleSocketDisconnect(ws);
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    for (const expiredId of this.storage.pruneExpired(now)) {
      this.wakePollers(expiredId);
    }
    const next = this.storage.nextExpiryTimestamp();
    if (next !== null) {
      await this.ctx.storage.setAlarm(Math.max(next, now + 1_000));
    } else if (
      this.ctx.getWebSockets().length === 0 &&
      this.storage.peerCount() === 0 &&
      this.storage.webhookEndpointCount() === 0 &&
      this.storage.getInboxStats().count === 0
    ) {
      await this.ctx.storage.deleteAll();
    }
  }

  private async handlePublicWebhookIngress(
    request: Request,
    url: URL,
    hostId: string,
    ingressToken: string,
  ): Promise<Response> {
    const tokenHash = await sha256Hex(ingressToken);
    const endpoint = this.storage.findActiveWebhookEndpointByTokenHash(tokenHash);
    if (!endpoint) {
      return jsonResponse(404, { error: { code: 'NOT_FOUND' } });
    }

    const sealKey = this.storage.getWebhookSealKey();
    if (!sealKey) {
      return jsonResponse(
        503,
        { error: { code: 'HOST_SEAL_KEY_MISSING', message: 'host webhook sealing key not registered' } },
        { 'retry-after': '60' },
      );
    }
    const sealPubKeyBytes = decodeBase64Url(sealKey.sealPubKey);
    if (!sealPubKeyBytes || sealPubKeyBytes.byteLength !== 32) {
      return jsonResponse(503, { error: { code: 'HOST_SEAL_KEY_INVALID' } }, { 'retry-after': '60' });
    }

    const limits = this.webhookLimits();
    const maxBodyBytes = Math.min(limits.maxBodyBytes, endpoint.maxBodyBytes);
    const declaredLength = Number(request.headers.get('content-length') ?? '0');
    if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
      return jsonResponse(413, { error: { code: 'PAYLOAD_TOO_LARGE', maxBytes: maxBodyBytes } });
    }
    const rawBuf = await readBoundedRequestBody(request, maxBodyBytes);
    if (rawBuf === null) {
      return jsonResponse(413, { error: { code: 'PAYLOAD_TOO_LARGE', maxBytes: maxBodyBytes } });
    }
    if (rawBuf.byteLength === 0) {
      return jsonResponse(400, { error: { code: 'EMPTY_BODY' } });
    }

    const now = Date.now();
    const quota = this.storage.consumeDailyWebhookQuota(now, limits.dailyQuota);
    if (!quota.allowed) {
      if (quota.firstTimeExhausted) {
        this.sendHostEnvelope({
          v: 1,
          kind: 'webhook.quota',
          payload: {
            dailyUsed: quota.used,
            dailyLimit: quota.limit,
            resetAt: quota.resetAt,
          },
        });
      }
      const retryAfterSec = Math.max(60, Math.ceil((quota.resetAt - now) / 1000));
      return jsonResponse(
        429,
        { error: { code: 'WEBHOOK_DAILY_QUOTA_EXCEEDED', resetAt: quota.resetAt } },
        { 'retry-after': String(retryAfterSec) },
      );
    }

    const deliveryId = `whd_${randomHex(12)}`;
    const filteredHeaders = filterWebhookHeaders(request.headers.entries(), {
      allowAuthorization: endpoint.allowAuthorizationHeader,
      extraHeaders: endpoint.extraHeaders,
    });
    const filteredQuery = filterWebhookQuery(url.searchParams);
    const contentType = filteredHeaders['content-type'];

    // Edge-sealed immediately in RAM; plaintext bytes are never persisted or logged.
    const sealed = await sealWebhookEnvelopeWebCrypto(
      sealPubKeyBytes,
      {
        hostId,
        endpointId: endpoint.endpointId,
        deliveryId,
        relayReceivedAt: now,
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

    const hostSockets = this.ctx.getWebSockets(roleTag('host')).filter((s) => !this.getAttachment(s)?.replaced);
    if (hostSockets.length > 0 && endpoint.allowSyncReply) {
      const replyPromise = this.webhookReplies.wait(deliveryId, limits.syncTimeoutMs);

      const delivered = this.sendHostEnvelope({
        v: 1,
        kind: 'webhook.deliver',
        payload: {
          deliveryId,
          endpointId: endpoint.endpointId,
          relayReceivedAt: now,
          replyDeadlineMs: limits.syncTimeoutMs,
          sealed,
        },
      });

      if (delivered) {
        const reply = await replyPromise;
        if (reply) {
          return new Response(reply.body ?? JSON.stringify({ accepted: reply.status < 400, deliveryId }), {
            status: reply.status,
            headers: {
              'content-type': reply.contentType ?? 'application/json; charset=utf-8',
              'x-content-type-options': 'nosniff',
              'cache-control': 'no-store',
            },
          });
        }
      } else {
        this.webhookReplies.cancel(deliveryId);
      }
    }

    // Host offline or synchronous window timed out: apply endpoint's offline policy.
    if (endpoint.offlinePolicy === 'reject_503') {
      return jsonResponse(
        503,
        { error: { code: 'HOST_OFFLINE', message: 'target host is currently offline' } },
        { 'retry-after': '60' },
      );
    }

    const queued = this.storage.enqueueWebhookDelivery({
      deliveryId,
      endpointId: endpoint.endpointId,
      relayReceivedAt: now,
      expiresAt: now + limits.inboxTtlMs,
      sealed,
      maxItems: limits.inboxMaxItems,
      maxBytes: limits.inboxMaxBytes,
    });
    if (queued === 'overflow') {
      return jsonResponse(
        429,
        { error: { code: 'WEBHOOK_INBOX_FULL', message: 'offline buffer full; retry later' } },
        { 'retry-after': '300' },
      );
    }
    await this.scheduleExpiryAlarm();
    return jsonResponse(202, { accepted: true, queued: true, deliveryId });
  }
}
