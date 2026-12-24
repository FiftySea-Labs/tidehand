/**
 * Pure, zero-dependency parser and strict fail-closed validator for
 * `tidehand://mcp/install?name=<name>&config=<base64-json>` deep links.
 *
 * Compatible with Cursor / LM Studio / Smithery Streamable HTTP install link conventions
 * while enforcing TideHand's strict threat model:
 * - Streamable HTTP ONLY (`https://...`, or `http://127.0.0.1` / `http://localhost` / `http://[::1]`).
 * - Strictly rejects `stdio`, `command`, `args`, `cwd`, `env`, `headers`, embedded credentials,
 *   `sse` or unknown transports, extra unknown keys, private/reserved non-loopback IPs,
 *   cloud metadata endpoints, local/internal hostnames, and malformed base64/JSON.
 */

export const MCP_INSTALL_HOST = 'mcp';
export const MCP_INSTALL_PATH = '/install';
export const MCP_INSTALL_NAME_PARAM = 'name';
export const MCP_INSTALL_CONFIG_PARAM = 'config';

export const MAX_MCP_INSTALL_NAME_LENGTH = 80;
export const MAX_MCP_INSTALL_CONFIG_LENGTH = 8_192;
export const MAX_MCP_INSTALL_URL_LENGTH = 2_048;

export const MCP_INSTALL_REFUSAL_REASONS = ['config', 'name', 'stdio', 'transport', 'credentials', 'url'] as const;

export type McpInstallRefusalReason = (typeof MCP_INSTALL_REFUSAL_REASONS)[number];

export interface McpInstallServer {
  name: string;
  url: string;
}

export type McpInstallLinkResult =
  | { status: 'ready'; server: McpInstallServer }
  | { status: 'refused'; reason: McpInstallRefusalReason; name: string | null };

const ALLOWED_HTTP_TYPES = new Set(['http', 'streamable-http', 'streamableHttp', 'streamable_http']);
const ALLOWED_CONFIG_KEYS = new Set(['type', 'url']);
const STDIO_KEYS = new Set(['command', 'args', 'cwd']);
const CREDENTIAL_KEY_RE =
  /^(?:env|headers|secretheaders|secretenv|authorization|apikey|api_key|token|accesstoken|access_token|password|secret|credentials|cookie|bearer|auth)$/i;
const BASE64_STRICT_RE = /^[A-Za-z0-9+/_-]*={0,2}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const UNSAFE_NAME_CHAR_RE = /[<>]/;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const CLOUD_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'fd00:ec2::254',
]);
const DISALLOWED_LOCAL_HOSTS = new Set(['localhost.localdomain', 'ip6-localhost', 'ip6-loopback']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function decodeBase64Utf8(raw: string): string | null {
  const compact = raw.trim();
  if (!compact || compact.length > MAX_MCP_INSTALL_CONFIG_LENGTH) return null;
  if (!BASE64_STRICT_RE.test(compact)) return null;
  // Normalize URL-safe base64url alphabet and pad to multiple of 4.
  const std = compact.replace(/-/g, '+').replace(/_/g, '/');
  const rem = std.length % 4;
  if (rem === 1) return null;
  const padded = rem === 0 ? std : `${std}${'='.repeat(4 - rem)}`;

  let bytes: Uint8Array;
  try {
    if (typeof Buffer !== 'undefined') {
      bytes = Uint8Array.from(Buffer.from(padded, 'base64'));
    } else if (typeof atob === 'function') {
      const binary = atob(padded);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
    } else {
      return null;
    }
  } catch {
    return null;
  }
  if (bytes.length === 0 || bytes.length > MAX_MCP_INSTALL_CONFIG_LENGTH) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function encodeBase64Utf8(text: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(text, 'utf8').toString('base64');
  }
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function decodeConfigObject(raw: string): Record<string, unknown> | null {
  const jsonText = decodeBase64Utf8(raw);
  if (!jsonText) return null;
  try {
    const parsed: unknown = JSON.parse(jsonText);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Parses a dotted-quad IPv4 address strictly into 4 octets, or returns `null` if not IPv4.
 */
function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isPrivateOrReservedIpv4(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Alibaba metadata
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved (224.0.0.0/4, 240.0.0.0/4)
  return false;
}

function parseIpv6ToHextets(raw: string): number[] | null {
  const lower = raw.toLowerCase();
  if (!lower.includes(':')) return null;
  // Handle IPv4-mapped suffix like ::ffff:127.0.0.1
  let normalized = lower;
  const lastColon = lower.lastIndexOf(':');
  const tail = lower.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4Octets(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    normalized = `${lower.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const doubleColons = normalized.split('::');
  if (doubleColons.length > 2) return null;
  const parsePart = (segment: string): number[] | null => {
    if (!segment) return [];
    const parts = segment.split(':');
    const out: number[] = [];
    for (const p of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
      out.push(Number.parseInt(p, 16));
    }
    return out;
  };
  const left = parsePart(doubleColons[0] ?? '');
  if (!left) return null;
  if (doubleColons.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parsePart(doubleColons[1] ?? '');
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv6(bareHost: string): boolean {
  const hextets = parseIpv6ToHextets(bareHost);
  if (!hextets) return true;
  const isLoopback =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0 &&
    hextets[6] === 0 &&
    hextets[7] === 1;
  if (isLoopback) return false; // exact ::1 is allowed as loopback

  // Fail-closed: only allow public global unicast 2000::/3 outside exact ::1.
  // This automatically blocks unspecified (::), IPv4-compatible (::a.b.c.d),
  // IPv4-mapped (::ffff:a.b.c.d), IPv4-translated (::ffff:0:a.b.c.d),
  // Discard (100::/64), NAT64 (64:ff9b::/96), ULA (fc00::/7), link-local (fe80::/10),
  // site-local (fec0::/10), and multicast (ff00::/8).
  const first = hextets[0]!;
  if ((first & 0xe000) !== 0x2000) return true;

  // Block special-use allocations within 2000::/3.
  if (first === 0x2001 && hextets[1] === 0x0db8) return true; // 2001:db8::/32 documentation
  if (first === 0x2001 && hextets[1] === 0x0000) return true; // 2001::/32 Teredo
  if (first === 0x2001 && hextets[1] === 0x0002 && hextets[2] === 0x0000) return true; // 2001:2::/48 benchmarking
  if (first === 0x2001 && (hextets[1]! & 0xfff0) === 0x0010) return true; // 2001:10::/28 ORCHID
  if (first === 0x2001 && (hextets[1]! & 0xfff0) === 0x0020) return true; // 2001:20::/28 ORCHIDv2
  if (first === 0x2002) return true; // 2002::/16 6to4
  return false;
}

function extractRawAuthorityHost(rawUrl: string): string | null {
  const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#\\]+)/i.exec(rawUrl);
  if (!match) return null;
  let authority = match[1]!;
  const atIdx = authority.lastIndexOf('@');
  if (atIdx >= 0) authority = authority.slice(atIdx + 1);
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    if (close < 0) return null;
    return authority.slice(1, close).toLowerCase();
  }
  const colonIdx = authority.lastIndexOf(':');
  return (colonIdx >= 0 ? authority.slice(0, colonIdx) : authority).toLowerCase();
}

function isObfuscatedIpLiteral(rawHost: string): boolean {
  if (!rawHost) return true;
  if (rawHost.includes(':')) return false; // IPv6 handled separately
  // Reject integer/hex/octal/short-form IPv4 obfuscation (e.g. 2130706433, 0x7f000001, 0177.0.0.1, 127.1).
  if (/^\d+$/.test(rawHost) || /^0x[0-9a-f]+$/i.test(rawHost)) return true;
  const parts = rawHost.split('.');
  const allNumericParts = parts.every((p) => /^(?:0x[0-9a-f]+|\d+)$/i.test(p));
  if (!allNumericParts) return false;
  if (parts.length !== 4) return true;
  // Reject hex or leading-zero octal octets like 0177.0.0.1 or 0x7f.0.0.1
  return parts.some((p) => /^0x/i.test(p) || (p.length > 1 && p.startsWith('0')));
}

function isDisallowedHostname(bareHost: string): boolean {
  if (!bareHost || bareHost.length > 253) return true;
  if (bareHost.endsWith('.')) return true;
  if (CLOUD_METADATA_HOSTS.has(bareHost)) return true;
  if (DISALLOWED_LOCAL_HOSTS.has(bareHost) || bareHost.endsWith('.localhost.localdomain')) return true;
  if (
    bareHost.endsWith('.local') ||
    bareHost.endsWith('.internal') ||
    bareHost.endsWith('.localhost') ||
    bareHost.endsWith('.home.arpa') ||
    bareHost.endsWith('.lan')
  ) {
    return true;
  }
  if (!bareHost.includes('.')) return true; // single-label intranet hostnames
  return false;
}

function validateServerName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_MCP_INSTALL_NAME_LENGTH) return null;
  if (CONTROL_CHAR_RE.test(trimmed) || UNSAFE_NAME_CHAR_RE.test(trimmed)) return null;
  return trimmed;
}

function validateStreamableHttpUrl(
  raw: unknown,
): { ok: true; url: string } | { ok: false; reason: 'url' | 'credentials' } {
  if (typeof raw !== 'string') return { ok: false, reason: 'url' };
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_MCP_INSTALL_URL_LENGTH) return { ok: false, reason: 'url' };
  if (CONTROL_CHAR_RE.test(trimmed) || /\s/.test(trimmed) || trimmed.includes('\\')) {
    return { ok: false, reason: 'url' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'url' };
  }

  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, reason: 'credentials' };
  }

  const rawAuthorityHost = extractRawAuthorityHost(trimmed);
  if (!rawAuthorityHost || isObfuscatedIpLiteral(rawAuthorityHost)) {
    return { ok: false, reason: 'url' };
  }

  const hostLower = parsed.hostname.toLowerCase();
  const bareHost = hostLower.replace(/^\[|\]$/g, '');
  const isLoopback = LOOPBACK_HOSTS.has(hostLower) || LOOPBACK_HOSTS.has(bareHost);

  if (parsed.protocol === 'http:') {
    if (!isLoopback) return { ok: false, reason: 'url' };
  } else if (parsed.protocol !== 'https:') {
    return { ok: false, reason: 'url' };
  }

  if (!bareHost) {
    return { ok: false, reason: 'url' };
  }

  if (isLoopback) {
    return { ok: true, url: parsed.toString() };
  }

  // Non-loopback HTTPS endpoint: strictly block private/reserved/metadata IPs & local hostnames.
  if (bareHost.includes(':')) {
    if (isBlockedIpv6(bareHost)) return { ok: false, reason: 'url' };
    return { ok: true, url: parsed.toString() };
  }

  const ipv4 = parseIpv4Octets(bareHost);
  if (ipv4) {
    if (isPrivateOrReservedIpv4(ipv4)) return { ok: false, reason: 'url' };
    return { ok: true, url: parsed.toString() };
  }

  if (isDisallowedHostname(bareHost)) {
    return { ok: false, reason: 'url' };
  }

  return { ok: true, url: parsed.toString() };
}

/**
 * Parses and validates a `tidehand://mcp/install?name=<name>&config=<base64-json>` URL.
 * Returns `null` if the URL is not a `tidehand://mcp/install` route, or a structured
 * `ready` / `refused` result for all matching install links.
 */
export function parseMcpInstallUrl(rawUrl: string): McpInstallLinkResult | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (
    parsed.protocol.toLowerCase() !== 'tidehand:' ||
    parsed.hostname.toLowerCase() !== MCP_INSTALL_HOST ||
    parsed.pathname !== MCP_INSTALL_PATH
  ) {
    return null;
  }

  if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '' || parsed.hash !== '') {
    return { status: 'refused', reason: 'config', name: null };
  }

  const names = parsed.searchParams.getAll(MCP_INSTALL_NAME_PARAM);
  const configs = parsed.searchParams.getAll(MCP_INSTALL_CONFIG_PARAM);
  const rawName = names.length === 1 ? (names[0] ?? '').trim() : '';
  const shownName =
    rawName && rawName.length <= MAX_MCP_INSTALL_NAME_LENGTH && !CONTROL_CHAR_RE.test(rawName) ? rawName : null;

  const refuse = (reason: McpInstallRefusalReason): McpInstallLinkResult => ({
    status: 'refused',
    reason,
    name: shownName,
  });

  if (names.length !== 1 || configs.length !== 1) return refuse('config');

  const config = decodeConfigObject(configs[0] ?? '');
  if (!config || 'mcpServers' in config) return refuse('config');

  // Check transport/stdio/credential hazards before field-level validation so refusal reasons are precise.
  const keys = Object.keys(config);
  for (const key of keys) {
    if (STDIO_KEYS.has(key)) return refuse('stdio');
  }
  if (typeof config.type === 'string' && config.type.trim().toLowerCase() === 'stdio') {
    return refuse('stdio');
  }
  for (const key of keys) {
    if (CREDENTIAL_KEY_RE.test(key)) return refuse('credentials');
  }

  if ('type' in config && config.type !== undefined) {
    if (typeof config.type !== 'string' || !ALLOWED_HTTP_TYPES.has(config.type)) {
      return refuse('transport');
    }
  }

  for (const key of keys) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) {
      return refuse('config');
    }
  }

  const validName = validateServerName(names[0] ?? '');
  if (!validName) return refuse('name');

  const urlCheck = validateStreamableHttpUrl(config.url);
  if (!urlCheck.ok) return refuse(urlCheck.reason);

  return {
    status: 'ready',
    server: {
      name: validName,
      url: urlCheck.url,
    },
  };
}

/**
 * Type guard verifying an IPC-delivered `McpInstallLinkResult`.
 */
export function isMcpInstallLinkResult(value: unknown): value is McpInstallLinkResult {
  if (!isPlainRecord(value)) return false;
  if (value.status === 'ready') {
    const server = value.server;
    if (!isPlainRecord(server)) return false;
    const validName = typeof server.name === 'string' && validateServerName(server.name) !== null;
    const validUrl = validateStreamableHttpUrl(server.url).ok;
    return validName && validUrl;
  }
  return (
    value.status === 'refused' &&
    typeof value.reason === 'string' &&
    (MCP_INSTALL_REFUSAL_REASONS as readonly string[]).includes(value.reason) &&
    (value.name === null || (typeof value.name === 'string' && value.name.length <= MAX_MCP_INSTALL_NAME_LENGTH))
  );
}

/**
 * Generates a canonical `tidehand://mcp/install` deep link for a validated Streamable HTTP server.
 */
export function createTideHandMcpInstallUrl(server: McpInstallServer): string {
  const validName = validateServerName(server.name);
  const urlCheck = validateStreamableHttpUrl(server.url);
  if (!validName || !urlCheck.ok) {
    throw new Error('MCP server cannot be encoded into a TideHand install link.');
  }
  const params = new URLSearchParams();
  params.set(MCP_INSTALL_NAME_PARAM, validName);
  params.set(MCP_INSTALL_CONFIG_PARAM, encodeBase64Utf8(JSON.stringify({ type: 'http', url: urlCheck.url })));
  return `tidehand://${MCP_INSTALL_HOST}${MCP_INSTALL_PATH}?${params.toString()}`;
}
