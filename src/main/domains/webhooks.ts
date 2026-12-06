import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { shouldRequireToolApproval } from '../tools/approval-middleware';
import {
  buildPublicWebhookUrl,
  CUSTOM_WEBHOOK_HEADER_PATTERN,
  type CustomWebhookFormatSpec,
  encodeBase64Url,
  formatSelfRoutingWebhookToken,
  MAX_WEBHOOK_EXTRA_HEADERS,
  WEBHOOK_ALLOWED_HEADERS,
  type WebhookAccessMode,
  type WebhookDeliveryLogOutcome,
  type WebhookDeliveryLogPublic,
  type WebhookEndpointSyncEntry,
  type WebhookJsonFilter,
  type WebhookOfflinePolicy,
  type WebhookProviderPreset,
} from '@tidehand/remote-protocol';
import { z } from 'zod';
import {
  HostError,
  type Data,
  type Execution,
  type Handlers,
  type Item,
  type ObjectRef,
  type Store,
} from '../../shared/host';
import { bool, id, optionalText, text } from './common';
import type { DomainSecrets } from './mcp';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import { isInteractiveOwnerTurn, isNonOwnerRun } from './trusted-policy';
import { matchesWebhookJsonFilters, parseWebhookJsonFilters } from './webhook-filters';
import { parseCustomWebhookFormat, verifyInboundWebhookRequest, type WebhookDeliverySource } from './webhook-verifiers';
import type { PrincipalAclPolicy } from '../remote/acl';

export interface InboundWebhookRecord extends Item {
  version: number;
  name: string;
  target: ObjectRef;
  enabled: boolean;
  secretRef: string;
  secretHint: string;
  accessMode?: WebhookAccessMode;
  providerPreset?: WebhookProviderPreset;
  offlinePolicy?: WebhookOfflinePolicy;
  customHeaderName?: string;
  customFormat?: CustomWebhookFormatSpec;
  jsonFilters?: WebhookJsonFilter[];
  /** Self-routing public ingress token (`th_wh1_<hexHost>_<rand>`), generated only when `accessMode === 'public_relay'`. */
  publicIngressToken?: string;
  publicTokenHash?: string;
  triggerCount: number;
  lastTriggeredAt?: number;
  eventTypeFilter?: string;
  cooldownSeconds?: number;
  maxRuns?: number;
  runCount?: number;
  pausedReason?: string;
  sessionId?: string;
  silentByDefault?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface InboundWebhookPublic {
  id: string;
  version: number;
  name: string;
  target: ObjectRef;
  enabled: boolean;
  secretHint: string;
  accessMode: WebhookAccessMode;
  providerPreset: WebhookProviderPreset;
  offlinePolicy: WebhookOfflinePolicy;
  customHeaderName?: string;
  customFormat?: CustomWebhookFormatSpec;
  jsonFilters?: WebhookJsonFilter[];
  publicUrl?: string;
  localUrl?: string;
  triggerCount: number;
  lastTriggeredAt?: number;
  eventTypeFilter?: string;
  cooldownSeconds?: number;
  maxRuns?: number;
  runCount?: number;
  pausedReason?: string;
  sessionId?: string;
  silentByDefault?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface WebhookPublicRelayStatus {
  relayConnected: boolean;
  relayMode: 'default' | 'custom' | 'lan_only' | 'disabled';
  relayOrigin?: string;
  relaySupportsWebhooks: boolean;
  localBaseUrl?: string;
  dailyUsed?: number;
  dailyLimit?: number;
  dailyResetAt?: number;
  droppedSinceLastDrain?: number;
}

export interface WebhookQueuedEventRecord extends Item {
  id: string;
  webhookId: string;
  target: ObjectRef;
  deliveryId?: string;
  eventType?: string;
  summary: string;
  payloadFilePath?: string;
  inlinePreview: string;
  waitId?: string;
  receivedAt: number;
  dispatchedAt?: number;
  status: 'pending' | 'dispatched' | 'dropped';
}

interface WebhookDeliveryReceipt extends Item {
  id: string;
  webhookId: string;
  deliveryId: string;
  receivedAt: number;
  expiresAt: number;
}

interface WebhookDeliveryLogRecord extends Item, WebhookDeliveryLogPublic {
  expiresAt: number;
}

const WEBHOOKS_TABLE = 'inbound_webhooks';
const WEBHOOK_QUEUE_TABLE = 'webhook_event_queue';
const WEBHOOK_DELIVERIES_TABLE = 'webhook_deliveries';
const WEBHOOK_DELIVERY_LOGS_TABLE = 'webhook_delivery_logs';
const MAX_TIMESTAMP_SKEW_SECONDS = 300;
const DELIVERY_DEDUP_TTL_MS = 7 * 24 * 60 * 60_000;
const DELIVERY_LOG_TTL_MS = 7 * 24 * 60 * 60_000;
const MAX_DELIVERY_LOGS_PER_WEBHOOK = 20;
const DEFAULT_ALLOWED_HEADER_SET = new Set<string>(WEBHOOK_ALLOWED_HEADERS);
const QUEUE_RETENTION_MS = 24 * 60 * 60_000;
const DEFAULT_DEBOUNCE_MS = 15_000;
const DEFAULT_COOLDOWN_SECONDS = 300;
const DEFAULT_MAX_RUNS = 100;
const MAX_BATCH_EVENTS = 20;
const INLINE_PAYLOAD_SPILL_BYTES = 32_768;
const INLINE_PREVIEW_CHARS = 4_000;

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

function normalizeAccessMode(value: unknown, fallback: WebhookAccessMode = 'local'): WebhookAccessMode {
  return value === 'public_relay' ? 'public_relay' : value === 'local' ? 'local' : fallback;
}

function normalizeProviderPreset(value: unknown, fallback: WebhookProviderPreset = 'tidehand'): WebhookProviderPreset {
  return typeof value === 'string' && VALID_PROVIDER_PRESETS.has(value as WebhookProviderPreset)
    ? (value as WebhookProviderPreset)
    : fallback;
}

function normalizeOfflinePolicy(value: unknown, fallback: WebhookOfflinePolicy = 'buffer_202'): WebhookOfflinePolicy {
  return value === 'reject_503' ? 'reject_503' : value === 'buffer_202' ? 'buffer_202' : fallback;
}

function normalizeCustomHeaderName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const lower = value.trim().toLowerCase();
  if (!lower) return undefined;
  if (lower === 'authorization' || CUSTOM_WEBHOOK_HEADER_PATTERN.test(lower)) return lower;
  throw new HostError('INVALID_FIELD', { field: 'customHeaderName' });
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function toPublicWebhook(row: InboundWebhookRecord, relayStatus?: WebhookPublicRelayStatus): InboundWebhookPublic {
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

export const webhookListSchema = z.strictObject({});
export const webhookCreateSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  eventTypeFilter: z.string().trim().max(120).optional(),
  cooldownSeconds: z.number().int().min(0).max(86_400).optional(),
  maxRuns: z.number().int().min(1).max(1000).optional(),
  silentByDefault: z.boolean().optional(),
});
export const webhookSetEnabledSchema = z.strictObject({
  webhookId: z.string().trim().min(1).max(200),
  enabled: z.boolean(),
});

export const WEBHOOK_LIST_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'webhook_list',
  domain: 'proactive',
  description: 'List configured inbound webhooks targeting this BOT (read-only, signing secrets redacted).',
  searchAlias: 'webhook_list inbound webhooks triggers external callback',
  schema: webhookListSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const WEBHOOK_CREATE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'webhook_create',
  domain: 'proactive',
  description:
    'Create an HMAC-signed inbound webhook trigger for this BOT with deduplication, debounce batching, cooldown, and maxRuns guardrails.',
  searchAlias: 'webhook_create create webhook trigger external event',
  schema: webhookCreateSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const WEBHOOK_SET_ENABLED_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'webhook_set_enabled',
  domain: 'proactive',
  description: 'Enable or pause an existing inbound webhook for this BOT.',
  searchAlias: 'webhook_set_enabled pause resume webhook',
  schema: webhookSetEnabledSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const WEBHOOK_TOOL_SPECS: readonly BuiltinToolSpec[] = [
  WEBHOOK_LIST_SPEC,
  WEBHOOK_CREATE_SPEC,
  WEBHOOK_SET_ENABLED_SPEC,
];
export const WEBHOOK_TOOL_NAMES = new Set(WEBHOOK_TOOL_SPECS.map((s) => s.name));

export interface WebhookDispatchHook {
  dataRoot?: string;
  debounceMs?: number;
  now?: () => number;
  getHostId?: () => Promise<string | undefined>;
  getPublicRelayStatus?: () => WebhookPublicRelayStatus;
  onPublicEndpointsChanged?: () => void;
  onPublicEndpointDeleted?: (endpointId: string) => void;
  onWebhookTriggered?: (params: {
    webhook: InboundWebhookPublic;
    rawBody: string;
    parsedJson?: Data;
    requestId: string;
    payloadFilePath?: string;
    batchCount?: number;
    omittedCount?: number;
    eventType?: string;
    waitId?: string;
  }) => Promise<{ runId?: string } | void> | { runId?: string } | void;
  onWakeWait?: (params: {
    waitId: string;
    summary?: string;
    payload?: unknown;
    sourceLabel?: string;
    expectedBotId?: string;
    expectedSourceKind?: 'local_api' | 'webhook' | 'schedule';
    expectedSourceId?: string;
  }) => { woken: boolean; runId?: string } | void;
}

export function createInboundWebhooks(
  store: Store,
  secrets: DomainSecrets | undefined,
  hooks: WebhookDispatchHook = {},
) {
  const nowFn = hooks.now ?? Date.now;
  const debounceMs = hooks.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function generateSecret(): string {
    return `whsec_${randomBytes(24).toString('base64')}`;
  }

  async function mintPublicIngressToken(): Promise<{ token: string; tokenHash: string }> {
    const hostId = await hooks.getHostId?.();
    if (!hostId) throw new HostError('REMOTE_IDENTITY_UNAVAILABLE');
    const secret = encodeBase64Url(randomBytes(24));
    const token = formatSelfRoutingWebhookToken(hostId, secret);
    return { token, tokenHash: sha256Hex(token) };
  }

  function currentRelayStatus(): WebhookPublicRelayStatus | undefined {
    return hooks.getPublicRelayStatus?.();
  }

  function projectPublic(row: InboundWebhookRecord): InboundWebhookPublic {
    return toPublicWebhook(row, currentRelayStatus());
  }

  function listPublicEndpointSyncEntries(): WebhookEndpointSyncEntry[] {
    const entries: WebhookEndpointSyncEntry[] = [];
    for (const row of store.list<InboundWebhookRecord>(WEBHOOKS_TABLE)) {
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

  function get(webhookId: string): InboundWebhookRecord {
    const row = store.get<InboundWebhookRecord>(WEBHOOKS_TABLE, webhookId);
    if (!row) throw new HostError('WEBHOOK_NOT_FOUND');
    return row;
  }

  function spillLargePayloadIfNeeded(
    rawBody: string,
    eventId: string,
  ): { inlinePreview: string; payloadFilePath?: string } {
    const bytes = Buffer.byteLength(rawBody, 'utf8');
    if (bytes <= INLINE_PAYLOAD_SPILL_BYTES || !hooks.dataRoot) {
      return { inlinePreview: rawBody.slice(0, INLINE_PREVIEW_CHARS) };
    }
    try {
      const dir = join(hooks.dataRoot, 'webhook-payloads');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const filePath = join(dir, `${eventId}.json`);
      writeFileSync(filePath, rawBody, { mode: 0o600 });
      return { inlinePreview: rawBody.slice(0, INLINE_PREVIEW_CHARS), payloadFilePath: filePath };
    } catch {
      return { inlinePreview: rawBody.slice(0, INLINE_PREVIEW_CHARS) };
    }
  }

  function pruneStaleReceiptsAndQueue(nowMs = nowFn()): void {
    for (const row of store.list<WebhookDeliveryReceipt>(WEBHOOK_DELIVERIES_TABLE)) {
      if (row.expiresAt <= nowMs) store.remove(WEBHOOK_DELIVERIES_TABLE, row.id);
    }
    for (const row of store.list<WebhookDeliveryLogRecord>(WEBHOOK_DELIVERY_LOGS_TABLE)) {
      if (row.expiresAt <= nowMs) store.remove(WEBHOOK_DELIVERY_LOGS_TABLE, row.id);
    }
    const queueCutoff = nowMs - QUEUE_RETENTION_MS;
    for (const row of store.list<WebhookQueuedEventRecord>(WEBHOOK_QUEUE_TABLE)) {
      if (row.status !== 'pending' && (row.dispatchedAt ?? row.receivedAt) < queueCutoff) {
        store.remove(WEBHOOK_QUEUE_TABLE, row.id);
      }
    }
  }

  function recordDeliveryLog(entry: {
    webhookId: string;
    deliveryId?: string;
    eventType?: string;
    source: WebhookDeliveryLogPublic['source'];
    outcome: WebhookDeliveryLogOutcome;
    httpStatus: number;
    receivedAt: number;
    summary?: string;
  }): void {
    const logId = `whlog_${id()}`;
    store.put<WebhookDeliveryLogRecord>(WEBHOOK_DELIVERY_LOGS_TABLE, {
      id: logId,
      webhookId: entry.webhookId,
      ...(entry.deliveryId ? { deliveryId: entry.deliveryId.slice(0, 160) } : {}),
      ...(entry.eventType ? { eventType: entry.eventType.slice(0, 120) } : {}),
      source: entry.source,
      outcome: entry.outcome,
      httpStatus: entry.httpStatus,
      receivedAt: entry.receivedAt,
      ...(entry.summary ? { summary: entry.summary.slice(0, 240) } : {}),
      expiresAt: entry.receivedAt + DELIVERY_LOG_TTL_MS,
    });
    const perWebhook = store
      .list<WebhookDeliveryLogRecord>(WEBHOOK_DELIVERY_LOGS_TABLE)
      .filter((row) => row.webhookId === entry.webhookId)
      .sort((a, b) => b.receivedAt - a.receivedAt);
    for (const stale of perWebhook.slice(MAX_DELIVERY_LOGS_PER_WEBHOOK)) {
      store.remove(WEBHOOK_DELIVERY_LOGS_TABLE, stale.id);
    }
  }

  async function flushWebhookQueue(
    webhookId: string,
    force = false,
  ): Promise<{ dispatched: boolean; runId?: string; batchCount?: number }> {
    const timer = debounceTimers.get(webhookId);
    if (timer) {
      clearTimeout(timer);
      debounceTimers.delete(webhookId);
    }
    const existing = store.get<InboundWebhookRecord>(WEBHOOKS_TABLE, webhookId);
    if (!existing || !existing.enabled) return { dispatched: false };

    const pending = store
      .list<WebhookQueuedEventRecord>(WEBHOOK_QUEUE_TABLE)
      .filter((row) => row.webhookId === webhookId && row.status === 'pending')
      .sort((a, b) => a.receivedAt - b.receivedAt);
    if (pending.length === 0) return { dispatched: false };

    const nowMs = nowFn();
    const cooldownMs = (existing.cooldownSeconds ?? DEFAULT_COOLDOWN_SECONDS) * 1000;
    if (!force && existing.lastTriggeredAt && nowMs - existing.lastTriggeredAt < cooldownMs) {
      // Reschedule flush for when cooldown ends.
      const waitMs = Math.max(100, cooldownMs - (nowMs - existing.lastTriggeredAt));
      const t = setTimeout(() => void flushWebhookQueue(webhookId, false).catch(() => {}), waitMs);
      debounceTimers.set(webhookId, t);
      return { dispatched: false };
    }

    const maxRuns = existing.maxRuns ?? DEFAULT_MAX_RUNS;
    const currentRunCount = existing.runCount ?? 0;
    if (currentRunCount >= maxRuns) {
      store.put<InboundWebhookRecord>(WEBHOOKS_TABLE, {
        ...existing,
        enabled: false,
        pausedReason: 'MAX_RUNS_REACHED',
        version: existing.version + 1,
        updatedAt: nowMs,
      });
      for (const item of pending) {
        store.put<WebhookQueuedEventRecord>(WEBHOOK_QUEUE_TABLE, { ...item, status: 'dropped', dispatchedAt: nowMs });
      }
      return { dispatched: false };
    }

    const included = pending.slice(0, MAX_BATCH_EVENTS);
    const omittedCount = Math.max(0, pending.length - included.length);
    const batchPayload =
      included.length === 1
        ? included[0]!.inlinePreview
        : JSON.stringify(
            {
              batchedEvents: included.map((e) => ({
                eventType: e.eventType,
                deliveryId: e.deliveryId,
                receivedAt: new Date(e.receivedAt).toISOString(),
                preview: e.inlinePreview.slice(0, 600),
                ...(e.payloadFilePath ? { payloadFilePath: e.payloadFilePath } : {}),
              })),
              omittedCount,
            },
            null,
            2,
          );

    const nextRunCount = currentRunCount + 1;
    const hitMax = nextRunCount >= maxRuns;
    const updated = store.put<InboundWebhookRecord>(WEBHOOKS_TABLE, {
      ...existing,
      runCount: nextRunCount,
      lastTriggeredAt: nowMs,
      ...(hitMax ? { enabled: false, pausedReason: 'MAX_RUNS_REACHED' } : {}),
      updatedAt: nowMs,
    });

    for (const item of pending) {
      store.put<WebhookQueuedEventRecord>(WEBHOOK_QUEUE_TABLE, { ...item, status: 'dispatched', dispatchedAt: nowMs });
    }

    let parsedJson: Data | undefined;
    try {
      const maybe = JSON.parse(batchPayload);
      if (maybe && typeof maybe === 'object' && !Array.isArray(maybe)) parsedJson = maybe as Data;
    } catch {
      // Plain text body.
    }

    const dispatched = await hooks.onWebhookTriggered?.({
      webhook: projectPublic(updated),
      rawBody: batchPayload,
      parsedJson,
      requestId: `whbatch:${webhookId}:${nowMs}:${id().slice(0, 8)}`,
      payloadFilePath: included[0]?.payloadFilePath,
      batchCount: pending.length,
      omittedCount,
      eventType: included[0]?.eventType,
    });
    return {
      dispatched: true,
      batchCount: pending.length,
      ...(dispatched && 'runId' in dispatched && dispatched.runId ? { runId: dispatched.runId } : {}),
    };
  }

  function flushAllDueQueues(nowMs = nowFn()): void {
    pruneStaleReceiptsAndQueue(nowMs);
    const webhookIds = new Set<string>();
    for (const row of store.list<WebhookQueuedEventRecord>(WEBHOOK_QUEUE_TABLE)) {
      if (row.status === 'pending' && nowMs - row.receivedAt >= debounceMs) {
        webhookIds.add(row.webhookId);
      }
    }
    for (const wid of webhookIds) {
      void flushWebhookQueue(wid, false).catch(() => {});
    }
  }

  function close(): void {
    for (const timer of debounceTimers.values()) clearTimeout(timer);
    debounceTimers.clear();
  }

  async function createWebhookRecord(
    input: Data,
  ): Promise<{ webhook: InboundWebhookPublic; signingSecret?: string; secretSource: 'generated' | 'provided' }> {
    if (!secrets) throw new HostError('VAULT_SECRET_STORE_UNAVAILABLE');
    const name = text(input.name, 'name', 120).trim();
    const targetRaw = input.target as { kind?: unknown; id?: unknown } | undefined;
    if (!targetRaw || (targetRaw.kind !== 'bot' && targetRaw.kind !== 'flow')) {
      throw new HostError('INVALID_FIELD', { field: 'target.kind' });
    }
    const targetId = text(targetRaw.id, 'target.id', 200);
    const webhookId = id();
    const secretRef = `webhook-secret:${webhookId}`;
    const providedSecret =
      typeof input.signingSecret === 'string' && input.signingSecret.trim().length > 0
        ? input.signingSecret.trim().slice(0, 512)
        : undefined;
    const signingSecret = providedSecret ?? generateSecret();
    await secrets.set(secretRef, signingSecret);

    const accessMode = normalizeAccessMode(input.accessMode, 'local');
    const providerPreset = normalizeProviderPreset(input.providerPreset, 'tidehand');
    const offlinePolicy = normalizeOfflinePolicy(input.offlinePolicy, 'buffer_202');
    const customHeaderName = normalizeCustomHeaderName(input.customHeaderName);
    const customFormat =
      providerPreset === 'custom_hmac'
        ? parseCustomWebhookFormat(input.customFormat)
        : input.customFormat !== undefined
          ? parseCustomWebhookFormat(input.customFormat)
          : undefined;
    if (providerPreset === 'custom_hmac' && !customFormat) {
      throw new HostError('INVALID_FIELD', { field: 'customFormat' });
    }
    const jsonFilters = parseWebhookJsonFilters(input.jsonFilters);
    let publicIngressToken: string | undefined;
    let publicTokenHash: string | undefined;
    if (accessMode === 'public_relay') {
      const minted = await mintPublicIngressToken();
      publicIngressToken = minted.token;
      publicTokenHash = minted.tokenHash;
    }

    const nowMs = nowFn();
    const eventTypeFilter = optionalText(input.eventTypeFilter, 'eventTypeFilter', 120);
    const cooldownSeconds =
      typeof input.cooldownSeconds === 'number' && Number.isFinite(input.cooldownSeconds)
        ? Math.max(0, Math.min(86_400, Math.floor(input.cooldownSeconds)))
        : DEFAULT_COOLDOWN_SECONDS;
    const maxRuns =
      typeof input.maxRuns === 'number' && Number.isFinite(input.maxRuns)
        ? Math.max(1, Math.min(1000, Math.floor(input.maxRuns)))
        : DEFAULT_MAX_RUNS;
    const sessionId = optionalText(input.sessionId, 'sessionId', 200);
    const silentByDefault = input.silentByDefault === true;

    const saved = store.put<InboundWebhookRecord>(WEBHOOKS_TABLE, {
      id: webhookId,
      version: 1,
      name,
      target: { kind: targetRaw.kind, id: targetId },
      enabled: input.enabled === undefined ? true : bool(input.enabled, 'enabled'),
      secretRef,
      secretHint: `••••${signingSecret.slice(-4)}`,
      accessMode,
      providerPreset,
      offlinePolicy,
      ...(customHeaderName ? { customHeaderName } : {}),
      ...(customFormat ? { customFormat } : {}),
      ...(jsonFilters.length > 0 ? { jsonFilters } : {}),
      ...(publicIngressToken ? { publicIngressToken, publicTokenHash } : {}),
      triggerCount: 0,
      runCount: 0,
      ...(eventTypeFilter ? { eventTypeFilter } : {}),
      cooldownSeconds,
      maxRuns,
      ...(sessionId ? { sessionId } : {}),
      ...(silentByDefault ? { silentByDefault } : {}),
      createdAt: nowMs,
      updatedAt: nowMs,
    });
    if (accessMode === 'public_relay') {
      hooks.onPublicEndpointsChanged?.();
    }
    return {
      webhook: projectPublic(saved),
      ...(providedSecret ? {} : { signingSecret }),
      secretSource: providedSecret ? 'provided' : 'generated',
    };
  }

  const handlers: Handlers = {
    'webhooks.list': () => {
      const status = currentRelayStatus();
      return store
        .list<InboundWebhookRecord>(WEBHOOKS_TABLE)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((row) => toPublicWebhook(row, status));
    },

    'webhooks.getRelayStatus': () => {
      const status = currentRelayStatus() ?? {
        relayConnected: false,
        relayMode: 'disabled' as const,
        relaySupportsWebhooks: false,
      };
      const activePublicCount = store
        .list<InboundWebhookRecord>(WEBHOOKS_TABLE)
        .filter((w) => w.accessMode === 'public_relay' && w.enabled).length;
      return { ...status, activePublicCount };
    },

    'webhooks.listDeliveries': (input) => {
      const existing = get(text(input.id, 'id', 200));
      const limit =
        typeof input.limit === 'number' && Number.isFinite(input.limit)
          ? Math.max(1, Math.min(MAX_DELIVERY_LOGS_PER_WEBHOOK, Math.floor(input.limit)))
          : MAX_DELIVERY_LOGS_PER_WEBHOOK;
      const nowMs = nowFn();
      pruneStaleReceiptsAndQueue(nowMs);
      return store
        .list<WebhookDeliveryLogRecord>(WEBHOOK_DELIVERY_LOGS_TABLE)
        .filter((row) => row.webhookId === existing.id && row.expiresAt > nowMs)
        .sort((a, b) => b.receivedAt - a.receivedAt)
        .slice(0, limit)
        .map<WebhookDeliveryLogPublic>((row) => ({
          id: row.id,
          webhookId: row.webhookId,
          ...(row.deliveryId ? { deliveryId: row.deliveryId } : {}),
          ...(row.eventType ? { eventType: row.eventType } : {}),
          source: row.source,
          outcome: row.outcome,
          httpStatus: row.httpStatus,
          receivedAt: row.receivedAt,
          ...(row.summary ? { summary: row.summary } : {}),
        }));
    },

    'webhooks.create': async (input) => createWebhookRecord(input),

    'webhooks.update': async (input) => {
      const existing = get(text(input.id, 'id', 200));
      const nextAccessMode =
        input.accessMode !== undefined
          ? normalizeAccessMode(input.accessMode, normalizeAccessMode(existing.accessMode, 'local'))
          : normalizeAccessMode(existing.accessMode, 'local');
      const nextPreset =
        input.providerPreset !== undefined
          ? normalizeProviderPreset(input.providerPreset, normalizeProviderPreset(existing.providerPreset, 'tidehand'))
          : normalizeProviderPreset(existing.providerPreset, 'tidehand');
      const nextOfflinePolicy =
        input.offlinePolicy !== undefined
          ? normalizeOfflinePolicy(input.offlinePolicy, normalizeOfflinePolicy(existing.offlinePolicy, 'buffer_202'))
          : normalizeOfflinePolicy(existing.offlinePolicy, 'buffer_202');
      const nextCustomHeader =
        input.customHeaderName !== undefined
          ? normalizeCustomHeaderName(input.customHeaderName)
          : existing.customHeaderName;
      const nextCustomFormat =
        input.customFormat !== undefined
          ? input.customFormat === null
            ? undefined
            : parseCustomWebhookFormat(input.customFormat)
          : existing.customFormat;
      if (nextPreset === 'custom_hmac' && !nextCustomFormat) {
        throw new HostError('INVALID_FIELD', { field: 'customFormat' });
      }
      const nextJsonFilters =
        input.jsonFilters !== undefined ? parseWebhookJsonFilters(input.jsonFilters) : existing.jsonFilters;

      let publicIngressToken = existing.publicIngressToken;
      let publicTokenHash = existing.publicTokenHash;
      let removedPublic = false;
      if (nextAccessMode === 'public_relay' && !publicIngressToken) {
        const minted = await mintPublicIngressToken();
        publicIngressToken = minted.token;
        publicTokenHash = minted.tokenHash;
      } else if (nextAccessMode === 'local' && existing.accessMode === 'public_relay') {
        publicIngressToken = undefined;
        publicTokenHash = undefined;
        removedPublic = true;
      }

      const saved = store.put<InboundWebhookRecord>(WEBHOOKS_TABLE, {
        ...existing,
        ...(input.name !== undefined ? { name: text(input.name, 'name', 120).trim() } : {}),
        accessMode: nextAccessMode,
        providerPreset: nextPreset,
        offlinePolicy: nextOfflinePolicy,
        customHeaderName: nextCustomHeader,
        customFormat: nextCustomFormat,
        jsonFilters: nextJsonFilters && nextJsonFilters.length > 0 ? nextJsonFilters : undefined,
        publicIngressToken,
        publicTokenHash,
        ...(input.eventTypeFilter !== undefined
          ? { eventTypeFilter: optionalText(input.eventTypeFilter, 'eventTypeFilter', 120) }
          : {}),
        ...(typeof input.cooldownSeconds === 'number' && Number.isFinite(input.cooldownSeconds)
          ? { cooldownSeconds: Math.max(0, Math.min(86_400, Math.floor(input.cooldownSeconds))) }
          : {}),
        ...(typeof input.maxRuns === 'number' && Number.isFinite(input.maxRuns)
          ? { maxRuns: Math.max(1, Math.min(1000, Math.floor(input.maxRuns))) }
          : {}),
        ...(input.silentByDefault !== undefined
          ? { silentByDefault: bool(input.silentByDefault, 'silentByDefault') }
          : {}),
        version: existing.version + 1,
        updatedAt: nowFn(),
      });
      if (removedPublic) {
        hooks.onPublicEndpointDeleted?.(existing.id);
      }
      if (nextAccessMode === 'public_relay' || removedPublic) {
        hooks.onPublicEndpointsChanged?.();
      }
      return projectPublic(saved);
    },

    'webhooks.setEnabled': (input) => {
      const existing = get(text(input.id, 'id', 200));
      const enabled = bool(input.enabled, 'enabled');
      const resetRuns = enabled && !existing.enabled && existing.pausedReason === 'MAX_RUNS_REACHED';
      const saved = store.put<InboundWebhookRecord>(WEBHOOKS_TABLE, {
        ...existing,
        enabled,
        ...(resetRuns ? { runCount: 0, pausedReason: undefined } : {}),
        version: existing.version + 1,
        updatedAt: nowFn(),
      });
      if (existing.accessMode === 'public_relay') {
        hooks.onPublicEndpointsChanged?.();
      }
      return projectPublic(saved);
    },

    'webhooks.rotateSecret': async (input) => {
      if (!secrets) throw new HostError('VAULT_SECRET_STORE_UNAVAILABLE');
      const existing = get(text(input.id, 'id', 200));
      const signingSecret = generateSecret();
      await secrets.set(existing.secretRef, signingSecret);
      const saved = store.put<InboundWebhookRecord>(WEBHOOKS_TABLE, {
        ...existing,
        secretHint: `••••${signingSecret.slice(-4)}`,
        version: existing.version + 1,
        updatedAt: nowFn(),
      });
      return { webhook: projectPublic(saved), signingSecret };
    },

    'webhooks.setSecret': async (input) => {
      if (!secrets) throw new HostError('VAULT_SECRET_STORE_UNAVAILABLE');
      const existing = get(text(input.id, 'id', 200));
      const nextSecret = text(input.signingSecret, 'signingSecret', 512).trim();
      if (!nextSecret) throw new HostError('INVALID_FIELD', { field: 'signingSecret' });
      await secrets.set(existing.secretRef, nextSecret);
      const saved = store.put<InboundWebhookRecord>(WEBHOOKS_TABLE, {
        ...existing,
        secretHint: `••••${nextSecret.slice(-4)}`,
        version: existing.version + 1,
        updatedAt: nowFn(),
      });
      return { webhook: projectPublic(saved) };
    },

    'webhooks.rotateUrl': async (input) => {
      const existing = get(text(input.id, 'id', 200));
      if (normalizeAccessMode(existing.accessMode, 'local') !== 'public_relay') {
        throw new HostError('INVALID_FIELD', { field: 'accessMode' });
      }
      const minted = await mintPublicIngressToken();
      const saved = store.put<InboundWebhookRecord>(WEBHOOKS_TABLE, {
        ...existing,
        accessMode: 'public_relay',
        publicIngressToken: minted.token,
        publicTokenHash: minted.tokenHash,
        version: existing.version + 1,
        updatedAt: nowFn(),
      });
      hooks.onPublicEndpointsChanged?.();
      return { webhook: projectPublic(saved) };
    },

    'webhooks.testDelivery': async (input) => {
      if (!secrets) throw new HostError('VAULT_SECRET_STORE_UNAVAILABLE');
      const existing = get(text(input.id, 'id', 200));
      if (!existing.enabled) throw new HostError('WEBHOOK_DISABLED');
      const secret = await secrets.get(existing.secretRef);
      if (!secret) throw new HostError('WEBHOOK_SECRET_MISSING');
      const nowMs = nowFn();
      const tsSec = Math.floor(nowMs / 1000);
      const deliveryId = `test_${id()}`;
      const eventType = existing.eventTypeFilter || 'tidehand.test';
      const preset = normalizeProviderPreset(existing.providerPreset, 'tidehand');
      const bodyObj: Record<string, unknown> = {
        event: eventType,
        type: eventType,
        test: true,
        webhookName: existing.name,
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
        const hdr = existing.customHeaderName?.trim().toLowerCase() || 'x-gitlab-token';
        headers[hdr] = hdr === 'authorization' ? `Bearer ${secret}` : secret;
        headers['x-tidehand-event'] = eventType;
        headers['x-tidehand-delivery-id'] = deliveryId;
      } else if (preset === 'custom_hmac' && existing.customFormat) {
        const fmt = existing.customFormat;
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
      return handlers['webhooks.dispatchInbound']({
        id: existing.id,
        rawBody,
        headers,
        deliveryId,
        eventType,
        deliverySource: 'local',
        isTest: true,
        enqueue: false,
      });
    },

    'webhooks.delete': async (input) => {
      const existing = get(text(input.id, 'id', 200));
      const timer = debounceTimers.get(existing.id);
      if (timer) {
        clearTimeout(timer);
        debounceTimers.delete(existing.id);
      }
      store.remove(WEBHOOKS_TABLE, existing.id);
      for (const row of store.list<WebhookDeliveryLogRecord>(WEBHOOK_DELIVERY_LOGS_TABLE)) {
        if (row.webhookId === existing.id) store.remove(WEBHOOK_DELIVERY_LOGS_TABLE, row.id);
      }
      if (secrets) {
        await secrets.remove(existing.secretRef).catch(() => {});
      }
      if (existing.accessMode === 'public_relay') {
        hooks.onPublicEndpointDeleted?.(existing.id);
        hooks.onPublicEndpointsChanged?.();
      }
      return { id: existing.id, deleted: true };
    },

    'webhooks.dispatchInbound': async (input) => {
      const existing = get(text(input.id, 'id', 200));
      if (!existing.enabled) throw new HostError('WEBHOOK_DISABLED');
      if (!secrets) throw new HostError('VAULT_SECRET_STORE_UNAVAILABLE');
      const secret = await secrets.get(existing.secretRef);
      if (!secret) throw new HostError('WEBHOOK_SECRET_MISSING');

      const rawBodyCandidate = input.rawBody ?? input.body;
      if (typeof rawBodyCandidate !== 'string' || rawBodyCandidate.length === 0) {
        throw new HostError('INVALID_FIELD', { field: 'rawBody' });
      }
      if (Buffer.byteLength(rawBodyCandidate, 'utf8') > 524_288) {
        throw new HostError('PAYLOAD_TOO_LARGE', { field: 'rawBody' });
      }
      const rawBody = rawBodyCandidate;
      const signatureHeader = optionalText(input.signature, 'signature', 512);
      const timestampHeader = optionalText(input.timestamp, 'timestamp', 64);
      const webhookIdHeader = optionalText(input.webhookIdHeader, 'webhookIdHeader', 160);
      const inputHeaders =
        input.headers && typeof input.headers === 'object' && !Array.isArray(input.headers)
          ? (input.headers as Record<string, string | undefined>)
          : {};
      const mergedHeaders: Record<string, string | undefined> = { ...inputHeaders };
      if (
        signatureHeader &&
        !mergedHeaders['x-tidehand-signature'] &&
        !mergedHeaders['webhook-signature'] &&
        !mergedHeaders['x-hub-signature-256']
      ) {
        if (signatureHeader.includes('v1,')) mergedHeaders['webhook-signature'] = signatureHeader;
        else mergedHeaders['x-tidehand-signature'] = signatureHeader;
      }
      if (timestampHeader && !mergedHeaders['x-tidehand-timestamp'] && !mergedHeaders['webhook-timestamp']) {
        mergedHeaders['x-tidehand-timestamp'] = timestampHeader;
        mergedHeaders['webhook-timestamp'] = timestampHeader;
      }
      if (webhookIdHeader && !mergedHeaders['webhook-id']) {
        mergedHeaders['webhook-id'] = webhookIdHeader;
      }

      const nowMs = nowFn();
      const deliverySource =
        input.deliverySource === 'relay_live' || input.deliverySource === 'relay_buffered'
          ? (input.deliverySource as WebhookDeliverySource)
          : 'local';
      const relayReceivedAt =
        typeof input.relayReceivedAt === 'number' && Number.isFinite(input.relayReceivedAt)
          ? input.relayReceivedAt
          : undefined;
      const logSource: WebhookDeliveryLogPublic['source'] = input.isTest === true ? 'test' : deliverySource;
      const verified = verifyInboundWebhookRequest({
        preset: normalizeProviderPreset(existing.providerPreset, 'tidehand'),
        rawBody,
        headers: mergedHeaders,
        secret,
        customHeaderName: existing.customHeaderName,
        customFormat: existing.customFormat,
        nowMs,
        deliverySource,
        relayReceivedAt,
      });
      if (!verified.valid) {
        recordDeliveryLog({
          webhookId: existing.id,
          source: logSource,
          outcome: 'signature_invalid',
          httpStatus: 401,
          receivedAt: nowMs,
          summary: verified.reason ?? 'signature_invalid',
        });
        throw new HostError('WEBHOOK_SIGNATURE_INVALID', { reason: verified.reason });
      }

      // Short-circuit synchronous online verification challenges (e.g. Slack/Feishu url_verification).
      if (verified.challengeReply) {
        recordDeliveryLog({
          webhookId: existing.id,
          eventType: verified.eventType ?? 'url_verification',
          source: logSource,
          outcome: 'challenge',
          httpStatus: verified.challengeReply.status,
          receivedAt: nowMs,
          summary: 'Challenge verified',
        });
        return {
          accepted: true,
          challenge: true,
          status: verified.challengeReply.status,
          challengeReply: verified.challengeReply,
          webhookId: existing.id,
          triggerCount: existing.triggerCount,
        };
      }

      // Short-circuit ping events (e.g. GitHub webhook setup verification) without running BOT/Flow.
      if (verified.isPing) {
        recordDeliveryLog({
          webhookId: existing.id,
          eventType: verified.eventType ?? 'ping',
          source: logSource,
          outcome: 'ping',
          httpStatus: 200,
          receivedAt: nowMs,
          summary: 'Ping acknowledged',
        });
        return {
          accepted: true,
          ping: true,
          status: 200,
          webhookId: existing.id,
          triggerCount: existing.triggerCount,
        };
      }

      // 7-day Delivery ID idempotency check (with deterministic fallback for offline buffered deliveries)
      const relayDeliveryId = optionalText(input.relayDeliveryId, 'relayDeliveryId', 160);
      const deliveryId =
        optionalText(input.deliveryId ?? input.webhookIdHeader, 'deliveryId', 160) ??
        verified.deliveryId ??
        (relayDeliveryId ? `relay:${relayDeliveryId}` : undefined);
      if (deliveryId) {
        pruneStaleReceiptsAndQueue(nowMs);
        const receiptKey = `${existing.id}:${deliveryId}`;
        if (store.get<WebhookDeliveryReceipt>(WEBHOOK_DELIVERIES_TABLE, receiptKey)) {
          recordDeliveryLog({
            webhookId: existing.id,
            deliveryId,
            eventType: verified.eventType,
            source: logSource,
            outcome: 'deduplicated',
            httpStatus: 200,
            receivedAt: nowMs,
            summary: 'Duplicate delivery skipped',
          });
          return { accepted: true, deduplicated: true, webhookId: existing.id, triggerCount: existing.triggerCount };
        }
        store.put<WebhookDeliveryReceipt>(WEBHOOK_DELIVERIES_TABLE, {
          id: receiptKey,
          webhookId: existing.id,
          deliveryId,
          receivedAt: nowMs,
          expiresAt: nowMs + DELIVERY_DEDUP_TTL_MS,
        });
      }

      const effectiveRawBody = verified.decryptedRawBody ?? rawBody;
      let parsedJson: Data | undefined;
      try {
        const maybe = JSON.parse(effectiveRawBody);
        if (maybe && typeof maybe === 'object' && !Array.isArray(maybe)) {
          parsedJson = maybe as Data;
        }
      } catch {
        // Plain-text webhook body is also supported.
      }

      const eventType =
        optionalText(input.eventType, 'eventType', 120) ??
        verified.eventType ??
        (typeof parsedJson?.event === 'string'
          ? parsedJson.event.slice(0, 120)
          : typeof parsedJson?.type === 'string'
            ? parsedJson.type.slice(0, 120)
            : undefined);

      if (existing.eventTypeFilter && eventType && eventType !== existing.eventTypeFilter) {
        recordDeliveryLog({
          webhookId: existing.id,
          deliveryId,
          eventType,
          source: logSource,
          outcome: 'filtered',
          httpStatus: 200,
          receivedAt: nowMs,
          summary: `Filtered by eventType (${existing.eventTypeFilter})`,
        });
        return { accepted: true, filtered: true, webhookId: existing.id, triggerCount: existing.triggerCount };
      }

      if (existing.jsonFilters && existing.jsonFilters.length > 0) {
        if (!matchesWebhookJsonFilters(parsedJson, existing.jsonFilters)) {
          recordDeliveryLog({
            webhookId: existing.id,
            deliveryId,
            eventType,
            source: logSource,
            outcome: 'filtered',
            httpStatus: 200,
            receivedAt: nowMs,
            summary: 'Filtered by JSON Pointer rule',
          });
          return { accepted: true, filtered: true, webhookId: existing.id, triggerCount: existing.triggerCount };
        }
      }

      // Direct wait wakeup support when payload/query supplies a waitId (BOT-scoped, subject to cooldown & maxRuns).
      const waitId =
        optionalText(input.waitId, 'waitId', 200) ??
        (typeof parsedJson?.waitId === 'string' ? parsedJson.waitId.trim().slice(0, 200) : undefined);
      if (waitId && hooks.onWakeWait && existing.target.kind === 'bot') {
        const maxRuns = existing.maxRuns ?? DEFAULT_MAX_RUNS;
        const currentRunCount = existing.runCount ?? 0;
        if (currentRunCount >= maxRuns) {
          store.put<InboundWebhookRecord>(WEBHOOKS_TABLE, {
            ...existing,
            enabled: false,
            pausedReason: 'MAX_RUNS_REACHED',
            version: existing.version + 1,
            updatedAt: nowMs,
          });
          throw new HostError('WEBHOOK_MAX_RUNS_REACHED', { maxRuns });
        }
        const cooldownMs = (existing.cooldownSeconds ?? DEFAULT_COOLDOWN_SECONDS) * 1000;
        if (existing.lastTriggeredAt && nowMs - existing.lastTriggeredAt < cooldownMs) {
          recordDeliveryLog({
            webhookId: existing.id,
            deliveryId,
            eventType,
            source: logSource,
            outcome: 'throttled',
            httpStatus: 200,
            receivedAt: nowMs,
            summary: 'Throttled by cooldown',
          });
          return {
            accepted: true,
            throttled: true,
            webhookId: existing.id,
            triggerCount: existing.triggerCount,
          };
        }
        const wakeResult = hooks.onWakeWait({
          waitId,
          summary: eventType ? `Webhook ${existing.name} (${eventType})` : `Webhook ${existing.name}`,
          payload: parsedJson ?? effectiveRawBody.slice(0, INLINE_PREVIEW_CHARS),
          sourceLabel: existing.name,
          expectedBotId: existing.target.id,
          expectedSourceKind: 'webhook',
          expectedSourceId: existing.id,
        });
        if (wakeResult && wakeResult.woken) {
          const nextRunCount = currentRunCount + 1;
          const hitMax = nextRunCount >= maxRuns;
          const updated = store.put<InboundWebhookRecord>(WEBHOOKS_TABLE, {
            ...existing,
            triggerCount: existing.triggerCount + 1,
            runCount: nextRunCount,
            lastTriggeredAt: nowMs,
            ...(hitMax ? { enabled: false, pausedReason: 'MAX_RUNS_REACHED' } : {}),
            updatedAt: nowMs,
          });
          recordDeliveryLog({
            webhookId: updated.id,
            deliveryId,
            eventType,
            source: logSource,
            outcome: 'accepted',
            httpStatus: 200,
            receivedAt: nowMs,
            summary: `Woke wait ${waitId}`,
          });
          return {
            accepted: true,
            wokenWaitId: waitId,
            webhookId: updated.id,
            triggerCount: updated.triggerCount,
            ...(wakeResult.runId ? { runId: wakeResult.runId } : {}),
          };
        }
      }

      const eventId = id();
      const { inlinePreview, payloadFilePath } = spillLargePayloadIfNeeded(effectiveRawBody, eventId);

      // Queued / debounced HTTP mode (15s batching + cooldown + maxRuns)
      if (input.enqueue === true) {
        const updated = store.put<InboundWebhookRecord>(WEBHOOKS_TABLE, {
          ...existing,
          triggerCount: existing.triggerCount + 1,
          updatedAt: nowMs,
        });
        store.put<WebhookQueuedEventRecord>(WEBHOOK_QUEUE_TABLE, {
          id: eventId,
          webhookId: existing.id,
          target: existing.target,
          ...(deliveryId ? { deliveryId } : {}),
          ...(eventType ? { eventType } : {}),
          summary: eventType ? `${existing.name} (${eventType})` : existing.name,
          ...(payloadFilePath ? { payloadFilePath } : {}),
          inlinePreview,
          receivedAt: nowMs,
          status: 'pending',
        });
        recordDeliveryLog({
          webhookId: updated.id,
          deliveryId,
          eventType,
          source: logSource,
          outcome: 'accepted',
          httpStatus: 200,
          receivedAt: nowMs,
          summary: eventType ? `Queued (${eventType})` : 'Queued',
        });
        if (debounceMs <= 0) {
          const flushed = await flushWebhookQueue(existing.id, false);
          return {
            accepted: true,
            queued: !flushed.dispatched,
            webhookId: updated.id,
            triggerCount: updated.triggerCount,
            ...(flushed.runId ? { runId: flushed.runId } : {}),
          };
        }
        const prevTimer = debounceTimers.get(existing.id);
        if (prevTimer) clearTimeout(prevTimer);
        const timer = setTimeout(() => {
          void flushWebhookQueue(existing.id, false).catch(() => {});
        }, debounceMs);
        debounceTimers.set(existing.id, timer);
        return {
          accepted: true,
          queued: true,
          webhookId: updated.id,
          triggerCount: updated.triggerCount,
        };
      }

      // Direct immediate dispatch mode (backward-compatible with existing IPC callers/tests)
      const maxRuns = existing.maxRuns ?? DEFAULT_MAX_RUNS;
      const currentRunCount = existing.runCount ?? 0;
      if (currentRunCount >= maxRuns) {
        store.put<InboundWebhookRecord>(WEBHOOKS_TABLE, {
          ...existing,
          enabled: false,
          pausedReason: 'MAX_RUNS_REACHED',
          version: existing.version + 1,
          updatedAt: nowMs,
        });
        throw new HostError('WEBHOOK_MAX_RUNS_REACHED', { maxRuns });
      }
      const nextRunCount = currentRunCount + 1;
      const hitMax = nextRunCount >= maxRuns;
      const updated = store.put<InboundWebhookRecord>(WEBHOOKS_TABLE, {
        ...existing,
        triggerCount: existing.triggerCount + 1,
        runCount: nextRunCount,
        lastTriggeredAt: nowMs,
        ...(hitMax ? { enabled: false, pausedReason: 'MAX_RUNS_REACHED' } : {}),
        updatedAt: nowMs,
      });
      const requestId = optionalText(input.requestId, 'requestId', 120) ?? id();
      const dispatched = await hooks.onWebhookTriggered?.({
        webhook: projectPublic(updated),
        rawBody: inlinePreview,
        parsedJson,
        requestId,
        payloadFilePath,
        eventType,
        waitId,
      });
      recordDeliveryLog({
        webhookId: updated.id,
        deliveryId,
        eventType,
        source: logSource,
        outcome: 'accepted',
        httpStatus: 200,
        receivedAt: nowMs,
        summary: eventType ? `Triggered (${eventType})` : 'Triggered',
      });
      return {
        accepted: true,
        webhookId: updated.id,
        triggerCount: updated.triggerCount,
        ...(payloadFilePath ? { payloadFilePath } : {}),
        ...(dispatched && 'runId' in dispatched && dispatched.runId ? { runId: dispatched.runId } : {}),
      };
    },
  };

  async function executeTool(deps: {
    execution: Execution;
    name: string;
    input: Data;
    intent: () => void;
    principalPolicy?: PrincipalAclPolicy;
    trustedAutoApprove?: boolean;
    approve: (toolName: string, previewPayload: Data) => Promise<void>;
  }): Promise<Data> {
    const { execution, name, input, intent, principalPolicy, trustedAutoApprove, approve } = deps;
    const run = execution.run;
    if (run.request.executor.kind !== 'bot' || isNonOwnerRun(run, principalPolicy)) {
      throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name, reason: 'Webhook tools require owner BOT context.' });
    }
    const botId = run.request.executor.id;
    if (name === WEBHOOK_LIST_SPEC.name) {
      intent();
      const items = store
        .list<InboundWebhookRecord>(WEBHOOKS_TABLE)
        .filter((w) => w.target.kind === 'bot' && w.target.id === botId)
        .map(projectPublic);
      return { count: items.length, webhooks: items };
    }
    if (!isInteractiveOwnerTurn(run, principalPolicy)) {
      throw new HostError('TOOL_NOT_AVAILABLE', {
        toolName: name,
        reason: 'Webhooks may only be created or modified from interactive owner conversations.',
      });
    }
    if (name === WEBHOOK_CREATE_SPEC.name) {
      const parsed = parseToolArguments(name, webhookCreateSchema, input, WEBHOOK_CREATE_SPEC.inputSchema);
      if (shouldRequireToolApproval({ approvalTier: WEBHOOK_CREATE_SPEC.approvalTier, trustedAutoApprove })) {
        await approve(name, {
          name: parsed.name,
          ...(parsed.eventTypeFilter ? { eventTypeFilter: parsed.eventTypeFilter } : {}),
        });
      }
      intent();
      const created = await createWebhookRecord({
        name: parsed.name,
        target: { kind: 'bot', id: botId },
        sessionId: run.request.target.sessionId,
        eventTypeFilter: parsed.eventTypeFilter,
        cooldownSeconds: parsed.cooldownSeconds,
        maxRuns: parsed.maxRuns,
        silentByDefault: parsed.silentByDefault,
      });
      return {
        created: true,
        webhook: created.webhook,
        endpointPath: `/webhooks/${created.webhook.id}`,
        note: 'Signing secret is stored securely in the host vault; view or rotate it in Automation settings.',
      };
    }
    // webhook_set_enabled
    const parsed = parseToolArguments(name, webhookSetEnabledSchema, input, WEBHOOK_SET_ENABLED_SPEC.inputSchema);
    const existing = get(parsed.webhookId);
    if (existing.target.kind !== 'bot' || existing.target.id !== botId) throw new HostError('WEBHOOK_NOT_FOUND');
    if (shouldRequireToolApproval({ approvalTier: WEBHOOK_SET_ENABLED_SPEC.approvalTier, trustedAutoApprove })) {
      await approve(name, { webhookId: existing.id, name: existing.name, enabled: parsed.enabled });
    }
    intent();
    const updated = handlers['webhooks.setEnabled']({ id: existing.id, enabled: parsed.enabled });
    return { updated: true, webhook: updated };
  }

  async function deleteForBot(botId: string): Promise<void> {
    const owned = store
      .list<InboundWebhookRecord>(WEBHOOKS_TABLE)
      .filter((row) => row.target.kind === 'bot' && row.target.id === botId);
    const ownedIds = new Set(owned.map((w) => w.id));
    for (const w of owned) {
      const timer = debounceTimers.get(w.id);
      if (timer) {
        clearTimeout(timer);
        debounceTimers.delete(w.id);
      }
      if (w.accessMode === 'public_relay') {
        hooks.onPublicEndpointDeleted?.(w.id);
      }
      store.remove(WEBHOOKS_TABLE, w.id);
      if (secrets) {
        await secrets.remove(w.secretRef).catch(() => {});
      }
    }
    if (owned.some((w) => w.accessMode === 'public_relay')) {
      hooks.onPublicEndpointsChanged?.();
    }
    if (ownedIds.size > 0) {
      for (const q of store.list<WebhookQueuedEventRecord>(WEBHOOK_QUEUE_TABLE)) {
        if (ownedIds.has(q.webhookId)) store.remove(WEBHOOK_QUEUE_TABLE, q.id);
      }
      for (const d of store.list<WebhookDeliveryReceipt>(WEBHOOK_DELIVERIES_TABLE)) {
        if (ownedIds.has(d.webhookId)) store.remove(WEBHOOK_DELIVERIES_TABLE, d.id);
      }
      for (const l of store.list<WebhookDeliveryLogRecord>(WEBHOOK_DELIVERY_LOGS_TABLE)) {
        if (ownedIds.has(l.webhookId)) store.remove(WEBHOOK_DELIVERY_LOGS_TABLE, l.id);
      }
    }
  }

  return {
    handlers,
    listPublicEndpointSyncEntries,
    flushWebhookQueue,
    flushAllDueQueues,
    deleteForBot,
    close,
    executeTool,
  };
}
