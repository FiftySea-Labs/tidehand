import { decodeBase64Url, encodeBase64Url } from './crypto/base64url';
import { isLoopbackHostname, validateRelayBaseUrl } from './relay-codec';
import { RemoteProtocolError } from './types';

/** 43-character unpadded base64url encoding of a 32-byte SHA-256 SPKI digest. */
export const RELAY_SPKI_PIN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** HTTP header used by hosts to present an optional relay registration access secret. */
export const RELAY_REGISTER_SECRET_HEADER = 'x-tidehand-register-secret';

/** Max accepted length for an optional relay registration access secret. */
export const MAX_RELAY_REGISTER_SECRET_LENGTH = 256;

const IPV4_LITERAL_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export interface ParsedRelayConnectionInput {
  /** Canonical `https://host[:port]` (or loopback `http://host[:port]`). */
  baseUrl: string;
  /** True when the relay host is a non-loopback raw IPv4 or IPv6 literal. */
  isIpLiteral: boolean;
  /** Optional pinned 43-char base64url SHA-256(SPKI). */
  spkiPin?: string;
  /** Optional one-time extracted host registration secret (from `#key=...`). */
  registerSecret?: string;
}

/**
 * Returns true when `value` is a syntactically valid 32-byte base64url SPKI SHA-256 pin.
 */
export function isValidRelaySpkiPin(value: unknown): value is string {
  if (typeof value !== 'string' || !RELAY_SPKI_PIN_PATTERN.test(value)) return false;
  const bytes = decodeBase64Url(value);
  return Boolean(bytes && bytes.byteLength === 32);
}

/**
 * Encodes a raw 32-byte SHA-256(SPKI) digest as a canonical 43-character base64url pin.
 */
export function encodeRelaySpkiPin(sha256Digest: Uint8Array): string {
  if (sha256Digest.byteLength !== 32) {
    throw new RemoteProtocolError('INVALID_INPUT', { reason: 'spki_digest_must_be_32_bytes' });
  }
  return encodeBase64Url(sha256Digest);
}

/**
 * Formats a canonical 43-char base64url SPKI SHA-256 pin into a 16-char uppercase
 * grouped verification code (`XXXX-XXXX-XXXX-XXXX`, 64 bits of entropy) for human TOFU comparison.
 */
export function formatRelayPinShortCode(spkiPin: string): string {
  if (!isValidRelaySpkiPin(spkiPin)) {
    throw new RemoteProtocolError('INVALID_INPUT', { reason: 'invalid_spki_pin' });
  }
  const bytes = decodeBase64Url(spkiPin)!;
  let hex = '';
  for (let i = 0; i < 8; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0').toUpperCase();
  }
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
}

/**
 * Returns true when `hostname` is an IPv4 or IPv6 literal (with or without brackets).
 */
export function isIpLiteralHostname(hostname: string): boolean {
  const cleaned = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!cleaned) return false;
  if (IPV4_LITERAL_RE.test(cleaned)) return true;
  // Bracketed or bare IPv6 literal (contains colons and only valid hex/colon/dot chars).
  return cleaned.includes(':') && /^[0-9a-f:.]+$/i.test(cleaned);
}

/**
 * Validates and normalizes an optional registration access secret.
 */
export function normalizeRelayRegisterSecret(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_RELAY_REGISTER_SECRET_LENGTH || /[\r\n\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new RemoteProtocolError('INVALID_INPUT', { reason: 'invalid_register_secret' });
  }
  return trimmed;
}

/**
 * Formats a copyable one-line `th-relay://host:port#pin=...` setup URI.
 * Uses the URL fragment (`#...`) so pin/key metadata is never transmitted in HTTP requests.
 */
export function formatRelayConnectUri(input: { baseUrl: string; spkiPin?: string; registerSecret?: string }): string {
  const normalizedBase = validateRelayBaseUrl(input.baseUrl, { allowLoopbackHttp: true });
  const parsed = new URL(normalizedBase);
  const fragment = new URLSearchParams();
  if (input.spkiPin) {
    if (!isValidRelaySpkiPin(input.spkiPin)) {
      throw new RemoteProtocolError('INVALID_INPUT', { reason: 'invalid_spki_pin' });
    }
    fragment.set('pin', input.spkiPin);
  }
  if (input.registerSecret) {
    const secret = normalizeRelayRegisterSecret(input.registerSecret);
    if (secret) fragment.set('key', secret);
  }
  const hash = fragment.toString();
  return hash ? `th-relay://${parsed.host}#${hash}` : `th-relay://${parsed.host}`;
}

function parseBareHostPort(raw: string): { host: string; hostname: string; port: number } | null {
  if (!raw || /[/?#@\s\u0000-\u001f\u007f]/.test(raw)) return null;
  let hostname = '';
  let portStr = '';
  if (raw.startsWith('[')) {
    const match = /^\[([0-9a-f:.]+)\]:(\d{1,5})$/i.exec(raw);
    if (!match) return null;
    hostname = match[1]!;
    portStr = match[2]!;
  } else {
    const idx = raw.lastIndexOf(':');
    if (idx <= 0 || raw.indexOf(':') !== idx) return null;
    hostname = raw.slice(0, idx);
    portStr = raw.slice(idx + 1);
  }
  if (!/^\d{1,5}$/.test(portStr)) return null;
  const port = Number.parseInt(portStr, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (!isIpLiteralHostname(hostname)) return null;
  const host = hostname.includes(':') ? `[${hostname.toLowerCase()}]:${port}` : `${hostname}:${port}`;
  return { host, hostname, port };
}

/**
 * Parses a user-entered custom relay address across all supported formats:
 * - Standard domain HTTPS/WSS URL: `https://relay.example.com[:port]`
 * - Public IP HTTPS/WSS URL: `https://1.2.3.4:8443` or `https://[240e::1]:8443`
 * - Bare IP:port: `1.2.3.4:8443` or `[240e::1]:8443` (requires explicit port; normalized to `https://`)
 * - One-line setup URI: `th-relay://1.2.3.4:8443#pin=<43-char-b64u>[&key=<secret>]`
 *
 * Strictly rejects public cleartext `http://`/`ws://`, embedded credentials, and malformed pins.
 */
export function parseRelayConnectionInput(
  rawInput: string,
  options: { allowLoopbackHttp?: boolean } = {},
): ParsedRelayConnectionInput {
  const trimmed = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new RemoteProtocolError('INVALID_RELAY_URL');
  }

  let spkiPin: string | undefined;
  let registerSecret: string | undefined;
  let urlPart = trimmed;

  const hashIdx = trimmed.indexOf('#');
  if (hashIdx >= 0) {
    urlPart = trimmed.slice(0, hashIdx).trim();
    const rawFragment = trimmed.slice(hashIdx + 1).trim();
    if (rawFragment) {
      const params = new URLSearchParams(rawFragment);
      const rawPin = params.get('pin')?.trim();
      if (rawPin !== undefined && rawPin !== '') {
        if (!isValidRelaySpkiPin(rawPin)) {
          throw new RemoteProtocolError('INVALID_RELAY_PIN');
        }
        spkiPin = rawPin;
      }
      const rawKey = params.get('key');
      if (rawKey !== null) {
        registerSecret = normalizeRelayRegisterSecret(rawKey);
      }
    }
  }

  function hasExplicitPortInUrlOrAuthority(authorityOrUrl: string): boolean {
    const withoutScheme = authorityOrUrl.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    const authority = withoutScheme.split(/[/?#]/, 1)[0] ?? '';
    if (!authority) return false;
    if (authority.startsWith('[')) {
      const closeIdx = authority.indexOf(']');
      if (closeIdx < 0) return false;
      return /^:\d+$/.test(authority.slice(closeIdx + 1));
    }
    const colonIdx = authority.lastIndexOf(':');
    return colonIdx > 0 && /^\d+$/.test(authority.slice(colonIdx + 1));
  }

  if (/^th-relay:\/\//i.test(urlPart)) {
    const authority = urlPart.slice('th-relay://'.length).replace(/\/+$/, '');
    if (!authority || /[/?@]/.test(authority)) {
      throw new RemoteProtocolError('INVALID_RELAY_URL');
    }
    const baseUrl = validateRelayBaseUrl(`https://${authority}`, options);
    const parsed = new URL(baseUrl);
    const isIpLiteral = isIpLiteralHostname(parsed.hostname) && !isLoopbackHostname(parsed.hostname);
    if (isIpLiteral && !hasExplicitPortInUrlOrAuthority(authority)) {
      throw new RemoteProtocolError('INVALID_RELAY_URL');
    }
    return {
      baseUrl,
      isIpLiteral,
      ...(spkiPin ? { spkiPin } : {}),
      ...(registerSecret ? { registerSecret } : {}),
    };
  }

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(urlPart)) {
    const baseUrl = validateRelayBaseUrl(urlPart, options);
    const parsed = new URL(baseUrl);
    const isIpLiteral = isIpLiteralHostname(parsed.hostname) && !isLoopbackHostname(parsed.hostname);
    if (isIpLiteral && !hasExplicitPortInUrlOrAuthority(urlPart)) {
      throw new RemoteProtocolError('INVALID_RELAY_URL');
    }
    return {
      baseUrl,
      isIpLiteral,
      ...(spkiPin ? { spkiPin } : {}),
      ...(registerSecret ? { registerSecret } : {}),
    };
  }

  const bareIpPort = parseBareHostPort(urlPart);
  if (bareIpPort) {
    const baseUrl = validateRelayBaseUrl(`https://${bareIpPort.host}`, options);
    const isIpLiteral = !isLoopbackHostname(bareIpPort.hostname);
    return {
      baseUrl,
      isIpLiteral,
      ...(spkiPin ? { spkiPin } : {}),
      ...(registerSecret ? { registerSecret } : {}),
    };
  }

  throw new RemoteProtocolError('INVALID_RELAY_URL');
}
