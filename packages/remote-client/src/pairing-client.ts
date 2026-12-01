import {
  buildDirectHttpBaseUrl,
  computePairProof,
  decodeBase64Url,
  deriveVerifyCode,
  encodeBase64Url,
  isPairingSafeDirectUrl,
  normalizeDirectEndpointHint,
  RemoteProtocolError,
  validateRelayBaseUrl,
  verifyDeviceCert,
  type DeviceCert,
  type PairUriPayload,
  type RemoteCryptoProvider,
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
  onPhase?: (phase: 'submitting' | 'awaiting_approval', info: { verifyCode: string; endpoint: string }) => void;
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
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  timer.unref?.();
  const onOuterAbort = () => ctrl.abort();
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true });
  try {
    return await fetchImpl(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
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

  const candidates: Array<{ via: 'lan' | 'direct' | 'relay'; baseHttp: string; timeoutMs: number }> = [];
  const seenBaseHttp = new Set<string>();
  const pushCandidate = (via: 'lan' | 'direct' | 'relay', baseHttp: string, timeoutMs: number) => {
    const clean = baseHttp.replace(/\/+$/, '');
    if (seenBaseHttp.has(clean)) return;
    seenBaseHttp.add(clean);
    candidates.push({ via, baseHttp: clean, timeoutMs });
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
    pushCandidate('relay', validatedRelay, 8_000);
  }

  let submitted: { requestId: string; pollToken: string } | undefined;
  let activeCandidate: { via: 'lan' | 'direct' | 'relay'; baseHttp: string } | undefined;
  let lastError: unknown;

  for (const candidate of candidates) {
    if (options.signal?.aborted) {
      deviceSeed.fill(0);
      throw new RemoteProtocolError('PAIR_CANCELLED');
    }
    options.onPhase?.('submitting', { verifyCode, endpoint: candidate.baseHttp });
    try {
      const res = await fetchWithTimeout(
        fetchImpl,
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
        submitted = (await res.json()) as { requestId: string; pollToken: string };
        activeCandidate = { via: candidate.via, baseHttp: candidate.baseHttp };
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

  options.onPhase?.('awaiting_approval', { verifyCode, endpoint: activeCandidate.baseHttp });

  const pollWaitMs = options.pollWaitMs ?? 5_000;
  const maxAttempts = options.maxPollAttempts ?? MAX_POLL_ATTEMPTS;
  let approvedCert: DeviceCert | undefined;
  let approvedRelayToken: string | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (options.signal?.aborted) {
      deviceSeed.fill(0);
      throw new RemoteProtocolError('PAIR_CANCELLED');
    }
    const pollRes = await fetchWithTimeout(
      fetchImpl,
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
