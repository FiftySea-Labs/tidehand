import { execFile } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import { attachSpkiPinVerifier, createPinnedTlsAgent } from './pinned-tls-agent';

export type RelayProxyMode = 'auto' | 'direct' | 'system';

const SCUTIL_CACHE_TTL_MS = 15_000;

interface ScutilProxySnapshot {
  fetchedAt: number;
  httpsProxy?: string;
  httpProxy?: string;
  exceptions: string[];
}

let cachedScutilSnapshot: ScutilProxySnapshot | undefined;
let inflightScutilRead: Promise<ScutilProxySnapshot> | undefined;

export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const lower = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!lower) return true;
  if (lower === 'localhost' || lower === '::1' || lower.endsWith('.local')) return true;
  if (
    lower.startsWith('127.') ||
    lower.startsWith('10.') ||
    lower.startsWith('192.168.') ||
    lower.startsWith('169.254.')
  ) {
    return true;
  }
  const m172 = /^172\.(\d+)\./.exec(lower);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  const mCgnat = /^100\.(\d+)\./.exec(lower);
  if (mCgnat) {
    const second = Number(mCgnat[1]);
    if (second >= 64 && second <= 127) return true;
  }
  return false;
}

function matchesHostPattern(hostname: string, rawPattern: string): boolean {
  const host = hostname.toLowerCase();
  const pattern = rawPattern.trim().toLowerCase();
  if (!pattern) return false;
  if (pattern === '*') return true;
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(1); // `.example.com`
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
    const hostOnly = trimmed.replace(/:\d+$/, '');
    if (matchesHostPattern(hostname, hostOnly)) return true;
  }
  return false;
}

export function normalizeProxyUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (!parsed.hostname) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/**
 * Parses PAC-style proxy directives returned by Electron `session.resolveProxy`
 * (e.g. `"PROXY 127.0.0.1:7897; DIRECT"`).
 */
export function parsePacProxyDirective(directive: string): string | undefined {
  if (!directive || typeof directive !== 'string') return undefined;
  for (const entry of directive.split(';')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (/^DIRECT$/i.test(trimmed)) return undefined;
    const match = /^(PROXY|HTTP|HTTPS)\s+([^\s]+)$/i.exec(trimmed);
    if (match) {
      const scheme = match[1]!.toUpperCase() === 'HTTPS' ? 'https' : 'http';
      return normalizeProxyUrl(`${scheme}://${match[2]!}`);
    }
  }
  return undefined;
}

/**
 * Parses macOS `scutil --proxy` output into structured HTTP/HTTPS proxy URLs
 * and exception host patterns.
 */
export function parseScutilProxyOutput(output: string): Omit<ScutilProxySnapshot, 'fetchedAt'> {
  const httpsEnabled = /^\s*HTTPSEnable\s*:\s*1\s*$/m.test(output);
  const httpsHost = /^\s*HTTPSProxy\s*:\s*(\S+)\s*$/m.exec(output)?.[1];
  const httpsPort = /^\s*HTTPSPort\s*:\s*(\d+)\s*$/m.exec(output)?.[1];

  const httpEnabled = /^\s*HTTPEnable\s*:\s*1\s*$/m.test(output);
  const httpHost = /^\s*HTTPProxy\s*:\s*(\S+)\s*$/m.exec(output)?.[1];
  const httpPort = /^\s*HTTPPort\s*:\s*(\d+)\s*$/m.exec(output)?.[1];

  const exceptions: string[] = [];
  const exBlock = /ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/m.exec(output);
  if (exBlock?.[1]) {
    for (const line of exBlock[1].split('\n')) {
      const item = /^\s*\d+\s*:\s*(\S+)\s*$/.exec(line);
      if (item?.[1]) exceptions.push(item[1]);
    }
  }

  return {
    httpsProxy:
      httpsEnabled && httpsHost && httpsPort ? normalizeProxyUrl(`http://${httpsHost}:${httpsPort}`) : undefined,
    httpProxy: httpEnabled && httpHost && httpPort ? normalizeProxyUrl(`http://${httpHost}:${httpPort}`) : undefined,
    exceptions,
  };
}

async function readMacScutilProxySnapshot(now = Date.now): Promise<ScutilProxySnapshot> {
  const ts = now();
  if (cachedScutilSnapshot && ts - cachedScutilSnapshot.fetchedAt < SCUTIL_CACHE_TTL_MS) {
    return cachedScutilSnapshot;
  }
  if (inflightScutilRead) return inflightScutilRead;
  inflightScutilRead = new Promise<ScutilProxySnapshot>((resolve) => {
    if (process.platform !== 'darwin') {
      const empty: ScutilProxySnapshot = { fetchedAt: now(), exceptions: [] };
      cachedScutilSnapshot = empty;
      resolve(empty);
      return;
    }
    execFile('/usr/sbin/scutil', ['--proxy'], { timeout: 1_500 }, (err, stdout) => {
      const parsed =
        !err && typeof stdout === 'string'
          ? parseScutilProxyOutput(stdout)
          : { httpsProxy: undefined, httpProxy: undefined, exceptions: [] };
      const snap: ScutilProxySnapshot = { fetchedAt: now(), ...parsed };
      cachedScutilSnapshot = snap;
      resolve(snap);
    });
  }).finally(() => {
    inflightScutilRead = undefined;
  });
  return inflightScutilRead;
}

/**
 * Triggers a non-blocking background refresh of the macOS system proxy cache
 * and returns the latest known status synchronously for diagnostics views.
 */
export function hasCachedMacSystemProxy(): boolean {
  if (process.platform !== 'darwin') return false;
  if (!cachedScutilSnapshot || Date.now() - cachedScutilSnapshot.fetchedAt >= SCUTIL_CACHE_TTL_MS) {
    void readMacScutilProxySnapshot().catch(() => {});
  }
  return Boolean(cachedScutilSnapshot?.httpsProxy || cachedScutilSnapshot?.httpProxy);
}

/**
 * Invalidates the cached macOS `scutil --proxy` snapshot so system wake or
 * network transitions immediately re-evaluate proxy settings.
 */
export function resetCachedMacSystemProxy(): void {
  cachedScutilSnapshot = undefined;
}

/**
 * Resolves an HTTP(S) CONNECT proxy URL for a target Relay URL while always
 * bypassing loopback and private LAN/overlay addresses.
 */
export async function resolveSystemProxyForUrl(
  targetUrl: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    resolveProxy?: (url: string) => Promise<string>;
    scutilOutput?: string;
  },
): Promise<string | undefined> {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return undefined;
  }
  if (isPrivateOrLoopbackHost(parsed.hostname)) return undefined;

  const env = options?.env ?? process.env;
  if (!isBypassedByNoProxy(parsed.hostname, env)) {
    const isSecure = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
    const envKeys = isSecure
      ? ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'HTTP_PROXY', 'http_proxy']
      : ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];
    for (const key of envKeys) {
      const candidate = env[key];
      if (typeof candidate === 'string' && candidate.trim()) {
        const normalized = normalizeProxyUrl(candidate);
        if (normalized) return normalized;
      }
    }
  }

  if (options?.resolveProxy) {
    try {
      const httpProbeUrl = `${parsed.protocol === 'ws:' ? 'http:' : 'https:'}//${parsed.host}${parsed.pathname}`;
      const directive = await options.resolveProxy(httpProbeUrl);
      const fromPac = parsePacProxyDirective(directive);
      if (fromPac) return fromPac;
    } catch {
      // Fall through to OS probe.
    }
  }

  const scutil =
    options?.scutilOutput !== undefined
      ? { fetchedAt: Date.now(), ...parseScutilProxyOutput(options.scutilOutput) }
      : await readMacScutilProxySnapshot();
  if (scutil.exceptions.some((pattern) => matchesHostPattern(parsed.hostname, pattern))) {
    return undefined;
  }
  const isSecure = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
  return isSecure ? (scutil.httpsProxy ?? scutil.httpProxy) : (scutil.httpProxy ?? scutil.httpsProxy);
}

/**
 * Zero-dependency HTTP CONNECT tunneling agent for Node `ws` (`wss://` and `ws://`)
 * compatible with Clash Verge / Mihomo / Surge / corporate HTTP proxies.
 */
class HttpConnectTunnelAgent extends http.Agent {
  private readonly proxyUrl: URL;
  private readonly secureTarget: boolean;
  private readonly spkiPin?: string;
  private readonly pendingSockets = new Set<net.Socket>();
  private destroyed = false;

  constructor(proxyUrl: string, secureTarget: boolean, spkiPin?: string) {
    super({ keepAlive: false });
    this.proxyUrl = new URL(proxyUrl);
    this.secureTarget = secureTarget;
    this.spkiPin = spkiPin;
    // Match `http.ClientRequest` protocol validation for both `ws://` (`http:`) and `wss://` (`https:`).
    (this as unknown as { protocol: string }).protocol = secureTarget ? 'https:' : 'http:';
  }

  override destroy(): void {
    this.destroyed = true;
    for (const sock of this.pendingSockets) {
      sock.destroy();
    }
    this.pendingSockets.clear();
    super.destroy();
  }

  override createConnection(
    options: https.RequestOptions & { host?: string; hostname?: string; port?: number | string; servername?: string },
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null {
    if (this.destroyed) {
      callback?.(new Error('PROXY_AGENT_DESTROYED'), null as unknown as Duplex);
      return null;
    }

    const rawTargetHost = options.hostname || options.host || 'localhost';
    const cleanTargetHost = rawTargetHost.replace(/^\[|\]$/g, '');
    const targetPort = Number(options.port) || (this.secureTarget ? 443 : 80);
    const connectAuthority = cleanTargetHost.includes(':')
      ? `[${cleanTargetHost}]:${targetPort}`
      : `${cleanTargetHost}:${targetPort}`;
    const proxyHost = this.proxyUrl.hostname.replace(/^\[|\]$/g, '');
    const proxyPort = Number(this.proxyUrl.port) || (this.proxyUrl.protocol === 'https:' ? 443 : 80);
    const proxyIsTls = this.proxyUrl.protocol === 'https:';
    const proxyServerName = net.isIP(proxyHost) === 0 ? proxyHost : undefined;

    const rawSocket: net.Socket = proxyIsTls
      ? tls.connect({ host: proxyHost, port: proxyPort, ...(proxyServerName ? { servername: proxyServerName } : {}) })
      : net.connect({ host: proxyHost, port: proxyPort });
    this.pendingSockets.add(rawSocket);

    let headerBuf = '';
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      this.pendingSockets.delete(rawSocket);
      rawSocket.removeListener('data', onData);
      rawSocket.removeListener('error', onError);
      rawSocket.removeListener('close', onPrematureClose);
      rawSocket.destroy();
      callback?.(err, rawSocket);
    };

    const onError = (err: Error) => fail(err);
    const onPrematureClose = () => fail(new Error('PROXY_CONNECT_CLOSED'));

    const onData = (chunk: Buffer) => {
      if (this.destroyed || settled) {
        fail(new Error('PROXY_AGENT_DESTROYED'));
        return;
      }
      headerBuf += chunk.toString('latin1');
      const headerEnd = headerBuf.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (headerBuf.length > 16_384) fail(new Error('PROXY_HEADER_TOO_LARGE'));
        return;
      }
      const statusLine = headerBuf.slice(0, headerBuf.indexOf('\r\n'));
      const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(statusLine);
      const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
      if (statusCode !== 200) {
        fail(new Error(`PROXY_CONNECT_STATUS_${statusCode || 'INVALID'}`));
        return;
      }

      settled = true;
      this.pendingSockets.delete(rawSocket);
      rawSocket.removeListener('data', onData);
      rawSocket.removeListener('error', onError);
      rawSocket.removeListener('close', onPrematureClose);

      const leftover = Buffer.from(headerBuf.slice(headerEnd + 4), 'latin1');
      if (leftover.byteLength > 0) {
        rawSocket.unshift(leftover);
      }

      if (!this.secureTarget) {
        callback?.(null, rawSocket);
        return;
      }

      const rawServerName = (options.servername || cleanTargetHost).replace(/^\[|\]$/g, '');
      const tlsServerName = net.isIP(rawServerName) === 0 ? rawServerName : undefined;
      const tlsSocket = tls.connect({
        socket: rawSocket,
        ...(tlsServerName ? { servername: tlsServerName } : {}),
        minVersion: 'TLSv1.2',
        rejectUnauthorized: this.spkiPin ? false : options.rejectUnauthorized !== false,
      });
      if (this.spkiPin) {
        attachSpkiPinVerifier(tlsSocket, this.spkiPin);
      }
      callback?.(null, tlsSocket);
    };

    rawSocket.on('error', onError);
    rawSocket.on('close', onPrematureClose);
    rawSocket.on('data', onData);

    const authHeader =
      this.proxyUrl.username || this.proxyUrl.password
        ? `Proxy-Authorization: Basic ${Buffer.from(
            `${decodeURIComponent(this.proxyUrl.username)}:${decodeURIComponent(this.proxyUrl.password)}`,
          ).toString('base64')}\r\n`
        : '';
    const connectReq =
      `CONNECT ${connectAuthority} HTTP/1.1\r\n` +
      `Host: ${connectAuthority}\r\n` +
      authHeader +
      `Proxy-Connection: keep-alive\r\n\r\n`;

    const writeConnect = () => {
      if (this.destroyed || settled) {
        fail(new Error('PROXY_AGENT_DESTROYED'));
        return;
      }
      rawSocket.write(connectReq);
    };
    if (proxyIsTls) {
      rawSocket.once('secureConnect', writeConnect);
    } else {
      rawSocket.once('connect', writeConnect);
    }

    // Async callback delivers the tunnelled socket once HTTP CONNECT succeeds.
    return null;
  }
}

export function createRelayProxyAgent(
  proxyUrl: string,
  targetWsUrl: string,
  options?: { spkiPin?: string },
): http.Agent {
  const secureTarget = targetWsUrl.startsWith('wss:') || targetWsUrl.startsWith('https:');
  return new HttpConnectTunnelAgent(proxyUrl, secureTarget, options?.spkiPin);
}

export interface RelayHttpResponseLike {
  readonly status: number;
  readonly ok: boolean;
  getHeader(name: string): string | null;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export interface PerformRelayHttpRequestOptions {
  url: string | URL;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  proxyUrl?: string;
  /** Optional 43-char base64url SHA-256(SPKI) pin for self-signed custom relays. */
  spkiPin?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

const DEFAULT_RELAY_HTTP_TIMEOUT_MS = 12_000;
const MAX_RELAY_HTTP_RESPONSE_BYTES = 2 * 1024 * 1024;

/**
 * Performs a bounded-timeout Relay control-plane HTTP request.
 * Uses standard `fetch` when dialing directly (preserving test mocks) and tunnels
 * through `HttpConnectTunnelAgent` when an HTTP(S) proxy URL is provided.
 */
export async function performRelayHttpRequest(options: PerformRelayHttpRequestOptions): Promise<RelayHttpResponseLike> {
  if (options.signal?.aborted) {
    throw new Error('RELAY_HTTP_ABORTED');
  }
  const targetUrl = options.url instanceof URL ? options.url : new URL(options.url);
  const timeoutMs = options.timeoutMs ?? DEFAULT_RELAY_HTTP_TIMEOUT_MS;

  if (!options.proxyUrl && !options.spkiPin) {
    const fetchImpl = options.fetchImpl ?? fetch;
    const ctrl = new AbortController();
    let timedOut = false;
    const onOuterAbort = () => ctrl.abort();
    options.signal?.addEventListener('abort', onOuterAbort, { once: true });
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            ctrl.abort();
          }, timeoutMs)
        : undefined;
    timer?.unref?.();
    try {
      const res = await fetchImpl(targetUrl, {
        method: options.method,
        headers: options.headers,
        ...(options.body !== undefined ? { body: options.body } : {}),
        signal: ctrl.signal,
      });
      const getHeader = (name: string) => res.headers?.get?.(name) ?? null;

      // Buffer and validate the response body while the timeout/abort guard is still active
      // so a stalled response body after headers cannot hang control-plane requests indefinitely.
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let totalBytes = 0;
        const onAbortBody = () => {
          void reader.cancel(new Error(timedOut ? 'RELAY_HTTP_TIMEOUT' : 'RELAY_HTTP_ABORTED')).catch(() => {});
        };
        ctrl.signal.addEventListener('abort', onAbortBody, { once: true });
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              totalBytes += value.byteLength;
              if (totalBytes > MAX_RELAY_HTTP_RESPONSE_BYTES) {
                await reader.cancel(new Error('RELAY_HTTP_RESPONSE_TOO_LARGE')).catch(() => {});
                throw new Error('RELAY_HTTP_RESPONSE_TOO_LARGE');
              }
              chunks.push(value);
            }
          }
          if (ctrl.signal.aborted) {
            throw new Error(timedOut ? 'RELAY_HTTP_TIMEOUT' : 'RELAY_HTTP_ABORTED');
          }
        } finally {
          ctrl.signal.removeEventListener('abort', onAbortBody);
        }
        const rawText = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString(
          'utf8',
        );
        return {
          status: res.status,
          ok: res.ok,
          getHeader,
          json: async () => JSON.parse(rawText),
          text: async () => rawText,
        };
      }

      if (typeof res.text === 'function') {
        const rawText = await res.text();
        if (ctrl.signal.aborted) {
          throw new Error(timedOut ? 'RELAY_HTTP_TIMEOUT' : 'RELAY_HTTP_ABORTED');
        }
        if (Buffer.byteLength(rawText, 'utf8') > MAX_RELAY_HTTP_RESPONSE_BYTES) {
          throw new Error('RELAY_HTTP_RESPONSE_TOO_LARGE');
        }
        return {
          status: res.status,
          ok: res.ok,
          getHeader,
          json: async () => JSON.parse(rawText),
          text: async () => rawText,
        };
      }

      const parsed = typeof res.json === 'function' ? await res.json() : {};
      if (ctrl.signal.aborted) {
        throw new Error(timedOut ? 'RELAY_HTTP_TIMEOUT' : 'RELAY_HTTP_ABORTED');
      }
      return {
        status: res.status,
        ok: res.ok,
        getHeader,
        json: async () => parsed,
        text: async () => JSON.stringify(parsed),
      };
    } catch (err) {
      if (timedOut) throw new Error('RELAY_HTTP_TIMEOUT');
      if (options.signal?.aborted) throw new Error('RELAY_HTTP_ABORTED');
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener('abort', onOuterAbort);
    }
  }

  const isHttps = targetUrl.protocol === 'https:';
  const agent = options.proxyUrl
    ? createRelayProxyAgent(options.proxyUrl, targetUrl.toString(), { spkiPin: options.spkiPin })
    : options.spkiPin && isHttps
      ? createPinnedTlsAgent(options.spkiPin)
      : undefined;
  const transport = isHttps ? https : http;
  const reqHeaders: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.body !== undefined) {
    reqHeaders['content-length'] = String(Buffer.byteLength(options.body, 'utf8'));
  }

  return new Promise<RelayHttpResponseLike>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const req = transport.request(
      {
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname,
        port: targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: options.method,
        headers: reqHeaders,
        agent,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on('data', (chunk: Buffer | string) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
          totalBytes += buf.byteLength;
          if (totalBytes > MAX_RELAY_HTTP_RESPONSE_BYTES) {
            fail(new Error('RELAY_HTTP_RESPONSE_TOO_LARGE'));
            res.destroy();
            return;
          }
          chunks.push(buf);
        });
        res.on('end', () => {
          if (settled) return;
          settled = true;
          cleanup();
          const rawText = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 0;
          resolve({
            status,
            ok: status >= 200 && status < 300,
            getHeader: (name) => {
              const val = res.headers[name.toLowerCase()];
              if (Array.isArray(val)) return val.join(', ');
              return typeof val === 'string' ? val : null;
            },
            json: async () => JSON.parse(rawText),
            text: async () => rawText,
          });
        });
        res.on('error', (err) => fail(err));
      },
    );

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      options.signal?.removeEventListener('abort', onOuterAbort);
      agent?.destroy();
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      req.destroy();
      reject(err);
    };

    const onOuterAbort = () => fail(new Error('RELAY_HTTP_ABORTED'));
    options.signal?.addEventListener('abort', onOuterAbort, { once: true });

    if (timeoutMs > 0) {
      timer = setTimeout(() => fail(new Error('RELAY_HTTP_TIMEOUT')), timeoutMs);
      timer.unref?.();
    }

    req.on('error', (err) => fail(err));
    if (options.body !== undefined) {
      req.write(options.body, 'utf8');
    }
    req.end();
  });
}

export interface PerformRelayHttpWithProxyModeOptions extends Omit<PerformRelayHttpRequestOptions, 'proxyUrl'> {
  proxyMode: RelayProxyMode;
  resolveSystemProxy?: (url: string) => Promise<string | undefined>;
}

/**
 * Executes a bounded-timeout Relay HTTP request honoring `direct` / `system` / `auto`
 * proxy policies (including loopback/private bypass and `auto` direct -> system proxy fallback).
 */
export async function performRelayHttpWithProxyMode(
  options: PerformRelayHttpWithProxyModeOptions,
): Promise<RelayHttpResponseLike> {
  const targetUrl = options.url instanceof URL ? options.url : new URL(options.url);
  const canUseProxy = !isPrivateOrLoopbackHost(targetUrl.hostname);
  const resolveProxy = async (): Promise<string | undefined> => {
    if (!canUseProxy) return undefined;
    const resolver = options.resolveSystemProxy ?? ((url: string) => resolveSystemProxyForUrl(url));
    return resolver(targetUrl.toString()).catch(() => undefined);
  };

  const initialProxyUrl = options.proxyMode === 'system' ? await resolveProxy() : undefined;
  try {
    return await performRelayHttpRequest({ ...options, url: targetUrl, proxyUrl: initialProxyUrl });
  } catch (err) {
    if (options.proxyMode === 'auto' && !initialProxyUrl) {
      const fallbackProxyUrl = await resolveProxy();
      if (fallbackProxyUrl) {
        return performRelayHttpRequest({ ...options, url: targetUrl, proxyUrl: fallbackProxyUrl });
      }
    }
    throw err;
  }
}
