/**
 * Validation, normalization, and platform ATS classification for direct host
 * WebSocket endpoints (physical LAN and virtual overlay LAN such as Tailscale /
 * WireGuard / ZeroTier / custom reverse-proxy `wss://` endpoints).
 *
 * All direct routes enforce TideHand's mandatory inner X25519 + Ed25519 +
 * AES-256-GCM session handshake (M02 / M05) regardless of outer transport.
 */

const MAX_DIRECT_ENDPOINT_CHARS = 160;
const CONTROL_OR_SPACE_RE = /[\s\u0000-\u001f\u007f]/;
const TAILNET_DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/i;
const LOCAL_DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+local$/i;

/** Returns true when `address` is inside RFC 6598 CGNAT / Tailscale `100.64.0.0/10`. */
export function isTailscaleIpv4(address: string): boolean {
  const cleaned = address.trim().replace(/^::ffff:/i, '');
  const parts = cleaned.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127;
}

/** Returns true when `address` is inside Tailscale's ULA prefix `fd7a:115c:a1e0::/48`. */
export function isTailscaleIpv6(address: string): boolean {
  const cleaned = address
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  return cleaned.startsWith('fd7a:115c:a1e0:');
}

/**
 * Returns true when `address` is a globally routable public IPv6 unicast address (`2000::/3`),
 * excluding loopback (`::1`), link-local (`fe80::/10`), ULA (`fc00::/7`), multicast (`ff00::/8`),
 * IPv4-mapped (`::ffff:0:0/96`), RFC 3849 (`2001:db8::/32`), and RFC 9637 (`3fff::/20`) documentation ranges.
 */
export function isPublicGlobalIpv6(address: string): boolean {
  const cleaned = address
    .trim()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]!
    .toLowerCase();
  if (!cleaned?.includes(':') || cleaned.includes('.')) return false;
  if (cleaned === '::' || cleaned === '::1' || cleaned.startsWith('::')) return false;

  // Validate full RFC 4291 IPv6 syntax via WHATWG URL parser.
  let canonical: string;
  try {
    const parsed = new URL(`http://[${cleaned}]/`);
    canonical = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return false;
  }
  if (!canonical.includes(':') || canonical.startsWith('::')) return false;

  const groups = canonical.split(':');
  const firstGroup = groups[0] ?? '';
  if (!/^[0-9a-f]{1,4}$/.test(firstGroup)) return false;
  const firstHextet = Number.parseInt(firstGroup, 16);
  // Global Unicast Address space is 2000::/3 (first hextet 0x2000..0x3fff).
  if (firstHextet < 0x2000 || firstHextet > 0x3fff) return false;
  // Exclude RFC 3849 documentation prefix 2001:db8::/32.
  if (firstHextet === 0x2001) {
    const secondGroup = groups[1] ?? '';
    if (/^[0-9a-f]{1,4}$/.test(secondGroup) && Number.parseInt(secondGroup, 16) === 0x0db8) {
      return false;
    }
  }
  // Exclude RFC 9637 documentation prefix 3fff::/20 (3fff:0000::..3fff:0fff::).
  if (firstHextet === 0x3fff) {
    const secondGroup = groups[1] ?? '';
    const secondHextet = secondGroup === '' ? 0 : Number.parseInt(secondGroup, 16);
    if (!Number.isNaN(secondHextet) && secondHextet <= 0x0fff) {
      return false;
    }
  }
  return true;
}

/** Returns true when `address` belongs to RFC 1918 private IPv4 space. */
export function isPrivateRfc1918Ipv4(address: string): boolean {
  const cleaned = address.trim().replace(/^::ffff:/i, '');
  const parts = cleaned.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b! >= 16 && b! <= 31) return true;
  return false;
}

/** Returns true when `host` is a valid Tailscale MagicDNS `*.ts.net` hostname. */
export function isTailnetDomain(host: string): boolean {
  const trimmed = host.trim().replace(/\.$/, '').toLowerCase();
  return TAILNET_DOMAIN_RE.test(trimmed);
}

/** Returns true when `host` is a loopback address (`localhost`, `127.x.x.x`, `::1`). */
export function isLoopbackHost(host: string): boolean {
  const cleaned = host
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  if (cleaned === 'localhost' || cleaned === '::1') return true;
  return /^127(?:\.\d{1,3}){3}$/.test(cleaned);
}

/**
 * Normalizes a direct endpoint hint (`host:port`, `[ipv6]:port`, `ws://...`,
 * `wss://...`, `http://...`, or `https://...`) into canonical form.
 * Returns `null` if the input is malformed, contains credentials, or exceeds limits.
 */
export function normalizeDirectEndpointHint(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_DIRECT_ENDPOINT_CHARS || CONTROL_OR_SPACE_RE.test(trimmed)) {
    return null;
  }

  // Full URL input (`ws://`, `wss://`, `http://`, `https://`).
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.username || parsed.password || parsed.hash) return null;
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'ws:' && proto !== 'wss:' && proto !== 'http:' && proto !== 'https:') return null;
    if (!parsed.hostname) return null;

    const wsProto = proto === 'https:' || proto === 'wss:' ? 'wss:' : 'ws:';
    const pathname = parsed.pathname === '/' || !parsed.pathname ? '/v1/lan' : parsed.pathname;
    parsed.protocol = wsProto;
    parsed.pathname = pathname;
    const normalized = parsed.toString();
    return normalized.length <= MAX_DIRECT_ENDPOINT_CHARS ? normalized : null;
  }

  // Bare `host:port` or `[ipv6]:port` input.
  let parsed: URL;
  try {
    parsed = new URL(`ws://${trimmed}`);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
  if (!parsed.hostname || !parsed.port) return null;
  const portNum = Number(parsed.port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
  const canonicalHost = parsed.hostname.replace(/\.$/, '');
  const result = `${canonicalHost}:${portNum}`;
  return result.length <= MAX_DIRECT_ENDPOINT_CHARS ? result : null;
}

/** Validates whether a direct endpoint hint is syntactically safe for dialing. */
export function isValidDirectEndpointHint(raw: unknown): raw is string {
  return typeof raw === 'string' && normalizeDirectEndpointHint(raw) !== null;
}

/** Converts a direct endpoint hint into a WebSocket URL targeting `/v1/lan`. */
export function buildDirectWsUrl(hint: string): string {
  const normalized = normalizeDirectEndpointHint(hint);
  if (!normalized) {
    throw new Error(`INVALID_DIRECT_ENDPOINT:${hint}`);
  }
  if (/^wss?:\/\//i.test(normalized)) {
    return normalized;
  }
  return `ws://${normalized}/v1/lan`;
}

/**
 * Converts a direct endpoint hint (`host:port`, `ws://...`, `wss://...`, `http://...`,
 * or `https://...`) into its HTTP(S) base URL suitable for `/v1/pair/*` and `/v1/health`.
 */
export function buildDirectHttpBaseUrl(hint: string): string {
  const normalized = normalizeDirectEndpointHint(hint);
  if (!normalized) {
    throw new Error(`INVALID_DIRECT_ENDPOINT:${hint}`);
  }
  const rawUrl = /^wss?:\/\//i.test(normalized) ? normalized : `ws://${normalized}`;
  const parsed = new URL(rawUrl);
  parsed.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
  // Strip trailing `/v1/lan` or trailing slashes so callers can append `/v1/pair/submit`.
  parsed.pathname = parsed.pathname.replace(/\/v1\/lan\/?$/i, '').replace(/\/+$/, '');
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString().replace(/\/+$/, '');
}

/**
 * Returns true when a direct endpoint hint is safe for public or local pairing (`d=`):
 * requires `https://` or `wss://` for any non-loopback host, and allows `http://` / `ws://`
 * strictly for loopback (`127.0.0.1`, `localhost`, `::1`).
 */
export function isPairingSafeDirectUrl(raw: string): boolean {
  const normalized = normalizeDirectEndpointHint(raw);
  if (!normalized) return false;
  if (/^wss:\/\//i.test(normalized)) return true;
  if (/^ws:\/\//i.test(normalized)) {
    try {
      const parsed = new URL(normalized);
      return isLoopbackHost(parsed.hostname);
    } catch {
      return false;
    }
  }
  return false;
}

/** Formats a direct endpoint hint into a concise display label (`host:port` or `host`). */
export function formatDirectEndpointLabel(hint: string): string {
  const normalized = normalizeDirectEndpointHint(hint);
  if (!normalized) return hint.trim();
  if (!/^wss?:\/\//i.test(normalized)) return normalized;
  try {
    const parsed = new URL(normalized);
    return parsed.host || normalized;
  } catch {
    return normalized;
  }
}

/**
 * Classifies whether a direct endpoint is allowed by iOS App Transport Security (ATS)
 * when `NSAllowsLocalNetworking: true` and `ts.net` exception are configured.
 *
 * Apple ATS treats RFC 6598 (`100.64.0.0/10`) as non-local, so raw `ws://100.x.y.z:port`
 * fails on iOS; `wss://` endpoints and Tailscale MagicDNS `*.ts.net` hostnames succeed.
 */
export function isIosAtsSafeDirectEndpoint(hint: string): boolean {
  const normalized = normalizeDirectEndpointHint(hint);
  if (!normalized) return false;
  if (/^wss:\/\//i.test(normalized)) return true;

  let hostname: string;
  try {
    const url = /^ws:\/\//i.test(normalized) ? new URL(normalized) : new URL(`ws://${normalized}`);
    hostname = url.hostname
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '')
      .toLowerCase();
  } catch {
    return false;
  }

  if (isLoopbackHost(hostname)) return true;
  if (isPrivateRfc1918Ipv4(hostname)) return true;
  if (LOCAL_DOMAIN_RE.test(hostname)) return true;
  if (isTailnetDomain(hostname)) return true;
  // IPv6 ULA (`fc00::/7`, including Tailscale `fd7a:115c:a1e0::/48`) is local-scoped.
  if (hostname.includes(':') && /^f[cd][0-9a-f]{2}:/i.test(hostname)) return true;
  return false;
}
