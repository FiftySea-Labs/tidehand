import { isIP } from 'node:net';
import type { ModelProtocol } from '../../shared/provider-presets';
import type { ConnectionAuthMode } from '../../shared/runtime-descriptors';
import { HostError } from '../../shared/host';
import { sanitizeJsonSurrogateEscapes } from '../../shared/json-surrogate-sanitizer';
import { isLoopbackUrl, isMagpiePreset, MAGPIE_APP_KEY, MAGPIE_USER_AGENT } from './magpie';
import { getModelNetworkFetch } from './proxy-env';
import { asText, record, type Credentials } from './types';

export const COPILOT_CLIENT_HEADERS: Readonly<Record<string, string>> = {
  'user-agent': 'GitHubCopilotChat/0.35.0',
  'editor-version': 'vscode/1.107.0',
  'editor-plugin-version': 'copilot-chat/0.35.0',
  'copilot-integration-id': 'vscode-chat',
};

const GHE_COPILOT_HOST_RE = /^copilot-api\.[a-z0-9-]+\.ghe\.com$/u;

export function isTrustedCloudPresetHost(presetId: string, baseUrl?: string): boolean {
  if (!baseUrl) return false;
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    if (presetId === 'amazon-bedrock') return /^bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com$/u.test(host);
    if (presetId === 'google-vertex') return /^[a-z0-9-]+-aiplatform\.googleapis\.com$/u.test(host);
    if (presetId === 'azure-openai-responses') return /^[a-z0-9-]+\.openai\.azure\.com$/u.test(host);
    if (presetId === 'github-copilot-enterprise') return GHE_COPILOT_HOST_RE.test(host);
    return false;
  } catch {
    return false;
  }
}

export function resolveCopilotAccountUrl(baseUrl: string, sessionToken: string, apiEndpoint?: string): string {
  if (apiEndpoint) {
    try {
      const parsedApi = new URL(apiEndpoint);
      const host = parsedApi.hostname.toLowerCase();
      if (
        parsedApi.protocol === 'https:' &&
        !parsedApi.port &&
        !parsedApi.username &&
        !parsedApi.password &&
        (host.endsWith('.githubcopilot.com') || GHE_COPILOT_HOST_RE.test(host))
      ) {
        return parsedApi.origin;
      }
    } catch {
      // Fall through to proxy-ep resolution.
    }
  }
  try {
    const url = new URL(baseUrl);
    if (url.protocol === 'https:' && url.hostname === 'api.individual.githubcopilot.com') {
      const host = sessionToken.match(
        /(?:^|;)proxy-ep=(proxy\.(?:individual|business|enterprise)\.githubcopilot\.com)(?:;|$)/u,
      )?.[1];
      if (host) {
        url.hostname = host.replace(/^proxy\./u, 'api.');
        return url.toString().replace(/\/+$/u, '');
      }
    }
  } catch {
    // Keep invalid endpoints for downstream URL validation.
  }
  return baseUrl;
}

export function isCopilotEndpoint(baseUrl: string, presetId?: string): boolean {
  if (presetId === 'github-copilot' || presetId === 'github-copilot-enterprise') return true;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host.endsWith('.githubcopilot.com') || GHE_COPILOT_HOST_RE.test(host);
  } catch {
    return false;
  }
}

export function isOpenCodeGoEndpoint(baseUrl: string, presetId?: string): boolean {
  if (presetId === 'opencode-go') return true;
  try {
    const url = new URL(baseUrl);
    return url.hostname.toLowerCase() === 'opencode.ai' && url.pathname.startsWith('/zen/go');
  } catch {
    return false;
  }
}

function isOfficialAnthropicHost(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === 'api.anthropic.com';
  } catch {
    return false;
  }
}

function resolveEffectiveEndpointBase(base: string, credentials: Credentials, presetId?: string): string {
  const normalized = normalizeBase(base);
  if (!credentials.baseUrl) return normalized;
  try {
    const parsedBase = new URL(normalized);
    if (
      presetId === 'github-copilot' ||
      presetId === 'github-copilot-enterprise' ||
      parsedBase.hostname === 'api.individual.githubcopilot.com' ||
      GHE_COPILOT_HOST_RE.test(parsedBase.hostname.toLowerCase())
    ) {
      const candidate = normalizeBase(credentials.baseUrl);
      const parsedCandidate = new URL(candidate);
      const candidateHost = parsedCandidate.hostname.toLowerCase();
      if (
        parsedCandidate.protocol === 'https:' &&
        !parsedCandidate.port &&
        (candidateHost.endsWith('.githubcopilot.com') || GHE_COPILOT_HOST_RE.test(candidateHost))
      ) {
        return candidate;
      }
    }
  } catch {
    // Ignore and keep normalized base.
  }
  return normalized;
}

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
    | `models?${string}`
    | `models/${string}`
    | `v1beta/models/${string}`
    | 'chat/completions'
    | 'v1/chat/completions'
    | 'responses'
    | `responses?${string}`
    | 'v1/messages'
    | 'v1/models'
    | `v1/models?${string}`
    | 'messages',
  credentials: Credentials,
  input: {
    signal?: AbortSignal;
    body?: string;
    protocol?: ModelProtocol;
    extraHeaders?: Record<string, string>;
    authMode?: ConnectionAuthMode;
    presetId?: string;
    sessionId?: string;
    initiator?: 'user' | 'agent';
    forCatalog?: boolean;
    /** Optional connect/response-headers timeout override (ms). Also bounds body reading on non-streaming requests. */
    headersTimeoutMs?: number;
    /** Opt into streaming idle-watchdog mode (defaults to auto-detection for non-GET SSE/NDJSON responses). */
    streaming?: boolean;
    /** Optional per-chunk idle activity timeout (ms) for streaming responses. Defaults to 120_000 ms. */
    streamIdleTimeoutMs?: number;
  } = {},
): Promise<Response> {
  const effectiveBase = resolveEffectiveEndpointBase(base, credentials, input.presetId);
  const copilot = isCopilotEndpoint(effectiveBase, input.presetId);
  const headers = new Headers(credentials.headers);
  if (input.extraHeaders) {
    for (const [k, v] of Object.entries(input.extraHeaders)) {
      if (v) headers.set(k, v);
    }
  }

  const isOAuthBearer = input.authMode === 'oauth' || input.presetId === 'openai-chatgpt' || copilot;
  const isMagpie = isMagpiePreset(input.presetId);
  const effectiveApiKey =
    credentials.apiKey ??
    (isMagpie && isLoopbackUrl(effectiveBase) && !headers.has('authorization') && !headers.has('x-api-key')
      ? MAGPIE_APP_KEY
      : undefined);

  if (effectiveApiKey) {
    if (input.presetId === 'cloudflare-ai-gateway') {
      if (!headers.has('cf-aig-authorization')) {
        headers.set('cf-aig-authorization', 'Bearer ' + effectiveApiKey);
      }
      headers.delete('authorization');
      headers.delete('x-api-key');
    } else if (
      (input.presetId === 'azure-openai-responses' || input.protocol === 'azure-openai-responses') &&
      input.authMode !== 'oauth'
    ) {
      if (!headers.has('api-key') && !headers.has('authorization')) {
        headers.set('api-key', effectiveApiKey);
      }
    } else if (input.protocol === 'google-generative-ai' && !isOAuthBearer) {
      if (!headers.has('x-goog-api-key')) {
        headers.set('x-goog-api-key', effectiveApiKey);
      }
      headers.delete('authorization');
      headers.delete('x-api-key');
    } else if (isOAuthBearer) {
      headers.set('Authorization', 'Bearer ' + effectiveApiKey);
      headers.delete('x-api-key');
    } else if (input.protocol === 'anthropic-messages') {
      headers.set('x-api-key', effectiveApiKey);
      // Avoid sending dual auth headers to official Anthropic or Magpie gateways,
      // as some upstream providers behind gateways reject duplicate auth headers.
      if (!isOfficialAnthropicHost(effectiveBase) && !isMagpie && !headers.has('authorization')) {
        headers.set('Authorization', 'Bearer ' + effectiveApiKey);
      }
    } else {
      headers.set('Authorization', 'Bearer ' + effectiveApiKey);
    }
  }

  if (isMagpie && !headers.has('user-agent')) {
    headers.set('User-Agent', MAGPIE_USER_AGENT);
  }

  if (input.protocol === 'anthropic-messages') {
    if (copilot && input.forCatalog) {
      headers.delete('anthropic-version');
    } else if (!headers.has('anthropic-version')) {
      headers.set('anthropic-version', '2023-06-01');
    }
  }

  if (copilot) {
    for (const [key, value] of Object.entries(COPILOT_CLIENT_HEADERS)) {
      if (!headers.has(key)) headers.set(key, value);
    }
    if (!input.forCatalog && !headers.has('x-initiator')) {
      headers.set('X-Initiator', input.initiator ?? 'user');
    }
  }

  if (isOpenCodeGoEndpoint(effectiveBase, input.presetId) && !headers.has('x-opencode-session')) {
    headers.set('x-opencode-session', input.sessionId || 'tidehand-session');
  }

  if ((input.presetId === 'openrouter' || input.presetId === 'vercel-ai-gateway') && !headers.has('x-title')) {
    headers.set('X-Title', 'TideHand');
  }

  if (input.body !== undefined) headers.set('Content-Type', 'application/json');
  const method = input.body === undefined ? 'GET' : 'POST';
  const headersTimeoutMs =
    typeof input.headersTimeoutMs === 'number' && Number.isFinite(input.headersTimeoutMs) && input.headersTimeoutMs > 0
      ? Math.floor(input.headersTimeoutMs)
      : method === 'GET'
        ? 15_000
        : 300_000;
  const streamIdleTimeoutMs =
    typeof input.streamIdleTimeoutMs === 'number' &&
    Number.isFinite(input.streamIdleTimeoutMs) &&
    input.streamIdleTimeoutMs > 0
      ? Math.floor(input.streamIdleTimeoutMs)
      : 120_000;
  const timeoutController = new AbortController();
  const signal = input.signal ? AbortSignal.any([timeoutController.signal, input.signal]) : timeoutController.signal;
  const normalizedPath = path.startsWith('v1/') && effectiveBase.endsWith('/v1') ? path.slice('v1/'.length) : path;
  const baseUrlObj = new URL(effectiveBase);
  const targetUrl = new URL(`${effectiveBase}/${normalizedPath}`);
  const basePathPrefix = baseUrlObj.pathname.endsWith('/') ? baseUrlObj.pathname : `${baseUrlObj.pathname}/`;
  if (
    targetUrl.origin !== baseUrlObj.origin ||
    !targetUrl.pathname.startsWith(basePathPrefix) ||
    /%2[fF]|%5[cC]|%00/u.test(targetUrl.pathname)
  ) {
    throw new HostError('INVALID_MODEL_DESTINATION');
  }
  const fetchImpl = getModelNetworkFetch();
  const requestTimer = setTimeout(() => {
    timeoutController.abort(new DOMException('Request timeout', 'TimeoutError'));
  }, headersTimeoutMs);
  requestTimer.unref?.();
  const outboundBody = input.body !== undefined ? sanitizeJsonSurrogateEscapes(input.body) : undefined;
  let response: Response;
  try {
    response = await fetchImpl(targetUrl.href, {
      redirect: 'manual',
      signal,
      headers,
      method,
      body: outboundBody,
    });
  } catch (err) {
    clearTimeout(requestTimer);
    throw err;
  }

  const hasReadableBody =
    response.body !== null &&
    typeof response.body.getReader === 'function' &&
    response.status !== 101 &&
    response.status !== 204 &&
    response.status !== 205 &&
    response.status !== 304;
  if (!hasReadableBody || !response.body) {
    clearTimeout(requestTimer);
    return response;
  }

  const contentType = response.headers?.get('content-type')?.toLowerCase() ?? '';
  const isStreamContentType = contentType.includes('text/event-stream') || contentType.includes('application/x-ndjson');
  const isStreaming =
    input.streaming === true || (input.streaming !== false && method !== 'GET' && isStreamContentType);

  if (isStreaming) {
    clearTimeout(requestTimer);
    const watchedBody = wrapStreamWithIdleWatchdog(response.body, {
      idleTimeoutMs: streamIdleTimeoutMs,
      signal: input.signal,
      onTimeout: () => {
        timeoutController.abort(new DOMException('Stream idle timeout', 'TimeoutError'));
      },
    });
    return new Response(watchedBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  // Non-streaming / GET requests retain the full request+body timeout until the body completes or cancels.
  const guardedBody = wrapBodyWithRequestTimer(response.body, requestTimer, timeoutController.signal, input.signal);
  return new Response(guardedBody, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function wrapStreamWithIdleWatchdog(
  source: ReadableStream<Uint8Array>,
  options: {
    idleTimeoutMs: number;
    signal?: AbortSignal;
    onTimeout: () => void;
  },
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  let onCallerAbort: (() => void) | undefined;

  const clearTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const cleanup = () => {
    clearTimer();
    if (onCallerAbort && options.signal) {
      options.signal.removeEventListener('abort', onCallerAbort);
      onCallerAbort = undefined;
    }
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (options.signal) {
        onCallerAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          const reason = options.signal?.reason ?? new DOMException('Aborted', 'AbortError');
          void reader.cancel(reason).catch(() => {});
          try {
            controller.error(reason);
          } catch {
            // Stream already closed or errored.
          }
        };
        if (options.signal.aborted) {
          onCallerAbort();
        } else {
          options.signal.addEventListener('abort', onCallerAbort, { once: true });
        }
      }
    },
    async pull(controller) {
      if (settled) return;
      clearTimer();
      const timeoutPromise = new Promise<never>((_, reject) => {
        idleTimer = setTimeout(() => {
          options.onTimeout();
          reject(new DOMException('Stream idle timeout', 'TimeoutError'));
        }, options.idleTimeoutMs);
        idleTimer.unref?.();
      });
      const readPromise = reader.read();
      readPromise.catch(() => {});
      try {
        const result = await Promise.race([readPromise, timeoutPromise]);
        clearTimer();
        if (settled) return;
        if (result.done) {
          settled = true;
          cleanup();
          controller.close();
          return;
        }
        controller.enqueue(result.value);
      } catch (err) {
        if (!settled) {
          settled = true;
          cleanup();
          void reader.cancel(err).catch(() => {});
          controller.error(err);
        }
      }
    },
    async cancel(reason) {
      settled = true;
      cleanup();
      await reader.cancel(reason).catch(() => {});
    },
  });
}

function wrapBodyWithRequestTimer(
  source: ReadableStream<Uint8Array>,
  requestTimer: ReturnType<typeof setTimeout>,
  timeoutSignal: AbortSignal,
  callerSignal?: AbortSignal,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let settled = false;
  let onTimeoutAbort: (() => void) | undefined;
  let onCallerAbort: (() => void) | undefined;

  const cleanup = () => {
    clearTimeout(requestTimer);
    if (onTimeoutAbort) {
      timeoutSignal.removeEventListener('abort', onTimeoutAbort);
      onTimeoutAbort = undefined;
    }
    if (onCallerAbort && callerSignal) {
      callerSignal.removeEventListener('abort', onCallerAbort);
      onCallerAbort = undefined;
    }
  };

  const failStream = (controller: ReadableStreamDefaultController<Uint8Array>, reason: unknown) => {
    if (settled) return;
    settled = true;
    cleanup();
    void reader.cancel(reason).catch(() => {});
    try {
      controller.error(reason);
    } catch {
      // Stream already closed or errored.
    }
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      onTimeoutAbort = () => {
        failStream(controller, timeoutSignal.reason ?? new DOMException('Request timeout', 'TimeoutError'));
      };
      if (timeoutSignal.aborted) {
        onTimeoutAbort();
        return;
      }
      timeoutSignal.addEventListener('abort', onTimeoutAbort, { once: true });

      if (callerSignal) {
        onCallerAbort = () => {
          failStream(controller, callerSignal.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        if (callerSignal.aborted) {
          onCallerAbort();
        } else {
          callerSignal.addEventListener('abort', onCallerAbort, { once: true });
        }
      }
    },
    async pull(controller) {
      if (settled) return;
      try {
        const result = await reader.read();
        if (settled) return;
        if (result.done) {
          settled = true;
          cleanup();
          controller.close();
          return;
        }
        controller.enqueue(result.value);
      } catch (err) {
        if (!settled) {
          settled = true;
          cleanup();
          void reader.cancel(err).catch(() => {});
          controller.error(err);
        }
      }
    },
    async cancel(reason) {
      settled = true;
      cleanup();
      await reader.cancel(reason).catch(() => {});
    },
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
