import { isIP } from 'node:net';
import { HostError, type Data } from '../../shared/host';
import { buildMcpJsonRpcHostError } from './mcp-errors';
import { getRegisteredProxyResolver } from '../models/proxy-env';
import { getRegisteredRuntimeFetch, getRegisteredRuntimeFetchKind } from '../platform/runtime-fetch';
import { detectLocalProxyOrTun } from '../remote/proxy-diagnostics';
import {
  hasActiveProxyDirective,
  isCloudMetadataIp,
  isLocalHostname,
  isLoopbackIp,
  isPrivateOrReservedIp,
  pinnedNodeFetch,
  resolvePublicUrl,
  type DnsLookupFn,
  type ValidatedPublicUrl,
} from './net-guard';

export const MAX_MCP_HTTP_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const DEFAULT_HTTP_REQUEST_TIMEOUT_MS = 30_000;
const SESSION_DELETE_TIMEOUT_MS = 5_000;
const NATIVE_FETCH = globalThis.fetch;
const SESSION_EXPIRED_BODY_RE =
  /\b(?:mcp-session-id|server not initialized|not initialized|session\s+(?:not\s+found|expired|invalid|unknown|closed|terminated)|(?:invalid|unknown|missing|expired)\s+session)\b/i;

/** Internal symbol forwarding an already DNS-validated endpoint record into `createAuthorizedMcpFetch`. */
export const MCP_PREVALIDATED_FETCH = Symbol('mcpPrevalidatedFetch');

export interface PreValidatedMcpFetch {
  (input: string | URL | Request, init?: RequestInit): Promise<Response>;
  [MCP_PREVALIDATED_FETCH]?: (url: string, init: RequestInit, preValidated: ValidatedPublicUrl) => Promise<Response>;
}

export interface McpWafChallengeInfo {
  provider: 'cloudflare' | 'vercel';
  action: 'challenge' | 'deny';
}

/** Classifies Cloudflare (`cf-mitigated`) or Vercel (`x-vercel-mitigated`) WAF challenges on HTTP 403/429. */
export function detectWafChallenge(response: Response): McpWafChallengeInfo | undefined {
  const cfMitigated = response.headers.get('cf-mitigated')?.trim().toLowerCase();
  if (cfMitigated?.split(',').some((part) => part.trim() === 'challenge')) {
    return { provider: 'cloudflare', action: 'challenge' };
  }
  const vercelMitigated = response.headers.get('x-vercel-mitigated')?.trim().toLowerCase();
  const action = vercelMitigated
    ?.split(',')
    .map((part) => part.trim())
    .find((part): part is 'challenge' | 'deny' => part === 'challenge' || part === 'deny');
  return action ? { provider: 'vercel', action } : undefined;
}

function isExpiredSessionHttpError(status: number, hadSessionId: boolean, bodyPreview?: string): boolean {
  if (!hadSessionId) return false;
  return status === 404 || (status === 400 && Boolean(bodyPreview && SESSION_EXPIRED_BODY_RE.test(bodyPreview)));
}

export interface SafeMcpEndpointOptions {
  lookupImpl?: DnsLookupFn;
  allowLoopback?: boolean;
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '[::1]' || normalized === '::1';
}

function assertStaticMcpHostAllowed(hostname: string, loopback: boolean): void {
  const bareHost = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, '');
  if (!bareHost) throw new HostError('MCP_URL_INVALID');
  if (isIP(bareHost)) {
    if (isCloudMetadataIp(bareHost)) throw new HostError('MCP_URL_INVALID', { reason: 'CLOUD_METADATA_IP' });
    if (isPrivateOrReservedIp(bareHost) && !(loopback && isLoopbackIp(bareHost))) {
      throw new HostError('MCP_URL_INVALID', { reason: 'PRIVATE_IP' });
    }
    return;
  }
  if (isLocalHostname(bareHost) && !loopback) throw new HostError('MCP_URL_INVALID', { reason: 'LOCAL_HOSTNAME' });
}

/** Validates and normalizes an HTTP MCP endpoint URL while preserving per-account fragment `accountKey`. */
export function normalizeRemoteMcpUrl(rawUrl: string): { upstreamUrl: string; accountKey: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new HostError('MCP_URL_INVALID');
  }
  if (parsed.username || parsed.password) throw new HostError('MCP_URL_INVALID');
  const loopback = isLoopbackHostname(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new HostError('MCP_URL_INVALID');
  }
  assertStaticMcpHostAllowed(parsed.hostname, loopback);
  const accountKey = parsed.href;
  parsed.hash = '';
  return { upstreamUrl: parsed.href, accountKey };
}

/** Performs DNS-aware SSRF validation for an outbound HTTP MCP request and returns IP-pinned target info. */
export async function resolveSafeMcpEndpointUrl(
  rawUrl: string,
  options?: SafeMcpEndpointOptions,
): Promise<ValidatedPublicUrl> {
  const { upstreamUrl } = normalizeRemoteMcpUrl(rawUrl);
  const parsed = new URL(upstreamUrl);
  const loopback = isLoopbackHostname(parsed.hostname);
  const allowLoopback = options?.allowLoopback ?? true;
  if (loopback && !allowLoopback) {
    throw new HostError('MCP_URL_INVALID', { reason: 'LOOPBACK_NOT_ALLOWED' });
  }
  try {
    const proxyResolver = getRegisteredProxyResolver();
    const registeredFetch = getRegisteredRuntimeFetch();
    const registeredKind = getRegisteredRuntimeFetchKind();
    const hasCustomNonElectronFetch =
      Boolean(registeredFetch && registeredKind !== 'electron-net') || globalThis.fetch !== NATIVE_FETCH;
    const localProxyActive = detectLocalProxyOrTun();
    const activeSystemProxy =
      !localProxyActive && !hasCustomNonElectronFetch && proxyResolver
        ? hasActiveProxyDirective(await proxyResolver(upstreamUrl).catch(() => undefined))
        : false;
    const resolved = await resolvePublicUrl(upstreamUrl, {
      allowLoopback,
      requireHttps: !loopback || !allowLoopback,
      allowProxyFakeIp: localProxyActive || hasCustomNonElectronFetch || activeSystemProxy,
      proxyResolver,
      lookupImpl: options?.lookupImpl,
    });
    if (!loopback && resolved.addresses.some((record) => isLoopbackIp(record.address))) {
      throw new HostError('MCP_URL_INVALID', { reason: 'DNS_REBIND_LOOPBACK' });
    }
    return resolved;
  } catch (err) {
    if (err instanceof HostError) {
      if (err.code === 'MCP_URL_INVALID') throw err;
      if (err.code === 'WEB_SSRF_BLOCKED' || err.code === 'WEB_URL_BLOCKED' || err.code === 'WEB_URL_INVALID') {
        throw new HostError('MCP_URL_INVALID', err.details);
      }
      if (err.code === 'WEB_DNS_FAILED') {
        throw new HostError('MCP_CONNECTION_FAILED', { reason: 'dns_failed' });
      }
    }
    throw err;
  }
}

/** Performs DNS-aware SSRF validation for an outbound HTTP MCP request via `net-guard`. */
export async function assertSafeMcpEndpointUrl(rawUrl: string, options?: SafeMcpEndpointOptions): Promise<URL> {
  return (await resolveSafeMcpEndpointUrl(rawUrl, options)).url;
}

function headersInitToRecord(headers: RequestInit['headers']): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  new Headers(headers).forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

/** Dispatches a single DNS-validated HTTP MCP request, pinning resolved IPs on the Node fetch path. */
export async function dispatchSafeMcpFetch(
  url: string,
  init: RequestInit,
  fetchImpl?: typeof fetch,
  options?: SafeMcpEndpointOptions,
  preValidated?: ValidatedPublicUrl,
): Promise<Response> {
  const validated = preValidated ?? (await resolveSafeMcpEndpointUrl(url, options));
  const explicitCustomFetch = fetchImpl && fetchImpl !== NATIVE_FETCH ? fetchImpl : undefined;
  const preValidatedDispatch = (explicitCustomFetch as PreValidatedMcpFetch | undefined)?.[MCP_PREVALIDATED_FETCH];
  if (preValidatedDispatch) {
    return preValidatedDispatch(validated.url.href, init, validated);
  }
  const registeredFetch = getRegisteredRuntimeFetch();
  const registeredKind = getRegisteredRuntimeFetchKind();
  const nonElectronCustomFetch =
    explicitCustomFetch ??
    (registeredFetch && registeredKind !== 'electron-net' ? registeredFetch : undefined) ??
    (globalThis.fetch !== NATIVE_FETCH ? globalThis.fetch : undefined);

  let activeSystemProxy = false;
  if (!nonElectronCustomFetch && registeredFetch && registeredKind === 'electron-net') {
    const proxyResolver = getRegisteredProxyResolver();
    if (proxyResolver) {
      const directive = await proxyResolver(validated.url.href).catch(() => undefined);
      activeSystemProxy = hasActiveProxyDirective(directive);
    }
  }

  const canUsePinnedNode =
    !nonElectronCustomFetch &&
    !activeSystemProxy &&
    validated.addresses.length > 0 &&
    (init.body === undefined || init.body === null || typeof init.body === 'string');
  if (canUsePinnedNode) {
    const signal = init.signal ?? new AbortController().signal;
    return pinnedNodeFetch(validated.url, validated.addresses, {
      method: init.method ?? 'GET',
      headers: headersInitToRecord(init.headers),
      body: typeof init.body === 'string' ? init.body : undefined,
      signal,
    });
  }
  return (nonElectronCustomFetch ?? registeredFetch ?? fetch)(validated.url.href, init);
}

/** Returns a log-safe URL (`origin + pathname`, stripping credentials, query, and fragment). */
export function sanitizeUrlForLog(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return undefined;
  }
}

function readChunkWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (!signal) return reader.read();
  const abortError = () => (signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
  if (signal.aborted) {
    void reader.cancel().catch(() => {
      // Best-effort cancellation on pre-aborted signal.
    });
    return Promise.reject(abortError());
  }
  return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
    const onAbort = () => {
      void reader.cancel().catch(() => {
        // Best-effort cancellation when stream abort fires mid-read.
      });
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    reader.read().then(
      (result) => {
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/** Reads a bounded UTF-8 response body, aborting promptly when `signal` fires. */
export async function readBoundedText(
  response: Response,
  limit = MAX_MCP_HTTP_RESPONSE_BYTES,
  signal?: AbortSignal,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await readChunkWithAbort(reader, signal);
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        throw new HostError('MCP_FRAME_TOO_LARGE');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks, total));
}

/** Follows up to 3 same-origin HTTP redirects (301/302/303/307/308) without leaking cross-origin credentials. */
export async function fetchSameOriginSafe(
  url: string,
  init: RequestInit,
  fetchImpl?: typeof fetch,
  options?: SafeMcpEndpointOptions,
): Promise<Response> {
  const initialValidated = await resolveSafeMcpEndpointUrl(url, options);
  const initialOrigin = initialValidated.url.origin;
  let current = initialValidated.url.href;
  let currentInit: RequestInit = init;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const validated = hop === 0 ? initialValidated : await resolveSafeMcpEndpointUrl(current, options);
    const response = await dispatchSafeMcpFetch(
      current,
      { ...currentInit, redirect: 'manual' },
      fetchImpl,
      options,
      validated,
    );
    if (
      response.status === 301 ||
      response.status === 302 ||
      response.status === 303 ||
      response.status === 307 ||
      response.status === 308
    ) {
      const location = response.headers.get('location');
      if (!location) return response;
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        await response.body?.cancel().catch(() => {});
        throw new HostError('MCP_CONNECTION_FAILED', { reason: 'invalid_redirect' });
      }
      if (next.origin !== initialOrigin) {
        await response.body?.cancel().catch(() => {});
        throw new HostError('MCP_CONNECTION_FAILED', { reason: 'cross_origin_redirect' });
      }
      await response.body?.cancel().catch(() => {});
      current = next.href;
      if (response.status === 303) currentInit = { ...currentInit, method: 'GET', body: undefined };
      continue;
    }
    return response;
  }
  throw new HostError('MCP_CONNECTION_FAILED', { reason: 'redirect_limit' });
}

function parseSseEventBlock(block: string): Data[] {
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  if (!dataLines.length) return [];
  const payload = dataLines.join('\n').trim();
  if (!payload || payload === '[DONE]') return [];
  try {
    const parsed: unknown = JSON.parse(payload);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is Data => Boolean(item) && typeof item === 'object' && !Array.isArray(item));
    }
    return parsed && typeof parsed === 'object' ? [parsed as Data] : [];
  } catch {
    // Ignore non-JSON SSE comments or keep-alive payloads.
    return [];
  }
}

function extractSseJsonRpcFrames(body: string): Data[] {
  return body.split(/\r?\n\r?\n/).flatMap(parseSseEventBlock);
}

function frameMatchesId(frame: Data, id: number): boolean {
  return frame.id === id || (typeof frame.id === 'string' && frame.id === String(id));
}

function sanitizeRpcMessage(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 240) : undefined;
}

/** Incrementally parses `text/event-stream` until the JSON-RPC response matching `id` arrives (or EOF). */
async function readSseResponseUntilId(
  response: Response,
  id: number,
  onNotification: (frame: Data) => void,
  limit = MAX_MCP_HTTP_RESPONSE_BYTES,
  signal?: AbortSignal,
): Promise<Data | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let buffer = '';
  let totalBytes = 0;
  let matched: Data | undefined;

  const drainEvents = (flushAll: boolean) => {
    for (;;) {
      const match = /\r?\n\r?\n/.exec(buffer);
      if (!match) break;
      const block = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      for (const frame of parseSseEventBlock(block)) {
        if (typeof frame.method === 'string') onNotification(frame);
        if (frameMatchesId(frame, id)) matched = frame;
      }
      if (matched) return;
    }
    if (flushAll && buffer.trim()) {
      for (const frame of parseSseEventBlock(buffer)) {
        if (typeof frame.method === 'string') onNotification(frame);
        if (frameMatchesId(frame, id)) matched = frame;
      }
      buffer = '';
    }
  };

  try {
    for (;;) {
      const { done, value } = await readChunkWithAbort(reader, signal);
      if (done) {
        buffer += decoder.decode();
        drainEvents(true);
        break;
      }
      totalBytes += value.byteLength;
      if (totalBytes > limit) {
        await reader.cancel().catch(() => {});
        throw new HostError('MCP_FRAME_TOO_LARGE');
      }
      buffer += decoder.decode(value, { stream: true });
      drainEvents(false);
      if (matched) {
        await reader.cancel().catch(() => {
          // Best-effort close once target JSON-RPC response frame has arrived.
        });
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  return matched;
}

export interface McpTransport {
  directoryVersion: number;
  setProtocolVersion?(version: string): void;
  notify(method: string, params?: Data): void | Promise<void>;
  request(method: string, params?: Data, timeout?: number, signal?: AbortSignal): Promise<Data>;
  stop(reason?: string): void;
}

/**
 * Streamable HTTP MCP transport (spec 2025-03-26 / 2025-06-18 / 2025-11-25)
 * supporting both direct JSON responses and incremental text/event-stream responses.
 */
export class HttpMcpConnection implements McpTransport {
  directoryVersion = 0;
  private nextId = 1;
  private sessionId?: string;
  private protocolVersion?: string;
  private stopReason?: string;
  private readonly controller = new AbortController();
  private readonly externalSignal?: AbortSignal;

  constructor(
    private readonly url: string,
    private readonly headers: Record<string, string>,
    signal?: AbortSignal,
    private readonly fetchImpl?: typeof fetch,
    private readonly lookupImpl?: DnsLookupFn,
  ) {
    if (signal?.aborted) throw new HostError('RUN_CANCELLED');
    this.externalSignal = signal;
    signal?.addEventListener('abort', this.abort, { once: true });
  }

  private abort = () => {
    this.stop('RUN_CANCELLED');
  };

  setProtocolVersion(version: string): void {
    this.protocolVersion = version;
  }

  get isClosed(): boolean {
    return this.controller.signal.aborted;
  }

  get currentSessionId(): string | undefined {
    return this.sessionId;
  }

  private buildHeaders(includeContentType = true): Record<string, string> {
    return {
      ...(includeContentType ? { 'content-type': 'application/json' } : {}),
      accept: 'application/json, text/event-stream',
      'user-agent': 'TideHand/0.1',
      ...this.headers,
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
      ...(this.protocolVersion ? { 'mcp-protocol-version': this.protocolVersion } : {}),
    };
  }

  /** Sends a best-effort HTTP `DELETE` to terminate an active `mcp-session-id` on eviction/shutdown. */
  terminateSession(): Promise<void> {
    const sid = this.sessionId;
    if (!sid) return Promise.resolve();
    this.sessionId = undefined;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SESSION_DELETE_TIMEOUT_MS);
    timer.unref?.();
    return fetchSameOriginSafe(
      this.url,
      { method: 'DELETE', headers: { ...this.buildHeaders(false), 'mcp-session-id': sid }, signal: ctrl.signal },
      this.fetchImpl,
      this.lookupImpl ? { lookupImpl: this.lookupImpl } : undefined,
    )
      .then((response) => response.body?.cancel().catch(() => {}))
      .catch(() => {
        // Best-effort MCP Streamable HTTP session termination.
      })
      .finally(() => clearTimeout(timer));
  }

  private handleNotification(frame: Data): void {
    if (frame.method === 'notifications/tools/list_changed') {
      this.directoryVersion++;
    }
  }

  async notify(method: string, params?: Data): Promise<void> {
    if (this.controller.signal.aborted) return;
    try {
      const response = await fetchSameOriginSafe(
        this.url,
        {
          method: 'POST',
          headers: this.buildHeaders(),
          body: JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }),
          signal: this.controller.signal,
        },
        this.fetchImpl,
        this.lookupImpl ? { lookupImpl: this.lookupImpl } : undefined,
      );
      await response.body?.cancel().catch(() => {});
    } catch {
      // Notifications are best-effort over HTTP.
    }
  }

  async request(
    method: string,
    params?: Data,
    timeout = DEFAULT_HTTP_REQUEST_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<Data> {
    if (signal?.aborted) throw new HostError('RUN_CANCELLED');
    if (this.controller.signal.aborted) throw new HostError(this.stopReason ?? 'MCP_DISCONNECTED');
    const id = this.nextId++;
    const timeoutController = new AbortController();
    const onParentAbort = () => timeoutController.abort();
    this.controller.signal.addEventListener('abort', onParentAbort, { once: true });
    const requestSignal = signal ? AbortSignal.any([timeoutController.signal, signal]) : timeoutController.signal;
    const timer = setTimeout(() => timeoutController.abort(), timeout);
    try {
      const sentSessionId = this.sessionId;
      const response = await fetchSameOriginSafe(
        this.url,
        {
          method: 'POST',
          headers: this.buildHeaders(),
          body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }),
          signal: requestSignal,
        },
        this.fetchImpl,
        this.lookupImpl ? { lookupImpl: this.lookupImpl } : undefined,
      );
      const nextSession = response.headers.get('mcp-session-id');
      if (nextSession) this.sessionId = nextSession;
      if (response.status === 401) {
        const wwwAuthenticate = response.headers.get('www-authenticate') ?? undefined;
        await response.body?.cancel().catch(() => {});
        throw new HostError('MCP_AUTH_REQUIRED', wwwAuthenticate ? { wwwAuthenticate } : undefined);
      }
      if (response.status === 403 || response.status === 429) {
        const waf = detectWafChallenge(response);
        if (waf) {
          await response.body?.cancel().catch(() => {});
          const providerLabel = waf.provider === 'cloudflare' ? 'Cloudflare' : 'Vercel';
          throw new HostError('MCP_CONNECTION_FAILED', {
            status: response.status,
            method,
            wafBlocked: true,
            wafProvider: waf.provider,
            wafAction: waf.action,
            reason: 'waf_blocked',
            message: `Blocked by ${providerLabel} bot protection (${waf.action})`,
          });
        }
      }
      if (response.status === 403) {
        await response.body?.cancel().catch(() => {});
        throw new HostError('MCP_AUTH_FAILED', { status: 403 });
      }
      if (!response.ok) {
        const shouldReadPreview =
          (method === 'tools/call' &&
            (response.status === 400 || response.status === 422 || response.status === 429)) ||
          (Boolean(sentSessionId) && (response.status === 400 || response.status === 404));
        const errorPreview = shouldReadPreview
          ? sanitizeRpcMessage(
              await readBoundedText(response, MAX_MCP_HTTP_RESPONSE_BYTES, requestSignal).catch(() => ''),
            )
          : undefined;
        if (errorPreview === undefined) await response.body?.cancel().catch(() => {});
        const sessionExpired = isExpiredSessionHttpError(response.status, Boolean(sentSessionId), errorPreview);
        if (sessionExpired && this.sessionId === sentSessionId) this.sessionId = undefined;
        const baseErr = {
          status: response.status,
          method,
          ...(sessionExpired ? { sessionExpired: true } : {}),
          ...(errorPreview ? { message: errorPreview } : {}),
        };
        if (method === 'tools/call' && response.status === 429) throw new HostError('MCP_RATE_LIMITED', baseErr);
        if (method === 'tools/call' && (response.status === 400 || response.status === 422)) {
          throw new HostError('MCP_TOOL_ERROR', baseErr);
        }
        throw new HostError(
          method === 'tools/call' ? 'MCP_RESULT_UNKNOWN' : 'MCP_CONNECTION_FAILED',
          method === 'tools/call' ? { needsVerification: true, ...baseErr } : baseErr,
        );
      }
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
      let matched: Data | undefined;
      if (contentType.includes('text/event-stream')) {
        matched = await readSseResponseUntilId(
          response,
          id,
          (frame) => this.handleNotification(frame),
          MAX_MCP_HTTP_RESPONSE_BYTES,
          requestSignal,
        );
      } else {
        const bodyText = await readBoundedText(response, MAX_MCP_HTTP_RESPONSE_BYTES, requestSignal);
        let parsed: unknown;
        try {
          parsed = JSON.parse(bodyText);
        } catch {
          // Some remote servers emit SSE events without a text/event-stream header.
          if (/(?:^|\n)data:/m.test(bodyText)) {
            const frames = extractSseJsonRpcFrames(bodyText);
            for (const frame of frames) {
              if (typeof frame.method === 'string') this.handleNotification(frame);
              if (frameMatchesId(frame, id)) matched = frame;
            }
          } else {
            throw new HostError(
              method === 'tools/call' ? 'MCP_RESULT_UNKNOWN' : 'MCP_INVALID_FRAME',
              method === 'tools/call'
                ? { needsVerification: true, method }
                : { method, contentType: contentType.slice(0, 80) },
            );
          }
        }
        if (parsed !== undefined) {
          if (Array.isArray(parsed)) {
            matched = parsed.find((item) => item && typeof item === 'object' && frameMatchesId(item as Data, id)) as
              | Data
              | undefined;
          } else if (parsed && typeof parsed === 'object') {
            matched = parsed as Data;
          }
        }
      }
      if (!matched || matched.jsonrpc !== '2.0') {
        throw new HostError(
          method === 'tools/call' ? 'MCP_RESULT_UNKNOWN' : 'MCP_INVALID_FRAME',
          method === 'tools/call' ? { needsVerification: true, method } : { method, reason: 'missing_jsonrpc_frame' },
        );
      }
      if (matched.error) {
        const errObj = typeof matched.error === 'object' && matched.error ? (matched.error as Data) : undefined;
        const rpcCode = typeof errObj?.code === 'number' ? errObj.code : undefined;
        const rpcMessage = sanitizeRpcMessage(errObj?.message);
        throw buildMcpJsonRpcHostError({ method, rpcCode, message: rpcMessage });
      }
      if (!matched.result || typeof matched.result !== 'object' || Array.isArray(matched.result)) {
        throw new HostError(
          method === 'tools/call' ? 'MCP_RESULT_UNKNOWN' : 'MCP_INVALID_FRAME',
          method === 'tools/call' ? { needsVerification: true, method } : { method, reason: 'missing_result_object' },
        );
      }
      return matched.result as Data;
    } catch (error) {
      if (error instanceof HostError) throw error;
      if (signal?.aborted) throw new HostError('RUN_CANCELLED');
      if (this.controller.signal.aborted) throw new HostError(this.stopReason ?? 'MCP_DISCONNECTED');
      if (timeoutController.signal.aborted) {
        throw new HostError(
          method === 'tools/call' ? 'MCP_RESULT_UNKNOWN' : 'MCP_TIMEOUT',
          method === 'tools/call' ? { needsVerification: true, method } : { method },
        );
      }
      throw new HostError(
        method === 'tools/call' ? 'MCP_RESULT_UNKNOWN' : 'MCP_CONNECTION_FAILED',
        method === 'tools/call' ? { needsVerification: true, method } : { method },
      );
    } finally {
      clearTimeout(timer);
      this.controller.signal.removeEventListener('abort', onParentAbort);
    }
  }

  stop(reason?: string): void {
    if (!this.stopReason && reason) this.stopReason = reason;
    if (this.controller.signal.aborted) return;
    this.controller.abort();
    this.externalSignal?.removeEventListener('abort', this.abort);
  }
}

export interface HttpSessionTarget {
  serverId: string;
  fingerprint: string;
}

export interface PooledHttpSession<TTool = unknown> {
  serverId: string;
  fingerprint: string;
  connection: HttpMcpConnection;
  protocol: string;
  hasToolsCapability: boolean;
  tools: TTool[];
  toolsFetchedAt: number;
  directoryVersion: number;
  inFlight: number;
  idleTimer?: NodeJS.Timeout;
  retired?: boolean;
  retireReason?: string;
}

interface PendingHttpBoot<TTool> {
  serverId: string;
  promise: Promise<PooledHttpSession<TTool>>;
  bootController: AbortController;
  connection?: HttpMcpConnection;
  waiters: number;
  pendingClaims: number;
  orphaned: boolean;
  completed: boolean;
  orphanReason?: string;
  cancelIfOrphaned: () => void;
}

export const DEFAULT_MCP_UNRESPONSIVE_THRESHOLD_MS = 20_000;
export const DEFAULT_MCP_UNRESPONSIVE_COOLDOWN_MS = 60_000;

export interface CreateHttpSessionPoolDeps<TTarget extends HttpSessionTarget, TTool> {
  httpIdleMs: number;
  now?: () => number;
  unresponsiveThresholdMs?: number;
  unresponsiveCooldownMs?: number;
  enableBackgroundRecoveryProbe?: boolean;
  createConnection: (target: TTarget) => HttpMcpConnection;
  discover: (
    connection: HttpMcpConnection,
    target: TTarget,
    signal?: AbortSignal,
  ) => Promise<{ tools: TTool[]; protocol: string; hasToolsCapability: boolean }>;
  requireCurrent: (target: TTarget) => void;
}

interface UnresponsiveCooldownEntry {
  serverId: string;
  expiresAt: number;
  lastError: HostError;
  probing: boolean;
  probeController?: AbortController;
}

const httpPoolKey = (serverId: string, fingerprint: string) => `${serverId}\0${fingerprint}`;

/**
 * Lightweight Streamable HTTP MCP session pool keyed by `serverId + fingerprint`.
 * Reuses `mcp-session-id` across calls, coalesces concurrent cold-start boots,
 * isolates unresponsive endpoints (`>= 20s` timeout -> `60s` cooldown with background recovery),
 * and re-initializes once when a remote server expires a session (HTTP 404/400).
 */
export function createHttpSessionPool<TTarget extends HttpSessionTarget, TTool>(
  deps: CreateHttpSessionPoolDeps<TTarget, TTool>,
) {
  const {
    httpIdleMs,
    now = Date.now,
    unresponsiveThresholdMs = DEFAULT_MCP_UNRESPONSIVE_THRESHOLD_MS,
    unresponsiveCooldownMs = DEFAULT_MCP_UNRESPONSIVE_COOLDOWN_MS,
    enableBackgroundRecoveryProbe = true,
    createConnection,
    discover,
    requireCurrent,
  } = deps;
  const pool = new Map<string, PooledHttpSession<TTool>>();
  const pending = new Map<string, PendingHttpBoot<TTool>>();
  const cooldowns = new Map<string, UnresponsiveCooldownEntry>();

  function commitDiscoveredSession(
    key: string,
    target: TTarget,
    connection: HttpMcpConnection,
    discovered: { tools: TTool[]; protocol: string; hasToolsCapability: boolean },
  ): PooledHttpSession<TTool> {
    const session: PooledHttpSession<TTool> = {
      serverId: target.serverId,
      fingerprint: target.fingerprint,
      connection,
      protocol: discovered.protocol,
      hasToolsCapability: discovered.hasToolsCapability,
      tools: discovered.tools,
      toolsFetchedAt: now(),
      directoryVersion: connection.directoryVersion,
      inFlight: 0,
    };
    cooldowns.delete(key);
    const previous = pool.get(key);
    if (previous && previous !== session) retireSession(previous, 'MCP_SERVER_CHANGED');
    pool.set(key, session);
    scheduleIdleEviction(session);
    return session;
  }

  function clearServerCooldowns(serverId: string): void {
    for (const [key, entry] of [...cooldowns.entries()]) {
      if (entry.serverId !== serverId) continue;
      entry.probeController?.abort();
      cooldowns.delete(key);
    }
  }

  function startBackgroundRecoveryProbe(key: string, target: TTarget, entry: UnresponsiveCooldownEntry): void {
    if (entry.probing || !enableBackgroundRecoveryProbe) return;
    const probeController = new AbortController();
    entry.probing = true;
    entry.probeController = probeController;
    void (async () => {
      let connection: HttpMcpConnection | undefined;
      try {
        requireCurrent(target);
        connection = createConnection(target);
        const discovered = await discover(connection, target, probeController.signal);
        if (probeController.signal.aborted || cooldowns.get(key) !== entry) {
          void connection.terminateSession();
          connection.stop('RUN_CANCELLED');
          return;
        }
        requireCurrent(target);
        commitDiscoveredSession(key, target, connection, discovered);
      } catch {
        // Keep cooldown active until expiry when background probe fails.
        void connection?.terminateSession();
        connection?.stop();
      } finally {
        if (cooldowns.get(key) === entry) {
          entry.probing = false;
          entry.probeController = undefined;
        }
      }
    })();
  }

  function teardownSession(session: PooledHttpSession<TTool>, reason: string): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
    void session.connection.terminateSession();
    session.connection.stop(reason);
  }

  function retireSession(session: PooledHttpSession<TTool>, reason = 'MCP_SESSION_EXPIRED'): void {
    session.retired = true;
    session.retireReason = reason;
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
    const key = httpPoolKey(session.serverId, session.fingerprint);
    if (pool.get(key) === session) pool.delete(key);
    if (session.inFlight === 0) teardownSession(session, reason);
  }

  function orphanPendingBoot(serverId: string, reason = 'MCP_SERVER_CHANGED'): void {
    for (const [key, boot] of [...pending.entries()]) {
      if (boot.serverId !== serverId) continue;
      boot.orphaned = true;
      boot.orphanReason = reason;
      boot.bootController.abort();
      if (boot.connection) {
        void boot.connection.terminateSession();
        boot.connection.stop(reason);
      }
      pending.delete(key);
    }
  }

  function evict(serverId: string, reason = 'MCP_SERVER_CHANGED'): void {
    clearServerCooldowns(serverId);
    orphanPendingBoot(serverId, reason);
    for (const [key, session] of [...pool.entries()]) {
      if (session.serverId !== serverId) continue;
      session.retired = true;
      session.retireReason = reason;
      pool.delete(key);
      teardownSession(session, reason);
    }
  }

  function scheduleIdleEviction(session: PooledHttpSession<TTool>): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    const key = httpPoolKey(session.serverId, session.fingerprint);
    session.idleTimer = setTimeout(() => {
      if (pool.get(key) === session && session.inFlight === 0) {
        pool.delete(key);
        session.retired = true;
        session.retireReason = 'MCP_IDLE_TIMEOUT';
        teardownSession(session, 'MCP_IDLE_TIMEOUT');
      }
    }, httpIdleMs);
    session.idleTimer.unref?.();
  }

  function claimSession(session: PooledHttpSession<TTool>): PooledHttpSession<TTool> {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
    session.inFlight++;
    return session;
  }

  const sessionMatches = (target: TTarget, session: PooledHttpSession<TTool> | undefined) =>
    Boolean(session && !session.retired && session.fingerprint === target.fingerprint && !session.connection.isClosed);

  async function waitForBoot(boot: PendingHttpBoot<TTool>, signal?: AbortSignal): Promise<PooledHttpSession<TTool>> {
    if (signal?.aborted) {
      boot.waiters = Math.max(0, boot.waiters - 1);
      boot.pendingClaims = Math.max(0, boot.pendingClaims - 1);
      if (boot.waiters === 0) boot.cancelIfOrphaned();
      throw new HostError('RUN_CANCELLED');
    }
    if (!signal) {
      return boot.promise.catch((error) => {
        boot.pendingClaims = Math.max(0, boot.pendingClaims - 1);
        throw error;
      });
    }
    let onAbort: (() => void) | undefined;
    try {
      return await new Promise<PooledHttpSession<TTool>>((resolve, reject) => {
        let settled = false;
        const finish = (cb: () => void) => {
          if (settled) return;
          settled = true;
          if (onAbort) signal.removeEventListener('abort', onAbort);
          cb();
        };
        onAbort = () =>
          finish(() => {
            boot.waiters = Math.max(0, boot.waiters - 1);
            boot.pendingClaims = Math.max(0, boot.pendingClaims - 1);
            if (boot.waiters === 0) boot.cancelIfOrphaned();
            reject(new HostError('RUN_CANCELLED'));
          });
        signal.addEventListener('abort', onAbort, { once: true });
        boot.promise.then(
          (session) => finish(() => resolve(session)),
          (error) =>
            finish(() => {
              boot.pendingClaims = Math.max(0, boot.pendingClaims - 1);
              reject(error);
            }),
        );
      });
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  async function acquire(
    target: TTarget,
    signal?: AbortSignal,
  ): Promise<{ session: PooledHttpSession<TTool>; freshlyDiscovered: boolean }> {
    const key = httpPoolKey(target.serverId, target.fingerprint);
    for (let attempt = 0; attempt < 5; attempt++) {
      if (signal?.aborted) throw new HostError('RUN_CANCELLED');
      requireCurrent(target);

      const existing = pool.get(key);
      if (existing && sessionMatches(target, existing)) {
        cooldowns.delete(key);
        return { session: claimSession(existing), freshlyDiscovered: false };
      }
      if (existing) retireSession(existing, 'MCP_SERVER_CHANGED');
      for (const [otherKey, otherSession] of [...pool.entries()]) {
        if (otherKey !== key && otherSession.serverId === target.serverId) {
          retireSession(otherSession, 'MCP_SERVER_CHANGED');
        }
      }

      const activeCooldown = cooldowns.get(key);
      if (activeCooldown) {
        const currentNow = now();
        if (currentNow < activeCooldown.expiresAt) {
          startBackgroundRecoveryProbe(key, target, activeCooldown);
          throw new HostError(activeCooldown.lastError.code, {
            ...(activeCooldown.lastError.details ?? {}),
            cooldownActive: true,
            cooldownRemainingMs: Math.max(1, activeCooldown.expiresAt - currentNow),
          });
        }
        activeCooldown.probeController?.abort();
        cooldowns.delete(key);
      }

      const inflight = pending.get(key);
      if (inflight && !inflight.orphaned) {
        inflight.waiters++;
        inflight.pendingClaims++;
        const joined = await waitForBoot(inflight, signal);
        inflight.pendingClaims = Math.max(0, inflight.pendingClaims - 1);
        if (signal?.aborted) {
          if (joined.inFlight === 0 && inflight.pendingClaims === 0) retireSession(joined, 'RUN_CANCELLED');
          throw new HostError('RUN_CANCELLED');
        }
        if (sessionMatches(target, joined)) return { session: claimSession(joined), freshlyDiscovered: true };
        continue;
      }

      const bootController = new AbortController();
      const boot: PendingHttpBoot<TTool> = {
        serverId: target.serverId,
        promise: undefined as unknown as Promise<PooledHttpSession<TTool>>,
        bootController,
        waiters: 1,
        pendingClaims: 1,
        orphaned: false,
        completed: false,
        cancelIfOrphaned: () => {
          if (boot.orphaned || boot.completed) return;
          boot.orphaned = true;
          boot.orphanReason = 'RUN_CANCELLED';
          boot.bootController.abort();
          if (boot.connection) {
            void boot.connection.terminateSession();
            boot.connection.stop('RUN_CANCELLED');
          }
          if (pending.get(key) === boot) pending.delete(key);
        },
      };

      boot.promise = (async () => {
        const bootStartedAt = now();
        const connection = createConnection(target);
        boot.connection = connection;
        if (boot.orphaned) {
          const reason = boot.orphanReason ?? 'RUN_CANCELLED';
          connection.stop(reason);
          throw new HostError(reason);
        }
        try {
          const discovered = await discover(connection, target, bootController.signal);
          if (boot.orphaned) {
            const reason = boot.orphanReason ?? 'RUN_CANCELLED';
            void connection.terminateSession();
            connection.stop(reason);
            throw new HostError(reason);
          }
          requireCurrent(target);
          boot.completed = true;
          return commitDiscoveredSession(key, target, connection, discovered);
        } catch (error) {
          void connection.terminateSession();
          connection.stop(boot.orphaned ? (boot.orphanReason ?? 'RUN_CANCELLED') : undefined);
          const elapsedMs = Math.max(0, now() - bootStartedAt);
          if (
            !boot.orphaned &&
            !bootController.signal.aborted &&
            unresponsiveCooldownMs > 0 &&
            elapsedMs >= unresponsiveThresholdMs &&
            error instanceof HostError &&
            (error.code === 'MCP_TIMEOUT' || error.code === 'MCP_CONNECTION_FAILED')
          ) {
            cooldowns.set(key, {
              serverId: target.serverId,
              expiresAt: now() + unresponsiveCooldownMs,
              lastError: error,
              probing: false,
            });
          }
          throw error;
        } finally {
          if (pending.get(key) === boot) pending.delete(key);
        }
      })();
      boot.promise.catch(() => {
        // Errors are surfaced to active waiters or discarded when orphaned.
      });

      pending.set(key, boot);
      const session = await waitForBoot(boot, signal);
      boot.pendingClaims = Math.max(0, boot.pendingClaims - 1);
      if (signal?.aborted) {
        if (session.inFlight === 0 && boot.pendingClaims === 0) retireSession(session, 'RUN_CANCELLED');
        throw new HostError('RUN_CANCELLED');
      }
      if (sessionMatches(target, session)) return { session: claimSession(session), freshlyDiscovered: true };
    }
    throw new HostError('MCP_CONNECTION_FAILED');
  }

  function release(session: PooledHttpSession<TTool>): void {
    session.inFlight = Math.max(0, session.inFlight - 1);
    if (session.inFlight > 0) return;
    const key = httpPoolKey(session.serverId, session.fingerprint);
    const detached = pool.get(key) !== session;
    if (session.retired || session.connection.isClosed || detached) {
      if (!detached) pool.delete(key);
      teardownSession(session, session.retireReason ?? 'MCP_DISCONNECTED');
      return;
    }
    scheduleIdleEviction(session);
  }

  async function withPooled<T>(
    target: TTarget,
    signal: AbortSignal | undefined,
    work: (session: PooledHttpSession<TTool>, meta: { freshlyDiscovered: boolean }) => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) throw new HostError('RUN_CANCELLED');
    const { session, freshlyDiscovered } = await acquire(target, signal);
    try {
      if (signal?.aborted) throw new HostError('RUN_CANCELLED');
      return await work(session, { freshlyDiscovered });
    } catch (error) {
      if (error instanceof HostError && error.details?.sessionExpired === true) {
        retireSession(session, 'MCP_SESSION_EXPIRED');
      }
      throw error;
    } finally {
      release(session);
    }
  }

  async function withPooledRetry<T>(
    target: TTarget,
    signal: AbortSignal | undefined,
    work: (session: PooledHttpSession<TTool>, meta: { freshlyDiscovered: boolean }) => Promise<T>,
  ): Promise<T> {
    try {
      return await withPooled(target, signal, work);
    } catch (error) {
      if (error instanceof HostError && error.details?.sessionExpired === true && !signal?.aborted) {
        return await withPooled(target, signal, work);
      }
      throw error;
    }
  }

  function invalidateToolsCache(serverId: string): void {
    for (const session of pool.values()) {
      if (session.serverId === serverId) session.toolsFetchedAt = 0;
    }
  }

  function closeAll(): void {
    const serverIds = new Set<string>();
    for (const entry of cooldowns.values()) serverIds.add(entry.serverId);
    for (const boot of pending.values()) serverIds.add(boot.serverId);
    for (const session of pool.values()) serverIds.add(session.serverId);
    for (const serverId of serverIds) evict(serverId, 'MCP_SERVER_CHANGED');
  }

  return {
    acquire,
    release,
    retireSession,
    evict,
    orphanPendingBoot,
    invalidateToolsCache,
    withPooled,
    withPooledRetry,
    closeAll,
  };
}
