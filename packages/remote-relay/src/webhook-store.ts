import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  OFFICIAL_WEBHOOK_INBOX_MAX_BYTES,
  OFFICIAL_WEBHOOK_INBOX_MAX_ITEMS,
  OFFICIAL_WEBHOOK_INBOX_TTL_MS,
  SELF_HOSTED_WEBHOOK_MAX_BODY_BYTES,
  type SealedWebhookEnvelope,
  type WebhookEndpointSyncEntry,
  type WebhookOfflinePolicy,
  type WebhookPendingDelivery,
} from '@tidehand/remote-protocol';
import { safeEqualHex } from './store';

export interface NodeStoredWebhookSealKey {
  keyId: string;
  sealPubKey: string;
  updatedAt: number;
}

export interface NodeStoredWebhookEndpoint {
  hostId: string;
  endpointId: string;
  tokenHash: string;
  enabled: boolean;
  offlinePolicy: WebhookOfflinePolicy;
  maxBodyBytes: number;
  allowSyncReply: boolean;
  allowAuthorizationHeader: boolean;
  extraHeaders: string[];
  updatedAt: number;
}

interface NodeInboxItem {
  hostId: string;
  deliveryId: string;
  endpointId: string;
  relayReceivedAt: number;
  expiresAt: number;
  byteSize: number;
  sealed: SealedWebhookEnvelope;
}

interface HostWebhookQuotaState {
  dayUtc: string;
  used: number;
  notified: boolean;
}

interface PersistedWebhookFile {
  sealKeys: Record<string, NodeStoredWebhookSealKey>;
  endpoints: NodeStoredWebhookEndpoint[];
  inbox: NodeInboxItem[];
  droppedSinceDrain: Record<string, number>;
  dailyQuota: Record<string, HostWebhookQuotaState>;
}

export interface RelayWebhookLimits {
  maxEndpoints: number;
  dailyQuota: number;
  maxBodyBytes: number;
  inboxMaxItems: number;
  inboxMaxBytes: number;
  inboxTtlMs: number;
  syncTimeoutMs: number;
}

export const DEFAULT_SELF_HOSTED_WEBHOOK_LIMITS: RelayWebhookLimits = {
  maxEndpoints: 64,
  dailyQuota: 10_000,
  maxBodyBytes: SELF_HOSTED_WEBHOOK_MAX_BODY_BYTES,
  inboxMaxItems: OFFICIAL_WEBHOOK_INBOX_MAX_ITEMS,
  inboxMaxBytes: OFFICIAL_WEBHOOK_INBOX_MAX_BYTES,
  inboxTtlMs: OFFICIAL_WEBHOOK_INBOX_TTL_MS,
  syncTimeoutMs: 3_500,
};

function utcDayKey(nowMs: number): { dayUtc: string; resetAt: number } {
  const d = new Date(nowMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const nextMidnight = Date.UTC(y, d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
  return { dayUtc: `${y}-${m}-${day}`, resetAt: nextMidnight };
}

/**
 * Zero-persistence-plaintext webhook route registry and encrypted offline
 * buffer for the self-hosted Node/Docker relay (100% wire-compatible with
 * `services/relay-cf`). Persists ONLY token hashes, host X25519 public keys,
 * and AES-256-GCM sealed ciphertext envelopes.
 */
export class RelayWebhookStore {
  private readonly sealKeys = new Map<string, NodeStoredWebhookSealKey>();
  private readonly endpoints = new Map<string, NodeStoredWebhookEndpoint>();
  private readonly inbox: NodeInboxItem[] = [];
  private readonly droppedSinceDrain = new Map<string, number>();
  private readonly dailyQuota = new Map<string, HostWebhookQuotaState>();
  private readonly filePath?: string;

  constructor(dataDir?: string) {
    if (dataDir) {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      this.filePath = join(dataDir, 'webhooks.json');
      this.load();
    }
  }

  private epKey(hostId: string, endpointId: string): string {
    return `${hostId}:${endpointId}`;
  }

  private load(): void {
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<PersistedWebhookFile>;
      if (parsed.sealKeys && typeof parsed.sealKeys === 'object') {
        for (const [hostId, rec] of Object.entries(parsed.sealKeys)) {
          if (rec && typeof rec.keyId === 'string' && typeof rec.sealPubKey === 'string') {
            this.sealKeys.set(hostId, rec);
          }
        }
      }
      if (Array.isArray(parsed.endpoints)) {
        for (const ep of parsed.endpoints) {
          if (ep && typeof ep.hostId === 'string' && typeof ep.endpointId === 'string') {
            this.endpoints.set(this.epKey(ep.hostId, ep.endpointId), ep);
          }
        }
      }
      if (Array.isArray(parsed.inbox)) {
        for (const item of parsed.inbox) {
          if (item && typeof item.hostId === 'string' && typeof item.deliveryId === 'string' && item.sealed) {
            this.inbox.push(item);
          }
        }
      }
      if (parsed.droppedSinceDrain && typeof parsed.droppedSinceDrain === 'object') {
        for (const [hostId, count] of Object.entries(parsed.droppedSinceDrain)) {
          if (typeof count === 'number' && count > 0) this.droppedSinceDrain.set(hostId, count);
        }
      }
      if (parsed.dailyQuota && typeof parsed.dailyQuota === 'object') {
        for (const [hostId, state] of Object.entries(parsed.dailyQuota)) {
          if (state && typeof state.dayUtc === 'string' && typeof state.used === 'number') {
            this.dailyQuota.set(hostId, state);
          }
        }
      }
    } catch {
      // Ignore corrupt cache and start clean.
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    const payload: PersistedWebhookFile = {
      sealKeys: Object.fromEntries(this.sealKeys.entries()),
      endpoints: [...this.endpoints.values()],
      inbox: this.inbox,
      droppedSinceDrain: Object.fromEntries(this.droppedSinceDrain.entries()),
      dailyQuota: Object.fromEntries(this.dailyQuota.entries()),
    };
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.filePath);
  }

  getSealKey(hostId: string): NodeStoredWebhookSealKey | null {
    return this.sealKeys.get(hostId) ?? null;
  }

  setSealKey(hostId: string, keyId: string, sealPubKey: string, now: number): boolean {
    const prev = this.sealKeys.get(hostId);
    if (prev && prev.keyId === keyId && prev.sealPubKey === sealPubKey) return false;
    this.sealKeys.set(hostId, { keyId, sealPubKey, updatedAt: now });
    this.persist();
    return true;
  }

  findActiveEndpointByTokenHash(hostId: string, tokenHash: string): NodeStoredWebhookEndpoint | null {
    for (const ep of this.endpoints.values()) {
      if (ep.hostId === hostId && ep.enabled && safeEqualHex(ep.tokenHash, tokenHash)) {
        return ep;
      }
    }
    return null;
  }

  syncEndpoints(
    hostId: string,
    entries: readonly WebhookEndpointSyncEntry[],
    defaultMaxBodyBytes: number,
    now: number,
  ): { synced: number; updated: number } {
    const incomingIds = new Set<string>();
    let updated = 0;
    for (const entry of entries) {
      incomingIds.add(entry.endpointId);
      const key = this.epKey(hostId, entry.endpointId);
      const prev = this.endpoints.get(key);
      const maxBodyBytes = Math.min(
        defaultMaxBodyBytes,
        Math.max(1024, Math.floor(entry.maxBodyBytes ?? defaultMaxBodyBytes)),
      );
      const allowSyncReply = entry.allowSyncReply !== false;
      const allowAuthHeader = entry.allowAuthorizationHeader === true;
      const extraHeaders = entry.extraHeaders ?? [];
      const unchanged =
        prev &&
        prev.tokenHash === entry.tokenHash &&
        prev.enabled === entry.enabled &&
        prev.offlinePolicy === entry.offlinePolicy &&
        prev.maxBodyBytes === maxBodyBytes &&
        prev.allowSyncReply === allowSyncReply &&
        prev.allowAuthorizationHeader === allowAuthHeader &&
        JSON.stringify(prev.extraHeaders) === JSON.stringify(extraHeaders);
      if (unchanged) continue;

      this.endpoints.set(key, {
        hostId,
        endpointId: entry.endpointId,
        tokenHash: entry.tokenHash,
        enabled: entry.enabled,
        offlinePolicy: entry.offlinePolicy,
        maxBodyBytes,
        allowSyncReply,
        allowAuthorizationHeader: allowAuthHeader,
        extraHeaders: [...extraHeaders],
        updatedAt: now,
      });
      updated++;
    }

    for (const ep of [...this.endpoints.values()]) {
      if (ep.hostId === hostId && !incomingIds.has(ep.endpointId)) {
        this.deleteEndpoint(hostId, ep.endpointId, false);
        updated++;
      }
    }

    if (updated > 0) this.persist();
    return { synced: entries.length, updated };
  }

  deleteEndpoint(
    hostId: string,
    endpointId: string,
    shouldPersist = true,
  ): { deleted: boolean; purgedInboxCount: number } {
    const deleted = this.endpoints.delete(this.epKey(hostId, endpointId));
    let purgedInboxCount = 0;
    for (let i = this.inbox.length - 1; i >= 0; i--) {
      const item = this.inbox[i]!;
      if (item.hostId === hostId && item.endpointId === endpointId) {
        this.inbox.splice(i, 1);
        purgedInboxCount++;
      }
    }
    if (shouldPersist && (deleted || purgedInboxCount > 0)) this.persist();
    return { deleted, purgedInboxCount };
  }

  pruneExpired(now: number): number {
    let removed = 0;
    for (let i = this.inbox.length - 1; i >= 0; i--) {
      if (this.inbox[i]!.expiresAt <= now) {
        this.inbox.splice(i, 1);
        removed++;
      }
    }
    if (removed > 0) this.persist();
    return removed;
  }

  getInboxStats(hostId: string, now?: number): { count: number; totalBytes: number } {
    if (now !== undefined) this.pruneExpired(now);
    let count = 0;
    let totalBytes = 0;
    for (const item of this.inbox) {
      if (item.hostId === hostId) {
        count++;
        totalBytes += item.byteSize;
      }
    }
    return { count, totalBytes };
  }

  enqueueDelivery(params: {
    hostId: string;
    deliveryId: string;
    endpointId: string;
    relayReceivedAt: number;
    expiresAt: number;
    sealed: SealedWebhookEnvelope;
    maxItems: number;
    maxBytes: number;
  }): 'ok' | 'overflow' {
    const byteSize = Buffer.byteLength(JSON.stringify(params.sealed), 'utf8');
    const stats = this.getInboxStats(params.hostId, params.relayReceivedAt);
    if (stats.count >= params.maxItems || stats.totalBytes + byteSize > params.maxBytes) {
      this.droppedSinceDrain.set(params.hostId, (this.droppedSinceDrain.get(params.hostId) ?? 0) + 1);
      this.persist();
      return 'overflow';
    }
    this.inbox.push({
      hostId: params.hostId,
      deliveryId: params.deliveryId,
      endpointId: params.endpointId,
      relayReceivedAt: params.relayReceivedAt,
      expiresAt: params.expiresAt,
      byteSize,
      sealed: params.sealed,
    });
    this.persist();
    return 'ok';
  }

  listPending(hostId: string, limit: number, now: number): { items: WebhookPendingDelivery[]; remaining: number } {
    this.pruneExpired(now);
    const capped = Math.max(1, Math.min(50, Math.floor(limit)));
    const matching = this.inbox.filter((item) => item.hostId === hostId);
    const page = matching.slice(0, capped).map((item) => ({
      deliveryId: item.deliveryId,
      endpointId: item.endpointId,
      relayReceivedAt: item.relayReceivedAt,
      sealed: item.sealed,
    }));
    return { items: page, remaining: Math.max(0, matching.length - page.length) };
  }

  ackDeliveries(hostId: string, deliveryIds: readonly string[]): number {
    const idSet = new Set(deliveryIds);
    let acked = 0;
    for (let i = this.inbox.length - 1; i >= 0; i--) {
      const item = this.inbox[i]!;
      if (item.hostId === hostId && idSet.has(item.deliveryId)) {
        this.inbox.splice(i, 1);
        acked++;
      }
    }
    if (acked > 0) this.persist();
    return acked;
  }

  consumeDroppedSinceDrain(hostId: string): number {
    const count = this.droppedSinceDrain.get(hostId) ?? 0;
    if (count > 0) {
      this.droppedSinceDrain.delete(hostId);
      this.persist();
    }
    return count;
  }

  getDailyQuotaStatus(hostId: string, now: number, limit: number): { used: number; limit: number; resetAt: number } {
    const { dayUtc, resetAt } = utcDayKey(now);
    const prev = this.dailyQuota.get(hostId);
    if (prev && prev.dayUtc === dayUtc) {
      return { used: prev.used, limit, resetAt };
    }
    return { used: 0, limit, resetAt };
  }

  consumeDailyQuota(
    hostId: string,
    now: number,
    limit: number,
  ): { allowed: boolean; used: number; limit: number; resetAt: number; firstTimeExhausted: boolean } {
    const { dayUtc, resetAt } = utcDayKey(now);
    const prev = this.dailyQuota.get(hostId);
    const used = prev && prev.dayUtc === dayUtc ? prev.used : 0;
    const notified = prev && prev.dayUtc === dayUtc ? prev.notified : false;

    if (used >= limit) {
      const firstTimeExhausted = !notified;
      if (firstTimeExhausted) {
        this.dailyQuota.set(hostId, { dayUtc, used, notified: true });
        this.persist();
      }
      return { allowed: false, used, limit, resetAt, firstTimeExhausted };
    }

    const nextUsed = used + 1;
    this.dailyQuota.set(hostId, { dayUtc, used: nextUsed, notified });
    this.persist();
    return { allowed: true, used: nextUsed, limit, resetAt, firstTimeExhausted: false };
  }
}
