import { decodeBase64Url, encodeBase64Url, utf8Decode, utf8Encode } from './crypto/base64url';
import type { RemoteCryptoProvider } from './crypto/types';
import type { SealedPushEnvelope } from './push-seal';
import { REMOTE_PROTOCOL_VERSION, RemoteProtocolError } from './types';

/**
 * Exact canonical keepalive frames used by both Node and Cloudflare Durable
 * Objects WebSocket Hibernation (`setWebSocketAutoResponse`).
 * Key order and whitespace are intentionally fixed so Cloudflare's edge can
 * reply without waking the Durable Object isolate.
 */
export const RELAY_PING_FRAME = '{"v":1,"kind":"ping"}';
export const RELAY_PONG_FRAME = '{"v":1,"kind":"pong"}';

export const RELAY_HOST_ID_PATTERN = /^[A-Za-z0-9._-]{4,128}$/;
export const RELAY_TOKEN_HASH_PATTERN = /^[a-f0-9]{64}$/;
export const RELAY_REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,320}$/;

const HOST_TOKEN_PREFIX = 'th_h1';
const DEVICE_TOKEN_PREFIX = 'th_d1';
const REQUEST_ID_PREFIX = 'r1';
const WEBHOOK_TOKEN_PREFIX = 'th_wh1';
const KEY_32_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const SIG_64_PATTERN = /^[A-Za-z0-9_-]{86}$/;
const SEAL_KEY_ID_PATTERN = /^[A-Za-z0-9_-]{6,32}$/;

export const HOST_REGISTER_PROOF_DOMAIN = 'th-host-register/1';
export const HOST_REGISTER_MAX_SKEW_MS = 5 * 60 * 1000;
export const WEBHOOK_SEAL_KEY_PROOF_DOMAIN = 'th-webhook-seal-key/1';

export const MAX_ADMIT_BATCH_PEERS = 32;
export const MAX_SEALED_PUSH_JSON_BYTES = 3_600;
export const FORBIDDEN_PUSH_PLAINTEXT_FIELDS = ['title', 'body', 'text', 'message', 'summary'] as const;

export const RELAY_PROTOCOL_CAPABILITIES = [
  'static-ping-v1',
  'admit-batch-v1',
  'register-proof-v1',
  'push-sealed-v1',
  'desktop-peer-v1',
  'webhook-ingress-v1',
] as const;

/** Additional capabilities advertised by the Node self-hosted relay. */
export const SELF_HOSTED_RELAY_CAPABILITIES = ['spki-pin-v1', 'register-secret-v1'] as const;

/** Baseline capabilities expected on current self-hosted and official relays. */
export const RECOMMENDED_RELAY_CAPABILITIES = ['static-ping-v1', 'admit-batch-v1', 'register-proof-v1'] as const;

export type RelayEnvironment = 'production' | 'staging';

export const OFFICIAL_RELAY_URLS: Readonly<Record<RelayEnvironment, string>> = {
  production: 'https://relay.tidehand.app',
  staging: 'https://relay-staging.tidehand.app',
};

export const OFFICIAL_PUSH_PROXY_URLS: Readonly<Record<RelayEnvironment, string>> = {
  production: 'https://push.tidehand.app',
  staging: 'https://push-staging.tidehand.app',
};

export function isRelayEnvironment(value: unknown): value is RelayEnvironment {
  return value === 'production' || value === 'staging';
}

export function resolveOfficialRelayUrl(env: RelayEnvironment): string {
  return OFFICIAL_RELAY_URLS[env];
}

export function resolveOfficialPushProxyUrl(env: RelayEnvironment): string {
  return OFFICIAL_PUSH_PROXY_URLS[env];
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

/**
 * Validates and normalizes a relay base URL to a canonical `https://host` (or
 * loopback `http://host`) origin. Rejects public cleartext `http:`/`ws:` URLs,
 * embedded credentials, and malformed inputs (M17 §3.1).
 */
export function validateRelayBaseUrl(rawUrl: string, options: { allowLoopbackHttp?: boolean } = {}): string {
  const allowLoopbackHttp = options.allowLoopbackHttp !== false;
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new RemoteProtocolError('INVALID_RELAY_URL');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new RemoteProtocolError('INVALID_RELAY_URL');
  }
  if (parsed.username || parsed.password) {
    throw new RemoteProtocolError('INVALID_RELAY_URL');
  }
  if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
  else if (parsed.protocol === 'ws:') parsed.protocol = 'http:';

  const loopback = isLoopbackHostname(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(allowLoopbackHttp && parsed.protocol === 'http:' && loopback)) {
    throw new RemoteProtocolError('INVALID_RELAY_URL');
  }
  return `${parsed.protocol}//${parsed.host}`;
}

export type RelayTlsMode = 'none' | 'external' | 'auto_self_signed';

export type RelayInfoCompatibilityResult =
  | {
      compatible: true;
      protocolVersion: number;
      product: string;
      runtime?: string;
      capabilities: string[];
      missingRecommendedCapabilities: string[];
      upgradeRecommended: boolean;
      registrationSecretRequired: boolean;
      tlsMode?: RelayTlsMode;
    }
  | {
      compatible: false;
      code: 'PROTOCOL_VERSION_MISMATCH';
      expectedProtocolVersion: number;
      actualProtocolVersion?: number;
    };

/**
 * Evaluates `/v1/info` metadata returned by an official or self-hosted relay.
 * Missing newer capabilities degrade gracefully while flagging an upgrade hint
 * so official app releases never hard-break older self-hosted Docker relays (M17 §3.2).
 */
export function evaluateRelayInfoCompatibility(
  raw: unknown,
  expectedProtocolVersion: number = REMOTE_PROTOCOL_VERSION,
): RelayInfoCompatibilityResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      compatible: false,
      code: 'PROTOCOL_VERSION_MISMATCH',
      expectedProtocolVersion,
    };
  }
  const body = raw as Record<string, unknown>;
  const actualProtocolVersion =
    typeof body.protocolVersion === 'number' && Number.isSafeInteger(body.protocolVersion)
      ? body.protocolVersion
      : undefined;
  if (body.ok !== true || actualProtocolVersion !== expectedProtocolVersion) {
    return {
      compatible: false,
      code: 'PROTOCOL_VERSION_MISMATCH',
      expectedProtocolVersion,
      ...(actualProtocolVersion !== undefined ? { actualProtocolVersion } : {}),
    };
  }
  const product = typeof body.product === 'string' && body.product.trim() ? body.product.trim() : 'TideHand-Relay';
  const runtime = typeof body.runtime === 'string' && body.runtime.trim() ? body.runtime.trim() : undefined;
  const capabilities = Array.isArray(body.capabilities)
    ? body.capabilities.filter((cap): cap is string => typeof cap === 'string' && cap.length > 0 && cap.length <= 64)
    : [];
  const capSet = new Set(capabilities);
  const missingRecommendedCapabilities = RECOMMENDED_RELAY_CAPABILITIES.filter((cap) => !capSet.has(cap));
  const registrationSecretRequired = body.registrationSecretRequired === true;
  const tlsMode: RelayTlsMode | undefined =
    body.tlsMode === 'none' || body.tlsMode === 'external' || body.tlsMode === 'auto_self_signed'
      ? body.tlsMode
      : undefined;
  return {
    compatible: true,
    protocolVersion: actualProtocolVersion,
    product,
    ...(runtime ? { runtime } : {}),
    capabilities,
    missingRecommendedCapabilities,
    upgradeRecommended: missingRecommendedCapabilities.length > 0,
    registrationSecretRequired,
    ...(tlsMode ? { tlsMode } : {}),
  };
}

function normalizeHttpOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
    else if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return `${parsed.protocol}//${parsed.host.toLowerCase()}`;
  } catch {
    return null;
  }
}

/** Returns true when `rawUrl` points to either official TideHand relay host. */
export function isOfficialRelayUrl(rawUrl: string): boolean {
  const normalized = normalizeHttpOrigin(rawUrl);
  return normalized === OFFICIAL_RELAY_URLS.production || normalized === OFFICIAL_RELAY_URLS.staging;
}

/**
 * Remaps official TideHand relay URLs to the selected test-build environment
 * while leaving user self-hosted custom relay URLs strictly untouched.
 */
export function remapOfficialRelayUrl(rawUrl: string, targetEnv: RelayEnvironment): string {
  if (!rawUrl.trim()) return rawUrl;
  return isOfficialRelayUrl(rawUrl) ? OFFICIAL_RELAY_URLS[targetEnv] : rawUrl;
}

export interface HostRegistrationProof {
  hostPubKey: string;
  ts: number;
  sig: string;
}

export type ApnsEnvironment = 'production' | 'development';

export type PushDispatchOutcome = 'sent' | 'gone' | 'rejected' | 'unavailable' | 'unconfigured';

export interface PushDispatchResponse {
  accepted: boolean;
  forwarded: boolean;
  unregistered?: boolean;
  outcome?: PushDispatchOutcome;
}

export interface ValidatedPushDispatchInput {
  deviceId: string;
  platform: 'ios' | 'android';
  pushToken: string;
  collapseId: string;
  sealedPayload: SealedPushEnvelope;
  apnsEnvironment?: ApnsEnvironment;
}

export type PushDispatchValidationResult =
  | { ok: true; value: ValidatedPushDispatchInput }
  | { ok: false; code: 'PLAINTEXT_PUSH_REJECTED' | 'PAYLOAD_TOO_LARGE' | 'INVALID_INPUT' };

export function isValidRelayHostId(value: unknown): value is string {
  return typeof value === 'string' && RELAY_HOST_ID_PATTERN.test(value);
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Formats an opaque self-routing relay token whose middle segment encodes
 * `hostId` in base64url so stateless edge Workers can shard to `DO(hostId)`
 * with zero external database lookup, while Node relays treat it opaquely.
 */
export function formatSelfRoutingToken(role: 'host' | 'device', hostId: string, randomSuffix: string): string {
  const prefix = role === 'host' ? HOST_TOKEN_PREFIX : DEVICE_TOKEN_PREFIX;
  const encodedHost = encodeBase64Url(utf8Encode(hostId));
  return `${prefix}.${encodedHost}.${randomSuffix}`;
}

/**
 * Extracts routing metadata from a self-routing token without authenticating it.
 * Callers MUST still verify the full token's SHA-256 hash inside the target DO.
 */
export function parseSelfRoutingToken(rawToken: string): { role: 'host' | 'device'; hostId: string } | null {
  const parts = rawToken.split('.');
  if (parts.length !== 3) return null;
  const [prefix, encodedHost, secret] = parts;
  if (!encodedHost || !secret || secret.length < 16 || secret.length > 128) return null;
  const role = prefix === HOST_TOKEN_PREFIX ? 'host' : prefix === DEVICE_TOKEN_PREFIX ? 'device' : null;
  if (!role) return null;
  const hostBytes = decodeBase64Url(encodedHost);
  if (!hostBytes || hostBytes.byteLength < 4 || hostBytes.byteLength > 128) return null;
  const hostId = utf8Decode(hostBytes);
  if (!isValidRelayHostId(hostId)) return null;
  return { role, hostId };
}

/**
 * Formats a self-routing pairing request ID (`r1_<utf8Hex(hostId)>_<randHex>`)
 * compatible with `[A-Za-z0-9_-]+` URL constraints even when `hostId` contains
 * hyphens, underscores, or dots.
 */
export function formatSelfRoutingRequestId(hostId: string, randomHex: string): string {
  const hostHex = bytesToHex(utf8Encode(hostId));
  return `${REQUEST_ID_PREFIX}_${hostHex}_${randomHex}`;
}

/** Extracts `hostId` from a self-routing pairing request ID, or returns null. */
export function parseSelfRoutingRequestId(requestId: string): string | null {
  const match = /^r1_([0-9a-f]{8,256})_([0-9a-f]{16,64})$/.exec(requestId);
  if (!match) return null;
  const hostBytes = hexToBytes(match[1]!);
  if (!hostBytes) return null;
  const hostId = utf8Decode(hostBytes);
  return isValidRelayHostId(hostId) ? hostId : null;
}

/**
 * Formats an opaque self-routing public webhook ingress token
 * (`th_wh1_<utf8Hex(hostId)>_<randomSecret>`) using strictly `[A-Za-z0-9_-]`
 * so edge Workers can O(1)-shard directly to `DO(hostId)` with zero DB lookups
 * while remaining compatible with all external SaaS URL validators.
 */
export function formatSelfRoutingWebhookToken(hostId: string, randomSecret: string): string {
  if (!isValidRelayHostId(hostId) || !/^[A-Za-z0-9_-]{24,64}$/.test(randomSecret)) {
    throw new RemoteProtocolError('INVALID_INPUT');
  }
  const hostHex = bytesToHex(utf8Encode(hostId));
  return `${WEBHOOK_TOKEN_PREFIX}_${hostHex}_${randomSecret}`;
}

/**
 * Extracts routing `hostId` from a public webhook ingress token without
 * authenticating it. The target DO MUST still verify `sha256(fullToken)` via
 * constant-time comparison against registered active endpoints.
 */
export function parseSelfRoutingWebhookToken(token: string): { hostId: string; secret: string } | null {
  const match = /^th_wh1_([0-9a-f]{8,256})_([A-Za-z0-9_-]{24,64})$/.exec(token);
  if (!match) return null;
  const hostBytes = hexToBytes(match[1]!);
  if (!hostBytes) return null;
  const hostId = utf8Decode(hostBytes);
  if (!isValidRelayHostId(hostId)) return null;
  return { hostId, secret: match[2]! };
}

/** Builds a canonical public webhook ingress URL for a given relay base origin and token. */
export function buildPublicWebhookUrl(relayHttpUrl: string, ingressToken: string): string {
  const base = validateRelayBaseUrl(relayHttpUrl, { allowLoopbackHttp: true });
  if (!parseSelfRoutingWebhookToken(ingressToken)) {
    throw new RemoteProtocolError('INVALID_INPUT');
  }
  return `${base}/v1/wh/${ingressToken}`;
}

export interface WebhookSealKeyProof {
  sealPubKey: string;
  keyId: string;
  hostPubKey: string;
  ts: number;
  sig: string;
}

/** Canonical signing bytes binding a host's Ed25519 identity to its X25519 webhook sealing public key. */
export function webhookSealKeySigningBytes(
  hostId: string,
  sealPubKey: string,
  keyId: string,
  hostPubKey: string,
  ts: number,
): Uint8Array {
  return utf8Encode(JSON.stringify([WEBHOOK_SEAL_KEY_PROOF_DOMAIN, hostId, sealPubKey, keyId, hostPubKey, ts]));
}

/** Signs a webhook sealing public key registration using the Mac host's persistent Ed25519 seed. */
export function signWebhookSealKeyRegistration(
  crypto: RemoteCryptoProvider,
  hostSeed: Uint8Array,
  fields: { hostId: string; hostPubKey: string; sealPubKey: string; keyId: string; ts: number },
): WebhookSealKeyProof {
  const sig = encodeBase64Url(
    crypto.ed25519Sign(
      hostSeed,
      webhookSealKeySigningBytes(fields.hostId, fields.sealPubKey, fields.keyId, fields.hostPubKey, fields.ts),
    ),
  );
  return {
    sealPubKey: fields.sealPubKey,
    keyId: fields.keyId,
    hostPubKey: fields.hostPubKey,
    ts: fields.ts,
    sig,
  };
}

/** Structural and timestamp validation shared between Node and WebCrypto verifiers. */
export function parseWebhookSealKeyRegistration(
  raw: unknown,
  nowMs: number = Date.now(),
): {
  sealPubKey: string;
  sealPubKeyBytes: Uint8Array;
  keyId: string;
  hostPubKey: string;
  hostPubKeyBytes: Uint8Array;
  ts: number;
  sigBytes: Uint8Array;
} | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Partial<WebhookSealKeyProof>;
  if (
    typeof record.sealPubKey !== 'string' ||
    !KEY_32_PATTERN.test(record.sealPubKey) ||
    typeof record.keyId !== 'string' ||
    !SEAL_KEY_ID_PATTERN.test(record.keyId) ||
    typeof record.hostPubKey !== 'string' ||
    !KEY_32_PATTERN.test(record.hostPubKey) ||
    typeof record.ts !== 'number' ||
    !Number.isSafeInteger(record.ts) ||
    Math.abs(nowMs - record.ts) > HOST_REGISTER_MAX_SKEW_MS ||
    typeof record.sig !== 'string' ||
    !SIG_64_PATTERN.test(record.sig)
  ) {
    return null;
  }
  const sealPubKeyBytes = decodeBase64Url(record.sealPubKey);
  const hostPubKeyBytes = decodeBase64Url(record.hostPubKey);
  const sigBytes = decodeBase64Url(record.sig);
  if (
    !sealPubKeyBytes ||
    sealPubKeyBytes.byteLength !== 32 ||
    !hostPubKeyBytes ||
    hostPubKeyBytes.byteLength !== 32 ||
    !sigBytes ||
    sigBytes.byteLength !== 64
  ) {
    return null;
  }
  return {
    sealPubKey: record.sealPubKey,
    sealPubKeyBytes,
    keyId: record.keyId,
    hostPubKey: record.hostPubKey,
    hostPubKeyBytes,
    ts: record.ts,
    sigBytes,
  };
}

/** Synchronous Ed25519 verifier for Node self-hosted relays and tests. */
export function verifyWebhookSealKeyRegistration(
  crypto: RemoteCryptoProvider,
  hostId: string,
  raw: unknown,
  nowMs: number = Date.now(),
): { sealPubKey: string; keyId: string; hostPubKey: string; ts: number } | null {
  const parsed = parseWebhookSealKeyRegistration(raw, nowMs);
  if (!parsed) return null;
  const ok = crypto.ed25519Verify(
    parsed.hostPubKeyBytes,
    webhookSealKeySigningBytes(hostId, parsed.sealPubKey, parsed.keyId, parsed.hostPubKey, parsed.ts),
    parsed.sigBytes,
  );
  return ok
    ? { sealPubKey: parsed.sealPubKey, keyId: parsed.keyId, hostPubKey: parsed.hostPubKey, ts: parsed.ts }
    : null;
}

/** Canonical signing payload proving Ed25519 ownership during host registration. */
export function hostRegisterSigningBytes(hostId: string, hostPubKey: string, ts: number): Uint8Array {
  return utf8Encode(JSON.stringify([HOST_REGISTER_PROOF_DOMAIN, hostId, hostPubKey, ts]));
}

/** Signs a host registration proof using the Mac host's persistent Ed25519 seed. */
export function signHostRegistration(
  crypto: RemoteCryptoProvider,
  hostSeed: Uint8Array,
  fields: { hostId: string; hostPubKey: string; ts: number },
): HostRegistrationProof {
  const sig = encodeBase64Url(
    crypto.ed25519Sign(hostSeed, hostRegisterSigningBytes(fields.hostId, fields.hostPubKey, fields.ts)),
  );
  return { hostPubKey: fields.hostPubKey, ts: fields.ts, sig };
}

/** Structural + timestamp validation shared between Node and WebCrypto verifiers. */
export function parseHostRegistrationProof(
  raw: unknown,
  nowMs: number = Date.now(),
): { hostPubKey: string; pubKeyBytes: Uint8Array; ts: number; sigBytes: Uint8Array } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Partial<HostRegistrationProof>;
  if (
    typeof record.hostPubKey !== 'string' ||
    !KEY_32_PATTERN.test(record.hostPubKey) ||
    typeof record.ts !== 'number' ||
    !Number.isSafeInteger(record.ts) ||
    Math.abs(nowMs - record.ts) > HOST_REGISTER_MAX_SKEW_MS ||
    typeof record.sig !== 'string' ||
    !SIG_64_PATTERN.test(record.sig)
  ) {
    return null;
  }
  const pubKeyBytes = decodeBase64Url(record.hostPubKey);
  const sigBytes = decodeBase64Url(record.sig);
  if (!pubKeyBytes || pubKeyBytes.byteLength !== 32 || !sigBytes || sigBytes.byteLength !== 64) {
    return null;
  }
  return { hostPubKey: record.hostPubKey, pubKeyBytes, ts: record.ts, sigBytes };
}

/** Verifies an Ed25519 host registration proof using a synchronous crypto provider. */
export function verifyHostRegistrationProof(
  crypto: RemoteCryptoProvider,
  hostId: string,
  raw: unknown,
  nowMs: number = Date.now(),
): { hostPubKey: string; ts: number } | null {
  const parsed = parseHostRegistrationProof(raw, nowMs);
  if (!parsed) return null;
  const ok = crypto.ed25519Verify(
    parsed.pubKeyBytes,
    hostRegisterSigningBytes(hostId, parsed.hostPubKey, parsed.ts),
    parsed.sigBytes,
  );
  return ok ? { hostPubKey: parsed.hostPubKey, ts: parsed.ts } : null;
}

/**
 * Validates a zero-knowledge sealed push dispatch body identically across the
 * Node self-hosted relay and Cloudflare Workers official relay (AC-M14-2).
 */
export function validatePushDispatchBody(body: Record<string, unknown>): PushDispatchValidationResult {
  for (const forbidden of FORBIDDEN_PUSH_PLAINTEXT_FIELDS) {
    if (forbidden in body) {
      return { ok: false, code: 'PLAINTEXT_PUSH_REJECTED' };
    }
  }
  const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
  const platform = body.platform === 'ios' || body.platform === 'android' ? body.platform : undefined;
  const pushToken = typeof body.pushToken === 'string' ? body.pushToken.trim() : '';
  const collapseId = typeof body.collapseId === 'string' ? body.collapseId.trim() : '';
  const rawApnsEnv = body.apnsEnvironment;
  if (rawApnsEnv !== undefined && rawApnsEnv !== 'production' && rawApnsEnv !== 'development') {
    return { ok: false, code: 'INVALID_INPUT' };
  }
  const apnsEnvironment: ApnsEnvironment | undefined =
    rawApnsEnv === 'production' || rawApnsEnv === 'development' ? rawApnsEnv : undefined;
  const sealed = body.sealedPayload as Record<string, unknown> | undefined;
  if (
    !deviceId ||
    deviceId.length > 128 ||
    !platform ||
    !pushToken ||
    pushToken.length > 512 ||
    !collapseId ||
    collapseId.length > 200 ||
    !sealed ||
    typeof sealed !== 'object' ||
    Array.isArray(sealed) ||
    sealed.v !== 1 ||
    typeof sealed.salt !== 'string' ||
    typeof sealed.iv !== 'string' ||
    typeof sealed.ct !== 'string' ||
    !sealed.salt ||
    !sealed.iv ||
    !sealed.ct
  ) {
    return { ok: false, code: 'INVALID_INPUT' };
  }
  const sealedPayload: SealedPushEnvelope = {
    v: 1,
    salt: sealed.salt,
    iv: sealed.iv,
    ct: sealed.ct,
  };
  if (utf8Encode(JSON.stringify(sealedPayload)).byteLength > MAX_SEALED_PUSH_JSON_BYTES) {
    return { ok: false, code: 'PAYLOAD_TOO_LARGE' };
  }
  return {
    ok: true,
    value: {
      deviceId,
      platform,
      pushToken,
      collapseId,
      sealedPayload,
      ...(apnsEnvironment ? { apnsEnvironment } : {}),
    },
  };
}

/** Parses an HTTP `Retry-After` header (seconds or HTTP-date) into milliseconds. */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }
  return undefined;
}
