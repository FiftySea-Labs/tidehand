import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { HostError, type Data, type Handlers, type Item, type ObjectRef, type Store } from '../../shared/host';
import { bool, id, optionalText, text } from './common';
import type { DomainSecrets } from './mcp';

export interface InboundWebhookRecord extends Item {
  version: number;
  name: string;
  target: ObjectRef;
  enabled: boolean;
  secretRef: string;
  secretHint: string;
  triggerCount: number;
  lastTriggeredAt?: number;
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
  createdAt: number;
  updatedAt: number;
}

const WEBHOOKS_TABLE = 'inbound_webhooks';
const MAX_TIMESTAMP_SKEW_SECONDS = 300;

export function signWebhookPayload(rawBody: string, secret: string, timestampSec?: number): string {
  const payload = timestampSec !== undefined ? `${timestampSec}.${rawBody}` : rawBody;
  return `sha256=${createHmac('sha256', secret).update(payload, 'utf8').digest('hex')}`;
}

/**
 * Constant-time HMAC-SHA256 verification for inbound webhook payloads with optional
 * anti-replay timestamp validation (±5 minutes).
 */
export function verifyWebhookSignature(params: {
  rawBody: string;
  signatureHeader?: string;
  timestampHeader?: string;
  secret: string;
  nowMs?: number;
}): boolean {
  const sigHeader = (params.signatureHeader ?? '').trim();
  if (!sigHeader || !params.secret) return false;
  const providedHex = sigHeader.toLowerCase().startsWith('sha256=')
    ? sigHeader.slice(7).trim().toLowerCase()
    : sigHeader.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(providedHex)) return false;

  let payloadToSign = params.rawBody;
  if (params.timestampHeader !== undefined && params.timestampHeader.trim() !== '') {
    const ts = Number.parseInt(params.timestampHeader.trim(), 10);
    if (!Number.isFinite(ts)) return false;
    const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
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
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export interface WebhookDispatchHook {
  onWebhookTriggered?: (params: {
    webhook: InboundWebhookPublic;
    rawBody: string;
    parsedJson?: Data;
    requestId: string;
  }) => Promise<{ runId?: string } | void> | { runId?: string } | void;
}

export function createInboundWebhooks(
  store: Store,
  secrets: DomainSecrets | undefined,
  hooks: WebhookDispatchHook = {},
) {
  function generateSecret(): string {
    return `whsec_${randomBytes(24).toString('hex')}`;
  }

  function get(webhookId: string): InboundWebhookRecord {
    const row = store.get<InboundWebhookRecord>(WEBHOOKS_TABLE, webhookId);
    if (!row) throw new HostError('WEBHOOK_NOT_FOUND');
    return row;
  }

  const handlers: Handlers = {
    'webhooks.list': () =>
      store
        .list<InboundWebhookRecord>(WEBHOOKS_TABLE)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map(toPublicWebhook),

    'webhooks.create': async (input) => {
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

      const now = Date.now();
      const saved = store.put<InboundWebhookRecord>(WEBHOOKS_TABLE, {
        id: webhookId,
        version: 1,
        name,
        target: { kind: targetRaw.kind, id: targetId },
        enabled: input.enabled === undefined ? true : bool(input.enabled, 'enabled'),
        secretRef,
        secretHint: `••••${signingSecret.slice(-4)}`,
        triggerCount: 0,
        createdAt: now,
        updatedAt: now,
      });
      // Return signingSecret once at creation time so the user can configure the external sender.
      return { webhook: toPublicWebhook(saved), signingSecret };
    },

    'webhooks.setEnabled': (input) => {
      const existing = get(text(input.id, 'id', 200));
      const enabled = bool(input.enabled, 'enabled');
      const saved = store.put<InboundWebhookRecord>(WEBHOOKS_TABLE, {
        ...existing,
        enabled,
        version: existing.version + 1,
        updatedAt: Date.now(),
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
        updatedAt: Date.now(),
      });
      return { webhook: toPublicWebhook(saved), signingSecret };
    },

    'webhooks.delete': async (input) => {
      const existing = get(text(input.id, 'id', 200));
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

      const rawBody = text(input.rawBody ?? input.body, 'rawBody', 256_000);
      const signatureHeader = optionalText(input.signature, 'signature', 256);
      const timestampHeader = optionalText(input.timestamp, 'timestamp', 64);
      const valid = verifyWebhookSignature({
        rawBody,
        signatureHeader,
        timestampHeader,
        secret,
      });
      if (!valid) throw new HostError('WEBHOOK_SIGNATURE_INVALID');

      let parsedJson: Data | undefined;
      try {
        const maybe = JSON.parse(rawBody);
        if (maybe && typeof maybe === 'object' && !Array.isArray(maybe)) {
          parsedJson = maybe as Data;
        }
      } catch {
        // Plain-text webhook body is also supported.
      }

      const now = Date.now();
      const updated = store.put<InboundWebhookRecord>(WEBHOOKS_TABLE, {
        ...existing,
        triggerCount: existing.triggerCount + 1,
        lastTriggeredAt: now,
        updatedAt: now,
      });
      const requestId = optionalText(input.requestId, 'requestId', 120) ?? id();
      const dispatched = await hooks.onWebhookTriggered?.({
        webhook: toPublicWebhook(updated),
        rawBody,
        parsedJson,
        requestId,
      });
      return {
        accepted: true,
        webhookId: updated.id,
        triggerCount: updated.triggerCount,
        ...(dispatched && 'runId' in dispatched && dispatched.runId ? { runId: dispatched.runId } : {}),
      };
    },
  };

  return { handlers };
}
