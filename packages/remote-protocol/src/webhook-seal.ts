import { decodeBase64Url, encodeBase64Url, utf8Decode, utf8Encode } from './crypto/base64url';
import type { RemoteCryptoProvider } from './crypto/types';
import { RemoteProtocolError } from './types';

export const WEBHOOK_SEAL_INFO = utf8Encode('tidehand-webhook-seal-v1');
export const WEBHOOK_SEAL_AAD_DOMAIN = 'th-wh-v1';

/** Official Cloudflare Relay per-request body limit (256 KiB). */
export const OFFICIAL_WEBHOOK_MAX_BODY_BYTES = 256 * 1024;
/** Self-hosted Node/Docker Relay default per-request body limit (512 KiB). */
export const SELF_HOSTED_WEBHOOK_MAX_BODY_BYTES = 512 * 1024;
/** Default synchronous online host reply window before falling back to offline buffer. */
export const WEBHOOK_SYNC_REPLY_TIMEOUT_MS = 3_500;
/** Hard cap on host synchronous reply body (e.g. challenge echo or JSON status). */
export const WEBHOOK_SYNC_REPLY_MAX_BYTES = 4 * 1024;
/** Maximum total webhook endpoints allowed per host on official relay. */
export const OFFICIAL_WEBHOOK_MAX_ENDPOINTS = 16;
/** Default official relay per-host daily accepted webhook quota (UTC day). */
export const OFFICIAL_WEBHOOK_DAILY_QUOTA = 1_000;
/** Default per-host offline ciphertext inbox limits. */
export const OFFICIAL_WEBHOOK_INBOX_MAX_ITEMS = 100;
export const OFFICIAL_WEBHOOK_INBOX_MAX_BYTES = 4 * 1024 * 1024;
export const OFFICIAL_WEBHOOK_INBOX_TTL_MS = 72 * 60 * 60 * 1000;

export const MAX_WEBHOOK_FILTERED_HEADERS = 24;
export const MAX_WEBHOOK_HEADER_VALUE_CHARS = 1_024;
export const MAX_WEBHOOK_EXTRA_HEADERS = 3;
export const CUSTOM_WEBHOOK_HEADER_PATTERN = /^x-[a-z0-9-]{2,48}$/;

export type WebhookAccessMode = 'local' | 'public_relay';
export type WebhookOfflinePolicy = 'buffer_202' | 'reject_503';
export type WebhookProviderPreset =
  | 'github'
  | 'standard_webhooks'
  | 'tidehand'
  | 'header_token'
  | 'stripe'
  | 'linear'
  | 'slack'
  | 'feishu'
  | 'custom_hmac';

export const PHASE_A_WEBHOOK_PROVIDER_PRESETS: readonly WebhookProviderPreset[] = [
  'github',
  'standard_webhooks',
  'tidehand',
  'header_token',
] as const;

export const ALL_WEBHOOK_PROVIDER_PRESETS: readonly WebhookProviderPreset[] = [
  'github',
  'stripe',
  'linear',
  'slack',
  'feishu',
  'standard_webhooks',
  'tidehand',
  'header_token',
  'custom_hmac',
] as const;

export interface WebhookJsonFilter {
  /** RFC 6901 JSON Pointer into the parsed JSON body (e.g. `/action`, `/data/object/status`). */
  pointer: string;
  /** Exact primitive value to match (same JSON type). */
  value: string | number | boolean | null;
}

export interface CustomWebhookFormatSpec {
  header: string;
  algorithm?: 'sha256' | 'sha512';
  encoding?: 'hex' | 'base64';
  prefix?: string;
  separator?: string;
  key?: string;
  payloadTemplate?: '{body}' | '{timestamp}.{body}' | 'v0:{timestamp}:{body}';
  timestampHeader?: string;
  timestampParam?: string;
  toleranceSeconds?: number;
  eventHeader?: string;
  eventJsonPointer?: string;
  deliveryIdHeader?: string;
}

export type WebhookDeliveryLogOutcome =
  | 'accepted'
  | 'ping'
  | 'challenge'
  | 'deduplicated'
  | 'filtered'
  | 'throttled'
  | 'signature_invalid'
  | 'error';

export interface WebhookDeliveryLogPublic {
  id: string;
  webhookId: string;
  deliveryId?: string;
  eventType?: string;
  source: 'local' | 'relay_live' | 'relay_buffered' | 'test';
  outcome: WebhookDeliveryLogOutcome;
  httpStatus: number;
  receivedAt: number;
  summary?: string;
}

export interface InboundWebhookSummary {
  id: string;
  version: number;
  name: string;
  target: { kind: 'bot' | 'flow'; id: string };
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

export interface WebhookRelayStatusSummary {
  relayConnected: boolean;
  relayMode: 'default' | 'custom' | 'lan_only' | 'disabled';
  relayOrigin?: string;
  relaySupportsWebhooks: boolean;
  localBaseUrl?: string;
  activePublicCount: number;
  dailyUsed?: number;
  dailyLimit?: number;
  dailyResetAt?: number;
  droppedSinceLastDrain?: number;
}

export const WEBHOOK_ALLOWED_HEADERS: readonly string[] = [
  'content-type',
  'user-agent',
  // TideHand native
  'x-tidehand-signature',
  'x-tidehand-timestamp',
  'x-tidehand-delivery-id',
  'x-tidehand-event',
  // Standard Webhooks & Svix
  'webhook-id',
  'webhook-timestamp',
  'webhook-signature',
  'svix-id',
  'svix-timestamp',
  'svix-signature',
  // GitHub / Gitea / GitLab / Bitbucket
  'x-hub-signature-256',
  'x-hub-signature',
  'x-github-event',
  'x-github-delivery',
  'x-gitea-event',
  'x-gitea-delivery',
  'x-gitlab-event',
  'x-gitlab-token',
  'x-gitlab-event-uuid',
  'x-event-key',
  'x-request-uuid',
  // Stripe / Linear / Slack / Feishu / Sentry / Vercel
  'stripe-signature',
  'linear-signature',
  'linear-delivery',
  'linear-event',
  'x-slack-signature',
  'x-slack-request-timestamp',
  'x-slack-retry-num',
  'x-lark-signature',
  'x-lark-request-timestamp',
  'x-lark-request-nonce',
  'sentry-hook-signature',
  'sentry-hook-resource',
  'x-vercel-signature',
  'x-telegram-bot-api-secret-token',
] as const;

const WEBHOOK_ALLOWED_HEADER_SET = new Set<string>(WEBHOOK_ALLOWED_HEADERS);
const WEBHOOK_ALLOWED_QUERY_KEYS = new Set<string>(['waitId']);
const ALLOWED_SYNC_REPLY_STATUSES = new Set<number>([200, 202, 400, 401, 403, 413, 415]);

export interface WebhookRelayLimits {
  maxEndpoints: number;
  dailyQuota: number;
  maxBodyBytes: number;
  inboxMaxItems: number;
  inboxMaxBytes: number;
  inboxTtlMs: number;
}

export const DEFAULT_OFFICIAL_WEBHOOK_LIMITS: WebhookRelayLimits = {
  maxEndpoints: OFFICIAL_WEBHOOK_MAX_ENDPOINTS,
  dailyQuota: OFFICIAL_WEBHOOK_DAILY_QUOTA,
  maxBodyBytes: OFFICIAL_WEBHOOK_MAX_BODY_BYTES,
  inboxMaxItems: OFFICIAL_WEBHOOK_INBOX_MAX_ITEMS,
  inboxMaxBytes: OFFICIAL_WEBHOOK_INBOX_MAX_BYTES,
  inboxTtlMs: OFFICIAL_WEBHOOK_INBOX_TTL_MS,
};

export interface WebhookEndpointSyncEntry {
  endpointId: string;
  tokenHash: string;
  enabled: boolean;
  offlinePolicy: WebhookOfflinePolicy;
  maxBodyBytes?: number;
  allowSyncReply?: boolean;
  allowAuthorizationHeader?: boolean;
  extraHeaders?: string[];
}

export interface SealedWebhookPlaintext {
  v: 1;
  method: 'POST';
  query: Record<string, string>;
  headers: Record<string, string>;
  /** Exact raw request body bytes encoded as standard Base64 (never re-serialized). */
  rawBodyB64: string;
  contentType?: string;
}

export interface SealedWebhookEnvelope {
  v: 1;
  keyId: string;
  /** Ephemeral 32-byte X25519 public key (base64url). */
  epk: string;
  /** 16-byte HKDF salt (base64url). */
  salt: string;
  /** 12-byte AES-256-GCM IV (base64url). */
  iv: string;
  /** AES-256-GCM ciphertext || 16-byte authentication tag (base64url). */
  ct: string;
}

export interface WebhookSealAadFields {
  hostId: string;
  endpointId: string;
  deliveryId: string;
  relayReceivedAt: number;
  keyId: string;
}

export interface WebhookPendingDelivery {
  deliveryId: string;
  endpointId: string;
  relayReceivedAt: number;
  sealed: SealedWebhookEnvelope;
}

export interface WebhookSyncReply {
  deliveryId: string;
  status: number;
  contentType?: string;
  body?: string;
}

export function buildWebhookSealAad(fields: WebhookSealAadFields): Uint8Array {
  return utf8Encode(
    JSON.stringify([
      WEBHOOK_SEAL_AAD_DOMAIN,
      fields.hostId,
      fields.endpointId,
      fields.deliveryId,
      fields.relayReceivedAt,
      fields.keyId,
    ]),
  );
}

/** Encodes raw bytes to standard RFC 4648 base64 (safe in both Node and Cloudflare Workers). */
export function encodeStandardBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/** Decodes standard RFC 4648 base64 back into exact raw bytes. */
export function decodeStandardBase64(value: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(value, 'base64'));
  }
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Filters inbound HTTP headers strictly against the curated allowlist so cookies,
 * proxy internals, and arbitrary spoofed headers never enter sealed envelopes.
 */
export function filterWebhookHeaders(
  input: Iterable<[string, string]> | Record<string, string | string[] | undefined>,
  options: { allowAuthorization?: boolean; extraHeaders?: readonly string[] } = {},
): Record<string, string> {
  const allowed = new Set<string>(WEBHOOK_ALLOWED_HEADER_SET);
  if (options.allowAuthorization) allowed.add('authorization');
  if (options.extraHeaders) {
    for (const h of options.extraHeaders.slice(0, MAX_WEBHOOK_EXTRA_HEADERS)) {
      const lower = h.trim().toLowerCase();
      if (CUSTOM_WEBHOOK_HEADER_PATTERN.test(lower)) allowed.add(lower);
    }
  }

  const out: Record<string, string> = {};
  let count = 0;

  const pushEntry = (rawKey: string, rawVal: string | string[] | undefined) => {
    if (count >= MAX_WEBHOOK_FILTERED_HEADERS) return;
    const key = rawKey.trim().toLowerCase();
    if (!allowed.has(key) || rawVal === undefined) return;
    const joined = Array.isArray(rawVal) ? rawVal.join(', ') : rawVal;
    const trimmed = joined.trim();
    if (!trimmed) return;
    if (!(key in out)) count++;
    out[key] = trimmed.slice(0, MAX_WEBHOOK_HEADER_VALUE_CHARS);
  };

  if (Symbol.iterator in Object(input)) {
    for (const [k, v] of input as Iterable<[string, string]>) {
      pushEntry(k, v);
    }
  } else {
    for (const [k, v] of Object.entries(input as Record<string, string | string[] | undefined>)) {
      pushEntry(k, v);
    }
  }
  return out;
}

/** Filters inbound URL query parameters strictly to safe allowlisted keys (e.g. `waitId`). */
export function filterWebhookQuery(searchParams: URLSearchParams): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of WEBHOOK_ALLOWED_QUERY_KEYS) {
    const val = searchParams.get(key)?.trim();
    if (val) out[key] = val.slice(0, 200);
  }
  return out;
}

export function isValidSealedWebhookEnvelope(raw: unknown): raw is SealedWebhookEnvelope {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const e = raw as Partial<SealedWebhookEnvelope>;
  return (
    e.v === 1 &&
    typeof e.keyId === 'string' &&
    e.keyId.length >= 6 &&
    e.keyId.length <= 32 &&
    typeof e.epk === 'string' &&
    e.epk.length >= 42 &&
    e.epk.length <= 48 &&
    typeof e.salt === 'string' &&
    e.salt.length >= 20 &&
    e.salt.length <= 32 &&
    typeof e.iv === 'string' &&
    e.iv.length >= 16 &&
    e.iv.length <= 24 &&
    typeof e.ct === 'string' &&
    e.ct.length >= 22
  );
}

const ALLOWED_SYNC_REPLY_CONTENT_TYPES = new Set([
  'application/json',
  'application/json; charset=utf-8',
  'text/plain',
  'text/plain; charset=utf-8',
]);

/** Validates a bounded synchronous host reply frame sent over Relay WSS. */
export function validateWebhookSyncReply(raw: unknown): WebhookSyncReply | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const deliveryId = typeof r.deliveryId === 'string' ? r.deliveryId.trim() : '';
  const status = typeof r.status === 'number' && Number.isSafeInteger(r.status) ? r.status : 0;
  if (!deliveryId || deliveryId.length > 160 || !ALLOWED_SYNC_REPLY_STATUSES.has(status)) {
    return null;
  }
  let contentType: string | undefined;
  if (typeof r.contentType === 'string' && r.contentType.trim()) {
    const cleaned = r.contentType.trim();
    if (cleaned.length > 120 || /[\r\n]/.test(cleaned)) return null;
    const normalized = cleaned.toLowerCase().replace(/\s*;\s*/g, '; ');
    if (!ALLOWED_SYNC_REPLY_CONTENT_TYPES.has(normalized)) return null;
    contentType = normalized;
  }
  let body: string | undefined;
  if (typeof r.body === 'string') {
    if (utf8Encode(r.body).byteLength > WEBHOOK_SYNC_REPLY_MAX_BYTES) return null;
    body = r.body;
  }
  return {
    deliveryId,
    status,
    ...(contentType ? { contentType } : {}),
    ...(body !== undefined ? { body } : {}),
  };
}

/**
 * Synchronous X25519 + HKDF-SHA256 + AES-256-GCM envelope sealer used by the
 * Node self-hosted relay and unit tests.
 */
export function sealWebhookEnvelope(
  crypto: RemoteCryptoProvider,
  hostSealPubKey: Uint8Array,
  aadFields: WebhookSealAadFields,
  payload: Omit<SealedWebhookPlaintext, 'v'>,
): SealedWebhookEnvelope {
  if (hostSealPubKey.byteLength !== 32) {
    throw new RemoteProtocolError('INVALID_INPUT');
  }
  const ephPriv = crypto.randomBytes(32);
  const ephPub = crypto.x25519PublicKey(ephPriv);
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const shared = crypto.x25519SharedSecret(ephPriv, hostSealPubKey);
  const key = crypto.hkdfSha256(shared, salt, WEBHOOK_SEAL_INFO, 32);
  try {
    const normalized: SealedWebhookPlaintext = { v: 1, ...payload };
    const plaintext = utf8Encode(JSON.stringify(normalized));
    const aad = buildWebhookSealAad(aadFields);
    const ct = crypto.aes256GcmEncrypt(key, iv, plaintext, aad);
    return {
      v: 1,
      keyId: aadFields.keyId,
      epk: encodeBase64Url(ephPub),
      salt: encodeBase64Url(salt),
      iv: encodeBase64Url(iv),
      ct: encodeBase64Url(ct),
    };
  } finally {
    ephPriv.fill(0);
    shared.fill(0);
    key.fill(0);
  }
}

/**
 * Opens an edge-sealed webhook envelope inside the Mac host using the host's
 * persistent X25519 sealing private key (stored in OS Keychain).
 */
export function openWebhookEnvelope(
  crypto: RemoteCryptoProvider,
  hostSealPrivKey: Uint8Array,
  aadFields: WebhookSealAadFields,
  envelope: SealedWebhookEnvelope,
): SealedWebhookPlaintext {
  if (hostSealPrivKey.byteLength !== 32 || !isValidSealedWebhookEnvelope(envelope)) {
    throw new RemoteProtocolError('E2EE_DECRYPT_FAILED');
  }
  if (envelope.keyId !== aadFields.keyId) {
    throw new RemoteProtocolError('E2EE_KEY_ROTATION_REQUIRED');
  }
  const epk = decodeBase64Url(envelope.epk);
  const salt = decodeBase64Url(envelope.salt);
  const iv = decodeBase64Url(envelope.iv);
  const ct = decodeBase64Url(envelope.ct);
  if (!epk || epk.byteLength !== 32 || !salt || salt.byteLength !== 16 || !iv || iv.byteLength !== 12 || !ct) {
    throw new RemoteProtocolError('E2EE_DECRYPT_FAILED');
  }
  const shared = crypto.x25519SharedSecret(hostSealPrivKey, epk);
  const key = crypto.hkdfSha256(shared, salt, WEBHOOK_SEAL_INFO, 32);
  try {
    const aad = buildWebhookSealAad(aadFields);
    const plain = crypto.aes256GcmDecrypt(key, iv, ct, aad);
    const parsed = JSON.parse(utf8Decode(plain)) as Partial<SealedWebhookPlaintext>;
    if (
      !parsed ||
      parsed.v !== 1 ||
      parsed.method !== 'POST' ||
      typeof parsed.rawBodyB64 !== 'string' ||
      !parsed.headers ||
      typeof parsed.headers !== 'object' ||
      !parsed.query ||
      typeof parsed.query !== 'object'
    ) {
      throw new RemoteProtocolError('E2EE_DECRYPT_FAILED');
    }
    return parsed as SealedWebhookPlaintext;
  } catch (err) {
    if (err instanceof RemoteProtocolError) throw err;
    throw new RemoteProtocolError('E2EE_DECRYPT_FAILED');
  } finally {
    shared.fill(0);
    key.fill(0);
  }
}

interface WebCryptoSubtleLike {
  importKey(...args: unknown[]): Promise<unknown>;
  generateKey(...args: unknown[]): Promise<{ publicKey: unknown; privateKey: unknown }>;
  exportKey(...args: unknown[]): Promise<ArrayBuffer>;
  deriveBits(...args: unknown[]): Promise<ArrayBuffer>;
  deriveKey(...args: unknown[]): Promise<unknown>;
  encrypt(...args: unknown[]): Promise<ArrayBuffer>;
}

interface WebCryptoLike {
  subtle: WebCryptoSubtleLike;
  getRandomValues<T extends ArrayBufferView>(array: T): T;
}

/**
 * Pure WebCrypto (`crypto.subtle`) X25519 + HKDF-SHA256 + AES-256-GCM envelope
 * sealer with zero third-party dependencies for Cloudflare Workers Durable Objects.
 * Bit-for-bit interoperable with `openWebhookEnvelope(nodeCryptoProvider, ...)`.
 */
export async function sealWebhookEnvelopeWebCrypto(
  hostSealPubKey: Uint8Array,
  aadFields: WebhookSealAadFields,
  payload: Omit<SealedWebhookPlaintext, 'v'>,
): Promise<SealedWebhookEnvelope> {
  if (hostSealPubKey.byteLength !== 32) {
    throw new RemoteProtocolError('INVALID_INPUT');
  }
  const webCrypto = (globalThis as unknown as { crypto?: WebCryptoLike }).crypto;
  if (!webCrypto?.subtle) {
    throw new RemoteProtocolError('E2EE_DECRYPT_FAILED');
  }
  const subtle = webCrypto.subtle;
  const hostPub = await subtle.importKey('raw', hostSealPubKey, { name: 'X25519' }, false, []);
  const ephPair = await subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
  const ephPubRaw = new Uint8Array(await subtle.exportKey('raw', ephPair.publicKey));
  const sharedBits = await subtle.deriveBits({ name: 'X25519', public: hostPub }, ephPair.privateKey, 256);

  const salt = new Uint8Array(16);
  const iv = new Uint8Array(12);
  webCrypto.getRandomValues(salt);
  webCrypto.getRandomValues(iv);

  const hkdfKey = await subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
  const aesKey = await subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: WEBHOOK_SEAL_INFO },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );

  const normalized: SealedWebhookPlaintext = { v: 1, ...payload };
  const plaintext = utf8Encode(JSON.stringify(normalized));
  const aad = buildWebhookSealAad(aadFields);
  const ctBuf = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 }, aesKey, plaintext);
  return {
    v: 1,
    keyId: aadFields.keyId,
    epk: encodeBase64Url(ephPubRaw),
    salt: encodeBase64Url(salt),
    iv: encodeBase64Url(iv),
    ct: encodeBase64Url(new Uint8Array(ctBuf)),
  };
}
