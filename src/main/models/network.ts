import { isIP } from 'node:net';
import type { ModelProtocol } from '../../shared/provider-presets';
import { HostError } from '../../shared/host';
import { getModelNetworkFetch } from './proxy-env';
import { asText, record, type Credentials } from './types';

const blockedHeaders = new Set([
  'connection',
  'content-length',
  'content-type',
  'forwarded',
  'host',
  'keep-alive',
  'origin',
  'proxy-authenticate',
  'proxy-authorization',
  'referer',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
const headerName = /^[!#$%&'*+.^_`|~0-9a-z-]+$/u;

export function normalizeBase(raw: unknown): string {
  const input = asText(raw, 2_000);
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new HostError('INVALID_MODEL_DESTINATION');
  }
  if (url.username || url.password || url.search || url.hash || input.includes('\\')) {
    throw new HostError('INVALID_MODEL_DESTINATION');
  }
  if (url.protocol === 'http:' && url.hostname === 'localhost') url.hostname = '127.0.0.1';
  const host = url.hostname.replace(/^\[|\]$/gu, '');
  const loopback = (isIP(host) === 4 && host.startsWith('127.')) || host === '::1';
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
    throw new HostError('INVALID_MODEL_DESTINATION');
  }
  if (/%2[fF]|%5[cC]|%00/u.test(url.pathname)) throw new HostError('INVALID_MODEL_DESTINATION');
  return url.href.replace(/\/+$/u, '');
}

export function readCredentials(input: { apiKey?: unknown; headers?: unknown }): Credentials {
  if (
    input.headers !== undefined &&
    input.headers !== null &&
    (typeof input.headers !== 'object' || Array.isArray(input.headers))
  )
    throw new HostError('INVALID_MODEL_HEADER');
  const headers: Record<string, string> = Object.create(null) as Record<string, string>;
  const pairs = Object.entries(record(input.headers));
  if (pairs.length > 24) throw new HostError('INVALID_MODEL_HEADER');
  for (const [raw, value] of pairs) {
    const name = raw.toLowerCase();
    if (
      !headerName.test(name) ||
      name.length > 100 ||
      blockedHeaders.has(name) ||
      name.startsWith('x-forwarded-') ||
      name.startsWith('proxy-') ||
      Object.hasOwn(headers, name)
    ) {
      throw new HostError('INVALID_MODEL_HEADER');
    }
    headers[name] = asText(value, 4096);
  }
  const apiKey = input.apiKey == null || input.apiKey === '' ? undefined : asText(input.apiKey, 4096);
  if (apiKey && headers.authorization) throw new HostError('INVALID_MODEL_HEADER');
  return { apiKey, headers: pairs.length ? headers : undefined };
}

export async function endpoint(
  base: string,
  path:
    | 'models'
    | 'models?client_version=0.147.0'
    | 'chat/completions'
    | 'responses'
    | 'v1/messages'
    | 'v1/models'
    | 'messages',
  credentials: Credentials,
  input: { signal?: AbortSignal; body?: string; protocol?: ModelProtocol; extraHeaders?: Record<string, string> } = {},
): Promise<Response> {
  const headers = new Headers(credentials.headers);
  if (input.extraHeaders) {
    for (const [k, v] of Object.entries(input.extraHeaders)) {
      if (v) headers.set(k, v);
    }
  }
  if (input.protocol === 'anthropic-messages') {
    if (credentials.apiKey) headers.set('x-api-key', credentials.apiKey);
    if (!headers.has('anthropic-version')) headers.set('anthropic-version', '2023-06-01');
  } else if (credentials.apiKey) headers.set('Authorization', 'Bearer ' + credentials.apiKey);
  if (input.body !== undefined) headers.set('Content-Type', 'application/json');
  const timeout = AbortSignal.timeout(input.body === undefined ? 15_000 : 300_000);
  const signal = input.signal ? AbortSignal.any([timeout, input.signal]) : timeout;
  const fetchImpl = getModelNetworkFetch();
  return fetchImpl(normalizeBase(base) + '/' + path, {
    redirect: 'manual',
    signal,
    headers,
    method: input.body === undefined ? 'GET' : 'POST',
    body: input.body,
  });
}

export function assertEndpointStatus(response: Response): void {
  if (response.ok) return;
  void response.body?.cancel();
  if (response.status >= 300 && response.status < 400) throw new HostError('MODEL_REDIRECT_BLOCKED');
  if (response.status === 401 || response.status === 403) throw new HostError('MODEL_AUTH_FAILED');
  if (response.status === 429) throw new HostError('MODEL_RATE_LIMITED');
  if (response.status === 404) throw new HostError('MODEL_NOT_FOUND');
  throw new HostError('MODEL_ENDPOINT_FAILED');
}

export async function readLimited(body: ReadableStream<Uint8Array> | null, limit: number): Promise<string> {
  if (!body) return '';
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return text + decoder.decode();
      bytes += chunk.value.byteLength;
      if (bytes > limit) throw new HostError('MODEL_FRAME_TOO_LARGE');
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
