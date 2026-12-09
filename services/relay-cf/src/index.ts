import {
  isValidRelayHostId,
  matchRelayControlRoute,
  OFFICIAL_WEBHOOK_MAX_BODY_BYTES,
  RELAY_PROTOCOL_CAPABILITIES,
  REMOTE_PROTOCOL_VERSION,
} from '@tidehand/remote-protocol';
import { resolveHostIdFromAuth, resolveHostIdFromRequestId, resolveHostIdFromWebhookToken, sha256Hex } from './auth';
import { RelayHostHub } from './hub-do';
import { ShortCodeIndexDO } from './short-code-index-do';
import { recordRelayHttpMetric } from './metrics';
import { INTERNAL_HOST_ID_HEADER, MAX_HTTP_BODY_BYTES, type Env } from './types';

export { RelayHostHub, ShortCodeIndexDO };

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

function clientIp(request: Request): string {
  return request.headers.get('cf-connecting-ip')?.trim() || 'unknown';
}

function locationHintFromRequest(request: Request): DurableObjectLocationHint | undefined {
  const continent = (request as Request & { cf?: { continent?: string } }).cf?.continent;
  switch (continent) {
    case 'AS':
      return 'apac';
    case 'OC':
      return 'oc';
    case 'EU':
      return 'weur';
    case 'NA':
    case 'SA':
      return 'wnam';
    default:
      return undefined;
  }
}

async function checkRateLimit(
  limiter: RateLimit | undefined,
  key: string,
  retryAfterSec: number,
): Promise<Response | null> {
  if (!limiter) return null;
  const result = await limiter.limit({ key });
  if (result.success) return null;
  return jsonResponse(
    429,
    { error: { code: 'RATE_LIMITED', message: 'too many requests' } },
    { 'retry-after': String(retryAfterSec) },
  );
}

function forwardToHostDo(
  env: Env,
  hostId: string,
  request: Request,
  bodyText?: string,
  useLocationHint = false,
): Promise<Response> {
  const id = env.RELAY_HUB.idFromName(hostId);
  const locationHint = useLocationHint ? locationHintFromRequest(request) : undefined;
  const stub = locationHint ? env.RELAY_HUB.get(id, { locationHint }) : env.RELAY_HUB.get(id);

  const headers = new Headers(request.headers);
  // Overwrite internal routing header authoritatively so clients can never spoof it.
  headers.set(INTERNAL_HOST_ID_HEADER, hostId);

  if (bodyText !== undefined) {
    return stub.fetch(
      new Request(request.url, {
        method: request.method,
        headers,
        body: bodyText,
      }),
    ) as unknown as Promise<Response>;
  }

  return stub.fetch(new Request(request, { headers })) as unknown as Promise<Response>;
}

async function readBoundedJson(
  request: Request,
): Promise<{ text: string; parsed: Record<string, unknown> } | Response> {
  const contentLength = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(contentLength) && contentLength > MAX_HTTP_BODY_BYTES) {
    return jsonResponse(413, { error: { code: 'PAYLOAD_TOO_LARGE' } });
  }
  const text = await request.text();
  if (encoder.encode(text).byteLength > MAX_HTTP_BODY_BYTES) {
    return jsonResponse(413, { error: { code: 'PAYLOAD_TOO_LARGE' } });
  }
  try {
    const parsed = text.trim() ? JSON.parse(text) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return jsonResponse(400, { error: { code: 'INVALID_INPUT' } });
    }
    return { text, parsed: parsed as Record<string, unknown> };
  } catch {
    return jsonResponse(400, { error: { code: 'INVALID_INPUT' } });
  }
}

async function handleRelayFetch(request: Request, env: Env, pathname: string): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const route = matchRelayControlRoute(pathname);

  if (method === 'GET' && (route.kind === 'health' || pathname === '/v1/info')) {
    return jsonResponse(200, {
      ok: true,
      product: 'TideHand-Relay',
      runtime: 'cloudflare-workers-do',
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      capabilities: [...RELAY_PROTOCOL_CAPABILITIES],
    });
  }

  if (env.RELAY_MAINTENANCE_MODE === 'true') {
    return jsonResponse(
      503,
      { error: { code: 'RELAY_MAINTENANCE', message: 'relay temporarily in maintenance' } },
      { 'retry-after': '60' },
    );
  }

  // Staging/test hibernation diagnostics route (strictly disabled in production).
  if (method === 'GET' && pathname === '/v1/_diag/hibernation' && env.RELAY_ENV !== 'production') {
    const hostId = url.searchParams.get('hostId')?.trim();
    if (!hostId || !isValidRelayHostId(hostId)) {
      return jsonResponse(400, { error: { code: 'INVALID_INPUT' } });
    }
    return forwardToHostDo(env, hostId, request);
  }

  // 1. Host registration (extracts hostId from body and assigns regional locationHint).
  if (method === 'POST' && pathname === '/v1/hosts/register') {
    const limited = await checkRateLimit(env.RL_REGISTER, `reg:${clientIp(request)}`, 60);
    if (limited) return limited;
    const body = await readBoundedJson(request);
    if (body instanceof Response) return body;
    const hostId = typeof body.parsed.hostId === 'string' ? body.parsed.hostId.trim() : '';
    if (!isValidRelayHostId(hostId)) {
      return jsonResponse(400, { error: { code: 'INVALID_INPUT' } });
    }
    return forwardToHostDo(env, hostId, request, body.text, true);
  }

  // 2a. Short pairing code resolve (edge rate-limited 5 req/min/IP, routed to 32-shard DO).
  if (method === 'POST' && route.kind === 'pair_short_resolve') {
    const limited = await checkRateLimit(
      env.RL_PAIR_SHORT_RESOLVE ?? env.RL_PAIR_SUBMIT,
      `short:${clientIp(request)}`,
      60,
    );
    if (limited) return limited;
    const body = await readBoundedJson(request);
    if (body instanceof Response) return body;
    const shardKey = typeof body.parsed.shardKey === 'string' ? body.parsed.shardKey.trim().toUpperCase() : '';
    const lookupHash = typeof body.parsed.lookupHash === 'string' ? body.parsed.lookupHash.trim().toLowerCase() : '';
    if (!/^[0-9A-HJKMNP-TV-Z]$/.test(shardKey) || !/^[a-f0-9]{64}$/.test(lookupHash)) {
      return jsonResponse(400, { error: { code: 'PAIR_CODE_INVALID' } });
    }
    if (!env.PAIR_CODE_INDEX) {
      return jsonResponse(503, { error: { code: 'SHORT_CODE_UNAVAILABLE' } });
    }
    const stub = env.PAIR_CODE_INDEX.get(env.PAIR_CODE_INDEX.idFromName(`shard-${shardKey}`));
    return stub.fetch(
      new Request(request.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ lookupHash }),
      }),
    ) as unknown as Promise<Response>;
  }

  // 2. Pairing submission (extracts hostId from body; edge rate-limited per IP).
  if (method === 'POST' && route.kind === 'pair_submit') {
    const limited = await checkRateLimit(env.RL_PAIR_SUBMIT, `pair:${clientIp(request)}`, 60);
    if (limited) return limited;
    const body = await readBoundedJson(request);
    if (body instanceof Response) return body;
    const hostId = typeof body.parsed.hostId === 'string' ? body.parsed.hostId.trim() : '';
    if (!isValidRelayHostId(hostId)) {
      return jsonResponse(400, { error: { code: 'INVALID_INPUT' } });
    }
    return forwardToHostDo(env, hostId, request, body.text);
  }

  // 3. Pairing poll (edge rate-limited per IP and per hostId before waking the target DO).
  const pollMatch = /^\/v1\/pair\/poll\/([A-Za-z0-9_-]+)$/.exec(pathname);
  if (method === 'GET' && pollMatch) {
    const ipLimited = await checkRateLimit(env.RL_PAIR_POLL, `poll:${clientIp(request)}`, 15);
    if (ipLimited) return ipLimited;
    const hostId = resolveHostIdFromRequestId(pollMatch[1]!);
    if (!hostId) {
      return jsonResponse(200, { status: 'expired' });
    }
    const hostLimited = await checkRateLimit(env.RL_PAIR_POLL, `pollh:${hostId}`, 15);
    if (hostLimited) return hostLimited;
    return forwardToHostDo(env, hostId, request);
  }

  // 4. WebSocket upgrade (extracts hostId from self-routing token or `?hostId=`).
  if (pathname === '/v1/ws') {
    const limited = await checkRateLimit(env.RL_WS_CONNECT, `ws:${clientIp(request)}`, 15);
    if (limited) return limited;
    const hostId = resolveHostIdFromAuth(request, url);
    if (!hostId) {
      return jsonResponse(401, { error: { code: 'UNAUTHORIZED' } });
    }
    const hostLimited = await checkRateLimit(env.RL_WS_CONNECT, `wsh:${hostId}`, 10);
    if (hostLimited) return hostLimited;
    return forwardToHostDo(env, hostId, request);
  }

  // 5. Public webhook ingress (edge-validated & 3-layer rate-limited before waking target DO).
  const webhookIngressMatch = /^\/v1\/wh\/([A-Za-z0-9_-]+)$/.exec(pathname);
  if (webhookIngressMatch) {
    if (method !== 'POST') {
      return jsonResponse(405, { error: { code: 'METHOD_NOT_ALLOWED' } }, { allow: 'POST' });
    }
    if (env.WEBHOOK_INGRESS_ENABLED === 'false') {
      return jsonResponse(
        503,
        { error: { code: 'WEBHOOK_INGRESS_DISABLED', message: 'public webhook ingress temporarily disabled' } },
        { 'retry-after': '60' },
      );
    }
    const token = webhookIngressMatch[1]!;
    const hostId = resolveHostIdFromWebhookToken(token);
    if (!hostId) {
      return jsonResponse(404, { error: { code: 'NOT_FOUND' } });
    }
    const maxBodyBytes = Number.parseInt(env.WEBHOOK_MAX_BODY_BYTES ?? '', 10) || OFFICIAL_WEBHOOK_MAX_BODY_BYTES;
    const contentLength = Number(request.headers.get('content-length') ?? '0');
    if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
      return jsonResponse(413, { error: { code: 'PAYLOAD_TOO_LARGE', maxBytes: maxBodyBytes } });
    }
    const ipLimited = await checkRateLimit(env.RL_WEBHOOK_IP, `whip:${clientIp(request)}`, 30);
    if (ipLimited) return ipLimited;
    const hostLimited = await checkRateLimit(env.RL_WEBHOOK_HOST, `whh:${hostId}`, 30);
    if (hostLimited) return hostLimited;
    const tokenKey = (await sha256Hex(token)).slice(0, 16);
    const tokenLimited = await checkRateLimit(env.RL_WEBHOOK_TOKEN, `wht:${tokenKey}`, 30);
    if (tokenLimited) return tokenLimited;
    return forwardToHostDo(env, hostId, request);
  }

  // 6. Authenticated host control endpoints (edge rate-limited per IP and per hostId before DO lookup).
  const hostRoutes = new Set([
    '/v1/pair/create',
    '/v1/pair/cancel',
    '/v1/pair/pending',
    '/v1/pair/reveal',
    '/v1/pair/decide',
    '/v1/peers/admit',
    '/v1/peers/admit-batch',
    '/v1/peers/revoke',
    '/v1/push/dispatch',
    '/v1/webhooks/seal-key',
    '/v1/webhooks/endpoints/sync',
    '/v1/webhooks/pending',
    '/v1/webhooks/ack',
  ]);
  const isWebhookEndpointDelete =
    method === 'DELETE' && /^\/v1\/webhooks\/endpoints\/[A-Za-z0-9._:-]{1,128}$/.test(pathname);
  if (hostRoutes.has(pathname) || isWebhookEndpointDelete) {
    const ip = clientIp(request);
    if (pathname === '/v1/push/dispatch') {
      const ipLimited = await checkRateLimit(env.RL_PUSH_DISPATCH, `puship:${ip}`, 30);
      if (ipLimited) return ipLimited;
    } else {
      const ipLimited = await checkRateLimit(env.RL_HOST_CONTROL, `ctl:${ip}`, 30);
      if (ipLimited) return ipLimited;
    }
    const hostId = resolveHostIdFromAuth(request, url);
    if (!hostId) {
      return jsonResponse(401, { error: { code: 'UNAUTHORIZED' } });
    }
    if (pathname === '/v1/push/dispatch') {
      const limited = await checkRateLimit(env.RL_PUSH_DISPATCH, `push:${hostId}`, 30);
      if (limited) return limited;
    } else {
      const hostLimited = await checkRateLimit(env.RL_HOST_CONTROL, `ctlh:${hostId}`, 30);
      if (hostLimited) return hostLimited;
    }
    return forwardToHostDo(env, hostId, request);
  }

  return jsonResponse(404, { error: { code: 'NOT_FOUND' } });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const startedAt = Date.now();
    const pathname = new URL(request.url).pathname;
    try {
      const response = await handleRelayFetch(request, env, pathname);
      recordRelayHttpMetric(env, request, pathname, response.status, Date.now() - startedAt);
      return response;
    } catch (error) {
      recordRelayHttpMetric(env, request, pathname, 500, Date.now() - startedAt, 'relay/UNHANDLED_EXCEPTION');
      throw error;
    }
  },
};
