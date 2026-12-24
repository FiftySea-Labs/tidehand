import {
  decodeStandardBase64,
  openWebhookEnvelope,
  type SealedWebhookEnvelope,
  type WebhookEndpointSyncEntry,
  type WebhookSyncReply,
} from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import type { WebhookPublicRelayStatus } from '../../../shared/host';
import type { createLogger } from '../../diagnostics/logger';
import type { RemoteDeviceStore, RemoteSettingsRecord } from '../devices';
import type { HostIdentity } from '../identity';
import type { HostLanServer } from '../lan-server';
import type { HostRelayClient } from '../relay-client';
import { resolvePublicWebhookRelayStatus } from '../relay-mode-config';

export interface RemoteWebhookRelayDeps {
  devices: RemoteDeviceStore;
  getIdentity: () => Promise<HostIdentity>;
  dispatchWebhook?: (input: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;
  listPublicWebhookEndpoints?: () => WebhookEndpointSyncEntry[];
  onWebhookQuotaNotice?: (quota: { dailyUsed: number; dailyLimit: number; resetAt: number }) => void;
  getLanServer: () => HostLanServer | undefined;
  getRelayClient: () => HostRelayClient | undefined;
  getActiveRelayOrigin: () => string | undefined;
  resolveRelayHttpUrl: (settings: RemoteSettingsRecord) => string;
  notifyChange: () => void;
  log: ReturnType<typeof createLogger>;
  now: () => number;
}

/**
 * Coordinates E2EE public webhook ingress over the active relay connection:
 * capability probing, seal-key registration, endpoint synchronization,
 * live & buffered sealed envelope decryption, and quota tracking.
 */
export function createRemoteWebhookRelay(deps: RemoteWebhookRelayDeps) {
  let relaySupportsWebhooks = false;
  let webhookSyncPromise: Promise<void> | undefined;
  let webhookSyncDirty = false;
  let webhookDrainInFlight = false;
  let webhookQuotaState: {
    dailyUsed?: number;
    dailyLimit?: number;
    dailyResetAt?: number;
    droppedSinceLastDrain?: number;
  } = {};

  function getPublicWebhookRelayStatus(): WebhookPublicRelayStatus {
    return resolvePublicWebhookRelayStatus({
      settings: deps.devices.getSettings(),
      localBaseUrl: deps.getLanServer()?.httpUrl,
      activeRelayOrigin: deps.getActiveRelayOrigin(),
      relayConnected: deps.getRelayClient()?.status === 'online',
      relaySupportsWebhooks,
      resolveRelayHttpUrl: deps.resolveRelayHttpUrl,
      webhookQuotaState,
    });
  }

  async function openAndDispatchSealedWebhook(
    delivery: {
      deliveryId: string;
      endpointId: string;
      relayReceivedAt: number;
      sealed: SealedWebhookEnvelope;
    },
    deliverySource: 'relay_live' | 'relay_buffered',
  ): Promise<WebhookSyncReply> {
    if (!deps.dispatchWebhook) {
      return { deliveryId: delivery.deliveryId, status: 404, body: JSON.stringify({ error: { code: 'NOT_FOUND' } }) };
    }
    const identity = await deps.getIdentity();
    if (!identity.getWebhookSealPrivKey || !identity.webhookSealKeyId) {
      return {
        deliveryId: delivery.deliveryId,
        status: 503,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ error: { code: 'HOST_SEAL_KEY_MISSING' } }),
      };
    }
    const sealPriv = await identity.getWebhookSealPrivKey();
    let opened: ReturnType<typeof openWebhookEnvelope>;
    try {
      opened = openWebhookEnvelope(
        nodeCryptoProvider,
        sealPriv,
        {
          hostId: identity.hostId,
          endpointId: delivery.endpointId,
          deliveryId: delivery.deliveryId,
          relayReceivedAt: delivery.relayReceivedAt,
          keyId: identity.webhookSealKeyId,
        },
        delivery.sealed,
      );
    } catch {
      return {
        deliveryId: delivery.deliveryId,
        status: 400,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ error: { code: 'E2EE_DECRYPT_FAILED' } }),
      };
    } finally {
      sealPriv.fill(0);
    }

    const rawBody = Buffer.from(decodeStandardBase64(opened.rawBodyB64)).toString('utf8');
    try {
      const result = await deps.dispatchWebhook({
        id: delivery.endpointId,
        rawBody,
        headers: opened.headers,
        waitId: opened.query.waitId,
        deliverySource,
        relayReceivedAt: delivery.relayReceivedAt,
        relayDeliveryId: delivery.deliveryId,
        enqueue: true,
      });
      if (result.challengeReply && typeof result.challengeReply === 'object') {
        const challenge = result.challengeReply as { status?: number; contentType?: string; body?: string };
        return {
          deliveryId: delivery.deliveryId,
          status: typeof challenge.status === 'number' ? challenge.status : 200,
          contentType: challenge.contentType ?? 'application/json; charset=utf-8',
          body: challenge.body ?? '{}',
        };
      }
      if (result.ping === true) {
        return {
          deliveryId: delivery.deliveryId,
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ ok: true, pong: true }),
        };
      }
      const status = result.deduplicated === true || result.filtered === true ? 200 : 202;
      return {
        deliveryId: delivery.deliveryId,
        status,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ accepted: true, deliveryId: delivery.deliveryId }),
      };
    } catch (err) {
      const code = err instanceof Error && 'code' in err ? String((err as { code: unknown }).code) : 'WEBHOOK_FAILED';
      const status =
        code === 'WEBHOOK_SIGNATURE_INVALID'
          ? 401
          : code === 'WEBHOOK_DISABLED'
            ? 403
            : code === 'WEBHOOK_NOT_FOUND'
              ? 404
              : code === 'PAYLOAD_TOO_LARGE'
                ? 413
                : 400;
      return {
        deliveryId: delivery.deliveryId,
        status,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ error: { code } }),
      };
    }
  }

  function syncPublicWebhooksToRelay(): Promise<void> {
    if (webhookSyncPromise) {
      webhookSyncDirty = true;
      return webhookSyncPromise;
    }
    const run = (async () => {
      do {
        webhookSyncDirty = false;
        const client = deps.getRelayClient();
        if (client?.status !== 'online') break;
        try {
          const caps = await client.probeCapabilities();
          relaySupportsWebhooks = caps.includes('webhook-ingress-v1');
          if (!relaySupportsWebhooks) {
            deps.notifyChange();
            break;
          }
          const identity = await deps.getIdentity();
          if (!identity.signWebhookSealKey) {
            relaySupportsWebhooks = false;
            deps.notifyChange();
            break;
          }
          const proof = await identity.signWebhookSealKey(deps.now());
          const registered = await client.registerWebhookSealKey(proof);
          if (!registered) {
            relaySupportsWebhooks = false;
            deps.notifyChange();
            break;
          }
          const endpoints = deps.listPublicWebhookEndpoints?.() ?? [];
          const syncRes = await client.syncWebhookEndpoints(endpoints);
          if (syncRes?.limits) {
            webhookQuotaState = {
              ...webhookQuotaState,
              dailyLimit: syncRes.limits.dailyQuota,
            };
          }
          deps.notifyChange();
        } catch (err) {
          deps.log.warn('Failed to sync public webhook endpoints to relay', {
            error: err instanceof Error ? err.message : String(err),
          });
          break;
        }
      } while (webhookSyncDirty);
    })().finally(() => {
      webhookSyncPromise = undefined;
    });
    webhookSyncPromise = run;
    return run;
  }

  async function drainPendingWebhooksFromRelay(): Promise<void> {
    const client = deps.getRelayClient();
    if (client?.status !== 'online' || !relaySupportsWebhooks || webhookDrainInFlight) return;
    webhookDrainInFlight = true;
    try {
      for (let pageIdx = 0; pageIdx < 10; pageIdx++) {
        if (deps.getRelayClient() !== client || client.status !== 'online') break;
        const page = await client.fetchPendingWebhooks(20);
        if (!page) break;
        webhookQuotaState = {
          dailyUsed: page.dailyUsed,
          dailyLimit: page.dailyLimit,
          dailyResetAt: page.dailyResetAt,
          droppedSinceLastDrain: (webhookQuotaState.droppedSinceLastDrain ?? 0) + (page.droppedSinceLastDrain ?? 0),
        };
        if (page.items.length === 0) break;
        const ackIds: string[] = [];
        for (const item of page.items) {
          await openAndDispatchSealedWebhook(item, 'relay_buffered').catch(() => undefined);
          ackIds.push(item.deliveryId);
        }
        await client.ackWebhooks(ackIds);
        if (page.remaining <= 0) break;
      }
      deps.notifyChange();
    } catch (err) {
      deps.log.warn('Failed to drain pending public webhooks from relay', {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      webhookDrainInFlight = false;
    }
  }

  function deletePublicWebhook(endpointId: string): Promise<void> {
    const client = deps.getRelayClient();
    if (client?.status !== 'online' || !relaySupportsWebhooks) {
      return Promise.resolve();
    }
    return client.deleteWebhookEndpoint(endpointId).catch(() => undefined);
  }

  function handleQuotaExhausted(quota: { dailyUsed: number; dailyLimit: number; resetAt: number }): void {
    webhookQuotaState = {
      ...webhookQuotaState,
      dailyUsed: quota.dailyUsed,
      dailyLimit: quota.dailyLimit,
      dailyResetAt: quota.resetAt,
    };
    deps.onWebhookQuotaNotice?.(quota);
    deps.notifyChange();
  }

  function resetRelaySupport(): void {
    relaySupportsWebhooks = false;
  }

  return {
    getPublicWebhookRelayStatus,
    openAndDispatchSealedWebhook,
    syncPublicWebhooksToRelay,
    drainPendingWebhooksFromRelay,
    deletePublicWebhook,
    handleQuotaExhausted,
    resetRelaySupport,
  };
}

export type RemoteWebhookRelay = ReturnType<typeof createRemoteWebhookRelay>;
