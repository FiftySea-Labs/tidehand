import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
import type { PrincipalAclPolicy } from '../remote/acl';

export interface InboundWebhookRecord extends Item {
  version: number;
  name: string;
  target: ObjectRef;
  enabled: boolean;
  secretRef: string;
  secretHint: string;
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

const WEBHOOKS_TABLE = 'inbound_webhooks';
const WEBHOOK_QUEUE_TABLE = 'webhook_event_queue';
const WEBHOOK_DELIVERIES_TABLE = 'webhook_deliveries';
const MAX_TIMESTAMP_SKEW_SECONDS = 300;
const DELIVERY_DEDUP_TTL_MS = 7 * 24 * 60 * 60_000;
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

function toPublicWebhook(row: InboundWebhookRecord): InboundWebhookPublic {
  return {
    id: row.id,
    version: row.version,
    name: row.name,
    target: row.target,
    enabled: row.enabled,
    secretHint: row.secretHint,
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
    const queueCutoff = nowMs - QUEUE_RETENTION_MS;
    for (const row of store.list<WebhookQueuedEventRecord>(WEBHOOK_QUEUE_TABLE)) {
      if (row.status !== 'pending' && (row.dispatchedAt ?? row.receivedAt) < queueCutoff) {
        store.remove(WEBHOOK_QUEUE_TABLE, row.id);
      }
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
      webhook: toPublicWebhook(updated),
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

  async function createWebhookRecord(input: Data): Promise<{ webhook: InboundWebhookPublic; signingSecret: string }> {
    if (!secrets) throw new HostError('VAULT_SECRET_STORE_UNAVAILABLE');
    const name = text(input.name, 'name', 120).trim();
    const targetRaw = input.target as { kind?: unknown; id?: unknown } | undefined;
    if (!targetRaw || (targetRaw.kind !== 'bot' && targetRaw.kind !== 'flow')) {
      throw new HostError('INVALID_FIELD', { field: 'target.kind' });
    }
    const targetId = text(targetRaw.id, 'target.id', 200);
    const webhookId = id();
    const secretRef = `webhook-secret:${webhookId}`;
    const signingSecret = generateSecret();
    await secrets.set(secretRef, signingSecret);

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
    return { webhook: toPublicWebhook(saved), signingSecret };
  }

  const handlers: Handlers = {
    'webhooks.list': () =>
      store
        .list<InboundWebhookRecord>(WEBHOOKS_TABLE)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(toPublicWebhook),

    'webhooks.create': async (input) => createWebhookRecord(input),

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
      return toPublicWebhook(saved);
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
      return { webhook: toPublicWebhook(saved), signingSecret };
    },

    'webhooks.delete': async (input) => {
      const existing = get(text(input.id, 'id', 200));
      const timer = debounceTimers.get(existing.id);
      if (timer) {
        clearTimeout(timer);
        debounceTimers.delete(existing.id);
      }
      store.remove(WEBHOOKS_TABLE, existing.id);
      if (secrets) {
        await secrets.remove(existing.secretRef).catch(() => {});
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
      const nowMs = nowFn();
      const valid = verifyWebhookSignature({
        rawBody,
        signatureHeader,
        timestampHeader,
        webhookIdHeader,
        secret,
        nowMs,
      });
      if (!valid) throw new HostError('WEBHOOK_SIGNATURE_INVALID');

      // 7-day Delivery ID idempotency check
      const deliveryId = optionalText(input.deliveryId ?? input.webhookIdHeader, 'deliveryId', 160);
      if (deliveryId) {
        pruneStaleReceiptsAndQueue(nowMs);
        const receiptKey = `${existing.id}:${deliveryId}`;
        if (store.get<WebhookDeliveryReceipt>(WEBHOOK_DELIVERIES_TABLE, receiptKey)) {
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

      let parsedJson: Data | undefined;
      try {
        const maybe = JSON.parse(rawBody);
        if (maybe && typeof maybe === 'object' && !Array.isArray(maybe)) {
          parsedJson = maybe as Data;
        }
      } catch {
        // Plain-text webhook body is also supported.
      }

      const eventType =
        optionalText(input.eventType, 'eventType', 120) ??
        (typeof parsedJson?.event === 'string'
          ? parsedJson.event.slice(0, 120)
          : typeof parsedJson?.type === 'string'
            ? parsedJson.type.slice(0, 120)
            : undefined);

      if (existing.eventTypeFilter && eventType && eventType !== existing.eventTypeFilter) {
        return { accepted: true, filtered: true, webhookId: existing.id, triggerCount: existing.triggerCount };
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
          payload: parsedJson ?? rawBody.slice(0, INLINE_PREVIEW_CHARS),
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
      const { inlinePreview, payloadFilePath } = spillLargePayloadIfNeeded(rawBody, eventId);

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
        webhook: toPublicWebhook(updated),
        rawBody: inlinePreview,
        parsedJson,
        requestId,
        payloadFilePath,
        eventType,
        waitId,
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
        .map(toPublicWebhook);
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
      if (!trustedAutoApprove) {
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
    if (!trustedAutoApprove) {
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
      store.remove(WEBHOOKS_TABLE, w.id);
      if (secrets) {
        await secrets.remove(w.secretRef).catch(() => {});
      }
    }
    if (ownedIds.size > 0) {
      for (const q of store.list<WebhookQueuedEventRecord>(WEBHOOK_QUEUE_TABLE)) {
        if (ownedIds.has(q.webhookId)) store.remove(WEBHOOK_QUEUE_TABLE, q.id);
      }
      for (const d of store.list<WebhookDeliveryReceipt>(WEBHOOK_DELIVERIES_TABLE)) {
        if (ownedIds.has(d.webhookId)) store.remove(WEBHOOK_DELIVERIES_TABLE, d.id);
      }
    }
  }

  return { handlers, flushWebhookQueue, flushAllDueQueues, deleteForBot, close, executeTool };
}
