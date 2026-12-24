import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WebhookDeliveryLogOutcome, WebhookDeliveryLogPublic } from '@tidehand/remote-protocol';
import { HostError, type Data, type Store } from '../../../shared/host';
import { id, optionalText, text } from '../common';
import type { DomainSecrets } from '../mcp';
import { matchesWebhookJsonFilters } from '../webhook-filters';
import { verifyInboundWebhookRequest, type WebhookDeliverySource } from '../webhook-verifiers';
import { normalizeProviderPreset } from './crypto-and-normalize';
import {
  DEFAULT_COOLDOWN_SECONDS,
  DEFAULT_MAX_RUNS,
  DELIVERY_DEDUP_TTL_MS,
  DELIVERY_LOG_TTL_MS,
  INLINE_PAYLOAD_SPILL_BYTES,
  INLINE_PREVIEW_CHARS,
  MAX_BATCH_EVENTS,
  MAX_DELIVERY_LOGS_PER_WEBHOOK,
  QUEUE_RETENTION_MS,
  WEBHOOK_DELIVERIES_TABLE,
  WEBHOOK_DELIVERY_LOGS_TABLE,
  WEBHOOK_QUEUE_TABLE,
  WEBHOOKS_TABLE,
  type InboundWebhookPublic,
  type InboundWebhookRecord,
  type WebhookDeliveryLogRecord,
  type WebhookDeliveryReceipt,
  type WebhookDispatchHook,
  type WebhookQueuedEventRecord,
} from './types';

export interface WebhookDeliveryDeps {
  store: Store;
  secrets: DomainSecrets | undefined;
  hooks: WebhookDispatchHook;
  get: (webhookId: string) => InboundWebhookRecord;
  projectPublic: (row: InboundWebhookRecord) => InboundWebhookPublic;
  nowFn: () => number;
  debounceMs: number;
}

export function createWebhookDeliveryController(deps: WebhookDeliveryDeps) {
  const { store, secrets, hooks, get, projectPublic, nowFn, debounceMs } = deps;
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function clearTimer(webhookId: string): void {
    const timer = debounceTimers.get(webhookId);
    if (timer) {
      clearTimeout(timer);
      debounceTimers.delete(webhookId);
    }
  }

  function close(): void {
    for (const timer of debounceTimers.values()) clearTimeout(timer);
    debounceTimers.clear();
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

  function listDeliveries(input: Data): WebhookDeliveryLogPublic[] {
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
  }

  async function flushWebhookQueue(
    webhookId: string,
    force = false,
  ): Promise<{ dispatched: boolean; runId?: string; batchCount?: number }> {
    clearTimer(webhookId);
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

  async function dispatchInbound(input: Data) {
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
      clearTimer(existing.id);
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
  }

  return {
    clearTimer,
    close,
    pruneStaleReceiptsAndQueue,
    recordDeliveryLog,
    listDeliveries,
    flushWebhookQueue,
    flushAllDueQueues,
    dispatchInbound,
  };
}
