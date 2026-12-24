import type { WebhookEndpointSyncEntry } from '@tidehand/remote-protocol';
import { HostError, type Data, type Execution, type Handlers, type Store } from '../../shared/host';
import type { PrincipalAclPolicy } from '../remote/acl';
import { bool, id, optionalText, text } from './common';
import type { DomainSecrets } from './mcp';
import { parseWebhookJsonFilters } from './webhook-filters';
import { parseCustomWebhookFormat } from './webhook-verifiers';
import {
  buildPublicEndpointSyncEntries,
  buildTestDeliveryRequest,
  generateWebhookSecret,
  mintPublicIngressToken,
  normalizeAccessMode,
  normalizeCustomHeaderName,
  normalizeOfflinePolicy,
  normalizeProviderPreset,
  signStandardWebhookPayload,
  signWebhookPayload,
  toPublicWebhook,
  verifyWebhookSignature,
} from './webhooks/crypto-and-normalize';
import { createWebhookDeliveryController } from './webhooks/delivery';
import {
  executeWebhookTool,
  WEBHOOK_CREATE_SPEC,
  WEBHOOK_LIST_SPEC,
  WEBHOOK_SET_ENABLED_SPEC,
  WEBHOOK_TOOL_NAMES,
  WEBHOOK_TOOL_SPECS,
  webhookCreateSchema,
  webhookListSchema,
  webhookSetEnabledSchema,
} from './webhooks/tools';
import {
  DEFAULT_COOLDOWN_SECONDS,
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_MAX_RUNS,
  WEBHOOK_DELIVERIES_TABLE,
  WEBHOOK_DELIVERY_LOGS_TABLE,
  WEBHOOK_QUEUE_TABLE,
  WEBHOOKS_TABLE,
  type InboundWebhookPublic,
  type InboundWebhookRecord,
  type WebhookDeliveryLogRecord,
  type WebhookDeliveryReceipt,
  type WebhookDispatchHook,
  type WebhookPublicRelayStatus,
  type WebhookQueuedEventRecord,
} from './webhooks/types';

export {
  signStandardWebhookPayload,
  signWebhookPayload,
  verifyWebhookSignature,
  WEBHOOK_CREATE_SPEC,
  WEBHOOK_LIST_SPEC,
  WEBHOOK_SET_ENABLED_SPEC,
  WEBHOOK_TOOL_NAMES,
  WEBHOOK_TOOL_SPECS,
  webhookCreateSchema,
  webhookListSchema,
  webhookSetEnabledSchema,
  type InboundWebhookPublic,
  type InboundWebhookRecord,
  type WebhookDispatchHook,
  type WebhookPublicRelayStatus,
  type WebhookQueuedEventRecord,
};

export function createInboundWebhooks(
  store: Store,
  secrets: DomainSecrets | undefined,
  hooks: WebhookDispatchHook = {},
) {
  const nowFn = hooks.now ?? Date.now;
  const debounceMs = hooks.debounceMs ?? DEFAULT_DEBOUNCE_MS;

  function currentRelayStatus(): WebhookPublicRelayStatus | undefined {
    return hooks.getPublicRelayStatus?.();
  }

  function projectPublic(row: InboundWebhookRecord): InboundWebhookPublic {
    return toPublicWebhook(row, currentRelayStatus());
  }

  function listPublicEndpointSyncEntries(): WebhookEndpointSyncEntry[] {
    return buildPublicEndpointSyncEntries(store.list<InboundWebhookRecord>(WEBHOOKS_TABLE));
  }

  function get(webhookId: string): InboundWebhookRecord {
    const row = store.get<InboundWebhookRecord>(WEBHOOKS_TABLE, webhookId);
    if (!row) throw new HostError('WEBHOOK_NOT_FOUND');
    return row;
  }

  const delivery = createWebhookDeliveryController({
    store,
    secrets,
    hooks,
    get,
    projectPublic,
    nowFn,
    debounceMs,
  });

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
    const signingSecret = providedSecret ?? generateWebhookSecret();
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
      const minted = await mintPublicIngressToken(hooks.getHostId);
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

    'webhooks.listDeliveries': (input) => delivery.listDeliveries(input),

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
        const minted = await mintPublicIngressToken(hooks.getHostId);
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
      const signingSecret = generateWebhookSecret();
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
      const minted = await mintPublicIngressToken(hooks.getHostId);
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
      const { rawBody, headers, deliveryId, eventType } = buildTestDeliveryRequest({
        webhook: existing,
        secret,
        nowMs: nowFn(),
      });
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
      delivery.clearTimer(existing.id);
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

    'webhooks.dispatchInbound': async (input) => delivery.dispatchInbound(input),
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
    return executeWebhookTool(
      {
        store,
        get,
        projectPublic,
        createWebhookRecord,
        setEnabled: (input) => handlers['webhooks.setEnabled'](input),
      },
      deps,
    );
  }

  async function deleteForBot(botId: string): Promise<void> {
    const owned = store
      .list<InboundWebhookRecord>(WEBHOOKS_TABLE)
      .filter((row) => row.target.kind === 'bot' && row.target.id === botId);
    const ownedIds = new Set(owned.map((w) => w.id));
    for (const w of owned) {
      delivery.clearTimer(w.id);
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
    flushWebhookQueue: delivery.flushWebhookQueue,
    flushAllDueQueues: delivery.flushAllDueQueues,
    deleteForBot,
    close: delivery.close,
    executeTool,
  };
}
