import { resolveSystemProxyForUrl } from '../remote/proxy-agent';

const DEFAULT_PROXY_PROBE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const PROXY_CACHE_TTL_MS = 15_000;
const REQUIRED_NO_PROXY_HOSTS = ['localhost', '127.0.0.1', '::1'] as const;

const PASSTHROUGH_TLS_AND_USER_KEYS = ['SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'USER', 'LOGNAME'] as const;
const EXPLICIT_PROXY_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
] as const;

let registeredFetch: typeof fetch | undefined;
let registeredProxyResolver: ((url: string) => Promise<string>) | undefined;
let cachedResolvedProxy: { fetchedAt: number; targetUrl: string; proxyUrl?: string } | undefined;
const proxyCacheResetListeners = new Set<() => void>();

/**
 * Registers a proxy-aware fetch implementation (such as Electron's `net.fetch`)
 * for model HTTP requests and OAuth token exchanges without introducing Electron
 * imports into headless server bundles.
 */
export function registerModelNetworkFetch(fetchImpl: typeof fetch | undefined): void {
  registeredFetch = fetchImpl;
}

/**
 * Returns the active model HTTP fetch implementation, falling back to Node's
 * global `fetch` when running outside Electron.
 */
export function getModelNetworkFetch(): typeof fetch {
  return registeredFetch ?? fetch;
}

/**
 * Registers an OS/session proxy resolver (such as Electron's
 * `session.defaultSession.resolveProxy`) for model child processes.
 */
export function registerModelProxyResolver(resolver: ((url: string) => Promise<string>) | undefined): void {
  registeredProxyResolver = resolver;
  cachedResolvedProxy = undefined;
}

/**
 * Returns the host-registered OS/session proxy resolver when available.
 */
export function getRegisteredProxyResolver(): ((url: string) => Promise<string>) | undefined {
  return registeredProxyResolver;
}

/**
 * Registers a listener invoked whenever `resetModelProxyCache()` is called.
 */
export function onModelProxyCacheReset(listener: () => void): () => void {
  proxyCacheResetListeners.add(listener);
  return () => {
    proxyCacheResetListeners.delete(listener);
  };
}

/**
 * Clears the cached system proxy lookup (intended for tests or network resets).
 */
export function resetModelProxyCache(): void {
  cachedResolvedProxy = undefined;
  for (const listener of proxyCacheResetListeners) {
    try {
      listener();
    } catch {
      // Ignore cache reset listener errors.
    }
  }
}

/**
 * Ensures loopback addresses (`localhost`, `127.0.0.1`, `::1`) are always listed
 * in `NO_PROXY` so local OAuth loopback callbacks and local model servers
 * (Ollama / LM Studio / vLLM) bypass external HTTP proxies.
 */
export function mergeLoopbackNoProxy(existing?: string): string {
  const entries = (existing ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const seen = new Set(entries.map((item) => item.toLowerCase()));
  for (const required of REQUIRED_NO_PROXY_HOSTS) {
    if (!seen.has(required)) {
      entries.push(required);
      seen.add(required);
    }
  }
  return entries.join(',');
}

/**
 * Builds proxy and TLS environment variables for model CLI child processes
 * (Antigravity, Codex, Claude Code, OpenCode, Pi).
 *
 * Resolution priority:
 * 1. Explicit proxy environment variables in `env` (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, etc.)
 * 2. Registered Electron session proxy resolver (`resolveProxy`)
 * 3. macOS system proxy (`scutil --proxy`) via `resolveSystemProxyForUrl`
 */
export async function buildModelProxyEnv(options?: {
  targetUrl?: string;
  env?: NodeJS.ProcessEnv;
  resolveProxy?: (url: string) => Promise<string>;
  scutilOutput?: string;
  skipCache?: boolean;
}): Promise<NodeJS.ProcessEnv> {
  const sourceEnv = options?.env ?? process.env;
  const result: NodeJS.ProcessEnv = {};

  for (const key of PASSTHROUGH_TLS_AND_USER_KEYS) {
    const val = sourceEnv[key];
    if (typeof val === 'string' && val.trim()) {
      result[key] = val;
    }
  }

  let hasExplicitProxy = false;
  for (const key of EXPLICIT_PROXY_KEYS) {
    const val = sourceEnv[key];
    if (typeof val === 'string' && val.trim()) {
      result[key] = val.trim();
      hasExplicitProxy = true;
    }
  }

  if (!hasExplicitProxy) {
    const targetUrl = options?.targetUrl ?? DEFAULT_PROXY_PROBE_URL;
    const useCache =
      !options?.skipCache &&
      options?.env === undefined &&
      options?.resolveProxy === undefined &&
      options?.scutilOutput === undefined;

    let proxyUrl: string | undefined;
    if (
      useCache &&
      cachedResolvedProxy &&
      cachedResolvedProxy.targetUrl === targetUrl &&
      Date.now() - cachedResolvedProxy.fetchedAt < PROXY_CACHE_TTL_MS
    ) {
      proxyUrl = cachedResolvedProxy.proxyUrl;
    } else {
      try {
        proxyUrl = await resolveSystemProxyForUrl(targetUrl, {
          env: sourceEnv,
          resolveProxy: options?.resolveProxy ?? registeredProxyResolver,
          scutilOutput: options?.scutilOutput,
        });
      } catch {
        proxyUrl = undefined;
      }
      if (useCache) {
        cachedResolvedProxy = { fetchedAt: Date.now(), targetUrl, proxyUrl };
      }
    }

    if (proxyUrl) {
      result.HTTPS_PROXY = proxyUrl;
      result.https_proxy = proxyUrl;
      result.HTTP_PROXY = proxyUrl;
      result.http_proxy = proxyUrl;
    }
  }

  const noProxy = mergeLoopbackNoProxy(sourceEnv.NO_PROXY ?? sourceEnv.no_proxy);
  result.NO_PROXY = noProxy;
  result.no_proxy = noProxy;
  return result;
}
