import { createHmac, timingSafeEqual } from 'node:crypto';
import type { WebhookProviderPreset } from '@tidehand/remote-protocol';

const MAX_TIMESTAMP_SKEW_SECONDS = 300;
const MAX_OFFLINE_BUFFER_AGE_MS = 72 * 60 * 60 * 1000;
const LIVE_CLOCK_SLACK_MS = 30_000;

export type WebhookDeliverySource = 'local' | 'relay_live' | 'relay_buffered';

export interface VerifyWebhookRequestParams {
  preset?: WebhookProviderPreset;
  rawBody: string | Buffer;
  headers: Record<string, string | undefined>;
  secret: string;
  customHeaderName?: string;
  nowMs?: number;
  deliverySource?: WebhookDeliverySource;
  relayReceivedAt?: number;
}

export interface VerifyWebhookResult {
  valid: boolean;
  reason?: string;
  isPing?: boolean;
  deliveryId?: string;
  eventType?: string;
}

function normalizeHeaders(raw: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string' && v.trim()) {
      out[k.trim().toLowerCase()] = v.trim();
    }
  }
  return out;
}

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

function safeEqualHex(a: string, b: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(a) || !/^[0-9a-f]{64}$/i.test(b)) return false;
  return timingSafeEqual(Buffer.from(a.toLowerCase(), 'hex'), Buffer.from(b.toLowerCase(), 'hex'));
}

function decodeStandardWebhookKey(secret: string): Buffer {
  if (secret.startsWith('whsec_')) {
    const encoded = secret.slice(6);
    const decoded = Buffer.from(encoded, 'base64');
    if (decoded.length > 0) return decoded;
  }
  return Buffer.from(secret, 'utf8');
}

/**
 * Resolves the authoritative verification timestamp anchor:
 * - For live deliveries (`local` or `relay_live`), validates sender timestamps against local `nowMs`.
 * - For offline-buffered deliveries (`relay_buffered`), validates sender timestamps against the
 *   AEAD-authenticated `relayReceivedAt` edge receipt time (within the 72h buffer TTL) so
 *   overnight Mac sleep does not falsely reject legitimate timestamped webhooks.
 */
export function resolveVerificationAnchorMs(params: {
  nowMs: number;
  deliverySource?: WebhookDeliverySource;
  relayReceivedAt?: number;
}): { ok: true; anchorMs: number } | { ok: false; reason: string } {
  const { nowMs, deliverySource, relayReceivedAt } = params;
  if (deliverySource === 'relay_buffered') {
    if (typeof relayReceivedAt !== 'number' || !Number.isFinite(relayReceivedAt)) {
      return { ok: false, reason: 'MISSING_RELAY_TIMESTAMP' };
    }
    const ageMs = nowMs - relayReceivedAt;
    if (ageMs < -LIVE_CLOCK_SLACK_MS || ageMs > MAX_OFFLINE_BUFFER_AGE_MS) {
      return { ok: false, reason: 'BUFFERED_DELIVERY_EXPIRED' };
    }
    return { ok: true, anchorMs: relayReceivedAt };
  }
  return { ok: true, anchorMs: nowMs };
}

function rawBytesOf(rawBody: string | Buffer): Buffer {
  return Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
}

function verifyStandardWebhooks(
  rawBytes: Buffer,
  headers: Record<string, string>,
  secret: string,
  anchorSec: number,
): VerifyWebhookResult {
  const sigHeader = headers['webhook-signature'] ?? headers['svix-signature'] ?? '';
  const tsHeader = headers['webhook-timestamp'] ?? headers['svix-timestamp'] ?? '';
  const idHeader = headers['webhook-id'] ?? headers['svix-id'] ?? '';
  if (!sigHeader || !tsHeader || !idHeader) {
    return { valid: false, reason: 'MISSING_STANDARD_WEBHOOK_HEADERS' };
  }
  const ts = Number.parseInt(tsHeader, 10);
  if (!Number.isFinite(ts) || Math.abs(anchorSec - ts) > MAX_TIMESTAMP_SKEW_SECONDS) {
    return { valid: false, reason: 'TIMESTAMP_OUT_OF_WINDOW' };
  }

  const signingInput = Buffer.concat([Buffer.from(`${idHeader}.${ts}.`, 'utf8'), rawBytes]);
  const primaryKey = decodeStandardWebhookKey(secret);
  const expectedPrimary = createHmac('sha256', primaryKey).update(signingInput).digest('base64');
  // Fallback for senders that sign with the literal UTF-8 secret including `whsec_` prefix.
  const expectedUtf8 = secret.startsWith('whsec_')
    ? createHmac('sha256', Buffer.from(secret, 'utf8')).update(signingInput).digest('base64')
    : undefined;

  const parts = sigHeader.split(/\s+/).slice(0, 8);
  for (const part of parts) {
    if (!part.startsWith('v1,')) continue;
    const candidate = part.slice(3);
    if (safeEqualStrings(candidate, expectedPrimary) || (expectedUtf8 && safeEqualStrings(candidate, expectedUtf8))) {
      return { valid: true, deliveryId: idHeader };
    }
  }
  return { valid: false, reason: 'SIGNATURE_MISMATCH' };
}

function verifyGitHub(rawBytes: Buffer, headers: Record<string, string>, secret: string): VerifyWebhookResult {
  const sigHeader = headers['x-hub-signature-256'] ?? '';
  if (!sigHeader) return { valid: false, reason: 'MISSING_GITHUB_SIGNATURE' };
  const providedHex = sigHeader.toLowerCase().startsWith('sha256=') ? sigHeader.slice(7).trim() : '';
  const expectedHex = createHmac('sha256', secret).update(rawBytes).digest('hex');
  if (!safeEqualHex(providedHex, expectedHex)) {
    return { valid: false, reason: 'SIGNATURE_MISMATCH' };
  }
  const eventType = headers['x-github-event'] ?? headers['x-gitea-event'];
  const deliveryId = headers['x-github-delivery'] ?? headers['x-gitea-delivery'];
  return {
    valid: true,
    isPing: eventType === 'ping',
    ...(deliveryId ? { deliveryId } : {}),
    ...(eventType ? { eventType } : {}),
  };
}

function verifyHeaderToken(
  headers: Record<string, string>,
  secret: string,
  customHeaderName?: string,
): VerifyWebhookResult {
  const normalizedTarget = customHeaderName?.trim().toLowerCase();
  const candidates: string[] = [];
  if (normalizedTarget && headers[normalizedTarget]) {
    candidates.push(headers[normalizedTarget]!);
  } else {
    if (headers['x-gitlab-token']) candidates.push(headers['x-gitlab-token']!);
    if (headers['x-telegram-bot-api-secret-token']) candidates.push(headers['x-telegram-bot-api-secret-token']!);
    if (headers.authorization) candidates.push(headers.authorization);
  }
  for (const rawVal of candidates) {
    const stripped = rawVal.toLowerCase().startsWith('bearer ') ? rawVal.slice(7).trim() : rawVal;
    if (safeEqualStrings(stripped, secret) || safeEqualStrings(rawVal, secret)) {
      const eventType = headers['x-gitlab-event'] ?? headers['x-tidehand-event'];
      const deliveryId = headers['x-gitlab-event-uuid'] ?? headers['x-tidehand-delivery-id'];
      return {
        valid: true,
        ...(deliveryId ? { deliveryId } : {}),
        ...(eventType ? { eventType } : {}),
      };
    }
  }
  return { valid: false, reason: 'TOKEN_MISMATCH' };
}

function verifyTideHandNative(
  rawBytes: Buffer,
  headers: Record<string, string>,
  secret: string,
  anchorSec: number,
): VerifyWebhookResult {
  const sigHeader =
    headers['x-tidehand-signature'] ?? headers['webhook-signature'] ?? headers['x-hub-signature-256'] ?? '';
  if (!sigHeader) return { valid: false, reason: 'MISSING_SIGNATURE' };

  // Also seamlessly accept Standard Webhooks format when targeting a TideHand default webhook.
  if (sigHeader.includes('v1,')) {
    return verifyStandardWebhooks(rawBytes, headers, secret, anchorSec);
  }

  const providedHex = sigHeader.toLowerCase().startsWith('sha256=') ? sigHeader.slice(7).trim() : sigHeader.trim();
  const tsHeader = headers['x-tidehand-timestamp'] ?? headers['webhook-timestamp'];
  let signingInput = rawBytes;
  if (tsHeader !== undefined && tsHeader !== '') {
    const ts = Number.parseInt(tsHeader, 10);
    if (!Number.isFinite(ts) || Math.abs(anchorSec - ts) > MAX_TIMESTAMP_SKEW_SECONDS) {
      return { valid: false, reason: 'TIMESTAMP_OUT_OF_WINDOW' };
    }
    signingInput = Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), rawBytes]);
  }

  const expectedHex = createHmac('sha256', secret).update(signingInput).digest('hex');
  if (!safeEqualHex(providedHex, expectedHex)) {
    return { valid: false, reason: 'SIGNATURE_MISMATCH' };
  }
  const eventType = headers['x-tidehand-event'] ?? headers['x-github-event'];
  const deliveryId = headers['x-tidehand-delivery-id'] ?? headers['webhook-id'] ?? headers['x-github-delivery'];
  return {
    valid: true,
    isPing: eventType === 'ping',
    ...(deliveryId ? { deliveryId } : {}),
    ...(eventType ? { eventType } : {}),
  };
}

/**
 * Verifies an inbound webhook request across all supported provider presets
 * using exact raw body bytes and constant-time comparison.
 */
export function verifyInboundWebhookRequest(params: VerifyWebhookRequestParams): VerifyWebhookResult {
  if (!params.secret) return { valid: false, reason: 'SECRET_MISSING' };
  const nowMs = params.nowMs ?? Date.now();
  const anchor = resolveVerificationAnchorMs({
    nowMs,
    deliverySource: params.deliverySource,
    relayReceivedAt: params.relayReceivedAt,
  });
  if (!anchor.ok) {
    return { valid: false, reason: anchor.reason };
  }
  const anchorSec = Math.floor(anchor.anchorMs / 1000);
  const rawBytes = rawBytesOf(params.rawBody);
  const headers = normalizeHeaders(params.headers);
  const preset = params.preset ?? 'tidehand';

  switch (preset) {
    case 'github':
      return verifyGitHub(rawBytes, headers, params.secret);
    case 'standard_webhooks':
      return verifyStandardWebhooks(rawBytes, headers, params.secret, anchorSec);
    case 'header_token':
      return verifyHeaderToken(headers, params.secret, params.customHeaderName);
    case 'tidehand':
    default:
      return verifyTideHandNative(rawBytes, headers, params.secret, anchorSec);
  }
}
