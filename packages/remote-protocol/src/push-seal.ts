import { decodeBase64Url, encodeBase64Url, utf8Encode } from './crypto/base64url';
import type { RemoteCryptoProvider } from './crypto/types';
import { isValidRelayHostId, validatePushDispatchBody, type ApnsEnvironment } from './relay-codec';
import { RemoteProtocolError } from './types';

const PUSH_SEAL_INFO = new TextEncoder().encode('tidehand-push-seal-v1');
const PUSH_SEAL_AAD = new TextEncoder().encode('tidehand-push-v1');
const MAX_PUSH_TITLE_CHARS = 80;
const MAX_PUSH_SUBTITLE_CHARS = 80;
const MAX_PUSH_BODY_CHARS = 200;
const MAX_SENDER_NAME_CHARS = 64;
const MAX_SEALED_BYTES = 3400; // Fits safely inside APNs 4 KB envelope budget.

export const BLIND_PUSH_PROOF_DOMAIN = 'th-blind-push/1';
export const BLIND_PUSH_MAX_SKEW_MS = 5 * 60 * 1000;
const BLIND_PUSH_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const BLIND_PUSH_SIG_PATTERN = /^[A-Za-z0-9_-]{86}$/;
const BLIND_PUSH_NONCE_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

export interface PushQuickAction {
  id: 'allow_once' | 'deny';
  label: string;
}

export interface PushNotificationSender {
  /** Stable host-scoped speaking entity identifier (`bot:<id>`, `flow:<id>`, `group:<id>`). */
  id: string;
  /** Host-scoped conversation thread identifier (`group:<id>` for groups, `bot:<id>`/`flow:<id>` for 1:1). */
  conversationId?: string;
  /** Display name of the speaking BOT, Flow, or Group. */
  name: string;
  kind: 'bot' | 'flow' | 'group';
  /** Unified avatar tone ID (`coral`, `cobalt`, etc.) for instant native fallback rendering. */
  tone?: string;
  /** Single-grapheme emoji when the entity uses an emoji avatar. */
  emoji?: string;
  /** Single uppercase initial fallback when no cached avatar image is present yet. */
  initial?: string;
  /** True when the notification originates from a multi-BOT group chat. */
  isGroup?: boolean;
  /** Optional participant count for iOS Communication Notifications group metadata. */
  recipientCount?: number;
}

export interface SealedPushContent {
  v: 1;
  hostId: string;
  hostName: string;
  kind: 'attention.approval' | 'attention.input' | 'run.completed' | 'run.failed';
  title: string;
  subtitle?: string;
  body: string;
  deepLink: string;
  collapseId: string;
  attentionId?: string;
  runId?: string;
  requiresUnlock?: boolean;
  quickActions?: PushQuickAction[];
  sender?: PushNotificationSender;
}

function sliceCodePoints(input: string, maxChars: number): string {
  const chars = Array.from(input);
  if (chars.length <= maxChars) return input;
  return `${chars
    .slice(0, Math.max(1, maxChars - 1))
    .join('')
    .trimEnd()}…`;
}

export interface SealedPushEnvelope {
  v: 1;
  salt: string;
  iv: string;
  ct: string;
}

/**
 * End-to-end encrypts a mobile push notification payload using HKDF-SHA256 +
 * AES-256-GCM derived from the paired device's 32-byte `pushSealSecret` (M14 §3).
 * Push relay servers, APNs, and FCM see ONLY opaque ciphertext.
 */
export function sealPushNotification(
  crypto: RemoteCryptoProvider,
  pushSealSecret: Uint8Array,
  content: Omit<SealedPushContent, 'v'>,
): SealedPushEnvelope {
  if (pushSealSecret.byteLength !== 32) {
    throw new RemoteProtocolError('INVALID_PUSH_SECRET');
  }
  const cleanSubtitle = typeof content.subtitle === 'string' ? content.subtitle.trim() : '';
  const cleanSender: PushNotificationSender | undefined =
    content.sender?.id.trim() && content.sender.name.trim()
      ? {
          id: content.sender.id.trim().slice(0, 96),
          ...(content.sender.conversationId?.trim()
            ? { conversationId: content.sender.conversationId.trim().slice(0, 96) }
            : {}),
          name: sliceCodePoints(content.sender.name.trim(), MAX_SENDER_NAME_CHARS),
          kind: content.sender.kind,
          ...(content.sender.tone?.trim() ? { tone: content.sender.tone.trim().slice(0, 24) } : {}),
          ...(content.sender.emoji?.trim() ? { emoji: content.sender.emoji.trim().slice(0, 16) } : {}),
          ...(content.sender.initial?.trim() ? { initial: Array.from(content.sender.initial.trim())[0] } : {}),
          ...(content.sender.isGroup ? { isGroup: true } : {}),
          ...(typeof content.sender.recipientCount === 'number' && content.sender.recipientCount > 0
            ? { recipientCount: Math.min(99, Math.floor(content.sender.recipientCount)) }
            : {}),
        }
      : undefined;
  const { subtitle: _rawSubtitle, sender: _rawSender, ...rest } = content;
  const normalized: SealedPushContent = {
    v: 1,
    ...rest,
    title: sliceCodePoints(content.title.trim(), MAX_PUSH_TITLE_CHARS),
    ...(cleanSubtitle ? { subtitle: sliceCodePoints(cleanSubtitle, MAX_PUSH_SUBTITLE_CHARS) } : {}),
    body: sliceCodePoints(content.body.trim(), MAX_PUSH_BODY_CHARS),
    ...(cleanSender ? { sender: cleanSender } : {}),
  };
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.hkdfSha256(pushSealSecret, salt, PUSH_SEAL_INFO, 32);
  try {
    const plaintext = new TextEncoder().encode(JSON.stringify(normalized));
    const ct = crypto.aes256GcmEncrypt(key, iv, plaintext, PUSH_SEAL_AAD);
    const envelope: SealedPushEnvelope = {
      v: 1,
      salt: encodeBase64Url(salt),
      iv: encodeBase64Url(iv),
      ct: encodeBase64Url(ct),
    };
    if (JSON.stringify(envelope).length > MAX_SEALED_BYTES) {
      throw new RemoteProtocolError('PUSH_PAYLOAD_TOO_LARGE');
    }
    return envelope;
  } finally {
    key.fill(0);
  }
}

/**
 * Decrypts a sealed push notification inside the mobile Notification Service
 * Extension or background messaging handler (M14 §3).
 */
export function openPushNotification(
  crypto: RemoteCryptoProvider,
  pushSealSecret: Uint8Array,
  envelope: SealedPushEnvelope,
): SealedPushContent {
  if (pushSealSecret.byteLength !== 32 || envelope.v !== 1) {
    throw new RemoteProtocolError('INVALID_PUSH_ENVELOPE');
  }
  const salt = decodeBase64Url(envelope.salt);
  const iv = decodeBase64Url(envelope.iv);
  const ct = decodeBase64Url(envelope.ct);
  if (!salt || !iv || !ct || iv.byteLength !== 12) {
    throw new RemoteProtocolError('INVALID_PUSH_ENVELOPE');
  }
  const key = crypto.hkdfSha256(pushSealSecret, salt, PUSH_SEAL_INFO, 32);
  try {
    const plain = crypto.aes256GcmDecrypt(key, iv, ct, PUSH_SEAL_AAD);
    const parsed = JSON.parse(new TextDecoder().decode(plain)) as SealedPushContent;
    if (!parsed || parsed.v !== 1 || typeof parsed.hostId !== 'string' || typeof parsed.title !== 'string') {
      throw new RemoteProtocolError('INVALID_PUSH_ENVELOPE');
    }
    return parsed;
  } finally {
    key.fill(0);
  }
}

export interface BlindPushDispatchRequest {
  v: 1;
  hostId: string;
  hostPubKey: string;
  ts: number;
  nonce: string;
  sig: string;
  deviceId: string;
  platform: 'ios' | 'android';
  pushToken: string;
  apnsEnvironment?: ApnsEnvironment;
  collapseId: string;
  sealedPayload: SealedPushEnvelope;
}

export type BlindPushEnvelopeParseResult =
  | {
      ok: true;
      value: BlindPushDispatchRequest;
      pubKeyBytes: Uint8Array;
      sigBytes: Uint8Array;
    }
  | {
      ok: false;
      code: 'PLAINTEXT_PUSH_REJECTED' | 'PAYLOAD_TOO_LARGE' | 'CLOCK_SKEW' | 'INVALID_INPUT';
    };

export type BlindPushVerifyResult =
  | { ok: true; value: BlindPushDispatchRequest }
  | {
      ok: false;
      code: 'PLAINTEXT_PUSH_REJECTED' | 'PAYLOAD_TOO_LARGE' | 'CLOCK_SKEW' | 'INVALID_SIGNATURE' | 'INVALID_INPUT';
    };

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Canonical signing bytes binding a self-hosted Mac's Ed25519 identity to a
 * specific encrypted push envelope without sharing any static gateway secret (M17 §2.2).
 */
export function blindPushSigningBytesFromDigests(fields: {
  hostId: string;
  hostPubKey: string;
  ts: number;
  nonce: string;
  deviceId: string;
  platform: 'ios' | 'android';
  pushTokenSha256Hex: string;
  collapseId: string;
  sealedPayloadSha256Hex: string;
  apnsEnvironment?: ApnsEnvironment;
}): Uint8Array {
  return utf8Encode(
    JSON.stringify([
      BLIND_PUSH_PROOF_DOMAIN,
      fields.hostId,
      fields.hostPubKey,
      fields.ts,
      fields.nonce,
      fields.deviceId,
      fields.platform,
      fields.pushTokenSha256Hex,
      fields.collapseId,
      fields.sealedPayloadSha256Hex,
      fields.apnsEnvironment ?? '',
    ]),
  );
}

/**
 * Signs an outbound sealed push payload for direct delivery through the
 * stateless official blind push proxy (`POST /v1/push/blind-dispatch`, M17 §2.2).
 */
export function signBlindPushDispatch(
  crypto: RemoteCryptoProvider,
  hostSeed: Uint8Array,
  fields: Omit<BlindPushDispatchRequest, 'v' | 'sig' | 'nonce'> & { nonce?: string },
): BlindPushDispatchRequest {
  const nonce = fields.nonce ?? encodeBase64Url(crypto.randomBytes(16));
  const pushTokenSha256Hex = toHex(crypto.sha256(utf8Encode(fields.pushToken)));
  const sealedPayloadSha256Hex = toHex(crypto.sha256(utf8Encode(JSON.stringify(fields.sealedPayload))));
  const signingBytes = blindPushSigningBytesFromDigests({
    hostId: fields.hostId,
    hostPubKey: fields.hostPubKey,
    ts: fields.ts,
    nonce,
    deviceId: fields.deviceId,
    platform: fields.platform,
    pushTokenSha256Hex,
    collapseId: fields.collapseId,
    sealedPayloadSha256Hex,
    apnsEnvironment: fields.apnsEnvironment,
  });
  const sig = encodeBase64Url(crypto.ed25519Sign(hostSeed, signingBytes));
  return {
    v: 1,
    hostId: fields.hostId,
    hostPubKey: fields.hostPubKey,
    ts: fields.ts,
    nonce,
    sig,
    deviceId: fields.deviceId,
    platform: fields.platform,
    pushToken: fields.pushToken,
    ...(fields.apnsEnvironment ? { apnsEnvironment: fields.apnsEnvironment } : {}),
    collapseId: fields.collapseId,
    sealedPayload: fields.sealedPayload,
  };
}

/**
 * Structural, zero-plaintext, and replay-window validation shared between Node
 * and Cloudflare Workers WebCrypto verifiers for `/v1/push/blind-dispatch`.
 */
export function parseBlindPushDispatchEnvelope(raw: unknown, nowMs: number = Date.now()): BlindPushEnvelopeParseResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'INVALID_INPUT' };
  }
  const body = raw as Record<string, unknown>;
  const pushCheck = validatePushDispatchBody(body);
  if (!pushCheck.ok) {
    return pushCheck;
  }
  const hostId = typeof body.hostId === 'string' ? body.hostId.trim() : '';
  const hostPubKey = typeof body.hostPubKey === 'string' ? body.hostPubKey.trim() : '';
  const nonce = typeof body.nonce === 'string' ? body.nonce.trim() : '';
  const sig = typeof body.sig === 'string' ? body.sig.trim() : '';
  const ts = body.ts;

  if (
    body.v !== 1 ||
    !isValidRelayHostId(hostId) ||
    !BLIND_PUSH_KEY_PATTERN.test(hostPubKey) ||
    !BLIND_PUSH_NONCE_PATTERN.test(nonce) ||
    !BLIND_PUSH_SIG_PATTERN.test(sig) ||
    typeof ts !== 'number' ||
    !Number.isSafeInteger(ts)
  ) {
    return { ok: false, code: 'INVALID_INPUT' };
  }

  if (Math.abs(nowMs - ts) > BLIND_PUSH_MAX_SKEW_MS) {
    return { ok: false, code: 'CLOCK_SKEW' };
  }

  const pubKeyBytes = decodeBase64Url(hostPubKey);
  const sigBytes = decodeBase64Url(sig);
  if (!pubKeyBytes || pubKeyBytes.byteLength !== 32 || !sigBytes || sigBytes.byteLength !== 64) {
    return { ok: false, code: 'INVALID_INPUT' };
  }

  return {
    ok: true,
    pubKeyBytes,
    sigBytes,
    value: {
      v: 1,
      hostId,
      hostPubKey,
      ts,
      nonce,
      sig,
      ...pushCheck.value,
    },
  };
}

/** Synchronous Ed25519 verification helper for Node / test environments. */
export function verifyBlindPushDispatch(
  crypto: RemoteCryptoProvider,
  raw: unknown,
  nowMs: number = Date.now(),
): BlindPushVerifyResult {
  const parsed = parseBlindPushDispatchEnvelope(raw, nowMs);
  if (!parsed.ok) return parsed;
  const req = parsed.value;
  const pushTokenSha256Hex = toHex(crypto.sha256(utf8Encode(req.pushToken)));
  const sealedPayloadSha256Hex = toHex(crypto.sha256(utf8Encode(JSON.stringify(req.sealedPayload))));
  const signingBytes = blindPushSigningBytesFromDigests({
    hostId: req.hostId,
    hostPubKey: req.hostPubKey,
    ts: req.ts,
    nonce: req.nonce,
    deviceId: req.deviceId,
    platform: req.platform,
    pushTokenSha256Hex,
    collapseId: req.collapseId,
    sealedPayloadSha256Hex,
    apnsEnvironment: req.apnsEnvironment,
  });
  const ok = crypto.ed25519Verify(parsed.pubKeyBytes, signingBytes, parsed.sigBytes);
  return ok ? { ok: true, value: req } : { ok: false, code: 'INVALID_SIGNATURE' };
}
