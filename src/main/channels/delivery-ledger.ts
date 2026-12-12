import { randomUUID } from 'node:crypto';
import type { Item, Run, Store } from '../../shared/host';
import { STORE_TABLES, type ChannelOutboundDeliveryRecord } from '../../shared/store-tables';

const DELIVERY_LEDGER_RETENTION_MS = 14 * 24 * 60 * 60_000;
const MAX_DELIVERY_LEDGER_ROWS = 5000;
export const STALE_SENDING_CLAIM_MS = 120_000;

export function buildInboundDeliveryKey(channelId: string, messageId: string): string {
  return `inbound:${channelId}:${messageId}`;
}

export function buildReplyDeliveryKey(runId: string, channelId: string): string {
  return `reply:${runId}:${channelId}`;
}

export function isDeliveryMarkedSent(row: ChannelOutboundDeliveryRecord | undefined): boolean {
  if (!row) return false;
  return row.status === 'sent' || row.status === undefined;
}

export function isInboundMessageAlreadyDelivered(store: Store, channelId: string, messageId: string): boolean {
  const row = store.get<ChannelOutboundDeliveryRecord>(
    STORE_TABLES.channel_outbound_deliveries,
    buildInboundDeliveryKey(channelId, messageId),
  );
  return isDeliveryMarkedSent(row);
}

export function getReplyDeliveryRecord(
  store: Store,
  runId: string,
  channelId: string,
): ChannelOutboundDeliveryRecord | undefined {
  return store.get<ChannelOutboundDeliveryRecord>(
    STORE_TABLES.channel_outbound_deliveries,
    buildReplyDeliveryKey(runId, channelId),
  );
}

export function markInboundKeySent(
  store: Store,
  params: { channelId: string; chatId: string; runId: string; inboundMessageId: string; now?: number },
): void {
  const ts = params.now ?? Date.now();
  store.put<ChannelOutboundDeliveryRecord>(STORE_TABLES.channel_outbound_deliveries, {
    id: buildInboundDeliveryKey(params.channelId, params.inboundMessageId),
    kind: 'inbound_reply',
    channelId: params.channelId,
    chatId: params.chatId,
    runId: params.runId,
    inboundMessageId: params.inboundMessageId,
    status: 'sent',
    sentAt: ts,
    deliveredAt: ts,
  });
}

/**
 * Per-ChannelManager inbound delivery tracker that combines SQLite ledger
 * persistence with process-local in-flight ownership so concurrent duplicates
 * stay blocked while crashed `'sending'` claims recover immediately on restart.
 */
export function createInboundDeliveryTracker(store: Store, instanceId = randomUUID()) {
  const inFlightReplyKeys = new Set<string>();

  const tracker = {
    instanceId,
    isInFlight(runId: string, channelId: string): boolean {
      return inFlightReplyKeys.has(buildReplyDeliveryKey(runId, channelId));
    },
    findExistingRequest(
      botId: string,
      requestId: string,
    ): { runId: string; sessionId: string; messageId: string } | undefined {
      const row = store.get<Item & { botId?: string; sessionId?: string; messageId?: string; runId?: string }>(
        STORE_TABLES.conversation_requests,
        `${botId}:${requestId}`,
      );
      if (!row || typeof row.runId !== 'string' || typeof row.sessionId !== 'string') return undefined;
      return {
        runId: row.runId,
        sessionId: row.sessionId,
        messageId: typeof row.messageId === 'string' ? row.messageId : '',
      };
    },
    claim(params: {
      channelId: string;
      channelName?: string;
      platform?: string;
      chatId: string;
      runId: string;
      scheduleId?: string;
      inboundMessageId?: string;
      kind?: ChannelOutboundDeliveryRecord['kind'];
      now?: number;
    }): boolean {
      const replyKey = buildReplyDeliveryKey(params.runId, params.channelId);
      const now = params.now ?? Date.now();
      const kind = params.kind ?? 'inbound_reply';
      return store.transaction(() => {
        if (inFlightReplyKeys.has(replyKey)) return false;
        const existing = store.get<ChannelOutboundDeliveryRecord>(STORE_TABLES.channel_outbound_deliveries, replyKey);
        if (existing) {
          if (isDeliveryMarkedSent(existing)) return false;
          if (existing.status === 'sending') {
            const sameOwner = existing.claimOwner === instanceId;
            const stale = typeof existing.sentAt !== 'number' || now - existing.sentAt >= STALE_SENDING_CLAIM_MS;
            if (sameOwner && !stale) return false;
          }
        }
        store.put<ChannelOutboundDeliveryRecord>(STORE_TABLES.channel_outbound_deliveries, {
          id: replyKey,
          kind,
          channelId: params.channelId,
          ...(params.channelName ? { channelName: params.channelName } : {}),
          ...(params.platform ? { platform: params.platform } : {}),
          chatId: params.chatId,
          runId: params.runId,
          ...(params.scheduleId ? { scheduleId: params.scheduleId } : {}),
          ...(params.inboundMessageId ? { inboundMessageId: params.inboundMessageId } : {}),
          status: 'sending',
          claimOwner: instanceId,
          sentAt: now,
        });
        inFlightReplyKeys.add(replyKey);
        return true;
      });
    },
    rollback(runId: string, channelId: string): void {
      inFlightReplyKeys.delete(buildReplyDeliveryKey(runId, channelId));
      rollbackInboundReplyClaim(store, runId, channelId);
    },
    markFailed(params: {
      channelId: string;
      channelName?: string;
      platform?: string;
      chatId: string;
      runId: string;
      scheduleId?: string;
      kind?: ChannelOutboundDeliveryRecord['kind'];
      errorCode: string;
    }): void {
      inFlightReplyKeys.delete(buildReplyDeliveryKey(params.runId, params.channelId));
      markOutboundDeliveryFailed(store, params);
    },
    markDelivered(params: {
      channelId: string;
      channelName?: string;
      platform?: string;
      chatId: string;
      runId: string;
      scheduleId?: string;
      inboundMessageId?: string;
      mirroredMessageId?: string;
      kind?: ChannelOutboundDeliveryRecord['kind'];
    }): void {
      inFlightReplyKeys.delete(buildReplyDeliveryKey(params.runId, params.channelId));
      markInboundReplyDelivered(store, params);
    },
    deliverDelegationWakeup(params: {
      channelId: string;
      chatId: string;
      runId: string;
      payload: string;
      sendText: (chatId: string, text: string) => Promise<unknown>;
    }): void {
      const legacy = store.get<ChannelOutboundDeliveryRecord>(
        STORE_TABLES.channel_outbound_deliveries,
        `${params.runId}:${params.channelId}`,
      );
      if (isDeliveryMarkedSent(legacy)) return;
      if (
        !tracker.claim({
          kind: 'delegation_wakeup',
          channelId: params.channelId,
          chatId: params.chatId,
          runId: params.runId,
        })
      ) {
        return;
      }
      void (async () => {
        try {
          await params.sendText(params.chatId, params.payload);
          tracker.markDelivered({
            kind: 'delegation_wakeup',
            channelId: params.channelId,
            chatId: params.chatId,
            runId: params.runId,
          });
        } catch {
          tracker.rollback(params.runId, params.channelId);
        }
      })();
    },
  };
  return tracker;
}

/**
 * Atomically claims outbound delivery for a settled inbound run so concurrent
 * or replayed wait handlers can never send duplicate replies or attachments.
 */
export function claimInboundReplyDelivery(
  store: Store,
  params: { channelId: string; chatId: string; runId: string; inboundMessageId: string; now?: number },
): boolean {
  const replyKey = buildReplyDeliveryKey(params.runId, params.channelId);
  const now = params.now ?? Date.now();
  return store.transaction(() => {
    const existing = store.get<ChannelOutboundDeliveryRecord>(STORE_TABLES.channel_outbound_deliveries, replyKey);
    if (existing) {
      if (isDeliveryMarkedSent(existing)) return false;
      if (existing.status === 'sending') {
        const stale = typeof existing.sentAt !== 'number' || now - existing.sentAt >= STALE_SENDING_CLAIM_MS;
        if (!stale) return false;
      }
    }
    store.put<ChannelOutboundDeliveryRecord>(STORE_TABLES.channel_outbound_deliveries, {
      id: replyKey,
      kind: 'inbound_reply',
      channelId: params.channelId,
      chatId: params.chatId,
      runId: params.runId,
      inboundMessageId: params.inboundMessageId,
      status: 'sending',
      sentAt: now,
    });
    return true;
  });
}

export function rollbackInboundReplyClaim(store: Store, runId: string, channelId: string): void {
  try {
    store.remove(STORE_TABLES.channel_outbound_deliveries, buildReplyDeliveryKey(runId, channelId));
  } catch {
    // Ignore best-effort cleanup errors.
  }
}

export function markOutboundDeliveryFailed(
  store: Store,
  params: {
    channelId: string;
    channelName?: string;
    platform?: string;
    chatId: string;
    runId: string;
    scheduleId?: string;
    kind?: ChannelOutboundDeliveryRecord['kind'];
    errorCode: string;
  },
): void {
  const now = Date.now();
  const replyKey = buildReplyDeliveryKey(params.runId, params.channelId);
  try {
    store.put<ChannelOutboundDeliveryRecord>(STORE_TABLES.channel_outbound_deliveries, {
      id: replyKey,
      kind: params.kind ?? 'schedule_push',
      channelId: params.channelId,
      ...(params.channelName ? { channelName: params.channelName } : {}),
      ...(params.platform ? { platform: params.platform } : {}),
      chatId: params.chatId,
      runId: params.runId,
      ...(params.scheduleId ? { scheduleId: params.scheduleId } : {}),
      status: 'failed',
      errorCode: params.errorCode,
      sentAt: now,
      failedAt: now,
    });
  } catch {
    // Best-effort failure ledger recording.
  }
}

export function markInboundReplyDelivered(
  store: Store,
  params: {
    channelId: string;
    channelName?: string;
    platform?: string;
    chatId: string;
    runId: string;
    scheduleId?: string;
    inboundMessageId?: string;
    mirroredMessageId?: string;
    kind?: ChannelOutboundDeliveryRecord['kind'];
  },
): void {
  const now = Date.now();
  const replyKey = buildReplyDeliveryKey(params.runId, params.channelId);
  const kind = params.kind ?? 'inbound_reply';
  try {
    store.transaction(() => {
      store.put<ChannelOutboundDeliveryRecord>(STORE_TABLES.channel_outbound_deliveries, {
        id: replyKey,
        kind,
        channelId: params.channelId,
        ...(params.channelName ? { channelName: params.channelName } : {}),
        ...(params.platform ? { platform: params.platform } : {}),
        chatId: params.chatId,
        runId: params.runId,
        ...(params.scheduleId ? { scheduleId: params.scheduleId } : {}),
        ...(params.inboundMessageId ? { inboundMessageId: params.inboundMessageId } : {}),
        ...(params.mirroredMessageId ? { mirroredMessageId: params.mirroredMessageId } : {}),
        status: 'sent',
        sentAt: now,
        deliveredAt: now,
      });
      if (params.inboundMessageId) {
        const inboundKey = buildInboundDeliveryKey(params.channelId, params.inboundMessageId);
        store.put<ChannelOutboundDeliveryRecord>(STORE_TABLES.channel_outbound_deliveries, {
          id: inboundKey,
          kind,
          channelId: params.channelId,
          chatId: params.chatId,
          runId: params.runId,
          inboundMessageId: params.inboundMessageId,
          status: 'sent',
          sentAt: now,
          deliveredAt: now,
        });
      }
    });
  } catch {
    // Never trigger duplicate outbound sends on ledger write failure.
  }
}

/**
 * Crash-resilient fallback for `SameOriginOutboundGuard`: detects any non-IM
 * run that entered `sessionId` at or after `originStartedAt`.
 */
export function hasNonImSessionIntervention(
  store: Store,
  sessionId: string,
  excludeRunId: string,
  originStartedAt: number,
): boolean {
  return store
    .list<Run>(STORE_TABLES.runs)
    .some(
      (r) =>
        r.id !== excludeRunId &&
        r.request.executor.kind === 'bot' &&
        r.request.target.sessionId === sessionId &&
        r.request.origin?.kind !== 'channel' &&
        r.createdAt >= originStartedAt,
    );
}

/**
 * Prunes expired (>14d) or overflow (>5,000 rows) entries from the outbound
 * delivery ledger so the table stays bounded over long host uptimes.
 */
export function pruneChannelOutboundDeliveries(store: Store, now = Date.now()): void {
  try {
    const rows = store.list<ChannelOutboundDeliveryRecord>(STORE_TABLES.channel_outbound_deliveries);
    const cutoff = now - DELIVERY_LEDGER_RETENTION_MS;
    const keep: Array<{ row: ChannelOutboundDeliveryRecord; ts: number }> = [];
    for (const row of rows) {
      const ts = row.sentAt ?? row.deliveredAt ?? 0;
      if (ts > 0 && ts < cutoff) {
        store.remove(STORE_TABLES.channel_outbound_deliveries, row.id);
      } else {
        keep.push({ row, ts });
      }
    }
    if (keep.length > MAX_DELIVERY_LEDGER_ROWS) {
      keep.sort((a, b) => a.ts - b.ts);
      const excess = keep.length - MAX_DELIVERY_LEDGER_ROWS;
      for (let i = 0; i < excess; i++) {
        store.remove(STORE_TABLES.channel_outbound_deliveries, keep[i]!.row.id);
      }
    }
  } catch {
    // Best-effort ledger hygiene; never disrupt inbound/outbound messaging.
  }
}
