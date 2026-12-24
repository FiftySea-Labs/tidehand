import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  buildPublicWebhookUrl,
  CUSTOM_WEBHOOK_HEADER_PATTERN,
  encodeBase64Url,
  formatSelfRoutingWebhookToken,
  MAX_WEBHOOK_EXTRA_HEADERS,
  type WebhookAccessMode,
  type WebhookEndpointSyncEntry,
  type WebhookOfflinePolicy,
  type WebhookProviderPreset,
} from '@tidehand/remote-protocol';
import { HostError, type WebhookPublicRelayStatus } from '../../../shared/host';
import { id } from '../common';
import {
  DEFAULT_ALLOWED_HEADER_SET,
  MAX_TIMESTAMP_SKEW_SECONDS,
  type InboundWebhookPublic,
  type InboundWebhookRecord,
} from './types';

export function signWebhookPayload(rawBody: string, secret: string, timestampSec?: number): string {
  const payload = timestampSec !== undefined ? `${timestampSec}.${rawBody}` : rawBody;
  return `sha256=${createHmac('sha256', secret).update(payload, 'utf8').digest('hex')}`;
}

function decodeStandardWebhookKey(secret: string): Buffer {
  if (secret.startsWith('whsec_')) {
    const encoded = secret.slice(6);
    const decoded = Buffer.from(encoded, 'base64');
    if (decoded.length > 0) return decoded;
  }
  return Buffer.from(secret, 'utf8');
}

export function signStandardWebhookPayload(
  rawBody: string,
  secret: string,
  webhookId: string,
  timestampSec: number,
): string {
  const secretKey = decodeStandardWebhookKey(secret);
  const sig = createHmac('sha256', secretKey)
    .update(`${webhookId}.${timestampSec}.${rawBody}`, 'utf8')
    .digest('base64');
  return `v1,${sig}`;
}

/**
 * Constant-time HMAC-SHA256 verification supporting both TideHand native signatures
 * (`sha256=<hex>`) and Standard Webhooks (`v1,<base64>` with `webhook-id` & `webhook-timestamp`).
 */
export function verifyWebhookSignature(params: {
  rawBody: string;
  signatureHeader?: string;
  timestampHeader?: string;
  webhookIdHeader?: string;
  secret: string;
  nowMs?: number;
}): boolean {
  const sigHeader = (params.signatureHeader ?? '').trim();
  if (!sigHeader || !params.secret) return false;
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);

  // Standard Webhooks path: `v1,<base64>` (may contain space-separated versions)
  if (sigHeader.includes('v1,')) {
    const tsStr = (params.timestampHeader ?? '').trim();
    const wid = (params.webhookIdHeader ?? '').trim();
    if (!tsStr || !wid) return false;
    const ts = Number.parseInt(tsStr, 10);
    if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > MAX_TIMESTAMP_SKEW_SECONDS) return false;
    const secretKey = decodeStandardWebhookKey(params.secret);
    const expectedB64 = createHmac('sha256', secretKey)
      .update(`${wid}.${ts}.${params.rawBody}`, 'utf8')
      .digest('base64');
    const expectedBuf = Buffer.from(expectedB64, 'utf8');
    for (const part of sigHeader.split(/\s+/)) {
      if (!part.startsWith('v1,')) continue;
      const candidate = Buffer.from(part.slice(3), 'utf8');
      if (candidate.length === expectedBuf.length && timingSafeEqual(candidate, expectedBuf)) {
        return true;
      }
    }
    return false;
  }

  const providedHex = sigHeader.toLowerCase().startsWith('sha256=')
    ? sigHeader.slice(7).trim().toLowerCase()
    : sigHeader.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(providedHex)) return false;

  let payloadToSign = params.rawBody;
  if (params.timestampHeader !== undefined && params.timestampHeader.trim() !== '') {
    const ts = Number.parseInt(params.timestampHeader.trim(), 10);
    if (!Number.isFinite(ts)) return false;
    if (Math.abs(nowSec - ts) > MAX_TIMESTAMP_SKEW_SECONDS) return false;
    payloadToSign = `${ts}.${params.rawBody}`;
  }

  const expectedHex = createHmac('sha256', params.secret).update(payloadToSign, 'utf8').digest('hex');
  return timingSafeEqual(Buffer.from(providedHex, 'hex'), Buffer.from(expectedHex, 'hex'));
}

const VALID_PROVIDER_PRESETS = new Set<WebhookProviderPreset>([
  'github',
  'standard_webhooks',
  'tidehand',
  'header_token',
  'stripe',
  'linear',
  'slack',
  'feishu',
  'custom_hmac',
]);

export function normalizeAccessMode(value: unknown, fallback: WebhookAccessMode = 'local'): WebhookAccessMode {
  return value === 'public_relay' ? 'public_relay' : value === 'local' ? 'local' : fallback;
}

export function normalizeProviderPreset(
  value: unknown,
  fallback: WebhookProviderPreset = 'tidehand',
): WebhookProviderPreset {
  return typeof value === 'string' && VALID_PROVIDER_PRESETS.has(value as WebhookProviderPreset)
    ? (value as WebhookProviderPreset)
    : fallback;
}

export function normalizeOfflinePolicy(
  value: unknown,
  fallback: WebhookOfflinePolicy = 'buffer_202',
): WebhookOfflinePolicy {
  return value === 'reject_503' ? 'reject_503' : value === 'buffer_202' ? 'buffer_202' : fallback;
}

export function normalizeCustomHeaderName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const lower = value.trim().toLowerCase();
  if (!lower) return undefined;
  if (lower === 'authorization' || CUSTOM_WEBHOOK_HEADER_PATTERN.test(lower)) return lower;
  throw new HostError('INVALID_FIELD', { field: 'customHeaderName' });
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(24).toString('base64')}`;
}

export async function mintPublicIngressToken(
  getHostId?: () => Promise<string | undefined>,
): Promise<{ token: string; tokenHash: string }> {
  const hostId = await getHostId?.();
  if (!hostId) throw new HostError('REMOTE_IDENTITY_UNAVAILABLE');
  const secret = encodeBase64Url(randomBytes(24));
  const token = formatSelfRoutingWebhookToken(hostId, secret);
  return { token, tokenHash: sha256Hex(token) };
}

export function toPublicWebhook(
  row: InboundWebhookRecord,
  relayStatus?: WebhookPublicRelayStatus,
): InboundWebhookPublic {
  const accessMode = normalizeAccessMode(row.accessMode, 'local');
  const providerPreset = normalizeProviderPreset(row.providerPreset, 'tidehand');
  const offlinePolicy = normalizeOfflinePolicy(row.offlinePolicy, 'buffer_202');
  let publicUrl: string | undefined;
  if (accessMode === 'public_relay' && row.publicIngressToken && relayStatus?.relayOrigin) {
    try {
      publicUrl = buildPublicWebhookUrl(relayStatus.relayOrigin, row.publicIngressToken);
    } catch {
      publicUrl = undefined;
    }
  }
  const localUrl = relayStatus?.localBaseUrl
    ? `${relayStatus.localBaseUrl.replace(/\/+$/, '')}/webhooks/${row.id}`
    : undefined;

  return {
    id: row.id,
    version: row.version,
    name: row.name,
    target: row.target,
    enabled: row.enabled,
    secretHint: row.secretHint,
    accessMode,
    providerPreset,
    offlinePolicy,
    ...(row.customHeaderName ? { customHeaderName: row.customHeaderName } : {}),
    ...(row.customFormat ? { customFormat: row.customFormat } : {}),
    ...(row.jsonFilters && row.jsonFilters.length > 0 ? { jsonFilters: row.jsonFilters } : {}),
    ...(publicUrl ? { publicUrl } : {}),
    ...(localUrl ? { localUrl } : {}),
    triggerCount: row.triggerCount,
    ...(row.lastTriggeredAt ? { lastTriggeredAt: row.lastTriggeredAt } : {}),
    ...(row.eventTypeFilter ? { eventTypeFilter: row.eventTypeFilter } : {}),
    ...(row.cooldownSeconds !== undefined ? { cooldownSeconds: row.cooldownSeconds } : {}),
    ...(row.maxRuns !== undefined ? { maxRuns: row.maxRuns } : {}),
    ...(row.runCount !== undefined ? { runCount: row.runCount } : {}),
    ...(row.pausedReason ? { pausedReason: row.pausedReason } : {}),
    ...(row.sessionId ? { sessionId: row.sessionId } : {}),
    ...(row.silentByDefault !== undefined ? { silentByDefault: row.silentByDefault } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function buildPublicEndpointSyncEntries(rows: readonly InboundWebhookRecord[]): WebhookEndpointSyncEntry[] {
  const entries: WebhookEndpointSyncEntry[] = [];
  for (const row of rows) {
    if (row.accessMode !== 'public_relay' || !row.publicTokenHash) continue;
    const preset = normalizeProviderPreset(row.providerPreset, 'tidehand');
    const customHeader = row.customHeaderName?.toLowerCase();
    const extraHeaderSet = new Set<string>();
    let allowAuthorizationHeader = false;
    if (preset === 'header_token') {
      if (!customHeader || customHeader === 'authorization') {
        allowAuthorizationHeader = true;
      } else if (CUSTOM_WEBHOOK_HEADER_PATTERN.test(customHeader) && !DEFAULT_ALLOWED_HEADER_SET.has(customHeader)) {
        extraHeaderSet.add(customHeader);
      }
    } else if (preset === 'custom_hmac' && row.customFormat) {
      const candidates = [
        row.customFormat.header,
        row.customFormat.timestampHeader,
        row.customFormat.eventHeader,
        row.customFormat.deliveryIdHeader,
      ];
      for (const candidate of candidates) {
        const lower = candidate?.trim().toLowerCase();
        if (!lower) continue;
        if (lower === 'authorization') {
          allowAuthorizationHeader = true;
        } else if (
          CUSTOM_WEBHOOK_HEADER_PATTERN.test(lower) &&
          !DEFAULT_ALLOWED_HEADER_SET.has(lower) &&
          extraHeaderSet.size < MAX_WEBHOOK_EXTRA_HEADERS
        ) {
          extraHeaderSet.add(lower);
        }
      }
    }
    const extraHeaders = [...extraHeaderSet];
    entries.push({
      endpointId: row.id,
      tokenHash: row.publicTokenHash,
      enabled: row.enabled,
      offlinePolicy: normalizeOfflinePolicy(row.offlinePolicy, 'buffer_202'),
      allowSyncReply: true,
      allowAuthorizationHeader,
      ...(extraHeaders.length > 0 ? { extraHeaders } : {}),
    });
  }
  return entries;
}

export function buildTestDeliveryRequest(params: { webhook: InboundWebhookRecord; secret: string; nowMs: number }): {
  rawBody: string;
  headers: Record<string, string>;
  deliveryId: string;
  eventType: string;
} {
  const { webhook, secret, nowMs } = params;
  const tsSec = Math.floor(nowMs / 1000);
  const deliveryId = `test_${id()}`;
  const eventType = webhook.eventTypeFilter || 'tidehand.test';
  const preset = normalizeProviderPreset(webhook.providerPreset, 'tidehand');
  const bodyObj: Record<string, unknown> = {
    event: eventType,
    type: eventType,
    test: true,
    webhookName: webhook.name,
    sentAt: new Date(nowMs).toISOString(),
    ...(preset === 'linear' ? { webhookTimestamp: nowMs } : {}),
    ...(preset === 'feishu'
      ? { schema: '2.0', header: { event_id: deliveryId, event_type: eventType, token: secret }, token: secret }
      : {}),
  };
  const rawBody = JSON.stringify(bodyObj);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (preset === 'github') {
    headers['x-hub-signature-256'] = signWebhookPayload(rawBody, secret);
    headers['x-github-event'] = eventType;
    headers['x-github-delivery'] = deliveryId;
  } else if (preset === 'stripe') {
    const sig = createHmac('sha256', secret).update(`${tsSec}.${rawBody}`, 'utf8').digest('hex');
    headers['stripe-signature'] = `t=${tsSec},v1=${sig}`;
  } else if (preset === 'linear') {
    headers['linear-signature'] = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
    headers['linear-event'] = eventType;
    headers['linear-delivery'] = deliveryId;
  } else if (preset === 'slack') {
    headers['x-slack-request-timestamp'] = String(tsSec);
    headers['x-slack-signature'] =
      `v0=${createHmac('sha256', secret).update(`v0:${tsSec}:${rawBody}`, 'utf8').digest('hex')}`;
  } else if (preset === 'feishu') {
    const nonce = id().slice(0, 12);
    headers['x-lark-request-timestamp'] = String(tsSec);
    headers['x-lark-request-nonce'] = nonce;
    headers['x-lark-signature'] = createHash('sha256')
      .update(`${tsSec}${nonce}${secret}${rawBody}`, 'utf8')
      .digest('hex');
  } else if (preset === 'standard_webhooks') {
    headers['webhook-id'] = deliveryId;
    headers['webhook-timestamp'] = String(tsSec);
    headers['webhook-signature'] = signStandardWebhookPayload(rawBody, secret, deliveryId, tsSec);
  } else if (preset === 'header_token') {
    const hdr = webhook.customHeaderName?.trim().toLowerCase() || 'x-gitlab-token';
    headers[hdr] = hdr === 'authorization' ? `Bearer ${secret}` : secret;
    headers['x-tidehand-event'] = eventType;
    headers['x-tidehand-delivery-id'] = deliveryId;
  } else if (preset === 'custom_hmac' && webhook.customFormat) {
    const fmt = webhook.customFormat;
    const algo = fmt.algorithm ?? 'sha256';
    const enc = fmt.encoding ?? 'hex';
    const template = fmt.payloadTemplate ?? '{body}';
    const signedInput = template.replace('{timestamp}', String(tsSec)).replace('{body}', rawBody);
    const digest = createHmac(algo, secret).update(signedInput, 'utf8').digest(enc);
    const rawSig = `${fmt.prefix ?? ''}${digest}`;
    if (fmt.separator && fmt.key) {
      const parts: string[] = [];
      if (fmt.timestampParam) parts.push(`${fmt.timestampParam}=${tsSec}`);
      parts.push(`${fmt.key}=${rawSig}`);
      headers[fmt.header] = parts.join(fmt.separator);
    } else {
      headers[fmt.header] = rawSig;
    }
    if (fmt.timestampHeader) headers[fmt.timestampHeader] = String(tsSec);
    if (fmt.eventHeader) headers[fmt.eventHeader] = eventType;
    if (fmt.deliveryIdHeader) headers[fmt.deliveryIdHeader] = deliveryId;
  } else {
    headers['x-tidehand-timestamp'] = String(tsSec);
    headers['x-tidehand-signature'] = signWebhookPayload(rawBody, secret, tsSec);
    headers['x-tidehand-event'] = eventType;
    headers['x-tidehand-delivery-id'] = deliveryId;
  }
  return { rawBody, headers, deliveryId, eventType };
}
