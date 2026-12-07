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
const NATIVE_FETCH = globalThis.fetch;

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
    if (isCloudMetadataIp(bareHost)) {
      throw new HostError('MCP_URL_INVALID', { reason: 'CLOUD_METADATA_IP' });
    }
    if (isPrivateOrReservedIp(bareHost) && !(loopback && isLoopbackIp(bareHost))) {
      throw new HostError('MCP_URL_INVALID', { reason: 'PRIVATE_IP' });
    }
    return;
  }
  if (isLocalHostname(bareHost) && !loopback) {
    throw new HostError('MCP_URL_INVALID', { reason: 'LOCAL_HOSTNAME' });
  }
}

/**
 * Validates and normalizes an HTTP MCP endpoint URL. Strips any local multi-account
 * fragment (e.g. `#account-2`) from the upstream request URL while preserving a
 * stable `accountKey` for per-account credential isolation.
 */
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

/**
 * Performs DNS-aware SSRF validation for an outbound HTTP MCP request via `net-guard`
 * and returns the validated URL along with its resolved IP addresses for IP-pinned dispatch.
 * Explicit loopback hosts (`localhost`, `127.0.0.1`, `::1`) remain permitted unless
 * `options.allowLoopback === false`, while non-loopback hostnames resolving to private,
 * reserved, cloud-metadata, or loopback addresses (DNS rebinding) are always rejected.
 */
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

/**
 * Performs DNS-aware SSRF validation for an outbound HTTP MCP request via `net-guard`.
 */
export async function assertSafeMcpEndpointUrl(rawUrl: string, options?: SafeMcpEndpointOptions): Promise<URL> {
  const resolved = await resolveSafeMcpEndpointUrl(rawUrl, options);
  return resolved.url;
}

function headersInitToRecord(headers: RequestInit['headers']): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  new Headers(headers).forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

/**
 * Dispatches a single DNS-validated HTTP MCP request, pinning the resolved IP via
 * `pinnedNodeFetch` on the default Node `fetch` path to eliminate DNS-rebinding TOCTOU.
 */
export async function dispatchSafeMcpFetch(
  url: string,
  init: RequestInit,
  fetchImpl?: typeof fetch,
  options?: SafeMcpEndpointOptions,
  preValidated?: ValidatedPublicUrl,
): Promise<Response> {
  const validated = preValidated ?? (await resolveSafeMcpEndpointUrl(url, options));
  const explicitCustomFetch = fetchImpl && fetchImpl !== NATIVE_FETCH ? fetchImpl : undefined;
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

/**
 * Returns a log-safe representation of a remote URL (origin + pathname only,
 * stripping credentials, query strings, and fragments).
 */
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
  if (signal.aborted) {
    void reader.cancel().catch(() => {
      // Best-effort cancellation on pre-aborted signal.
    });
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
    const onAbort = () => {
      void reader.cancel().catch(() => {
        // Best-effort cancellation when stream abort fires mid-read.
      });
      reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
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

/**
 * Reads a bounded UTF-8 response body to prevent memory exhaustion from
 * misbehaving remote endpoints, aborting promptly when `signal` fires.
 */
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

/**
 * Follows at most 3 same-origin HTTP redirects (301/302/303/307/308) so
 * credentials never leak across origins on redirect while supporting canonical
 * trailing-slash redirects on remote MCP endpoints.
 */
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
      if (response.status === 303) {
        currentInit = { ...currentInit, method: 'GET', body: undefined };
      }
      continue;
    }
    return response;
  }
  throw new HostError('MCP_CONNECTION_FAILED', { reason: 'redirect_limit' });
}

function parseSseEventBlock(block: string): Data[] {
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (!dataLines.length) return [];
  const payload = dataLines.join('\n').trim();
  if (!payload || payload === '[DONE]') return [];
  try {
    const parsed: unknown = JSON.parse(payload);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is Data => Boolean(item) && typeof item === 'object' && !Array.isArray(item));
    }
    if (parsed && typeof parsed === 'object') {
      return [parsed as Data];
    }
  } catch {
    // Ignore non-JSON SSE comments or keep-alive payloads.
  }
  return [];
}

function extractSseJsonRpcFrames(body: string): Data[] {
  const frames: Data[] = [];
  for (const event of body.split(/\r?\n\r?\n/)) {
    frames.push(...parseSseEventBlock(event));
  }
  return frames;
}

function frameMatchesId(frame: Data, id: number): boolean {
  if (frame.id === id) return true;
  if (typeof frame.id === 'string' && frame.id === String(id)) return true;
  return false;
}

function sanitizeRpcMessage(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, 240);
}

/**
 * Incrementally parses a `text/event-stream` response until the JSON-RPC
 * response matching `id` arrives (or EOF), preventing hangs when remote MCP
 * servers keep the SSE stream open after emitting the response frame.
 */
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

  private buildHeaders(): Record<string, string> {
    return {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'user-agent': 'TideHand/0.1',
      ...this.headers,
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
      ...(this.protocolVersion ? { 'mcp-protocol-version': this.protocolVersion } : {}),
    };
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
    if (this.controller.signal.aborted || signal?.aborted) throw new HostError('RUN_CANCELLED');
    const id = this.nextId++;
    const timeoutController = new AbortController();
    const onParentAbort = () => timeoutController.abort();
    this.controller.signal.addEventListener('abort', onParentAbort, { once: true });
    const requestSignal = signal ? AbortSignal.any([timeoutController.signal, signal]) : timeoutController.signal;
    const timer = setTimeout(() => timeoutController.abort(), timeout);
    try {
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
      if (response.status === 403) {
        await response.body?.cancel().catch(() => {});
        throw new HostError('MCP_AUTH_FAILED', { status: 403 });
      }
      if (!response.ok) {
        const errorPreview =
          method === 'tools/call' && (response.status === 400 || response.status === 422 || response.status === 429)
            ? sanitizeRpcMessage(
                await readBoundedText(response, MAX_MCP_HTTP_RESPONSE_BYTES, requestSignal).catch(() => ''),
              )
            : undefined;
        if (errorPreview === undefined) {
          await response.body?.cancel().catch(() => {});
        }
        if (method === 'tools/call' && response.status === 429) {
          throw new HostError('MCP_RATE_LIMITED', {
            status: response.status,
            method,
            ...(errorPreview ? { message: errorPreview } : {}),
          });
        }
        if (method === 'tools/call' && (response.status === 400 || response.status === 422)) {
          throw new HostError('MCP_TOOL_ERROR', {
            status: response.status,
            method,
            ...(errorPreview ? { message: errorPreview } : {}),
          });
        }
        throw new HostError(
          method === 'tools/call' ? 'MCP_RESULT_UNKNOWN' : 'MCP_CONNECTION_FAILED',
          method === 'tools/call'
            ? { needsVerification: true, status: response.status, method }
            : { status: response.status, method },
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
      if (this.controller.signal.aborted || signal?.aborted) throw new HostError('RUN_CANCELLED');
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

  stop(_reason?: string): void {
    if (this.controller.signal.aborted) return;
    this.controller.abort();
    this.externalSignal?.removeEventListener('abort', this.abort);
  }
}
