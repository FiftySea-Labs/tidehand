import {
  blindPushSigningBytesFromDigests,
  isValidRelayHostId,
  parseBlindPushDispatchEnvelope,
  validatePushDispatchBody,
  type PushDispatchResponse,
} from '@tidehand/remote-protocol';
import { getSharedApnsClient, readApnsConfig } from './apns';
import { getSharedFcmClient, readFcmConfig } from './fcm';
import { constantTimeEqual } from './jwt';
import type { Env, FetchLike, SealedPushDispatchRequest } from './types';

const MAX_BODY_BYTES = 16 * 1024;
const INTERNAL_SERVICE_BINDING_HOST = 'push-gateway.internal';
const encoder = new TextEncoder();

function jsonResponse(status: number, body: unknown, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

function extractBearer(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1]!.trim() : null;
}

function clientIp(request: Request): string {
  return request.headers.get('cf-connecting-ip')?.trim() || 'unknown';
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  const bytes = new Uint8Array(digest);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

async function checkRateLimit(
  limiter: RateLimit | undefined,
  key: string,
  retryAfterSec = 60,
): Promise<Response | null> {
  if (!limiter) return null;
  const result = await limiter.limit({ key });
  if (result.success) return null;
  return jsonResponse(
    429,
    { error: { code: 'RATE_LIMITED', message: 'too many push requests' } },
    { 'retry-after': String(retryAfterSec) },
  );
}

async function readBoundedJsonBody(request: Request): Promise<Record<string, unknown> | Response> {
  const contentLength = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return jsonResponse(413, { error: { code: 'PAYLOAD_TOO_LARGE' } });
  }
  const rawText = await request.text();
  if (encoder.encode(rawText).byteLength > MAX_BODY_BYTES) {
    return jsonResponse(413, { error: { code: 'PAYLOAD_TOO_LARGE' } });
  }
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return jsonResponse(400, { error: { code: 'INVALID_INPUT' } });
    }
    return parsed as Record<string, unknown>;
  } catch {
    return jsonResponse(400, { error: { code: 'INVALID_INPUT' } });
  }
}

function recordPushMetric(
  env: Env,
  route: 'dispatch' | 'blind',
  status: number,
  durationMs: number,
  platform = '',
  outcome = '',
): void {
  if (!env.TIDEHAND_METRICS) return;
  const statusClass =
    status >= 200 && status < 300 ? '2xx' : status === 429 ? '429' : status >= 400 && status < 500 ? '4xx' : '5xx';
  try {
    env.TIDEHAND_METRICS.writeDataPoint({
      indexes: ['push_dispatch_outcome'],
      blobs: [
        'push_cf',
        '1.0.0',
        env.PUSH_ENV === 'staging' ? 'beta' : 'stable',
        'linux',
        'unknown',
        'XX',
        '',
        outcome || statusClass,
        route,
        platform,
        status >= 500 ? `push/HTTP_${status}` : '',
        '',
      ],
      doubles: [Math.max(0, Math.round(durationMs)), 0, 0, 0, 1],
    });
  } catch {
    // Never let metrics reporting affect push dispatch.
  }
}

async function dispatchSealedNotification(
  dispatchReq: SealedPushDispatchRequest,
  env: Env,
  fetchImpl?: FetchLike,
): Promise<Response> {
  if (dispatchReq.platform === 'ios') {
    const apnsConfig = readApnsConfig(env);
    if (!apnsConfig) {
      const resp: PushDispatchResponse = { accepted: true, forwarded: false, outcome: 'unconfigured' };
      return jsonResponse(202, resp);
    }
    const result = await getSharedApnsClient(apnsConfig, fetchImpl).send(dispatchReq);
    const resp: PushDispatchResponse = {
      accepted: true,
      forwarded: result.outcome === 'sent',
      ...(result.outcome === 'gone' ? { unregistered: true } : {}),
      outcome: result.outcome,
    };
    return jsonResponse(202, resp);
  }

  const fcmConfig = readFcmConfig(env);
  if (!fcmConfig) {
    const resp: PushDispatchResponse = { accepted: true, forwarded: false, outcome: 'unconfigured' };
    return jsonResponse(202, resp);
  }
  const result = await getSharedFcmClient(fcmConfig, fetchImpl).send(dispatchReq);
  const resp: PushDispatchResponse = {
    accepted: true,
    forwarded: result.outcome === 'sent',
    ...(result.outcome === 'gone' ? { unregistered: true } : {}),
    outcome: result.outcome,
  };
  return jsonResponse(202, resp);
}

/**
 * Handles Ed25519 self-signed sealed push requests from hosts running on a
 * user self-hosted relay so official iOS/Android apps retain lock-screen alerts
 * without embedding any static gateway token in open-source clients (M17 §2.2).
 */
async function handleBlindDispatch(
  request: Request,
  env: Env,
  fetchImpl: FetchLike | undefined,
  nowMs: number,
): Promise<Response> {
  if (env.BLIND_PUSH_ENABLED === 'false') {
    return jsonResponse(503, { error: { code: 'BLIND_PUSH_DISABLED' } }, { 'retry-after': '60' });
  }

  const ipLimited = await checkRateLimit(env.RL_BLIND_IP, `bip:${clientIp(request)}`, 60);
  if (ipLimited) return ipLimited;

  const body = await readBoundedJsonBody(request);
  if (body instanceof Response) return body;

  const parsed = parseBlindPushDispatchEnvelope(body, nowMs);
  if (!parsed.ok) {
    if (parsed.code === 'PAYLOAD_TOO_LARGE') {
      return jsonResponse(413, { error: { code: parsed.code } });
    }
    if (parsed.code === 'CLOCK_SKEW') {
      return jsonResponse(400, { error: { code: parsed.code, serverTime: nowMs } });
    }
    return jsonResponse(400, { error: { code: parsed.code } });
  }

  const req = parsed.value;
  const [pushTokenSha256Hex, sealedPayloadSha256Hex, hostKeySha256Hex] = await Promise.all([
    sha256Hex(req.pushToken),
    sha256Hex(JSON.stringify(req.sealedPayload)),
    sha256Hex(req.hostPubKey),
  ]);

  const signingBytes = blindPushSigningBytesFromDigests({
    hostId: req.hostId,
    hostPubKey: req.hostPubKey,
    ts: req.ts,
    nonce: req.nonce,
    deviceId: req.deviceId,
    platform: req.platform,
    pushTokenSha256Hex,
    collapseId: req.collapseId,
    sealedPayloadSha256Hex,
    apnsEnvironment: req.apnsEnvironment,
  });

  let signatureValid = false;
  try {
    const key = await crypto.subtle.importKey('raw', parsed.pubKeyBytes, { name: 'Ed25519' }, false, ['verify']);
    signatureValid = await crypto.subtle.verify('Ed25519', key, parsed.sigBytes, signingBytes);
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) {
    return jsonResponse(401, { error: { code: 'INVALID_SIGNATURE' } });
  }

  const hostLimited = await checkRateLimit(env.RL_BLIND_HOST, `bhost:${hostKeySha256Hex.slice(0, 16)}`, 60);
  if (hostLimited) return hostLimited;

  const tokenLimited = await checkRateLimit(env.RL_BLIND_TOKEN, `btok:${pushTokenSha256Hex.slice(0, 16)}`, 60);
  if (tokenLimited) return tokenLimited;

  const dispatchReq: SealedPushDispatchRequest = {
    hostId: req.hostId,
    deviceId: req.deviceId,
    platform: req.platform,
    pushToken: req.pushToken,
    ...(req.apnsEnvironment ? { apnsEnvironment: req.apnsEnvironment } : {}),
    collapseId: req.collapseId,
    sealedPayload: req.sealedPayload,
  };
  return dispatchSealedNotification(dispatchReq, env, fetchImpl);
}

/**
 * Core stateless sealed-push request handler (injectable `fetchImpl` and `now` for unit tests).
 *
 * Security invariants:
 * - Zero plaintext accepted (`validatePushDispatchBody` rejects title/body/text/message/summary);
 * - Zero persistent storage and zero logging of tokens or ciphertexts;
 * - `/v1/push/dispatch`: internal Service Binding (`push-gateway.internal`) or `PUSH_GATEWAY_AUTH_TOKEN`;
 * - `/v1/push/blind-dispatch`: Ed25519 host self-signed proof + 3-dimensional native rate limiting (M17).
 */
export async function handlePushRequest(
  request: Request,
  env: Env,
  fetchImpl?: FetchLike,
  now: () => number = Date.now,
): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const pathname = url.pathname;

  if (method === 'GET' && pathname === '/v1/health') {
    return jsonResponse(200, {
      ok: true,
      product: 'TideHand-Push',
      env: env.PUSH_ENV ?? 'production',
      apnsConfigured: Boolean(readApnsConfig(env)),
      fcmConfigured: Boolean(readFcmConfig(env)),
      blindPushEnabled: env.BLIND_PUSH_ENABLED !== 'false',
    });
  }

  if (method === 'POST' && pathname === '/v1/push/blind-dispatch') {
    const startedAt = now();
    try {
      const res = await handleBlindDispatch(request, env, fetchImpl, startedAt);
      recordPushMetric(env, 'blind', res.status, now() - startedAt);
      return res;
    } catch {
      recordPushMetric(env, 'blind', 500, now() - startedAt);
      return jsonResponse(500, { error: { code: 'INTERNAL_ERROR' } });
    }
  }

  if (method !== 'POST' || pathname !== '/v1/push/dispatch') {
    return jsonResponse(404, { error: { code: 'NOT_FOUND' } });
  }

  const startedAt = now();
  try {
    const isInternalBinding = url.hostname === INTERNAL_SERVICE_BINDING_HOST;
    const requiredToken = env.PUSH_GATEWAY_AUTH_TOKEN?.trim();
    if (!isInternalBinding) {
      const ipLimited = await checkRateLimit(env.RL_DISPATCH_IP, `dip:${clientIp(request)}`, 60);
      if (ipLimited) {
        recordPushMetric(env, 'dispatch', ipLimited.status, now() - startedAt);
        return ipLimited;
      }
      if (!requiredToken) {
        recordPushMetric(env, 'dispatch', 503, now() - startedAt);
        return jsonResponse(503, { error: { code: 'PUSH_GATEWAY_AUTH_NOT_CONFIGURED' } });
      }
      const provided = extractBearer(request);
      if (!provided || !constantTimeEqual(provided, requiredToken)) {
        recordPushMetric(env, 'dispatch', 401, now() - startedAt);
        return jsonResponse(401, { error: { code: 'UNAUTHORIZED' } });
      }
    }

    const body = await readBoundedJsonBody(request);
    if (body instanceof Response) {
      recordPushMetric(env, 'dispatch', body.status, now() - startedAt);
      return body;
    }

    const validated = validatePushDispatchBody(body);
    if (!validated.ok) {
      const status = validated.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
      recordPushMetric(env, 'dispatch', status, now() - startedAt);
      return jsonResponse(status, { error: { code: validated.code } });
    }

    const hostIdRaw = typeof body.hostId === 'string' ? body.hostId.trim() : '';
    const dispatchReq: SealedPushDispatchRequest = {
      ...validated.value,
      ...(hostIdRaw && isValidRelayHostId(hostIdRaw) ? { hostId: hostIdRaw } : {}),
    };

    const res = await dispatchSealedNotification(dispatchReq, env, fetchImpl);
    recordPushMetric(env, 'dispatch', res.status, now() - startedAt, dispatchReq.platform);
    return res;
  } catch {
    recordPushMetric(env, 'dispatch', 500, now() - startedAt);
    return jsonResponse(500, { error: { code: 'INTERNAL_ERROR' } });
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handlePushRequest(request, env);
  },
};
