import { constantTimeEqual, decodeBase64Url, encodeBase64Url, utf8Decode, utf8Encode } from './base64url';
import type { RemoteCryptoProvider } from './types';
import { isPairingSafeDirectUrl, normalizeDirectEndpointHint } from '../direct-endpoint';
import { isValidRelaySpkiPin } from '../relay-pin';

export const SHORT_PAIR_CODE_LENGTH = 8;
export const SHORT_PAIR_OFFER_VERSION = 1;
export const MAX_SEALED_SHORT_OFFER_BYTES = 2_048;

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const NORMALIZED_SHORT_CODE_RE = /^[0-9A-HJKMNP-TV-Z]{8}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const KEY_32_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const ID_PATTERN = /^[A-Za-z0-9._-]{4,128}$/;
const NONCE_32_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const SHORT_LOOKUP_PREFIX = 'th-short-lookup/1:';
const SHORT_OFFER_INFO = utf8Encode('th-short-offer/1');
const SHORT_PROOF_INFO = utf8Encode('th-short-proof/1');
const SHORT_OFFER_AAD = utf8Encode('th-short-offer/1');
const SHORT_COMMIT_DOMAIN = 'th-sas-commit/1';
const SHORT_PAIR_PROOF_DOMAIN = 'th-short-pair/1';
const SHORT_SAS_DOMAIN = 'th-short-sas/1';

export interface ShortPairOfferPayload {
  v: typeof SHORT_PAIR_OFFER_VERSION;
  hostId: string;
  hostPubKey: string;
  relayUrl: string;
  /** Optional 43-char base64url SHA-256(SPKI) pin for self-signed custom IP:port relays. */
  relayPin?: string;
  lanHint?: string;
  directUrl?: string;
  joinCode: string;
  /** SHA-256 hex commitment binding (hostId, hostPubKey, hostNonce) before mobile reveals deviceNonce. */
  commitH: string;
  expiresAt: number;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || !SHA256_HEX_RE.test(a) || !SHA256_HEX_RE.test(b)) return false;
  return constantTimeEqual(utf8Encode(a), utf8Encode(b));
}

function isValidOfferRelayUrl(relayUrl: string): boolean {
  try {
    const parsed = new URL(relayUrl);
    const hostname = parsed.hostname
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, '');
    const isLoopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Generates an unbiased 8-character Crockford Base32 short pairing code (`XXXX-XXXX`),
 * providing 40 bits of uniform entropy (`256 % 32 === 0`, zero modulo bias).
 */
export function generateShortPairCode(crypto: RemoteCryptoProvider): string {
  const bytes = crypto.randomBytes(SHORT_PAIR_CODE_LENGTH);
  let raw = '';
  for (let i = 0; i < SHORT_PAIR_CODE_LENGTH; i++) {
    raw += CROCKFORD_ALPHABET[bytes[i]! & 31]!;
  }
  bytes.fill(0);
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

/**
 * Normalizes a human-entered short pairing code by stripping separators/whitespace,
 * uppercasing, and mapping ambiguous characters (`O->0`, `I/L->1`).
 * Returns the canonical 8-character code or `null` if invalid.
 */
export function normalizeShortPairCode(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .trim()
    .replace(/[\s-]+/g, '')
    .toUpperCase()
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  return NORMALIZED_SHORT_CODE_RE.test(cleaned) ? cleaned : null;
}

/** Formats a valid short pairing code as `XXXX-XXXX` for display. */
export function formatShortPairCode(raw: string): string | null {
  const normalized = normalizeShortPairCode(raw);
  if (!normalized) return null;
  return `${normalized.slice(0, 4)}-${normalized.slice(4)}`;
}

/** Formats partial user input cleanly as `XXXX-XXXX` while typing. */
export function formatShortPairInputProgress(raw: string): string {
  const cleaned = raw
    .replace(/[\s-]+/g, '')
    .toUpperCase()
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
    .replace(/[^0-9A-HJKMNP-TV-Z]/g, '')
    .slice(0, SHORT_PAIR_CODE_LENGTH);
  if (cleaned.length <= 4) return cleaned;
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
}

/**
 * Formats dual-mode pairing input (8-character short code or `tidehand://pair?...` URI)
 * cleanly for both one-shot clipboard paste and character-by-character keyboard typing.
 * When URI scheme delimiters appear, restores any short-code-formatted `T1DE-HAND` prefix
 * back to `tidehand` so sequential typing of `tidehand://pair?...` remains valid.
 */
export function formatPairCodeOrLinkInput(raw: string): string {
  const trimmed = raw.trim();
  if (/[:/?=&]/.test(trimmed) || trimmed.length > 12) {
    return raw.replace(/^(\s*)t[i1]de-?hand(?=:)/i, '$1tidehand');
  }
  return formatShortPairInputProgress(raw);
}

/** Returns the 1-character Crockford Base32 shard key (32 uniform shards) for index routing. */
export function deriveShortPairShardKey(normalizedCode: string): string {
  const canonical = normalizeShortPairCode(normalizedCode);
  if (!canonical) throw new Error('Invalid short pairing code');
  return canonical[0]!;
}

/**
 * Computes the blinded relay lookup hash for a short pairing code.
 * The relay stores and indexes only this hash, never the raw short code.
 */
export function deriveShortPairLookupHash(crypto: RemoteCryptoProvider, normalizedCode: string): string {
  const canonical = normalizeShortPairCode(normalizedCode);
  if (!canonical) throw new Error('Invalid short pairing code');
  return bytesToHex(crypto.sha256(utf8Encode(`${SHORT_LOOKUP_PREFIX}${canonical}`)));
}

/** Derives the 32-byte AES-256-GCM key used to seal/open the short-code rendezvous offer. */
export function deriveShortPairOfferKey(
  crypto: RemoteCryptoProvider,
  normalizedCode: string,
  lookupHash: string,
): Uint8Array {
  const canonical = normalizeShortPairCode(normalizedCode);
  if (!canonical) throw new Error('Invalid short pairing code');
  return crypto.hkdfSha256(utf8Encode(canonical), utf8Encode(lookupHash), SHORT_OFFER_INFO, 32);
}

/** Derives the 32-byte HMAC key proving possession of the raw short pairing code to the host. */
export function deriveShortPairProofKey(
  crypto: RemoteCryptoProvider,
  normalizedCode: string,
  lookupHash: string,
): Uint8Array {
  const canonical = normalizeShortPairCode(normalizedCode);
  if (!canonical) throw new Error('Invalid short pairing code');
  return crypto.hkdfSha256(utf8Encode(canonical), utf8Encode(lookupHash), SHORT_PROOF_INFO, 32);
}

/**
 * Computes the host SAS commitment `SHA-256(["th-sas-commit/1", hostId, hostPubKey, hostNonce])`.
 * Published inside the offer BEFORE the phone reveals `deviceNonce` so a malicious relay
 * cannot grind keys/nonces to forge a matching 6-digit SAS code.
 */
export function computeShortPairCommit(
  crypto: RemoteCryptoProvider,
  hostId: string,
  hostPubKey: string,
  hostNonce: string,
): string {
  const payload = utf8Encode(JSON.stringify([SHORT_COMMIT_DOMAIN, hostId, hostPubKey, hostNonce]));
  return bytesToHex(crypto.sha256(payload));
}

export function verifyShortPairCommit(
  crypto: RemoteCryptoProvider,
  hostId: string,
  hostPubKey: string,
  hostNonce: string,
  expectedCommitH: string,
): boolean {
  if (!NONCE_32_PATTERN.test(hostNonce) || !SHA256_HEX_RE.test(expectedCommitH)) return false;
  const actual = computeShortPairCommit(crypto, hostId, hostPubKey, hostNonce);
  return constantTimeEqualHex(actual, expectedCommitH);
}

/** Encrypts a short-code rendezvous offer with AES-256-GCM (12B random IV || ciphertext || 16B tag). */
export function sealShortPairOffer(
  crypto: RemoteCryptoProvider,
  offerKey: Uint8Array,
  offer: ShortPairOfferPayload,
): string {
  const iv = crypto.randomBytes(12);
  const plaintext = utf8Encode(JSON.stringify(offer));
  const ctWithTag = crypto.aes256GcmEncrypt(offerKey, iv, plaintext, SHORT_OFFER_AAD);
  const packed = new Uint8Array(12 + ctWithTag.byteLength);
  packed.set(iv, 0);
  packed.set(ctWithTag, 12);
  return encodeBase64Url(packed);
}

/** Decrypts and strictly validates a sealed short-code rendezvous offer. Returns `null` on failure. */
export function openShortPairOffer(
  crypto: RemoteCryptoProvider,
  offerKey: Uint8Array,
  sealedB64u: string,
): ShortPairOfferPayload | null {
  if (typeof sealedB64u !== 'string' || sealedB64u.length === 0 || sealedB64u.length > MAX_SEALED_SHORT_OFFER_BYTES) {
    return null;
  }
  const packed = decodeBase64Url(sealedB64u);
  if (!packed || packed.byteLength < 12 + 16 + 2) return null;
  const iv = packed.subarray(0, 12);
  const ctWithTag = packed.subarray(12);
  let plaintext: Uint8Array;
  try {
    plaintext = crypto.aes256GcmDecrypt(offerKey, iv, ctWithTag, SHORT_OFFER_AAD);
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decode(plaintext));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const raw = parsed as Partial<ShortPairOfferPayload>;
  const hostId = typeof raw.hostId === 'string' ? raw.hostId.trim() : '';
  const hostPubKey = typeof raw.hostPubKey === 'string' ? raw.hostPubKey.trim() : '';
  const relayUrl = typeof raw.relayUrl === 'string' ? raw.relayUrl.trim() : '';
  const rawRelayPin = typeof raw.relayPin === 'string' && raw.relayPin.trim() ? raw.relayPin.trim() : undefined;
  const rawLanHint = typeof raw.lanHint === 'string' && raw.lanHint.trim() ? raw.lanHint.trim() : undefined;
  const rawDirectUrl = typeof raw.directUrl === 'string' && raw.directUrl.trim() ? raw.directUrl.trim() : undefined;
  const joinCode = typeof raw.joinCode === 'string' ? raw.joinCode.trim() : '';
  const commitH = typeof raw.commitH === 'string' ? raw.commitH.trim().toLowerCase() : '';
  const expiresAt = typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt) ? raw.expiresAt : 0;

  let lanHint: string | undefined;
  if (rawLanHint) {
    const normalizedLan = normalizeDirectEndpointHint(rawLanHint);
    if (!normalizedLan) return null;
    lanHint = normalizedLan;
  }

  let directUrl: string | undefined;
  if (rawDirectUrl) {
    const normalizedDirect = normalizeDirectEndpointHint(rawDirectUrl);
    if (!normalizedDirect || !isPairingSafeDirectUrl(normalizedDirect)) return null;
    directUrl = normalizedDirect;
  }

  if (
    raw.v !== SHORT_PAIR_OFFER_VERSION ||
    !ID_PATTERN.test(hostId) ||
    !KEY_32_PATTERN.test(hostPubKey) ||
    (!relayUrl && !lanHint && !directUrl) ||
    (relayUrl && !isValidOfferRelayUrl(relayUrl)) ||
    (rawRelayPin !== undefined && (!relayUrl || !isValidRelaySpkiPin(rawRelayPin))) ||
    joinCode.length < 32 ||
    joinCode.length > 128 ||
    !SHA256_HEX_RE.test(commitH) ||
    expiresAt <= 0
  ) {
    return null;
  }

  return {
    v: SHORT_PAIR_OFFER_VERSION,
    hostId,
    hostPubKey,
    relayUrl,
    ...(rawRelayPin ? { relayPin: rawRelayPin } : {}),
    ...(lanHint ? { lanHint } : {}),
    ...(directUrl ? { directUrl } : {}),
    joinCode,
    commitH,
    expiresAt,
  };
}

/** Computes the HMAC proof binding a short-code submission to `(hostId, deviceId, devicePubKey, deviceNonce)`. */
export function computeShortPairProof(
  crypto: RemoteCryptoProvider,
  proofKey: Uint8Array,
  hostId: string,
  deviceId: string,
  devicePubKey: string,
  deviceNonce: string,
): string {
  const input = utf8Encode(JSON.stringify([SHORT_PAIR_PROOF_DOMAIN, hostId, deviceId, devicePubKey, deviceNonce]));
  return encodeBase64Url(crypto.hmacSha256(proofKey, input));
}

export function verifyShortPairProof(
  crypto: RemoteCryptoProvider,
  proofKey: Uint8Array,
  hostId: string,
  deviceId: string,
  devicePubKey: string,
  deviceNonce: string,
  proof: string,
): boolean {
  if (!NONCE_32_PATTERN.test(deviceNonce)) return false;
  const expected = decodeBase64Url(
    computeShortPairProof(crypto, proofKey, hostId, deviceId, devicePubKey, deviceNonce),
  );
  const actual = decodeBase64Url(proof);
  if (!expected || !actual) return false;
  return constantTimeEqual(expected, actual);
}

/**
 * Derives the 6-digit human-verified Short Authentication String (SAS) bound to both
 * peers' Ed25519 identity public keys and Commit-Reveal nonces.
 */
export function deriveShortPairVerifyCode(
  crypto: RemoteCryptoProvider,
  hostPubKey: string,
  devicePubKey: string,
  hostNonce: string,
  deviceNonce: string,
): string {
  const digest = crypto.sha256(
    utf8Encode(JSON.stringify([SHORT_SAS_DOMAIN, hostPubKey, devicePubKey, hostNonce, deviceNonce])),
  );
  const num = (((digest[0]! << 24) | (digest[1]! << 16) | (digest[2]! << 8) | digest[3]!) >>> 0) % 1_000_000;
  return String(num).padStart(6, '0');
}
