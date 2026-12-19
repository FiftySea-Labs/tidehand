import {
  buildDirectHttpBaseUrl,
  computePairProof,
  computeShortPairProof,
  decodeBase64Url,
  deriveShortPairLookupHash,
  deriveShortPairOfferKey,
  deriveShortPairProofKey,
  deriveShortPairShardKey,
  deriveShortPairVerifyCode,
  deriveVerifyCode,
  encodeBase64Url,
  isLoopbackHost,
  isPairingSafeDirectUrl,
  isPrivateRfc1918Ipv4,
  isTailnetDomain,
  isTailscaleIpv4,
  isTailscaleIpv6,
  isValidRelaySpkiPin,
  normalizeDirectEndpointHint,
  normalizeShortPairCode,
  openShortPairOffer,
  parseRelayConnectionInput,
  RemoteProtocolError,
  validateRelayBaseUrl,
  verifyDeviceCert,
  verifyShortPairCommit,
  type DeviceCert,
  type PairUriPayload,
  type RemoteCryptoProvider,
  type ShortPairOfferPayload,
} from '@tidehand/remote-protocol';
import type { ClientKind, ClientPlatform, PairedHostCredential } from './types';

const DEFAULT_LAN_PAIR_TIMEOUT_MS = 1_500;
const MAX_POLL_ATTEMPTS = 60;

export interface ExecutePairingOptions {
  crypto: RemoteCryptoProvider;
  payload: PairUriPayload;
  deviceName: string;
  platform: ClientPlatform;
  clientKind?: ClientKind;
  lanTimeoutMs?: number;
  pollWaitMs?: number;
  maxPollAttempts?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** Optional resolver returning a pin-aware `fetch` for endpoints carrying an SPKI pin. */
  resolveFetchForEndpoint?: (baseHttp: string, spkiPin?: string) => typeof fetch;
  onPhase?: (
    phase: 'submitting' | 'awaiting_approval',
    info: { verifyCode: string; endpoint: string; expiresAt?: number },
  ) => void;
}

function randomDeviceId(crypto: RemoteCryptoProvider, kind: ClientKind): string {
  const prefix = kind === 'desktop' ? 'desk' : 'mob';
  return `${prefix}-${encodeBase64Url(crypto.randomBytes(9))}`;
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  outerSignal?: AbortSignal,
): Promise<Response> {
  if (outerSignal?.aborted) {
    throw new RemoteProtocolError('PAIR_CANCELLED');
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  timer.unref?.();
  const onOuterAbort = () => ctrl.abort();
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
  try {
    return await fetchImpl(url, { ...init, signal: ctrl.signal });
  } catch (err) {
    if (outerSignal?.aborted) {
      throw new RemoteProtocolError('PAIR_CANCELLED');
    }
    throw err;
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
}

const LOCAL_DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+local$/i;

function isPrivateCleartextResolveHost(hostname: string): boolean {
  const cleaned = hostname
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
  if (!cleaned) return false;
  if (isLoopbackHost(cleaned)) return true;
  if (isPrivateRfc1918Ipv4(cleaned)) return true;
  if (isTailscaleIpv4(cleaned) || isTailscaleIpv6(cleaned)) return true;
  if (LOCAL_DOMAIN_RE.test(cleaned) || isTailnetDomain(cleaned)) return true;
  if (cleaned.includes(':') && /^f[cd][0-9a-f]{2}:/i.test(cleaned)) return true;
  return false;
}

export interface ParsedShortResolveEndpoint {
  baseUrl: string;
  spkiPin?: string;
}

/**
 * Parses a short-code resolution endpoint, including `th-relay://IP:port#pin=...`
 * and `https://IP:port#pin=...` pinned self-hosted relay descriptors.
 */
export function parseShortResolveEndpoint(raw: string): ParsedShortResolveEndpoint {
  const trimmed = raw.trim();
  if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new RemoteProtocolError('INVALID_RELAY_URL');
  }
  if (/^th-relay:\/\//i.test(trimmed) || (/^(?:https|wss):\/\//i.test(trimmed) && trimmed.includes('#'))) {
    const parsed = parseRelayConnectionInput(trimmed, { allowLoopbackHttp: false });
    return {
      baseUrl: parsed.baseUrl,
      ...(parsed.spkiPin ? { spkiPin: parsed.spkiPin } : {}),
    };
  }
  return { baseUrl: normalizeShortResolveEndpoint(trimmed) };
}

/**
 * Validates and normalizes a short-code resolution endpoint.
 * Public endpoints MUST use `https://` (or `wss://`); cleartext `http://`, `ws://`,
 * and bare `host:port` endpoints are strictly limited to loopback, RFC1918 LAN,
 * Tailscale, or `.local` / `.ts.net` private hosts.
 */
export function normalizeShortResolveEndpoint(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new RemoteProtocolError('INVALID_RELAY_URL');
  }
  if (/^(?:https|wss):\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new RemoteProtocolError('INVALID_RELAY_URL');
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new RemoteProtocolError('INVALID_RELAY_URL');
    }
    if (parsed.pathname && parsed.pathname !== '/') {
      throw new RemoteProtocolError('INVALID_RELAY_URL');
    }
    return validateRelayBaseUrl(trimmed, { allowLoopbackHttp: false });
  }
  if (/^(?:http|ws):\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new RemoteProtocolError('INVALID_RELAY_URL');
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new RemoteProtocolError('INVALID_RELAY_URL');
    }
    if (parsed.pathname && parsed.pathname !== '/') {
      throw new RemoteProtocolError('INVALID_RELAY_URL');
    }
    if (!parsed.hostname || !isPrivateCleartextResolveHost(parsed.hostname)) {
      throw new RemoteProtocolError('INVALID_RELAY_URL');
    }
    return `http://${parsed.host}`;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    throw new RemoteProtocolError('INVALID_RELAY_URL');
  }
  const directHint = normalizeDirectEndpointHint(trimmed);
  if (directHint) {
    const httpBase = buildDirectHttpBaseUrl(directHint);
    const parsed = new URL(httpBase);
    if (!isPrivateCleartextResolveHost(parsed.hostname)) {
      throw new RemoteProtocolError('INVALID_RELAY_URL');
    }
    return httpBase;
  }
  if (!trimmed.includes('/') && !trimmed.includes('?') && !trimmed.includes('#') && !trimmed.includes('@')) {
    const validated = validateRelayBaseUrl(`https://${trimmed}`, { allowLoopbackHttp: false });
    const parsed = new URL(validated);
    if (parsed.hostname.includes('.')) {
      return validated;
    }
  }
  throw new RemoteProtocolError('INVALID_RELAY_URL');
}

/**
 * Dual-path zero-config pairing client shared across Mobile & Desktop clients (M04 / M19).
 * Tries LAN first within 1.5s, falls back to Relay, and pins DeviceCert verification
 * strictly against the QR/URI `hostPubKey`.
 */
export async function executePairingSubmission(
  options: ExecutePairingOptions,
): Promise<{ credential: PairedHostCredential; verifyCode: string; pairedVia: 'lan' | 'direct' | 'relay' }> {
  const { crypto, payload } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const pairSecret = decodeBase64Url(payload.pairSecret);
  const hostPubKeyBytes = decodeBase64Url(payload.hostPubKey);
  if (!pairSecret || !hostPubKeyBytes || hostPubKeyBytes.byteLength !== 32) {
    throw new RemoteProtocolError('INVALID_PAIR_URI');
  }

  const inferredKind: ClientKind =
    options.clientKind ??
    (options.platform === 'macos' || options.platform === 'windows' || options.platform === 'linux'
      ? 'desktop'
      : 'mobile');

  const deviceSeed = crypto.randomBytes(32);
  const devicePubKey = encodeBase64Url(crypto.ed25519PublicKey(deviceSeed));
  const deviceId = randomDeviceId(crypto, inferredKind);

  const proof = computePairProof(crypto, pairSecret, payload.hostId, deviceId, devicePubKey);
  const verifyCode = deriveVerifyCode(crypto, pairSecret, payload.hostPubKey, devicePubKey);
  pairSecret.fill(0);

  const submitBody = JSON.stringify({
    hostId: payload.hostId,
    joinCode: payload.joinCode,
    deviceId,
    deviceName:
      options.deviceName.trim().slice(0, 80) || (inferredKind === 'desktop' ? 'TideHand Desktop' : 'Mobile Device'),
    platform: options.platform,
    clientKind: inferredKind,
    devicePubKey,
    proof,
  });

  const candidates: Array<{ via: 'lan' | 'direct' | 'relay'; baseHttp: string; spkiPin?: string; timeoutMs: number }> =
    [];
  const seenBaseHttp = new Set<string>();
  const pushCandidate = (via: 'lan' | 'direct' | 'relay', baseHttp: string, timeoutMs: number, spkiPin?: string) => {
    const clean = baseHttp.replace(/\/+$/, '');
    if (seenBaseHttp.has(clean)) return;
    seenBaseHttp.add(clean);
    candidates.push({ via, baseHttp: clean, ...(spkiPin ? { spkiPin } : {}), timeoutMs });
  };
  if (payload.lanHint) {
    try {
      pushCandidate(
        'lan',
        buildDirectHttpBaseUrl(payload.lanHint),
        options.lanTimeoutMs ?? DEFAULT_LAN_PAIR_TIMEOUT_MS,
      );
    } catch {
      // Skip malformed LAN hint and fall through to directUrl / relayUrl.
    }
  }
  if (payload.directUrl && isPairingSafeDirectUrl(payload.directUrl)) {
    try {
      pushCandidate('direct', buildDirectHttpBaseUrl(payload.directUrl), 8_000);
    } catch {
      // Skip malformed direct endpoint and fall through to relayUrl.
    }
  }
  if (payload.relayUrl) {
    const validatedRelay = validateRelayBaseUrl(payload.relayUrl);
    const validPin = payload.relayPin && isValidRelaySpkiPin(payload.relayPin) ? payload.relayPin : undefined;
    pushCandidate('relay', validatedRelay, 8_000, validPin);
  }

  let submitted: { requestId: string; pollToken: string; expiresAt?: number } | undefined;
  let activeCandidate: { via: 'lan' | 'direct' | 'relay'; baseHttp: string; spkiPin?: string } | undefined;
  let lastError: unknown;

  for (const candidate of candidates) {
    if (options.signal?.aborted) {
      deviceSeed.fill(0);
      throw new RemoteProtocolError('PAIR_CANCELLED');
    }
    options.onPhase?.('submitting', { verifyCode, endpoint: candidate.baseHttp, expiresAt: payload.expiresAt });
    const candidateFetch = options.resolveFetchForEndpoint
      ? options.resolveFetchForEndpoint(candidate.baseHttp, candidate.spkiPin)
      : fetchImpl;
    try {
      const res = await fetchWithTimeout(
        candidateFetch,
        `${candidate.baseHttp}/v1/pair/submit`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: submitBody,
        },
        candidate.timeoutMs,
        options.signal,
      );
      if (res.ok) {
        submitted = (await res.json()) as { requestId: string; pollToken: string; expiresAt?: number };
        activeCandidate = {
          via: candidate.via,
          baseHttp: candidate.baseHttp,
          ...(candidate.spkiPin ? { spkiPin: candidate.spkiPin } : {}),
        };
        break;
      }
      const errBody = (await res.json().catch(() => ({}))) as { error?: { code?: string } };
      const code = errBody.error?.code;
      if (code === 'PAIR_PROOF_MISMATCH' || code === 'RATE_LIMITED' || code === 'PAIR_EXPIRED') {
        throw new RemoteProtocolError(code);
      }
      lastError = new RemoteProtocolError(code ?? `PAIR_SUBMIT_HTTP_${res.status}`);
    } catch (err) {
      if (
        err instanceof RemoteProtocolError &&
        (err.code === 'PAIR_PROOF_MISMATCH' || err.code === 'RATE_LIMITED' || err.code === 'PAIR_EXPIRED')
      ) {
        deviceSeed.fill(0);
        throw err;
      }
      lastError = err;
    }
  }

  if (!submitted || !activeCandidate) {
    deviceSeed.fill(0);
    if (lastError instanceof RemoteProtocolError) throw lastError;
    throw new RemoteProtocolError('PAIR_ENDPOINT_UNREACHABLE');
  }

  const approvalExpiresAt =
    typeof submitted.expiresAt === 'number' && Number.isFinite(submitted.expiresAt) && submitted.expiresAt > 0
      ? submitted.expiresAt
      : payload.expiresAt;
  options.onPhase?.('awaiting_approval', {
    verifyCode,
    endpoint: activeCandidate.baseHttp,
    expiresAt: approvalExpiresAt,
  });

  const pollWaitMs = options.pollWaitMs ?? 5_000;
  const maxAttempts = options.maxPollAttempts ?? MAX_POLL_ATTEMPTS;
  const activeFetch = options.resolveFetchForEndpoint
    ? options.resolveFetchForEndpoint(activeCandidate.baseHttp, activeCandidate.spkiPin)
    : fetchImpl;
  let approvedCert: DeviceCert | undefined;
  let approvedRelayToken: string | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (options.signal?.aborted) {
      deviceSeed.fill(0);
      throw new RemoteProtocolError('PAIR_CANCELLED');
    }
    const pollRes = await fetchWithTimeout(
      activeFetch,
      `${activeCandidate.baseHttp}/v1/pair/poll/${encodeURIComponent(submitted.requestId)}?waitMs=${pollWaitMs}`,
      { headers: { 'x-tidehand-poll-token': submitted.pollToken } },
      pollWaitMs + 5_000,
      options.signal,
    );
    if (pollRes.status === 429) {
      const retrySec = Number(pollRes.headers.get('retry-after') ?? '2');
      await new Promise((r) => setTimeout(r, Math.min(Math.max(retrySec, 1), 15) * 1000));
      continue;
    }
    if (!pollRes.ok) {
      deviceSeed.fill(0);
      throw new RemoteProtocolError(`PAIR_POLL_HTTP_${pollRes.status}`);
    }
    const polled = (await pollRes.json()) as {
      status: 'pending' | 'approved' | 'rejected' | 'expired';
      cert?: DeviceCert;
      relayToken?: string;
    };
    if (polled.status === 'approved' && polled.cert) {
      approvedCert = polled.cert;
      approvedRelayToken = polled.relayToken;
      break;
    }
    if (polled.status === 'rejected') {
      deviceSeed.fill(0);
      throw new RemoteProtocolError('PAIR_REJECTED');
    }
    if (polled.status === 'expired') {
      deviceSeed.fill(0);
      throw new RemoteProtocolError('PAIR_EXPIRED');
    }
  }

  if (!approvedCert) {
    deviceSeed.fill(0);
    throw new RemoteProtocolError('PAIR_EXPIRED');
  }

  const verified = verifyDeviceCert(crypto, hostPubKeyBytes, payload.hostId, approvedCert);
  if (!verified || verified.deviceId !== deviceId || verified.devicePubKey !== devicePubKey) {
    deviceSeed.fill(0);
    throw new RemoteProtocolError('PAIR_HOST_MISMATCH');
  }

  const initialOverlayHints: string[] = [];
  if (payload.directUrl) {
    const normalizedDirect = normalizeDirectEndpointHint(payload.directUrl);
    if (normalizedDirect && !initialOverlayHints.includes(normalizedDirect)) {
      initialOverlayHints.push(normalizedDirect);
    }
  }
  if (payload.lanHint && /^(?:https|wss):\/\//i.test(payload.lanHint)) {
    const normalizedLanDirect = normalizeDirectEndpointHint(payload.lanHint);
    if (normalizedLanDirect && !initialOverlayHints.includes(normalizedLanDirect)) {
      initialOverlayHints.push(normalizedLanDirect);
    }
  }

  const credential: PairedHostCredential = {
    hostId: payload.hostId,
    hostName: 'TideHand Host',
    hostPubKey: payload.hostPubKey,
    relayUrl: payload.relayUrl,
    ...(payload.relayPin && isValidRelaySpkiPin(payload.relayPin) ? { relayPin: payload.relayPin } : {}),
    lanHint: payload.lanHint,
    ...(initialOverlayHints.length > 0 ? { overlayHints: initialOverlayHints } : {}),
    deviceId,
    deviceSeedB64u: encodeBase64Url(deviceSeed),
    cert: approvedCert,
    relayToken: approvedRelayToken,
    pairedAt: Date.now(),
  };
  deviceSeed.fill(0);

  return {
    credential,
    verifyCode,
    pairedVia: activeCandidate.via,
  };
}

export interface ExecuteShortCodePairingOptions {
  crypto: RemoteCryptoProvider;
  shortCode: string;
  /** Ordered HTTP base URLs to try resolving the short code (e.g. custom/LAN override, then official relay). */
  resolveEndpoints: string[];
  deviceName: string;
  platform: ClientPlatform;
  clientKind?: ClientKind;
  lanTimeoutMs?: number;
  revealTimeoutMs?: number;
  pollWaitMs?: number;
  maxPollAttempts?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** Optional resolver returning a pin-aware `fetch` for endpoints carrying an SPKI pin. */
  resolveFetchForEndpoint?: (baseHttp: string, spkiPin?: string) => typeof fetch;
  onPhase?: (
    phase: 'resolving' | 'submitting' | 'handshaking' | 'awaiting_approval',
    info: { verifyCode?: string; endpoint: string; expiresAt?: number },
  ) => void;
}

/**
 * Accountless short pairing code client using Encrypted Rendezvous + Vaudenay
 * Commit-Reveal 6-digit SAS verification against untrusted relays.
 */
export async function executeShortCodePairingSubmission(
  options: ExecuteShortCodePairingOptions,
): Promise<{ credential: PairedHostCredential; verifyCode: string; pairedVia: 'lan' | 'direct' | 'relay' }> {
  const { crypto } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const normalizedCode = normalizeShortPairCode(options.shortCode);
  if (!normalizedCode) {
    throw new RemoteProtocolError('PAIR_CODE_INVALID');
  }

  const shardKey = deriveShortPairShardKey(normalizedCode);
  const lookupHash = deriveShortPairLookupHash(crypto, normalizedCode);
  const offerKey = deriveShortPairOfferKey(crypto, normalizedCode, lookupHash);
  const proofKey = deriveShortPairProofKey(crypto, normalizedCode, lookupHash);
  let deviceSeed: Uint8Array | undefined;

  try {
    const normalizedResolveEndpoints: ParsedShortResolveEndpoint[] = [];
    const seenResolve = new Set<string>();
    for (const raw of options.resolveEndpoints) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const parsedEndpoint = parseShortResolveEndpoint(trimmed);
      const base = parsedEndpoint.baseUrl.replace(/\/+$/, '');
      if (!seenResolve.has(base)) {
        seenResolve.add(base);
        normalizedResolveEndpoints.push({
          baseUrl: base,
          ...(parsedEndpoint.spkiPin ? { spkiPin: parsedEndpoint.spkiPin } : {}),
        });
      }
    }

    if (normalizedResolveEndpoints.length === 0) {
      throw new RemoteProtocolError('PAIR_ENDPOINT_UNREACHABLE');
    }

    let offer: ShortPairOfferPayload | undefined;
    let resolvedFromEndpoint: ParsedShortResolveEndpoint | undefined;
    let lastResolveError: unknown;

    for (const endpoint of normalizedResolveEndpoints) {
      if (options.signal?.aborted) {
        throw new RemoteProtocolError('PAIR_CANCELLED');
      }
      options.onPhase?.('resolving', { endpoint: endpoint.baseUrl });
      const endpointFetch = options.resolveFetchForEndpoint
        ? options.resolveFetchForEndpoint(endpoint.baseUrl, endpoint.spkiPin)
        : fetchImpl;
      try {
        const res = await fetchWithTimeout(
          endpointFetch,
          `${endpoint.baseUrl}/v1/pair/short/resolve`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ shardKey, lookupHash }),
          },
          8_000,
          options.signal,
        );
        if (res.ok) {
          const body = (await res.json()) as { sealedOffer?: string };
          const opened = body.sealedOffer ? openShortPairOffer(crypto, offerKey, body.sealedOffer) : null;
          if (!opened) {
            throw new RemoteProtocolError('PAIR_CODE_INVALID');
          }
          offer = opened;
          resolvedFromEndpoint = endpoint;
          break;
        }
        const errBody = (await res.json().catch(() => ({}))) as { error?: { code?: string } };
        const code = errBody.error?.code;
        if (code === 'RATE_LIMITED' || code === 'PAIR_EXPIRED') {
          throw new RemoteProtocolError(code);
        }
        lastResolveError = new RemoteProtocolError(code ?? `PAIR_RESOLVE_HTTP_${res.status}`);
      } catch (err) {
        if (
          err instanceof RemoteProtocolError &&
          (err.code === 'PAIR_CANCELLED' ||
            err.code === 'RATE_LIMITED' ||
            err.code === 'PAIR_EXPIRED' ||
            err.code === 'PAIR_CODE_INVALID')
        ) {
          throw err;
        }
        lastResolveError = err;
      }
    }
    offerKey.fill(0);

    if (!offer || !resolvedFromEndpoint) {
      if (lastResolveError instanceof RemoteProtocolError) throw lastResolveError;
      throw new RemoteProtocolError('PAIR_ENDPOINT_UNREACHABLE');
    }

    const hostPubKeyBytes = decodeBase64Url(offer.hostPubKey);
    if (!hostPubKeyBytes || hostPubKeyBytes.byteLength !== 32) {
      throw new RemoteProtocolError('PAIR_CODE_INVALID');
    }

    const inferredKind: ClientKind =
      options.clientKind ??
      (options.platform === 'macos' || options.platform === 'windows' || options.platform === 'linux'
        ? 'desktop'
        : 'mobile');

    deviceSeed = crypto.randomBytes(32);
    const devicePubKey = encodeBase64Url(crypto.ed25519PublicKey(deviceSeed));
    const deviceId = randomDeviceId(crypto, inferredKind);
    const deviceNonce = encodeBase64Url(crypto.randomBytes(32));
    const proof = computeShortPairProof(crypto, proofKey, offer.hostId, deviceId, devicePubKey, deviceNonce);
    proofKey.fill(0);

    const submitBody = JSON.stringify({
      mode: 'short_code',
      hostId: offer.hostId,
      joinCode: offer.joinCode,
      deviceId,
      deviceName:
        options.deviceName.trim().slice(0, 80) || (inferredKind === 'desktop' ? 'TideHand Desktop' : 'Mobile Device'),
      platform: options.platform,
      clientKind: inferredKind,
      devicePubKey,
      deviceNonce,
      proof,
    });

    const candidates: Array<{
      via: 'lan' | 'direct' | 'relay';
      baseHttp: string;
      spkiPin?: string;
      timeoutMs: number;
    }> = [];
    const seenBaseHttp = new Set<string>();
    const pushCandidate = (via: 'lan' | 'direct' | 'relay', baseHttp: string, timeoutMs: number, spkiPin?: string) => {
      const clean = baseHttp.replace(/\/+$/, '');
      if (seenBaseHttp.has(clean)) return;
      seenBaseHttp.add(clean);
      candidates.push({ via, baseHttp: clean, ...(spkiPin ? { spkiPin } : {}), timeoutMs });
    };

    if (offer.lanHint) {
      try {
        pushCandidate(
          'lan',
          buildDirectHttpBaseUrl(offer.lanHint),
          options.lanTimeoutMs ?? DEFAULT_LAN_PAIR_TIMEOUT_MS,
        );
      } catch {
        // Fall through to direct/relay.
      }
    }
    if (offer.directUrl && isPairingSafeDirectUrl(offer.directUrl)) {
      try {
        pushCandidate('direct', buildDirectHttpBaseUrl(offer.directUrl), 8_000);
      } catch {
        // Fall through to relay.
      }
    }
    const effectiveRelayPin =
      offer.relayPin && isValidRelaySpkiPin(offer.relayPin)
        ? offer.relayPin
        : resolvedFromEndpoint.spkiPin && isValidRelaySpkiPin(resolvedFromEndpoint.spkiPin)
          ? resolvedFromEndpoint.spkiPin
          : undefined;
    if (offer.relayUrl) {
      const validatedRelay = validateRelayBaseUrl(offer.relayUrl);
      pushCandidate('relay', validatedRelay, 8_000, effectiveRelayPin);
    }
    // Ensure the endpoint that successfully resolved the short code is always attempted as fallback.
    pushCandidate(
      offer.relayUrl ? 'relay' : 'lan',
      resolvedFromEndpoint.baseUrl,
      8_000,
      resolvedFromEndpoint.spkiPin ?? effectiveRelayPin,
    );

    let submitted: { requestId: string; pollToken: string; expiresAt?: number } | undefined;
    let activeCandidate: { via: 'lan' | 'direct' | 'relay'; baseHttp: string; spkiPin?: string } | undefined;
    let lastSubmitError: unknown;

    for (const candidate of candidates) {
      if (options.signal?.aborted) {
        throw new RemoteProtocolError('PAIR_CANCELLED');
      }
      options.onPhase?.('submitting', { endpoint: candidate.baseHttp, expiresAt: offer.expiresAt });
      const candidateFetch = options.resolveFetchForEndpoint
        ? options.resolveFetchForEndpoint(candidate.baseHttp, candidate.spkiPin)
        : fetchImpl;
      try {
        const res = await fetchWithTimeout(
          candidateFetch,
          `${candidate.baseHttp}/v1/pair/submit`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: submitBody,
          },
          candidate.timeoutMs,
          options.signal,
        );
        if (res.ok) {
          submitted = (await res.json()) as { requestId: string; pollToken: string; expiresAt?: number };
          activeCandidate = {
            via: candidate.via,
            baseHttp: candidate.baseHttp,
            ...(candidate.spkiPin ? { spkiPin: candidate.spkiPin } : {}),
          };
          break;
        }
        const errBody = (await res.json().catch(() => ({}))) as { error?: { code?: string } };
        const code = errBody.error?.code;
        if (code === 'PAIR_PROOF_MISMATCH' || code === 'RATE_LIMITED' || code === 'PAIR_EXPIRED') {
          throw new RemoteProtocolError(code);
        }
        lastSubmitError = new RemoteProtocolError(code ?? `PAIR_SUBMIT_HTTP_${res.status}`);
      } catch (err) {
        if (
          err instanceof RemoteProtocolError &&
          (err.code === 'PAIR_CANCELLED' ||
            err.code === 'PAIR_PROOF_MISMATCH' ||
            err.code === 'RATE_LIMITED' ||
            err.code === 'PAIR_EXPIRED')
        ) {
          throw err;
        }
        lastSubmitError = err;
      }
    }

    if (!submitted || !activeCandidate) {
      if (lastSubmitError instanceof RemoteProtocolError) throw lastSubmitError;
      throw new RemoteProtocolError('PAIR_ENDPOINT_UNREACHABLE');
    }

    const approvalExpiresAt =
      typeof submitted.expiresAt === 'number' && Number.isFinite(submitted.expiresAt) && submitted.expiresAt > 0
        ? submitted.expiresAt
        : offer.expiresAt;

    // Phase 1: wait for host to verify proof and reveal hostNonce committed in offer.commitH.
    options.onPhase?.('handshaking', { endpoint: activeCandidate.baseHttp, expiresAt: approvalExpiresAt });

    const revealDeadline = Date.now() + (options.revealTimeoutMs ?? 15_000);
    const activeFetch = options.resolveFetchForEndpoint
      ? options.resolveFetchForEndpoint(activeCandidate.baseHttp, activeCandidate.spkiPin)
      : fetchImpl;
    let revealedHostNonce: string | undefined;
    let approvedCert: DeviceCert | undefined;
    let approvedRelayToken: string | undefined;

    while (!revealedHostNonce && Date.now() < revealDeadline) {
      if (options.signal?.aborted) {
        throw new RemoteProtocolError('PAIR_CANCELLED');
      }
      const remainingMs = Math.max(500, Math.min(5_000, revealDeadline - Date.now()));
      const pollRes = await fetchWithTimeout(
        activeFetch,
        `${activeCandidate.baseHttp}/v1/pair/poll/${encodeURIComponent(submitted.requestId)}?waitMs=${remainingMs}`,
        { headers: { 'x-tidehand-poll-token': submitted.pollToken } },
        remainingMs + 5_000,
        options.signal,
      );
      if (pollRes.status === 429) {
        const retrySec = Number(pollRes.headers.get('retry-after') ?? '2');
        await new Promise((r) => setTimeout(r, Math.min(Math.max(retrySec, 1), 10) * 1000));
        continue;
      }
      if (!pollRes.ok) {
        throw new RemoteProtocolError(`PAIR_POLL_HTTP_${pollRes.status}`);
      }
      const polled = (await pollRes.json()) as {
        status: 'pending' | 'approved' | 'rejected' | 'expired';
        hostNonce?: string;
        cert?: DeviceCert;
        relayToken?: string;
      };
      if (polled.status === 'rejected') {
        throw new RemoteProtocolError('PAIR_REJECTED');
      }
      if (polled.status === 'expired') {
        throw new RemoteProtocolError('PAIR_EXPIRED');
      }
      if (polled.status === 'approved') {
        // Host must reveal hostNonce and pass Commit-Reveal SAS check before approval.
        throw new RemoteProtocolError('PAIR_HOST_MISMATCH');
      }
      if (typeof polled.hostNonce === 'string' && polled.hostNonce.trim()) {
        revealedHostNonce = polled.hostNonce.trim();
        break;
      }
    }

    if (!revealedHostNonce) {
      throw new RemoteProtocolError('PAIR_HOST_OFFLINE');
    }

    // Strictly verify host commitment before surfacing the 6-digit SAS code.
    if (!verifyShortPairCommit(crypto, offer.hostId, offer.hostPubKey, revealedHostNonce, offer.commitH)) {
      throw new RemoteProtocolError('PAIR_HOST_MISMATCH');
    }

    const verifyCode = deriveShortPairVerifyCode(
      crypto,
      offer.hostPubKey,
      devicePubKey,
      revealedHostNonce,
      deviceNonce,
    );
    options.onPhase?.('awaiting_approval', {
      verifyCode,
      endpoint: activeCandidate.baseHttp,
      expiresAt: approvalExpiresAt,
    });

    // Phase 2: wait for user on Mac to compare the 6-digit SAS code and click Allow.
    const pollWaitMs = options.pollWaitMs ?? 5_000;
    const maxAttempts = options.maxPollAttempts ?? MAX_POLL_ATTEMPTS;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (options.signal?.aborted) {
        throw new RemoteProtocolError('PAIR_CANCELLED');
      }
      const pollRes = await fetchWithTimeout(
        activeFetch,
        `${activeCandidate.baseHttp}/v1/pair/poll/${encodeURIComponent(submitted.requestId)}?waitMs=${pollWaitMs}&afterReveal=1`,
        { headers: { 'x-tidehand-poll-token': submitted.pollToken } },
        pollWaitMs + 5_000,
        options.signal,
      );
      if (pollRes.status === 429) {
        const retrySec = Number(pollRes.headers.get('retry-after') ?? '2');
        await new Promise((r) => setTimeout(r, Math.min(Math.max(retrySec, 1), 15) * 1000));
        continue;
      }
      if (!pollRes.ok) {
        throw new RemoteProtocolError(`PAIR_POLL_HTTP_${pollRes.status}`);
      }
      const polled = (await pollRes.json()) as {
        status: 'pending' | 'approved' | 'rejected' | 'expired';
        cert?: DeviceCert;
        relayToken?: string;
      };
      if (polled.status === 'approved' && polled.cert) {
        approvedCert = polled.cert;
        approvedRelayToken = polled.relayToken;
        break;
      }
      if (polled.status === 'rejected') {
        throw new RemoteProtocolError('PAIR_REJECTED');
      }
      if (polled.status === 'expired') {
        throw new RemoteProtocolError('PAIR_EXPIRED');
      }
    }

    if (!approvedCert) {
      throw new RemoteProtocolError('PAIR_EXPIRED');
    }

    const verified = verifyDeviceCert(crypto, hostPubKeyBytes, offer.hostId, approvedCert);
    if (!verified || verified.deviceId !== deviceId || verified.devicePubKey !== devicePubKey) {
      throw new RemoteProtocolError('PAIR_HOST_MISMATCH');
    }

    const initialOverlayHints: string[] = [];
    if (offer.directUrl) {
      const normalizedDirect = normalizeDirectEndpointHint(offer.directUrl);
      if (normalizedDirect && !initialOverlayHints.includes(normalizedDirect)) {
        initialOverlayHints.push(normalizedDirect);
      }
    }
    if (offer.lanHint && /^(?:https|wss):\/\//i.test(offer.lanHint)) {
      const normalizedLanDirect = normalizeDirectEndpointHint(offer.lanHint);
      if (normalizedLanDirect && !initialOverlayHints.includes(normalizedLanDirect)) {
        initialOverlayHints.push(normalizedLanDirect);
      }
    }

    const credential: PairedHostCredential = {
      hostId: offer.hostId,
      hostName: 'TideHand Host',
      hostPubKey: offer.hostPubKey,
      relayUrl: offer.relayUrl,
      ...(effectiveRelayPin ? { relayPin: effectiveRelayPin } : {}),
      lanHint: offer.lanHint,
      ...(initialOverlayHints.length > 0 ? { overlayHints: initialOverlayHints } : {}),
      deviceId,
      deviceSeedB64u: encodeBase64Url(deviceSeed),
      cert: approvedCert,
      relayToken: approvedRelayToken,
      pairedAt: Date.now(),
    };

    return {
      credential,
      verifyCode,
      pairedVia: activeCandidate.via,
    };
  } finally {
    offerKey.fill(0);
    proofKey.fill(0);
    deviceSeed?.fill(0);
  }
}
