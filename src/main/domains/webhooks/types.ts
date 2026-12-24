import {
  type CustomWebhookFormatSpec,
  WEBHOOK_ALLOWED_HEADERS,
  type WebhookAccessMode,
  type WebhookDeliveryLogPublic,
  type WebhookJsonFilter,
  type WebhookOfflinePolicy,
  type WebhookProviderPreset,
} from '@tidehand/remote-protocol';
import type { Data, Item, ObjectRef, WebhookPublicRelayStatus } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';

export type { WebhookPublicRelayStatus };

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

export interface WebhookDeliveryReceipt extends Item {
  id: string;
  webhookId: string;
  deliveryId: string;
  receivedAt: number;
  expiresAt: number;
}

export interface WebhookDeliveryLogRecord extends Item, WebhookDeliveryLogPublic {
  expiresAt: number;
}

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
  }) => Promise<{ runId?: string } | undefined> | Promise<void> | { runId?: string } | undefined;
  onWakeWait?: (params: {
    waitId: string;
    summary?: string;
    payload?: unknown;
    sourceLabel?: string;
    expectedBotId?: string;
    expectedSourceKind?: 'local_api' | 'webhook' | 'schedule';
    expectedSourceId?: string;
  }) => { woken: boolean; runId?: string } | undefined;
}

export const WEBHOOKS_TABLE = STORE_TABLES.inbound_webhooks;
export const WEBHOOK_QUEUE_TABLE = 'webhook_event_queue';
export const WEBHOOK_DELIVERIES_TABLE = 'webhook_deliveries';
export const WEBHOOK_DELIVERY_LOGS_TABLE = 'webhook_delivery_logs';
export const MAX_TIMESTAMP_SKEW_SECONDS = 300;
export const DELIVERY_DEDUP_TTL_MS = 7 * 24 * 60 * 60_000;
export const DELIVERY_LOG_TTL_MS = 7 * 24 * 60 * 60_000;
export const MAX_DELIVERY_LOGS_PER_WEBHOOK = 20;
export const DEFAULT_ALLOWED_HEADER_SET = new Set<string>(WEBHOOK_ALLOWED_HEADERS);
export const QUEUE_RETENTION_MS = 24 * 60 * 60_000;
export const DEFAULT_DEBOUNCE_MS = 15_000;
export const DEFAULT_COOLDOWN_SECONDS = 300;
export const DEFAULT_MAX_RUNS = 100;
export const MAX_BATCH_EVENTS = 20;
export const INLINE_PAYLOAD_SPILL_BYTES = 32_768;
export const INLINE_PREVIEW_CHARS = 4_000;
