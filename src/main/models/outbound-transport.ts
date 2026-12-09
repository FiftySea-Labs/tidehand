import { Agent, type Dispatcher, ProxyAgent, fetch as undiciFetch } from 'undici';
import { createLogger } from '../diagnostics/logger';
import { isPrivateOrLoopbackHost, resolveSystemProxyForUrl } from '../remote/proxy-agent';
import {
  getRegisteredProxyResolver,
  onModelProxyCacheReset,
  registerModelNetworkFetch,
  registerModelProxyResolver,
  resetModelProxyCache,
} from './proxy-env';
import { createSocks5UndiciConnector } from './socks5-connector';

export { resetModelProxyCache };

const transportLog = createLogger('models:transport', { stream: 'runtime' });

const CONNECT_ATTEMPT_TIMEOUT_MS = 2_500;
const PROXY_RESOLVE_TIMEOUT_MS = 2_000;
const PROXY_CACHE_TTL_MS = 30_000;
const PROXY_TIMEOUT_CACHE_TTL_MS = 5_000;
const PROXY_CACHE_MAX_ENTRIES = 256;
const DISPATCHER_POOL_MAX_ENTRIES = 8;
const EVICTED_DISPATCHER_CLOSE_GRACE_MS = 60_000;

export interface OutboundProxyTarget {
  kind: 'http' | 'socks5';
  url: string;
  host: string;
  port: number;
  authHeader?: string;
  username?: string;
  password?: string;
}

export interface LoopbackRefusedEndpoint {
  address: string;
  port?: number;
}

export interface ModelOutboundTransportOptions {
  resolveProxy?: (url: string) => Promise<string>;
  isResolverReady?: () => boolean;
  env?: NodeJS.ProcessEnv;
  scutilOutput?: string;
  now?: () => number;
  proxyResolveTimeoutMs?: number;
}

export interface ModelOutboundTransport {
  fetch: typeof fetch;
  resolveProxyTarget: (url: string, signal?: AbortSignal) => Promise<OutboundProxyTarget | undefined>;
  clearCache: () => void;
  close: () => Promise<void>;
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function isLoopbackAddress(address: string): boolean {
  const lower = stripIpv6Brackets(address.trim().toLowerCase());
  if (!lower) return false;
  if (lower === 'localhost' || lower === '::1') return true;
  if (lower.startsWith('::ffff:')) return isLoopbackAddress(lower.slice('::ffff:'.length));
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(lower);
}

/**
 * Parses a semicolon-delimited Chromium/PAC proxy directive string
 * (e.g. `PROXY 127.0.0.1:7897; SOCKS5 127.0.0.1:7897; DIRECT`).
 * Prefers the first supported HTTP proxy, falls back to SOCKS5, and stops at DIRECT.
 */
export function parseChromiumProxyDirective(directive: string): string | undefined {
  let socks5Fallback: string | undefined;
  for (const rawEntry of directive.split(';')) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    const spaceIdx = entry.indexOf(' ');
    const kind = (spaceIdx === -1 ? entry : entry.slice(0, spaceIdx)).toUpperCase();
    if (kind === 'DIRECT') break;
    const hostPort = spaceIdx === -1 ? '' : entry.slice(spaceIdx + 1).trim();
    if (!hostPort) continue;
    if (kind === 'PROXY') return `http://${hostPort}`;
    if (kind === 'HTTPS') return `https://${hostPort}`;
    if (kind === 'SOCKS5' || kind === 'SOCKS') {
      socks5Fallback ??= `socks5://${hostPort}`;
    }
  }
  return socks5Fallback;
}

/**
 * Normalizes a proxy URL (`http://`, `https://`, `socks5://`, `socks5h://`)
 * into a structured transport target with optional Basic auth header.
 */
export function parseOutboundProxyUrl(raw: string): OutboundProxyTarget | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return undefined;
  }
  const scheme = parsed.protocol.toLowerCase();
  if (scheme !== 'http:' && scheme !== 'https:' && scheme !== 'socks5:' && scheme !== 'socks5h:') {
    return undefined;
  }
  const host = stripIpv6Brackets(parsed.hostname);
  if (!host) return undefined;
  const port = parsed.port ? Number(parsed.port) : scheme === 'https:' ? 443 : scheme === 'http:' ? 80 : 1080;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
  const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
  const password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
  const kind: OutboundProxyTarget['kind'] = scheme === 'socks5:' || scheme === 'socks5h:' ? 'socks5' : 'http';
  const authHeader =
    kind === 'http' && (username !== undefined || password !== undefined)
      ? `Basic ${Buffer.from(`${username ?? ''}:${password ?? ''}`, 'utf8').toString('base64')}`
      : undefined;
  const cleanUrl = `${kind === 'socks5' ? 'socks5' : scheme.slice(0, -1)}://${parsed.host}`;
  return {
    kind,
    url: cleanUrl,
    host,
    port,
    ...(authHeader ? { authHeader } : {}),
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
  };
}

/**
 * Redacts credentials from a proxy URL before logging.
 */
export function redactProxyUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol && parsed.host) {
      return `${parsed.protocol}//${parsed.host}`;
    }
    return parsed.origin !== 'null' ? parsed.origin : raw.replace(/\/\/[^/@]+@/gu, '//***@');
  } catch {
    return raw.replace(/\/\/[^/@]+@/gu, '//***@');
  }
}

/**
 * Walks an error and its `cause`/`errors` chain to detect `ECONNREFUSED`
 * against a loopback endpoint (e.g. a stopped local proxy at `127.0.0.1:7897`).
 */
export function findLoopbackRefusedEndpoint(error: unknown): LoopbackRefusedEndpoint | undefined {
  const seen = new Set<unknown>();
  const queue: unknown[] = [error];
  let steps = 0;
  while (queue.length > 0 && steps < 24) {
    steps += 1;
    const current = queue.shift();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    const rec = current as {
      code?: unknown;
      address?: unknown;
      port?: unknown;
      cause?: unknown;
      errors?: unknown;
    };
    if (rec.code === 'ECONNREFUSED' && typeof rec.address === 'string' && isLoopbackAddress(rec.address)) {
      const port = typeof rec.port === 'number' && Number.isFinite(rec.port) ? rec.port : undefined;
      return { address: rec.address, ...(port !== undefined ? { port } : {}) };
    }
    if (Array.isArray(rec.errors)) {
      for (const nested of rec.errors) queue.push(nested);
    }
    if (rec.cause !== undefined) queue.push(rec.cause);
  }
  return undefined;
}

function matchesHostPattern(hostname: string, rawPattern: string): boolean {
  const host = hostname.toLowerCase();
  const pattern = rawPattern.trim().toLowerCase();
  if (!pattern) return false;
  if (pattern === '*') return true;
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(1);
    return host === pattern.slice(2) || host.endsWith(suffix);
  }
  if (pattern.startsWith('.')) {
    return host === pattern.slice(1) || host.endsWith(pattern);
  }
  return host === pattern;
}

function isBypassedByNoProxy(hostname: string, env: NodeJS.ProcessEnv): boolean {
  const raw = env.NO_PROXY ?? env.no_proxy ?? '';
  if (!raw.trim()) return false;
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const hostOnly = trimmed.replace(/:\d+$/u, '');
    if (matchesHostPattern(hostname, hostOnly)) return true;
  }
  return false;
}

function resolveEnvProxyUrl(parsed: URL, env: NodeJS.ProcessEnv): string | undefined {
  if (isBypassedByNoProxy(parsed.hostname, env)) return undefined;
  const isSecure = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
  const keys = isSecure
    ? ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'HTTP_PROXY', 'http_proxy']
    : ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];
  for (const key of keys) {
    const candidate = env[key];
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return undefined;
}

function resolveCacheKey(parsed: URL): string {
  return `${parsed.origin}${parsed.pathname}`;
}

function dispatcherKey(target: OutboundProxyTarget): string {
  return JSON.stringify([
    target.kind,
    target.url,
    target.authHeader ?? '',
    target.username ?? '',
    target.password ?? '',
  ]);
}

function closeDispatcherAfterGrace(dispatcher: Dispatcher): void {
  const timer = setTimeout(() => {
    void dispatcher.close().catch(() => {});
  }, EVICTED_DISPATCHER_CLOSE_GRACE_MS);
  timer.unref?.();
}

/**
 * Creates an undici-backed outbound HTTP transport for model API requests.
 *
 * Proxy discovery delegates to explicit env vars, the registered Electron
 * `session.defaultSession.resolveProxy` callback (PAC & OS proxy aware), and
 * macOS `scutil` fallback, while actual socket I/O runs on Node's `undici`
 * stack rather than Chromium's `net` module. This prevents seamless same-IP
 * Wi-Fi roaming events from aborting active SSE streams with
 * `net::ERR_NETWORK_CHANGED`.
 */
export function createModelOutboundTransport(options?: ModelOutboundTransportOptions): ModelOutboundTransport {
  const now = options?.now ?? Date.now;
  const proxyResolveTimeoutMs = options?.proxyResolveTimeoutMs ?? PROXY_RESOLVE_TIMEOUT_MS;
  const proxyCache = new Map<string, { target: OutboundProxyTarget | undefined; expiresAt: number }>();
  const dispatcherPool = new Map<string, Dispatcher>();
  let directAgent: Agent | undefined;

  const getDirectAgent = (): Agent => {
    directAgent ??= new Agent({
      allowH2: false,
      headersTimeout: 0,
      bodyTimeout: 0,
      connect: {
        autoSelectFamily: true,
        autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_TIMEOUT_MS,
      },
    });
    return directAgent;
  };

  const getProxyDispatcher = (target: OutboundProxyTarget): Dispatcher => {
    const key = dispatcherKey(target);
    const existing = dispatcherPool.get(key);
    if (existing) {
      // Refresh LRU ordering.
      dispatcherPool.delete(key);
      dispatcherPool.set(key, existing);
      return existing;
    }
    if (dispatcherPool.size >= DISPATCHER_POOL_MAX_ENTRIES) {
      const oldestKey = dispatcherPool.keys().next().value;
      if (oldestKey !== undefined) {
        const evicted = dispatcherPool.get(oldestKey);
        dispatcherPool.delete(oldestKey);
        if (evicted) closeDispatcherAfterGrace(evicted);
      }
    }
    const proxyTlsConnectOpts = {
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_TIMEOUT_MS,
    };
    const created: Dispatcher =
      target.kind === 'socks5'
        ? new Agent({
            allowH2: false,
            headersTimeout: 0,
            bodyTimeout: 0,
            connect: createSocks5UndiciConnector({
              host: target.host,
              port: target.port,
              username: target.username,
              password: target.password,
            }),
          })
        : new ProxyAgent({
            uri: target.url,
            ...(target.authHeader ? { token: target.authHeader } : {}),
            allowH2: false,
            headersTimeout: 0,
            bodyTimeout: 0,
            proxyTls: proxyTlsConnectOpts as unknown as NonNullable<ProxyAgent.Options['proxyTls']>,
            requestTls: proxyTlsConnectOpts as unknown as NonNullable<ProxyAgent.Options['requestTls']>,
          });
    dispatcherPool.set(key, created);
    return created;
  };

  type ProxyResolverOutcome =
    | { kind: 'proxy'; raw: string }
    | { kind: 'direct' }
    | { kind: 'not_ready' }
    | { kind: 'timeout' }
    | { kind: 'error' };

  const resolveProxyViaCallback = async (
    resolver: (url: string) => Promise<string>,
    url: string,
    signal?: AbortSignal,
  ): Promise<ProxyResolverOutcome> => {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        resolver(url).then((directive): ProxyResolverOutcome => {
          const raw = parseChromiumProxyDirective(directive);
          return raw ? { kind: 'proxy', raw } : { kind: 'direct' };
        }),
        new Promise<ProxyResolverOutcome>((resolve) => {
          timer = setTimeout(() => resolve({ kind: 'timeout' }), proxyResolveTimeoutMs);
          timer.unref?.();
        }),
        new Promise<never>((_resolve, reject) => {
          if (!signal) return;
          onAbort = () => reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort && signal) signal.removeEventListener('abort', onAbort);
    }
  };

  const resolveProxyTarget = async (url: string, signal?: AbortSignal): Promise<OutboundProxyTarget | undefined> => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return undefined;
    }
    if (isPrivateOrLoopbackHost(parsed.hostname)) return undefined;

    const env = options?.env ?? process.env;
    if (isBypassedByNoProxy(parsed.hostname, env)) return undefined;

    const fromEnv = resolveEnvProxyUrl(parsed, env);
    if (fromEnv) {
      const target = parseOutboundProxyUrl(fromEnv);
      if (target) return target;
      transportLog.warn('Unsupported proxy URL from environment; using direct connection', {
        upstream: parsed.origin,
        proxy: redactProxyUrl(fromEnv),
      });
      return undefined;
    }

    const cacheKey = resolveCacheKey(parsed);
    const cached = proxyCache.get(cacheKey);
    if (cached && cached.expiresAt > now()) {
      return cached.target;
    }

    const resolver = options?.resolveProxy ?? getRegisteredProxyResolver();
    let outcome: ProxyResolverOutcome | undefined;

    if (resolver) {
      if (options?.isResolverReady && !options.isResolverReady()) {
        outcome = { kind: 'not_ready' };
      } else {
        try {
          outcome = await resolveProxyViaCallback(resolver, cacheKey, signal);
        } catch (err) {
          if (signal?.aborted) throw err;
          outcome = { kind: 'error' };
          transportLog.warn('System proxy resolution failed; falling back to direct/OS probe', {
            upstream: parsed.origin,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    let rawProxy = outcome?.kind === 'proxy' ? outcome.raw : undefined;
    const shouldFallbackToSystemProbe = !resolver || outcome?.kind === 'not_ready' || outcome?.kind === 'error';

    if (shouldFallbackToSystemProbe) {
      try {
        rawProxy = await resolveSystemProxyForUrl(cacheKey, {
          env,
          ...(options?.scutilOutput !== undefined ? { scutilOutput: options.scutilOutput } : {}),
        });
      } catch {
        rawProxy = undefined;
      }
    }

    const target = rawProxy ? parseOutboundProxyUrl(rawProxy) : undefined;
    if (outcome?.kind !== 'not_ready') {
      if (proxyCache.size >= PROXY_CACHE_MAX_ENTRIES) {
        proxyCache.clear();
      }
      proxyCache.set(cacheKey, {
        target,
        expiresAt: now() + (outcome?.kind === 'timeout' ? PROXY_TIMEOUT_CACHE_TTL_MS : PROXY_CACHE_TTL_MS),
      });
    }
    return target;
  };

  const transportFetch: typeof fetch = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const isRequestInput = typeof Request !== 'undefined' && input instanceof Request;
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const signal = init?.signal ?? (isRequestInput ? input.signal : undefined);

    const proxyTarget = await resolveProxyTarget(url, signal ?? undefined);
    const dispatcher = proxyTarget ? getProxyDispatcher(proxyTarget) : getDirectAgent();

    try {
      const response = await undiciFetch(input as Parameters<typeof undiciFetch>[0], {
        ...(init as Parameters<typeof undiciFetch>[1]),
        dispatcher,
      });
      return response as unknown as Response;
    } catch (err) {
      if (proxyTarget && isLoopbackAddress(proxyTarget.host)) {
        const refused = findLoopbackRefusedEndpoint(err);
        if (refused) {
          const endpoint = refused.port !== undefined ? `${refused.address}:${refused.port}` : refused.address;
          const wrapped = Object.assign(
            new Error(
              `Local outbound proxy at ${endpoint} refused connection (ECONNREFUSED). Verify that your local proxy service is running.`,
              { cause: err },
            ),
            {
              code: 'LOCAL_PROXY_UNREACHABLE',
              proxyEndpoint: endpoint,
            },
          );
          throw wrapped;
        }
      }
      throw err;
    }
  }) as typeof fetch;

  const clearCache = (): void => {
    proxyCache.clear();
  };

  const close = async (): Promise<void> => {
    const dispatchers: Dispatcher[] = [...dispatcherPool.values()];
    dispatcherPool.clear();
    if (directAgent) {
      dispatchers.push(directAgent);
      directAgent = undefined;
    }
    proxyCache.clear();
    await Promise.allSettled(dispatchers.map((d) => d.close()));
  };

  return {
    fetch: transportFetch,
    resolveProxyTarget,
    clearCache,
    close,
  };
}

/**
 * Registers the desktop model proxy resolver and wires the default Node undici
 * outbound transport for model requests (with an opt-out env escape hatch).
 */
export function registerDefaultModelTransport(
  fallbackFetch: typeof fetch,
  resolveProxy: (url: string) => Promise<string>,
  options?: { isResolverReady?: () => boolean },
): ModelOutboundTransport {
  const safeResolver = (url: string): Promise<string> =>
    options?.isResolverReady && !options.isResolverReady() ? Promise.resolve('DIRECT') : resolveProxy(url);
  registerModelProxyResolver(safeResolver);
  const transport = createModelOutboundTransport({
    resolveProxy,
    ...(options?.isResolverReady ? { isResolverReady: options.isResolverReady } : {}),
  });
  onModelProxyCacheReset(() => transport.clearCache());
  registerModelNetworkFetch(process.env.TIDEHAND_MODEL_TRANSPORT === 'electron' ? fallbackFetch : transport.fetch);
  return transport;
}
