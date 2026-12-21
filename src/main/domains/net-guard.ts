import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { HostError } from '../../shared/host';
import type { TrustedLanEndpoint } from '../../shared/trusted-lan';
import { getRegisteredProxyResolver } from '../models/proxy-env';
import { detectLocalProxyOrTun } from '../remote/proxy-diagnostics';
import { getRegisteredRuntimeFetch, getRegisteredRuntimeFetchKind } from '../platform/runtime-fetch';

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export interface ValidatedPublicUrl {
  url: URL;
  addresses: Array<{ address: string; family: number }>;
}

const LOCAL_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.goog',
]);

const LOCAL_HOSTNAME_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.lan'];

const CLOUD_METADATA_IPV4 = new Set(['169.254.169.254', '169.254.0.23', '100.100.100.200']);

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((part) => (/^\d{1,3}$/u.test(part) ? Number(part) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function expandIpv6(raw: string): number[] | null {
  const ip =
    raw
      .toLowerCase()
      .replace(/^\[|\]$/gu, '')
      .split('%', 1)[0] ?? '';
  if (!ip.includes(':')) return null;

  // Handle IPv4-embedded suffix (e.g. ::ffff:127.0.0.1 or 64:ff9b::169.254.169.254).
  let normalized = ip;
  const lastColon = ip.lastIndexOf(':');
  const tail = ip.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    normalized = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && missing < 0) return null;

  const groups = [...left, ...(halves.length === 2 ? Array.from({ length: missing }, () => '0') : []), ...right];
  if (groups.length !== 8) return null;

  const values: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/u.test(g)) return null;
    values.push(parseInt(g, 16));
  }
  return values;
}

function embeddedIpv4FromIpv6(groups: number[]): string | null {
  // IPv4-mapped (::ffff:a.b.c.d) or IPv4-compatible (::a.b.c.d)
  const zeroPrefix5 = groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0;
  if (zeroPrefix5 && (groups[5] === 0xffff || groups[5] === 0)) {
    return `${groups[6]! >> 8}.${groups[6]! & 0xff}.${groups[7]! >> 8}.${groups[7]! & 0xff}`;
  }
  // NAT64 well-known prefix (64:ff9b::/96)
  if (
    groups[0] === 0x0064 &&
    groups[1] === 0xff9b &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0
  ) {
    return `${groups[6]! >> 8}.${groups[6]! & 0xff}.${groups[7]! >> 8}.${groups[7]! & 0xff}`;
  }
  // 6to4 prefix (2002::/16)
  if (groups[0] === 0x2002) {
    return `${groups[1]! >> 8}.${groups[1]! & 0xff}.${groups[2]! >> 8}.${groups[2]! & 0xff}`;
  }
  return null;
}

/**
 * Detects cloud instance metadata IPs that must NEVER be contacted by web tools,
 * even when loopback access is explicitly permitted (e.g. local SearXNG).
 */
export function isCloudMetadataIp(rawIp: string): boolean {
  const ip =
    rawIp
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/gu, '')
      .split('%', 1)[0] ?? '';
  if (CLOUD_METADATA_IPV4.has(ip)) return true;
  if (ip === 'fd00:ec2::254') return true;
  const groups = expandIpv6(ip);
  if (!groups) return false;
  if (
    groups[0] === 0xfd00 &&
    groups[1] === 0x0ec2 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    groups[6] === 0 &&
    groups[7] === 0x0254
  ) {
    return true;
  }
  const embedded = embeddedIpv4FromIpv6(groups);
  return embedded ? CLOUD_METADATA_IPV4.has(embedded) : false;
}

export function isLoopbackIp(rawIp: string): boolean {
  const ip =
    rawIp
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/gu, '')
      .split('%', 1)[0] ?? '';
  const v4 = parseIpv4(ip);
  if (v4) return v4[0] === 127;
  const groups = expandIpv6(ip);
  if (!groups) return false;
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true;
  const embedded = embeddedIpv4FromIpv6(groups);
  return embedded ? isLoopbackIp(embedded) : false;
}

/**
 * Matches RFC 2544 benchmark range (`198.18.0.0/15`), which local TUN proxies
 * (such as Clash/Mihomo/Surge) assign as synthetic Fake-IPs when resolving
 * public domain names. Never allowed for literal IP URLs.
 */
export function isProxyFakeIp(rawIp: string): boolean {
  const ip =
    rawIp
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/gu, '')
      .split('%', 1)[0] ?? '';
  const v4 = parseIpv4(ip);
  if (v4) return v4[0] === 198 && (v4[1] === 18 || v4[1] === 19);
  const groups = expandIpv6(ip);
  if (!groups) return false;
  const embedded = embeddedIpv4FromIpv6(groups);
  return embedded ? isProxyFakeIp(embedded) : false;
}

/**
 * Classifies whether an IP address belongs to loopback, RFC1918 private, CGNAT,
 * link-local, cloud metadata, multicast, or reserved ranges.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip =
    rawIp
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/gu, '')
      .split('%', 1)[0] ?? '';
  if (!ip) return true;
  if (isCloudMetadataIp(ip)) return true;

  const v4 = parseIpv4(ip);
  if (v4) {
    const [a, b] = v4;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
    if (a >= 224) return true; // multicast & reserved
    return false;
  }

  const groups = expandIpv6(ip);
  if (!groups) return true;
  if (groups.every((g) => g === 0)) return true; // ::
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true; // ::1
  if ((groups[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((groups[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((groups[0]! & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true; // documentation
  const embedded = embeddedIpv4FromIpv6(groups);
  if (embedded) return isPrivateOrReservedIp(embedded);
  return false;
}

export function isLocalHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.$/u, '');
  if (!lower) return true;
  if (LOCAL_HOSTNAMES.has(lower)) return true;
  return LOCAL_HOSTNAME_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

export interface AssertPublicUrlOptions {
  /** Allow loopback hosts (e.g. local SearXNG on 127.0.0.1 / localhost). Cloud metadata is always blocked. */
  allowLoopback?: boolean;
  /** Optional owner-approved exact local-network endpoint allowlist match (scheme + host + port + path prefix). */
  trustedLanEndpoint?: TrustedLanEndpoint;
  /** Allow plain http:// scheme (default: true for public URLs, can require HTTPS). */
  requireHttps?: boolean;
  /** Allow DNS-resolved public hostnames mapped into local proxy Fake-IP space (198.18.0.0/15). Never applies to literal IP URLs. */
  allowProxyFakeIp?: boolean;
  /** Optional proxy resolver used to allow non-local public hostnames to delegate DNS to an explicit proxy when local DNS fails. */
  proxyResolver?: (url: string) => Promise<string>;
  /** Injectable DNS resolver for deterministic testing. */
  lookupImpl?: DnsLookupFn;
}

export function hasActiveProxyDirective(directive: string | undefined): boolean {
  if (!directive) return false;
  return directive
    .split(';')
    .map((part) => part.trim())
    .some((part) => /^(?:PROXY|HTTPS|SOCKS|SOCKS4|SOCKS5)\s+\S+/iu.test(part));
}

const defaultLookup: DnsLookupFn = async (hostname: string) => {
  const results = await lookup(hostname, { all: true, verbatim: true });
  return results.map((item) => ({ address: item.address, family: item.family }));
};

/**
 * Resolves and validates a URL, returning both the parsed URL and the verified
 * IP records so callers can pin outbound sockets to those addresses and prevent
 * DNS-rebinding TOCTOU windows.
 */
export async function resolvePublicUrl(
  rawUrl: string,
  options: AssertPublicUrlOptions = {},
): Promise<ValidatedPublicUrl> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new HostError('WEB_URL_INVALID', { url: rawUrl.slice(0, 200) });
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new HostError('WEB_URL_BLOCKED', { reason: 'UNSUPPORTED_SCHEME', protocol: parsed.protocol });
  }
  if (options.requireHttps && parsed.protocol !== 'https:') {
    const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
    const isExplicitLoopback = options.allowLoopback && (bareHost === 'localhost' || isLoopbackIp(bareHost));
    if (!isExplicitLoopback) {
      throw new HostError('WEB_URL_BLOCKED', { reason: 'HTTPS_REQUIRED' });
    }
  }
  if (parsed.username || parsed.password) {
    throw new HostError('WEB_URL_BLOCKED', { reason: 'CREDENTIALS_IN_URL' });
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  if (!host) {
    throw new HostError('WEB_URL_INVALID');
  }

  const effectivePort = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  const parsedScheme = parsed.protocol === 'https:' ? 'https' : 'http';
  const rawPathname = parsed.pathname || '/';
  const safeLanPathMatch = (prefixes: readonly string[] | undefined): boolean => {
    if (!prefixes || prefixes.length === 0) return true;
    if (/(?:%2f|%5c|%2e|\\|\/\.\.(?:\/|$)|^\.\.(?:\/|$))/i.test(rawPathname)) return false;
    let decoded = rawPathname;
    try {
      decoded = decodeURIComponent(rawPathname);
    } catch {
      return false;
    }
    if (decoded.includes('\\') || decoded.split('/').some((seg) => seg === '..')) return false;
    return prefixes.some((prefix) =>
      prefix === '/'
        ? true
        : prefix.endsWith('/')
          ? rawPathname.startsWith(prefix)
          : rawPathname === prefix || rawPathname.startsWith(`${prefix}/`),
    );
  };
  const matchedTrustedLan =
    options.trustedLanEndpoint?.enabled &&
    options.trustedLanEndpoint.scheme === parsedScheme &&
    options.trustedLanEndpoint.host === host.replace(/\.$/u, '') &&
    options.trustedLanEndpoint.port === effectivePort &&
    safeLanPathMatch(options.trustedLanEndpoint.allowedPathPrefixes)
      ? options.trustedLanEndpoint
      : undefined;

  const allowLoopback = options.allowLoopback === true;
  const ipFamily = isIP(host);
  if (ipFamily) {
    if (isCloudMetadataIp(host)) {
      throw new HostError('WEB_SSRF_BLOCKED', { reason: 'CLOUD_METADATA_IP', host });
    }
    if (isPrivateOrReservedIp(host) && !(allowLoopback && isLoopbackIp(host)) && !matchedTrustedLan) {
      throw new HostError('WEB_SSRF_BLOCKED', { reason: 'PRIVATE_IP', host });
    }
    return { url: parsed, addresses: [{ address: host, family: ipFamily }] };
  }

  if (isLocalHostname(host)) {
    if (!(allowLoopback && (host === 'localhost' || host.endsWith('.localhost'))) && !matchedTrustedLan) {
      throw new HostError('WEB_SSRF_BLOCKED', { reason: 'LOCAL_HOSTNAME', host });
    }
  }

  const resolveDns = options.lookupImpl ?? defaultLookup;
  let records: Array<{ address: string; family: number }>;
  try {
    records = await resolveDns(host);
  } catch {
    if (!matchedTrustedLan && options.proxyResolver) {
      const directive = await options.proxyResolver(parsed.href).catch(() => '');
      if (hasActiveProxyDirective(directive)) {
        return { url: parsed, addresses: [] };
      }
    }
    throw new HostError('WEB_DNS_FAILED', { host });
  }
  if (!records.length) {
    if (!matchedTrustedLan && options.proxyResolver) {
      const directive = await options.proxyResolver(parsed.href).catch(() => '');
      if (hasActiveProxyDirective(directive)) {
        return { url: parsed, addresses: [] };
      }
    }
    throw new HostError('WEB_DNS_FAILED', { host });
  }

  for (const record of records) {
    if (isCloudMetadataIp(record.address)) {
      throw new HostError('WEB_SSRF_BLOCKED', { reason: 'CLOUD_METADATA_IP', host });
    }
    if (isPrivateOrReservedIp(record.address)) {
      const permittedLoopback = allowLoopback && isLoopbackIp(record.address);
      const permittedFakeIp = options.allowProxyFakeIp === true && isProxyFakeIp(record.address);
      if (!permittedLoopback && !permittedFakeIp && !matchedTrustedLan) {
        throw new HostError('WEB_SSRF_BLOCKED', { reason: 'PRIVATE_IP', host });
      }
    }
  }

  return { url: parsed, addresses: records };
}

/**
 * Validates that a URL uses an allowed scheme, has no embedded credentials,
 * and resolves exclusively to permitted public (or explicitly allowed loopback)
 * IP addresses before any outbound request is issued.
 */
export async function assertPublicUrl(rawUrl: string, options: AssertPublicUrlOptions = {}): Promise<URL> {
  const resolved = await resolvePublicUrl(rawUrl, options);
  return resolved.url;
}

export async function readBodyLimited(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<{ buffer: Buffer; truncated: boolean }> {
  if (!body) return { buffer: Buffer.alloc(0), truncated: false };
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(Buffer.from(value.buffer, value.byteOffset, remaining));
          total += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return { buffer: Buffer.concat(chunks, total), truncated };
}

export interface GuardedFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxRedirects?: number;
  allowLoopback?: boolean;
  trustedLanEndpoint?: TrustedLanEndpoint;
  requireHttps?: boolean;
  allowProxyFakeIp?: boolean;
  proxyResolver?: (url: string) => Promise<string>;
  /** Additional header names (case-insensitive) to strip on any cross-origin redirect. */
  extraSensitiveHeaders?: readonly string[];
  fetchImpl?: typeof fetch;
  lookupImpl?: DnsLookupFn;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_REDIRECT_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie']);
const NATIVE_FETCH = globalThis.fetch;

function stripSensitiveHeaders(
  headers: Record<string, string> | undefined,
  extraSensitive?: ReadonlySet<string>,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (SENSITIVE_REDIRECT_HEADERS.has(lower) || extraSensitive?.has(lower)) continue;
    cleaned[k] = v;
  }
  return cleaned;
}

/**
 * Executes an HTTP(S) request pinned to pre-validated IP addresses via a custom
 * DNS lookup callback so no second DNS resolution can rebind to a private IP.
 */
export function pinnedNodeFetch(
  target: URL,
  addresses: ReadonlyArray<{ address: string; family: number }>,
  init: {
    method: string;
    headers?: Record<string, string>;
    body?: string;
    signal: AbortSignal;
  },
): Promise<Response> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (init.signal.aborted) {
      rejectPromise(init.signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }

    const isHttps = target.protocol === 'https:';
    const primary = addresses[0];
    if (!primary) {
      rejectPromise(new HostError('WEB_DNS_FAILED', { host: target.hostname }));
      return;
    }
    const pinnedLookup: NonNullable<http.RequestOptions['lookup']> = (_hostname, opts, cb) => {
      const callback = typeof opts === 'function' ? opts : cb;
      if (typeof opts === 'object' && opts && opts.all) {
        (callback as (err: NodeJS.ErrnoException | null, addrs: Array<{ address: string; family: number }>) => void)(
          null,
          addresses.map((entry) => ({ address: entry.address, family: entry.family })),
        );
        return;
      }
      (callback as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
        null,
        primary.address,
        primary.family,
      );
    };

    const reqOptions: https.RequestOptions = {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || undefined,
      path: `${target.pathname}${target.search}`,
      method: init.method,
      headers: init.headers,
      lookup: pinnedLookup,
      ...(isHttps ? { servername: target.hostname } : {}),
    };

    const transport = isHttps ? https : http;
    const toAbortError = () =>
      init.signal.reason instanceof Error ? init.signal.reason : new DOMException('Aborted', 'AbortError');

    const req = transport.request(reqOptions, (res) => {
      cleanupRequestAbort();
      if (init.signal.aborted) {
        const abortErr = toAbortError();
        res.destroy(abortErr);
        req.destroy(abortErr);
        rejectPromise(abortErr);
        return;
      }
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) responseHeaders.append(key, item);
        } else {
          responseHeaders.set(key, value);
        }
      }
      const status = res.statusCode ?? 502;
      const bodyAllowed = status !== 204 && status !== 205 && status !== 304;
      let webBody: ReadableStream<Uint8Array> | null = null;
      if (bodyAllowed) {
        let settledStream = false;
        let onStreamAbort: (() => void) | undefined;
        const cleanupStreamAbort = () => {
          if (settledStream) return;
          settledStream = true;
          if (onStreamAbort) init.signal.removeEventListener('abort', onStreamAbort);
        };
        webBody = new ReadableStream<Uint8Array>({
          start(controller) {
            onStreamAbort = () => {
              const abortErr = toAbortError();
              cleanupStreamAbort();
              try {
                controller.error(abortErr);
              } catch {
                // Stream controller already closed or errored.
              }
              res.destroy(abortErr);
              req.destroy(abortErr);
            };
            init.signal.addEventListener('abort', onStreamAbort, { once: true });
            if (init.signal.aborted) {
              onStreamAbort();
              return;
            }
            res.on('data', (chunk: Buffer | Uint8Array) => {
              if (settledStream) return;
              try {
                controller.enqueue(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
              } catch {
                // Stream already cancelled or errored while data arrived.
              }
            });
            res.on('end', () => {
              if (settledStream) return;
              cleanupStreamAbort();
              try {
                controller.close();
              } catch {
                // Stream already closed or errored.
              }
            });
            res.on('error', (err) => {
              if (settledStream) return;
              cleanupStreamAbort();
              try {
                controller.error(err);
              } catch {
                // Stream already closed or errored.
              }
            });
            res.on('close', () => {
              if (!settledStream && !res.complete) {
                cleanupStreamAbort();
                try {
                  controller.error(new HostError('MCP_DISCONNECTED'));
                } catch {
                  // Stream controller already closed or errored.
                }
                return;
              }
              cleanupStreamAbort();
            });
          },
          cancel() {
            cleanupStreamAbort();
            res.destroy();
            if (!req.destroyed) req.destroy();
          },
        });
      } else {
        res.resume();
      }
      resolvePromise(new Response(webBody, { status, statusText: res.statusMessage ?? '', headers: responseHeaders }));
    });

    const onRequestAbort = () => {
      const abortErr = toAbortError();
      req.destroy(abortErr);
      rejectPromise(abortErr);
    };
    const cleanupRequestAbort = () => {
      init.signal.removeEventListener('abort', onRequestAbort);
    };
    init.signal.addEventListener('abort', onRequestAbort, { once: true });

    req.on('error', (error) => {
      cleanupRequestAbort();
      rejectPromise(error);
    });

    if (init.body !== undefined) {
      req.write(init.body);
    }
    req.end();
  });
}

/**
 * Performs an SSRF-guarded HTTP(S) fetch with DNS IP pinning, manual redirect
 * re-validation, cross-origin sensitive-header stripping, loop detection,
 * omitted credentials, and strict timeout enforcement.
 */
export async function guardedFetch(
  rawUrl: string,
  options: GuardedFetchOptions = {},
): Promise<{ response: Response; finalUrl: string }> {
  const maxRedirects = options.maxRedirects ?? 5;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const visited = new Set<string>();
  let currentUrl = rawUrl.trim();
  let method = options.method ?? 'GET';
  let body = options.body;
  let headers = options.headers ? { ...options.headers } : undefined;
  const extraSensitive =
    options.extraSensitiveHeaders && options.extraSensitiveHeaders.length > 0
      ? new Set(options.extraSensitiveHeaders.map((name) => name.toLowerCase()))
      : undefined;

  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);

  const explicitFetch = options.fetchImpl;
  const registeredFetch = getRegisteredRuntimeFetch();
  const registeredKind = getRegisteredRuntimeFetchKind();
  const customFetch =
    explicitFetch ??
    (registeredFetch && registeredKind !== 'electron-net' ? registeredFetch : undefined) ??
    (globalThis.fetch !== NATIVE_FETCH ? globalThis.fetch : undefined);
  const localProxyActive = detectLocalProxyOrTun();
  const proxyResolver = options.proxyResolver ?? getRegisteredProxyResolver();

  for (let hop = 0; hop <= maxRedirects; hop++) {
    let proxyDirective: string | undefined;
    let proxyResolved = false;
    const resolveHopProxy = async (targetHref: string): Promise<string | undefined> => {
      if (proxyResolved) return proxyDirective;
      proxyResolved = true;
      if (!proxyResolver) return undefined;
      proxyDirective = await proxyResolver(targetHref).catch(() => undefined);
      return proxyDirective;
    };
    const activeSystemProxy =
      options.allowProxyFakeIp === undefined && !localProxyActive && !customFetch && proxyResolver
        ? hasActiveProxyDirective(await resolveHopProxy(currentUrl))
        : false;
    const allowProxyFakeIp =
      options.allowProxyFakeIp ?? (localProxyActive || Boolean(customFetch) || activeSystemProxy);

    const validated = await resolvePublicUrl(currentUrl, {
      allowLoopback: options.allowLoopback,
      trustedLanEndpoint: options.trustedLanEndpoint,
      requireHttps: options.requireHttps,
      allowProxyFakeIp,
      proxyResolver,
      lookupImpl: options.lookupImpl,
    });
    const href = validated.url.href;
    if (visited.has(href)) {
      throw new HostError('WEB_REDIRECT_LOOP', { url: href });
    }
    visited.add(href);

    if (!customFetch && registeredFetch && registeredKind === 'electron-net' && proxyResolver && !proxyResolved) {
      await resolveHopProxy(href);
    }
    const useElectronProxyFetch =
      !customFetch &&
      registeredFetch &&
      registeredKind === 'electron-net' &&
      (validated.addresses.length === 0 || hasActiveProxyDirective(proxyDirective));

    let response: Response;
    try {
      if (customFetch || useElectronProxyFetch) {
        const transportFetch = customFetch ?? registeredFetch!;
        response = await transportFetch(href, {
          method,
          headers,
          body,
          redirect: 'manual',
          credentials: 'omit',
          signal: combinedSignal,
        });
      } else {
        response = await pinnedNodeFetch(validated.url, validated.addresses, {
          method,
          headers,
          body,
          signal: combinedSignal,
        });
      }
    } catch (error) {
      if (options.signal?.aborted) throw new HostError('EXECUTION_CANCELLED');
      const isTimeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      throw new HostError(isTimeout ? 'WEB_FETCH_TIMEOUT' : 'WEB_NETWORK_ERROR', {
        message: error instanceof Error ? error.message.slice(0, 200) : 'Network error',
      });
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get('location');
      void response.body?.cancel().catch(() => {});
      if (!location) {
        return { response, finalUrl: href };
      }
      if (hop === maxRedirects) {
        throw new HostError('WEB_TOO_MANY_REDIRECTS', { maxRedirects });
      }
      const nextUrl = new URL(location, href);
      if (options.trustedLanEndpoint && nextUrl.origin !== validated.url.origin) {
        throw new HostError('WEB_SSRF_BLOCKED', {
          reason: 'TRUSTED_LAN_CROSS_ORIGIN_REDIRECT',
          from: validated.url.origin,
          to: nextUrl.origin,
        });
      }
      if (nextUrl.origin !== validated.url.origin) {
        headers = stripSensitiveHeaders(headers, extraSensitive);
      }
      currentUrl = nextUrl.href;
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
      }
      continue;
    }

    return { response, finalUrl: href };
  }

  throw new HostError('WEB_TOO_MANY_REDIRECTS', { maxRedirects });
}
