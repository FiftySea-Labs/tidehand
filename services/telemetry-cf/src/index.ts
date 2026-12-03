/**
 * TideHand edge telemetry ingest Worker (`telemetry.tidehand.app`).
 *
 * Strips client IP addresses in memory after rate limiting and extracts only
 * the 2-letter ISO country code before writing strictly allowlisted events to
 * Cloudflare Workers Analytics Engine.
 */

import { MAX_BATCH_BYTES, sanitizeTelemetryEnvelope } from '@tidehand/telemetry';
import { mapTelemetryEventToDataPoint, normalizeCountryCode } from './mapper';
import type { Env } from './types';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function readBoundedRequestText(request: Request, maxBytes: number): Promise<string | null> {
  if (!request.body) {
    const raw = await request.text();
    return encoder.encode(raw).byteLength <= maxBytes ? raw : null;
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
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
  return decoder.decode(merged);
}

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

function readClientIpForRateLimitOnly(request: Request): string {
  return request.headers.get('cf-connecting-ip')?.trim() || 'unknown';
}

function readCountryCode(request: Request): string {
  const cf = (request as Request & { cf?: { country?: unknown } }).cf;
  return normalizeCountryCode(cf?.country);
}

export async function handleTelemetryRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const pathname = url.pathname;

  if (method === 'GET' && pathname === '/v1/health') {
    return jsonResponse(200, {
      ok: true,
      service: 'tidehand-telemetry-cf',
      env: env.TELEMETRY_ENV ?? 'production',
    });
  }

  if (pathname !== '/v1/ingest') {
    return jsonResponse(404, { error: { code: 'NOT_FOUND' } });
  }

  if (method !== 'POST') {
    return jsonResponse(405, { error: { code: 'METHOD_NOT_ALLOWED' } }, { allow: 'POST' });
  }

  const contentType = (request.headers.get('content-type') ?? '').trim().toLowerCase();
  if (!contentType.startsWith('application/json')) {
    return jsonResponse(415, { error: { code: 'UNSUPPORTED_MEDIA_TYPE' } });
  }

  // Rate-limit by IP in memory only; IP is discarded immediately after this check.
  if (env.RL_TELEMETRY_IP) {
    const ipKey = `tel:${readClientIpForRateLimitOnly(request)}`;
    const limitResult = await env.RL_TELEMETRY_IP.limit({ key: ipKey });
    if (!limitResult.success) {
      return jsonResponse(
        429,
        { error: { code: 'RATE_LIMITED', message: 'too many telemetry batches' } },
        { 'retry-after': '60' },
      );
    }
  }

  const contentLength = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(contentLength) && contentLength > MAX_BATCH_BYTES) {
    return jsonResponse(413, { error: { code: 'PAYLOAD_TOO_LARGE' } });
  }

  const rawText = await readBoundedRequestText(request, MAX_BATCH_BYTES);
  if (rawText === null) {
    return jsonResponse(413, { error: { code: 'PAYLOAD_TOO_LARGE' } });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return jsonResponse(400, { error: { code: 'INVALID_JSON' } });
  }

  const envelope = sanitizeTelemetryEnvelope(parsed);
  if (!envelope) {
    return jsonResponse(400, { error: { code: 'INVALID_ENVELOPE' } });
  }

  const country = readCountryCode(request);
  if (env.TIDEHAND_METRICS) {
    for (const event of envelope.events) {
      const point = mapTelemetryEventToDataPoint(envelope, event, country);
      env.TIDEHAND_METRICS.writeDataPoint(point);
    }
  }

  return jsonResponse(202, { accepted: envelope.events.length });
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleTelemetryRequest(request, env);
  },
};
