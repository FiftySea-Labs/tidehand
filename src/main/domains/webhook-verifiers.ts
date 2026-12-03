import { createDecipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  CUSTOM_WEBHOOK_HEADER_PATTERN,
  type CustomWebhookFormatSpec,
  type WebhookProviderPreset,
} from '@tidehand/remote-protocol';
import { HostError } from '../../shared/host';
import { resolveJsonPointer } from './webhook-filters';

const MAX_TIMESTAMP_SKEW_SECONDS = 300;
const MAX_OFFLINE_BUFFER_AGE_MS = 72 * 60 * 60 * 1000;
const LIVE_CLOCK_SLACK_MS = 30_000;
const MAX_CHALLENGE_CHARS = 512;
const MAX_CUSTOM_FORMAT_BYTES = 4 * 1024;

export type WebhookDeliverySource = 'local' | 'relay_live' | 'relay_buffered';

export interface VerifyWebhookRequestParams {
  preset?: WebhookProviderPreset;
  rawBody: string | Buffer;
  headers: Record<string, string | undefined>;
  secret: string;
  customHeaderName?: string;
  customFormat?: CustomWebhookFormatSpec;
  nowMs?: number;
  deliverySource?: WebhookDeliverySource;
  relayReceivedAt?: number;
}

export interface WebhookChallengeReply {
  status: number;
  contentType: string;
  body: string;
}

export interface VerifyWebhookResult {
  valid: boolean;
  reason?: string;
  isPing?: boolean;
  challengeReply?: WebhookChallengeReply;
  /** When a provider encrypts the outer payload (e.g. Feishu AES-256-CBC), carries the decrypted JSON text. */
  decryptedRawBody?: string;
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

function safeEqualHex(a: string, b: string, expectedLen = 64): boolean {
  if (a.length !== expectedLen || b.length !== expectedLen) return false;
  if (!/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b)) return false;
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

function tryParseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Non-JSON body.
  }
  return undefined;
}

/** Validates a user-supplied declarative Custom HMAC format specification (<= 4 KiB). */
export function parseCustomWebhookFormat(raw: unknown): CustomWebhookFormatSpec | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HostError('INVALID_FIELD', { field: 'customFormat' });
  }
  if (Buffer.byteLength(JSON.stringify(raw), 'utf8') > MAX_CUSTOM_FORMAT_BYTES) {
    throw new HostError('INVALID_FIELD', { field: 'customFormat' });
  }
  const rec = raw as Record<string, unknown>;
  const header = typeof rec.header === 'string' ? rec.header.trim().toLowerCase() : '';
  if (
    !header ||
    (!CUSTOM_WEBHOOK_HEADER_PATTERN.test(header) &&
      header !== 'stripe-signature' &&
      header !== 'linear-signature' &&
      header !== 'webhook-signature')
  ) {
    throw new HostError('INVALID_FIELD', { field: 'customFormat.header' });
  }
  const algorithm = rec.algorithm === 'sha512' ? 'sha512' : 'sha256';
  const encoding = rec.encoding === 'base64' ? 'base64' : 'hex';
  const prefix = typeof rec.prefix === 'string' ? rec.prefix.slice(0, 32) : undefined;
  const separator = typeof rec.separator === 'string' && rec.separator.length <= 4 ? rec.separator : undefined;
  const key = typeof rec.key === 'string' && rec.key.trim() ? rec.key.trim().slice(0, 32) : undefined;
  const payloadTemplate =
    rec.payloadTemplate === '{timestamp}.{body}' || rec.payloadTemplate === 'v0:{timestamp}:{body}'
      ? rec.payloadTemplate
      : '{body}';
  const timestampHeader =
    typeof rec.timestampHeader === 'string' &&
    CUSTOM_WEBHOOK_HEADER_PATTERN.test(rec.timestampHeader.trim().toLowerCase())
      ? rec.timestampHeader.trim().toLowerCase()
      : undefined;
  const timestampParam =
    typeof rec.timestampParam === 'string' && rec.timestampParam.trim()
      ? rec.timestampParam.trim().slice(0, 32)
      : undefined;
  const toleranceSeconds =
    typeof rec.toleranceSeconds === 'number' && Number.isFinite(rec.toleranceSeconds)
      ? Math.max(0, Math.min(3_600, Math.floor(rec.toleranceSeconds)))
      : MAX_TIMESTAMP_SKEW_SECONDS;
  const eventHeader =
    typeof rec.eventHeader === 'string' && CUSTOM_WEBHOOK_HEADER_PATTERN.test(rec.eventHeader.trim().toLowerCase())
      ? rec.eventHeader.trim().toLowerCase()
      : undefined;
  const eventJsonPointer =
    typeof rec.eventJsonPointer === 'string' && rec.eventJsonPointer.trim().startsWith('/')
      ? rec.eventJsonPointer.trim().slice(0, 128)
      : undefined;
  const deliveryIdHeader =
    typeof rec.deliveryIdHeader === 'string' &&
    CUSTOM_WEBHOOK_HEADER_PATTERN.test(rec.deliveryIdHeader.trim().toLowerCase())
      ? rec.deliveryIdHeader.trim().toLowerCase()
      : undefined;

  return {
    header,
    algorithm,
    encoding,
    ...(prefix ? { prefix } : {}),
    ...(separator ? { separator } : {}),
    ...(key ? { key } : {}),
    payloadTemplate,
    ...(timestampHeader ? { timestampHeader } : {}),
    ...(timestampParam ? { timestampParam } : {}),
    toleranceSeconds,
    ...(eventHeader ? { eventHeader } : {}),
    ...(eventJsonPointer ? { eventJsonPointer } : {}),
    ...(deliveryIdHeader ? { deliveryIdHeader } : {}),
  };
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

function verifyStripe(
  rawBytes: Buffer,
  headers: Record<string, string>,
  secret: string,
  anchorSec: number,
): VerifyWebhookResult {
  const sigHeader = headers['stripe-signature'] ?? '';
  if (!sigHeader) return { valid: false, reason: 'MISSING_STRIPE_SIGNATURE' };
  let timestampStr: string | undefined;
  const v1Sigs: string[] = [];
  for (const part of sigHeader.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === 't') timestampStr = v;
    else if (k === 'v1' && v) v1Sigs.push(v);
  }
  if (!timestampStr || v1Sigs.length === 0) {
    return { valid: false, reason: 'MALFORMED_STRIPE_SIGNATURE' };
  }
  const ts = Number.parseInt(timestampStr, 10);
  if (!Number.isFinite(ts) || Math.abs(anchorSec - ts) > MAX_TIMESTAMP_SKEW_SECONDS) {
    return { valid: false, reason: 'TIMESTAMP_OUT_OF_WINDOW' };
  }
  const expectedHex = createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), rawBytes]))
    .digest('hex');
  const matched = v1Sigs.slice(0, 8).some((candidate) => safeEqualHex(candidate, expectedHex));
  if (!matched) return { valid: false, reason: 'SIGNATURE_MISMATCH' };

  const parsed = tryParseJsonObject(rawBytes.toString('utf8'));
  const eventType = typeof parsed?.type === 'string' ? parsed.type.slice(0, 120) : undefined;
  const deliveryId = typeof parsed?.id === 'string' ? parsed.id.slice(0, 160) : undefined;
  return {
    valid: true,
    ...(deliveryId ? { deliveryId } : {}),
    ...(eventType ? { eventType } : {}),
  };
}

function verifyLinear(
  rawBytes: Buffer,
  headers: Record<string, string>,
  secret: string,
  anchorMs: number,
): VerifyWebhookResult {
  const sigHeader = headers['linear-signature'] ?? '';
  if (!sigHeader) return { valid: false, reason: 'MISSING_LINEAR_SIGNATURE' };
  const expectedHex = createHmac('sha256', secret).update(rawBytes).digest('hex');
  if (!safeEqualHex(sigHeader.trim(), expectedHex)) {
    return { valid: false, reason: 'SIGNATURE_MISMATCH' };
  }
  const parsed = tryParseJsonObject(rawBytes.toString('utf8'));
  if (typeof parsed?.webhookTimestamp === 'number' && Number.isFinite(parsed.webhookTimestamp)) {
    if (Math.abs(anchorMs - parsed.webhookTimestamp) > MAX_TIMESTAMP_SKEW_SECONDS * 1000) {
      return { valid: false, reason: 'TIMESTAMP_OUT_OF_WINDOW' };
    }
  }
  const linearEvent = headers['linear-event'];
  const parsedType =
    typeof parsed?.type === 'string'
      ? typeof parsed?.action === 'string'
        ? `${parsed.type}.${parsed.action}`
        : parsed.type
      : undefined;
  const eventType = (linearEvent ?? parsedType)?.slice(0, 120);
  const deliveryId = headers['linear-delivery']?.slice(0, 160);
  return {
    valid: true,
    ...(deliveryId ? { deliveryId } : {}),
    ...(eventType ? { eventType } : {}),
  };
}

function verifySlack(
  rawBytes: Buffer,
  headers: Record<string, string>,
  secret: string,
  anchorSec: number,
): VerifyWebhookResult {
  const sigHeader = headers['x-slack-signature'] ?? '';
  const tsHeader = headers['x-slack-request-timestamp'] ?? '';
  if (!sigHeader || !tsHeader) return { valid: false, reason: 'MISSING_SLACK_SIGNATURE' };
  const ts = Number.parseInt(tsHeader, 10);
  if (!Number.isFinite(ts) || Math.abs(anchorSec - ts) > MAX_TIMESTAMP_SKEW_SECONDS) {
    return { valid: false, reason: 'TIMESTAMP_OUT_OF_WINDOW' };
  }
  const providedHex = sigHeader.startsWith('v0=') ? sigHeader.slice(3).trim() : '';
  const expectedHex = createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`v0:${ts}:`, 'utf8'), rawBytes]))
    .digest('hex');
  if (!safeEqualHex(providedHex, expectedHex)) {
    return { valid: false, reason: 'SIGNATURE_MISMATCH' };
  }

  const parsed = tryParseJsonObject(rawBytes.toString('utf8'));
  if (
    parsed?.type === 'url_verification' &&
    typeof parsed.challenge === 'string' &&
    parsed.challenge.length <= MAX_CHALLENGE_CHARS
  ) {
    return {
      valid: true,
      challengeReply: {
        status: 200,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ challenge: parsed.challenge }),
      },
      eventType: 'url_verification',
    };
  }
  const innerEvent =
    parsed?.event && typeof parsed.event === 'object' ? (parsed.event as Record<string, unknown>) : undefined;
  const eventType = (
    typeof innerEvent?.type === 'string' ? innerEvent.type : typeof parsed?.type === 'string' ? parsed.type : undefined
  )?.slice(0, 120);
  const deliveryId = typeof parsed?.event_id === 'string' ? parsed.event_id.slice(0, 160) : undefined;
  return {
    valid: true,
    ...(deliveryId ? { deliveryId } : {}),
    ...(eventType ? { eventType } : {}),
  };
}

/**
 * Decrypts Feishu / Lark AES-256-CBC encrypted webhook payloads using `sha256(encryptKey)`
 * and the leading 16-byte IV prepended to the base64 ciphertext.
 */
export function decryptFeishuEventBody(encryptBase64: string, encryptKey: string): string | null {
  try {
    const raw = Buffer.from(encryptBase64, 'base64');
    if (raw.byteLength < 32) return null;
    const iv = raw.subarray(0, 16);
    const ciphertext = raw.subarray(16);
    const key = createHash('sha256').update(encryptKey, 'utf8').digest();
    const decipher = createDecipheriv('aes-256-cbc', key, iv);
    const dec = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return dec.toString('utf8');
  } catch {
    return null;
  }
}

/**
 * Encrypts a Feishu / Lark payload with AES-256-CBC (used for testing & dry-run verification).
 */
function verifyFeishuSignatureHeader(
  rawBytes: Buffer,
  headers: Record<string, string>,
  encryptKey: string,
  anchorSec: number,
): { ok: true } | { ok: false; reason: string } {
  const sig = headers['x-lark-signature'];
  const ts = headers['x-lark-request-timestamp'];
  const nonce = headers['x-lark-request-nonce'];
  if (!sig || !ts || !nonce) return { ok: false, reason: 'SIGNATURE_MISMATCH' };
  const tsNum = Number.parseInt(ts, 10);
  if (!Number.isFinite(tsNum) || Math.abs(anchorSec - tsNum) > MAX_TIMESTAMP_SKEW_SECONDS) {
    return { ok: false, reason: 'TIMESTAMP_OUT_OF_WINDOW' };
  }
  const expected = createHash('sha256')
    .update(Buffer.concat([Buffer.from(`${ts}${nonce}${encryptKey}`, 'utf8'), rawBytes]))
    .digest('hex');
  return safeEqualHex(sig.trim(), expected) ? { ok: true } : { ok: false, reason: 'SIGNATURE_MISMATCH' };
}

function verifyFeishu(
  rawBytes: Buffer,
  headers: Record<string, string>,
  secret: string,
  anchorSec: number,
): VerifyWebhookResult {
  const outer = tryParseJsonObject(rawBytes.toString('utf8'));
  if (!outer) return { valid: false, reason: 'INVALID_FEISHU_JSON' };

  let decryptedRawBody: string | undefined;
  let effectiveObj: Record<string, unknown> = outer;

  if (typeof outer.encrypt === 'string' && outer.encrypt.length > 0) {
    // Encrypted Feishu event subscription: if signature headers are present, verify them first.
    if (headers['x-lark-signature']) {
      const sigCheck = verifyFeishuSignatureHeader(rawBytes, headers, secret, anchorSec);
      if (!sigCheck.ok) {
        return { valid: false, reason: sigCheck.reason };
      }
    }
    const decrypted = decryptFeishuEventBody(outer.encrypt, secret);
    if (!decrypted) return { valid: false, reason: 'FEISHU_DECRYPT_FAILED' };
    const parsedDecrypted = tryParseJsonObject(decrypted);
    if (!parsedDecrypted) return { valid: false, reason: 'INVALID_FEISHU_JSON' };
    decryptedRawBody = decrypted;
    effectiveObj = parsedDecrypted;
  } else if (headers['x-lark-signature']) {
    const sigCheck = verifyFeishuSignatureHeader(rawBytes, headers, secret, anchorSec);
    if (!sigCheck.ok) {
      return { valid: false, reason: sigCheck.reason };
    }
  } else {
    // Plaintext Feishu event subscription: verify Verification Token in `token` or `header.token`.
    const headerObj =
      outer.header && typeof outer.header === 'object' ? (outer.header as Record<string, unknown>) : undefined;
    const tokenCandidate =
      typeof outer.token === 'string' ? outer.token : typeof headerObj?.token === 'string' ? headerObj.token : '';
    if (!tokenCandidate || !safeEqualStrings(tokenCandidate, secret)) {
      return { valid: false, reason: 'TOKEN_MISMATCH' };
    }
  }

  if (
    effectiveObj.type === 'url_verification' &&
    typeof effectiveObj.challenge === 'string' &&
    effectiveObj.challenge.length > 0 &&
    effectiveObj.challenge.length <= MAX_CHALLENGE_CHARS
  ) {
    return {
      valid: true,
      challengeReply: {
        status: 200,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ challenge: effectiveObj.challenge }),
      },
      eventType: 'url_verification',
      ...(decryptedRawBody ? { decryptedRawBody } : {}),
    };
  }

  const v2Header =
    effectiveObj.header && typeof effectiveObj.header === 'object'
      ? (effectiveObj.header as Record<string, unknown>)
      : undefined;
  const eventType = (
    typeof v2Header?.event_type === 'string'
      ? v2Header.event_type
      : typeof effectiveObj.type === 'string'
        ? effectiveObj.type
        : undefined
  )?.slice(0, 120);
  const deliveryId = typeof v2Header?.event_id === 'string' ? v2Header.event_id.slice(0, 160) : undefined;
  return {
    valid: true,
    ...(decryptedRawBody ? { decryptedRawBody } : {}),
    ...(deliveryId ? { deliveryId } : {}),
    ...(eventType ? { eventType } : {}),
  };
}

function verifyCustomHmac(
  rawBytes: Buffer,
  headers: Record<string, string>,
  secret: string,
  spec: CustomWebhookFormatSpec | undefined,
  anchorSec: number,
): VerifyWebhookResult {
  if (!spec) return { valid: false, reason: 'CUSTOM_FORMAT_MISSING' };
  const rawSigHeader = headers[spec.header.toLowerCase()] ?? '';
  if (!rawSigHeader) return { valid: false, reason: 'MISSING_CUSTOM_SIGNATURE' };

  const candidates: string[] = [];
  let extractedTimestamp: string | undefined;

  if (spec.separator && spec.key) {
    for (const part of rawSigHeader.split(spec.separator)) {
      const trimmed = part.trim();
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim();
      if (k === spec.key && v) {
        if (spec.prefix) {
          if (v.startsWith(spec.prefix)) {
            const stripped = v.slice(spec.prefix.length).trim();
            if (stripped) candidates.push(stripped);
          }
        } else {
          candidates.push(v);
        }
      }
      if (spec.timestampParam && k === spec.timestampParam && v) extractedTimestamp = v;
    }
  } else {
    let val = rawSigHeader.trim();
    if (spec.prefix && val.startsWith(spec.prefix)) {
      val = val.slice(spec.prefix.length).trim();
    } else if (spec.prefix) {
      return { valid: false, reason: 'SIGNATURE_PREFIX_MISMATCH' };
    }
    if (val) candidates.push(val);
  }

  if (candidates.length === 0) return { valid: false, reason: 'MISSING_CUSTOM_SIGNATURE' };

  if (spec.timestampHeader && !extractedTimestamp) {
    extractedTimestamp = headers[spec.timestampHeader.toLowerCase()];
  }

  let signingInput = rawBytes;
  if (spec.payloadTemplate && spec.payloadTemplate !== '{body}') {
    if (!extractedTimestamp) return { valid: false, reason: 'MISSING_TIMESTAMP' };
    const ts = Number.parseInt(extractedTimestamp, 10);
    const tolerance = spec.toleranceSeconds ?? MAX_TIMESTAMP_SKEW_SECONDS;
    if (!Number.isFinite(ts) || (tolerance > 0 && Math.abs(anchorSec - ts) > tolerance)) {
      return { valid: false, reason: 'TIMESTAMP_OUT_OF_WINDOW' };
    }
    const prefixStr = spec.payloadTemplate === 'v0:{timestamp}:{body}' ? `v0:${ts}:` : `${ts}.`;
    signingInput = Buffer.concat([Buffer.from(prefixStr, 'utf8'), rawBytes]);
  }

  const alg = spec.algorithm === 'sha512' ? 'sha512' : 'sha256';
  const encoding = spec.encoding === 'base64' ? 'base64' : 'hex';
  const expected = createHmac(alg, secret).update(signingInput).digest(encoding);
  const expectedHexLen = alg === 'sha512' ? 128 : 64;
  const matched = candidates
    .slice(0, 8)
    .some((c) => (encoding === 'hex' ? safeEqualHex(c, expected, expectedHexLen) : safeEqualStrings(c, expected)));
  if (!matched) return { valid: false, reason: 'SIGNATURE_MISMATCH' };

  const parsed = tryParseJsonObject(rawBytes.toString('utf8'));
  let eventType = spec.eventHeader ? headers[spec.eventHeader.toLowerCase()] : undefined;
  if (!eventType && spec.eventJsonPointer && parsed) {
    const resolved = resolveJsonPointer(parsed, spec.eventJsonPointer);
    if (resolved.found && typeof resolved.value === 'string') {
      eventType = resolved.value.slice(0, 120);
    }
  }
  const deliveryId = spec.deliveryIdHeader ? headers[spec.deliveryIdHeader.toLowerCase()]?.slice(0, 160) : undefined;
  return {
    valid: true,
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
    case 'stripe':
      return verifyStripe(rawBytes, headers, params.secret, anchorSec);
    case 'linear':
      return verifyLinear(rawBytes, headers, params.secret, anchor.anchorMs);
    case 'slack':
      return verifySlack(rawBytes, headers, params.secret, anchorSec);
    case 'feishu':
      return verifyFeishu(rawBytes, headers, params.secret, anchorSec);
    case 'standard_webhooks':
      return verifyStandardWebhooks(rawBytes, headers, params.secret, anchorSec);
    case 'header_token':
      return verifyHeaderToken(headers, params.secret, params.customHeaderName);
    case 'custom_hmac':
      return verifyCustomHmac(rawBytes, headers, params.secret, params.customFormat, anchorSec);
    default:
      return verifyTideHandNative(rawBytes, headers, params.secret, anchorSec);
  }
}
