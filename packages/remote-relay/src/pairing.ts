import { randomBytes } from 'node:crypto';
import { formatSelfRoutingRequestId, type DeviceCert } from '@tidehand/remote-protocol';
import { safeEqualHex, sha256Hex, type RelayPeerStore } from './store';

export const DEFAULT_PAIR_TTL_MS = 5 * 60 * 1000;
const MAX_ACTIVE_JOIN_CODES_PER_HOST = 3;
const MAX_PENDING_REQUESTS_PER_HOST = 5;
const SUBMIT_RATE_WINDOW_MS = 10 * 60 * 1000;
const MAX_SUBMITS_PER_SOURCE = 20;
const SHORT_RESOLVE_RATE_WINDOW_MS = 60 * 1000;
const MAX_SHORT_RESOLVES_PER_SOURCE = 5;
const MAX_SHORT_RESOLVE_HITS_PER_CODE = 3;
const MAX_SEALED_OFFER_LENGTH = 2_048;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const NONCE_32_RE = /^[A-Za-z0-9_-]{43}$/;

export class RelayHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message?: string,
    public readonly headers?: Record<string, string>,
  ) {
    super(message ?? code);
    this.name = 'RelayHttpError';
  }
}

interface ActiveJoinCode {
  codeHash: string;
  hostId: string;
  expiresAt: number;
  shortCodeLookupHash?: string;
}

interface ActiveShortCodeEntry {
  lookupHash: string;
  hostId: string;
  joinCodeHash: string;
  sealedOffer: string;
  resolveCount: number;
  expiresAt: number;
}

export type PairSubmissionMode = 'qr' | 'short_code';

interface PendingPairEntry {
  requestId: string;
  hostId: string;
  pollTokenHash: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  devicePubKey: string;
  proof: string;
  mode: PairSubmissionMode;
  deviceNonce?: string;
  hostNonce?: string;
  createdAt: number;
  expiresAt: number;
  status: 'pending' | 'approved' | 'rejected';
  cert?: DeviceCert;
  oneTimeRelayToken?: string;
}

export interface PendingPairPublicView {
  requestId: string;
  hostId: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  devicePubKey: string;
  proof: string;
  mode?: PairSubmissionMode;
  deviceNonce?: string;
  createdAt: number;
  expiresAt: number;
}

export type PairPollResult =
  | { status: 'pending'; expiresAt: number; hostNonce?: string }
  | { status: 'rejected' }
  | { status: 'expired' }
  | { status: 'approved'; cert: DeviceCert; relayToken?: string; deviceId: string };

/**
 * Zero-knowledge pairing exchange (M04):
 * The relay never learns `hostPubKey` or `pairSecret`. It only enforces
 * one-shot `joinCode` hashes, per-source rate limits, long-polling wait queues,
 * and one-time delivery of the host-approved DeviceCert & relayToken.
 */
export class RelayPairingExchange {
  private readonly joinCodes = new Map<string, ActiveJoinCode>();
  private readonly shortCodes = new Map<string, ActiveShortCodeEntry>();
  private readonly requests = new Map<string, PendingPairEntry>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly submitsBySource = new Map<string, number[]>();
  private readonly shortResolvesBySource = new Map<string, number[]>();

  constructor(
    private readonly store: RelayPeerStore,
    private readonly now: () => number = Date.now,
    private readonly onSubmitted?: (hostId: string, view: PendingPairPublicView) => void,
  ) {}

  createJoinCode(
    hostId: string,
    joinCodeHash: string,
    ttlMs = DEFAULT_PAIR_TTL_MS,
    shortCode?: { lookupHash: string; sealedOffer: string },
  ): { expiresAt: number } {
    this.expire();
    if (!SHA256_HEX_RE.test(joinCodeHash)) {
      throw new RelayHttpError(400, 'INVALID_INPUT', 'joinCodeHash must be 64-char sha256 hex');
    }
    if (shortCode) {
      if (
        !SHA256_HEX_RE.test(shortCode.lookupHash) ||
        typeof shortCode.sealedOffer !== 'string' ||
        shortCode.sealedOffer.length === 0 ||
        shortCode.sealedOffer.length > MAX_SEALED_OFFER_LENGTH
      ) {
        throw new RelayHttpError(400, 'INVALID_INPUT', 'invalid short code offer');
      }
    }
    let activeForHost = 0;
    for (const entry of this.joinCodes.values()) {
      if (entry.hostId === hostId) activeForHost++;
    }
    if (activeForHost >= MAX_ACTIVE_JOIN_CODES_PER_HOST) {
      throw new RelayHttpError(429, 'RATE_LIMITED', 'too many active join codes');
    }
    const clampedTtl = Math.min(Math.max(ttlMs, 10_000), DEFAULT_PAIR_TTL_MS);
    const expiresAt = this.now() + clampedTtl;
    if (shortCode) {
      const existingShort = this.shortCodes.get(shortCode.lookupHash);
      if (existingShort && existingShort.hostId !== hostId && this.now() < existingShort.expiresAt) {
        throw new RelayHttpError(409, 'SHORT_CODE_CONFLICT', 'short code already registered by another host');
      }
    }
    this.joinCodes.set(joinCodeHash, {
      codeHash: joinCodeHash,
      hostId,
      expiresAt,
      ...(shortCode ? { shortCodeLookupHash: shortCode.lookupHash } : {}),
    });
    if (shortCode) {
      this.shortCodes.set(shortCode.lookupHash, {
        lookupHash: shortCode.lookupHash,
        hostId,
        joinCodeHash,
        sealedOffer: shortCode.sealedOffer,
        resolveCount: 0,
        expiresAt,
      });
    }
    return { expiresAt };
  }

  cancelJoinCode(hostId: string, joinCodeHash: string): void {
    const entry = this.joinCodes.get(joinCodeHash);
    if (entry && entry.hostId === hostId) {
      this.joinCodes.delete(joinCodeHash);
      if (entry.shortCodeLookupHash) {
        const shortEntry = this.shortCodes.get(entry.shortCodeLookupHash);
        if (shortEntry && shortEntry.hostId === hostId) {
          this.shortCodes.delete(entry.shortCodeLookupHash);
        }
      }
    }
  }

  resolveShortCode(lookupHash: string, sourceIp: string): { sealedOffer: string; expiresAt: number } {
    this.expire();
    this.enforceShortResolveRateLimit(sourceIp);
    const normalizedHash = typeof lookupHash === 'string' ? lookupHash.trim().toLowerCase() : '';
    if (!SHA256_HEX_RE.test(normalizedHash)) {
      throw new RelayHttpError(400, 'PAIR_CODE_INVALID');
    }
    const entry = this.shortCodes.get(normalizedHash);
    if (!entry) {
      throw new RelayHttpError(400, 'PAIR_CODE_INVALID');
    }
    if (this.now() >= entry.expiresAt) {
      this.shortCodes.delete(normalizedHash);
      throw new RelayHttpError(410, 'PAIR_EXPIRED');
    }
    entry.resolveCount += 1;
    if (entry.resolveCount > MAX_SHORT_RESOLVE_HITS_PER_CODE) {
      this.shortCodes.delete(normalizedHash);
      throw new RelayHttpError(400, 'PAIR_CODE_INVALID');
    }
    return { sealedOffer: entry.sealedOffer, expiresAt: entry.expiresAt };
  }

  submit(body: Record<string, unknown>, sourceIp: string): { requestId: string; pollToken: string; expiresAt: number } {
    this.expire();
    this.enforceSourceRateLimit(sourceIp);

    const hostId = typeof body.hostId === 'string' ? body.hostId.trim() : '';
    const joinCode = typeof body.joinCode === 'string' ? body.joinCode.trim() : '';
    const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
    const deviceName = typeof body.deviceName === 'string' ? body.deviceName.trim().slice(0, 80) : '';
    const platform = typeof body.platform === 'string' ? body.platform.trim().slice(0, 32) : 'unknown';
    const devicePubKey = typeof body.devicePubKey === 'string' ? body.devicePubKey.trim() : '';
    const proof = typeof body.proof === 'string' ? body.proof.trim() : '';
    const rawMode = body.mode === 'short_code' ? 'short_code' : 'qr';
    const deviceNonce = typeof body.deviceNonce === 'string' ? body.deviceNonce.trim() : undefined;

    if (!hostId || !joinCode || !deviceId || !deviceName || !devicePubKey || !proof) {
      throw new RelayHttpError(400, 'INVALID_INPUT');
    }
    if (rawMode === 'short_code' && (!deviceNonce || !NONCE_32_RE.test(deviceNonce))) {
      throw new RelayHttpError(400, 'INVALID_INPUT', 'short_code submission requires a valid deviceNonce');
    }

    const codeHash = sha256Hex(joinCode);
    const matchedCode = this.joinCodes.get(codeHash);
    if (!matchedCode || matchedCode.hostId !== hostId) {
      throw new RelayHttpError(400, 'PAIR_CODE_INVALID');
    }
    if (this.now() >= matchedCode.expiresAt) {
      this.joinCodes.delete(codeHash);
      if (matchedCode.shortCodeLookupHash) {
        const shortEntry = this.shortCodes.get(matchedCode.shortCodeLookupHash);
        if (shortEntry && shortEntry.hostId === hostId) {
          this.shortCodes.delete(matchedCode.shortCodeLookupHash);
        }
      }
      throw new RelayHttpError(410, 'PAIR_EXPIRED');
    }

    // Consume one-shot join code and any linked short code immediately so it cannot be replayed.
    this.joinCodes.delete(codeHash);
    if (matchedCode.shortCodeLookupHash) {
      const shortEntry = this.shortCodes.get(matchedCode.shortCodeLookupHash);
      if (shortEntry && shortEntry.hostId === hostId) {
        this.shortCodes.delete(matchedCode.shortCodeLookupHash);
      }
    }

    let pendingForHost = 0;
    for (const req of this.requests.values()) {
      if (req.hostId === hostId && req.status === 'pending') pendingForHost++;
    }
    if (pendingForHost >= MAX_PENDING_REQUESTS_PER_HOST) {
      throw new RelayHttpError(429, 'RATE_LIMITED', 'too many pending pairing requests');
    }

    const requestId = formatSelfRoutingRequestId(hostId, randomBytes(12).toString('hex'));
    const pollToken = randomBytes(24).toString('base64url');
    const createdAt = this.now();
    const expiresAt = createdAt + DEFAULT_PAIR_TTL_MS;

    const entry: PendingPairEntry = {
      requestId,
      hostId,
      pollTokenHash: sha256Hex(pollToken),
      deviceId,
      deviceName,
      platform,
      devicePubKey,
      proof,
      mode: rawMode,
      ...(deviceNonce ? { deviceNonce } : {}),
      createdAt,
      expiresAt,
      status: 'pending',
    };
    this.requests.set(requestId, entry);

    this.onSubmitted?.(hostId, this.toPublicView(entry));
    return { requestId, pollToken, expiresAt };
  }

  listPendingForHost(hostId: string): PendingPairPublicView[] {
    this.expire();
    return [...this.requests.values()]
      .filter((req) => req.hostId === hostId && req.status === 'pending')
      .map((req) => this.toPublicView(req));
  }

  decide(hostId: string, requestId: string, approve: boolean, cert?: DeviceCert, relayToken?: string): void {
    this.expire();
    const entry = this.requests.get(requestId);
    if (!entry || entry.hostId !== hostId || entry.status !== 'pending') {
      throw new RelayHttpError(404, 'PAIR_REQUEST_NOT_FOUND');
    }
    if (approve) {
      if (!cert || cert.deviceId !== entry.deviceId || cert.hostId !== hostId) {
        throw new RelayHttpError(400, 'INVALID_INPUT', 'approval requires matching device cert');
      }
      entry.cert = cert;
      if (relayToken) {
        this.store.upsertPeer({
          peerId: entry.deviceId,
          hostId,
          role: 'device',
          tokenHash: sha256Hex(relayToken),
          revoked: false,
          createdAt: this.now(),
        });
        entry.oneTimeRelayToken = relayToken;
      }
      entry.status = 'approved';
      // Give the polling phone a fresh retrieval window.
      entry.expiresAt = this.now() + DEFAULT_PAIR_TTL_MS;
    } else {
      entry.status = 'rejected';
    }
    this.wake(requestId);
  }

  revealHostNonce(hostId: string, requestId: string, hostNonce: string): void {
    this.expire();
    if (!NONCE_32_RE.test(hostNonce)) {
      throw new RelayHttpError(400, 'INVALID_INPUT', 'invalid hostNonce');
    }
    const entry = this.requests.get(requestId);
    if (!entry || entry.hostId !== hostId || entry.status !== 'pending') {
      throw new RelayHttpError(404, 'PAIR_REQUEST_NOT_FOUND');
    }
    entry.hostNonce = hostNonce;
    this.wake(requestId);
  }

  async poll(requestId: string, pollToken: string, waitMs = 0, afterReveal = false): Promise<PairPollResult> {
    this.expire();
    const entry = this.authorizePoll(requestId, pollToken);
    if (!entry) return { status: 'expired' };

    const shouldWait = entry.status === 'pending' && waitMs > 0 && (afterReveal || !entry.hostNonce);
    if (shouldWait) {
      const clampedWait = Math.min(waitMs, 25_000);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, clampedWait);
        timer.unref?.();
        let set = this.waiters.get(requestId);
        if (!set) {
          set = new Set();
          this.waiters.set(requestId, set);
        }
        function done() {
          clearTimeout(timer);
          set?.delete(done);
          resolve();
        }
        set.add(done);
      });
    }

    this.expire();
    const current = this.requests.get(requestId);
    if (!current) return { status: 'expired' };
    if (current.status === 'pending') {
      return {
        status: 'pending',
        expiresAt: current.expiresAt,
        ...(current.hostNonce ? { hostNonce: current.hostNonce } : {}),
      };
    }

    // One-time retrieval: delete immediately after delivering decision.
    this.requests.delete(requestId);
    if (current.status === 'rejected') return { status: 'rejected' };

    const token = current.oneTimeRelayToken;
    current.oneTimeRelayToken = undefined;
    return {
      status: 'approved',
      cert: current.cert!,
      deviceId: current.deviceId,
      ...(token ? { relayToken: token } : {}),
    };
  }

  wakeAll(): void {
    for (const requestId of [...this.waiters.keys()]) {
      this.wake(requestId);
    }
  }

  private authorizePoll(requestId: string, pollToken: string): PendingPairEntry | null {
    const entry = this.requests.get(requestId);
    if (!entry) return null;
    if (!pollToken || !safeEqualHex(sha256Hex(pollToken), entry.pollTokenHash)) {
      throw new RelayHttpError(403, 'FORBIDDEN');
    }
    return entry;
  }

  private toPublicView(entry: PendingPairEntry): PendingPairPublicView {
    return {
      requestId: entry.requestId,
      hostId: entry.hostId,
      deviceId: entry.deviceId,
      deviceName: entry.deviceName,
      platform: entry.platform,
      devicePubKey: entry.devicePubKey,
      proof: entry.proof,
      mode: entry.mode,
      ...(entry.deviceNonce ? { deviceNonce: entry.deviceNonce } : {}),
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
    };
  }

  private wake(requestId: string): void {
    const set = this.waiters.get(requestId);
    if (!set) return;
    this.waiters.delete(requestId);
    for (const done of [...set]) done();
  }

  private enforceSourceRateLimit(sourceIp: string): void {
    const now = this.now();
    const recent = (this.submitsBySource.get(sourceIp) ?? []).filter((t) => now - t < SUBMIT_RATE_WINDOW_MS);
    if (recent.length >= MAX_SUBMITS_PER_SOURCE) {
      this.submitsBySource.set(sourceIp, recent);
      throw new RelayHttpError(429, 'RATE_LIMITED');
    }
    recent.push(now);
    this.submitsBySource.set(sourceIp, recent);
  }

  private enforceShortResolveRateLimit(sourceIp: string): void {
    const now = this.now();
    const recent = (this.shortResolvesBySource.get(sourceIp) ?? []).filter(
      (t) => now - t < SHORT_RESOLVE_RATE_WINDOW_MS,
    );
    if (recent.length >= MAX_SHORT_RESOLVES_PER_SOURCE) {
      this.shortResolvesBySource.set(sourceIp, recent);
      throw new RelayHttpError(429, 'RATE_LIMITED');
    }
    recent.push(now);
    this.shortResolvesBySource.set(sourceIp, recent);
  }

  private expire(): void {
    const now = this.now();
    for (const [hash, code] of this.joinCodes) {
      if (now >= code.expiresAt) {
        this.joinCodes.delete(hash);
        if (code.shortCodeLookupHash) this.shortCodes.delete(code.shortCodeLookupHash);
      }
    }
    for (const [lookupHash, entry] of this.shortCodes) {
      if (now >= entry.expiresAt) this.shortCodes.delete(lookupHash);
    }
    for (const [reqId, req] of this.requests) {
      if (now >= req.expiresAt) {
        this.requests.delete(reqId);
        this.wake(reqId);
      }
    }
    for (const [ip, times] of this.submitsBySource) {
      const kept = times.filter((t) => now - t < SUBMIT_RATE_WINDOW_MS);
      if (kept.length === 0) this.submitsBySource.delete(ip);
      else this.submitsBySource.set(ip, kept);
    }
    for (const [ip, times] of this.shortResolvesBySource) {
      const kept = times.filter((t) => now - t < SHORT_RESOLVE_RATE_WINDOW_MS);
      if (kept.length === 0) this.shortResolvesBySource.delete(ip);
      else this.shortResolvesBySource.set(ip, kept);
    }
  }
}
