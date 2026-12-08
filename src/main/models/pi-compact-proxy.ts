import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CHATGPT_SIWC_PRESET_ID } from '../../shared/chatgpt-siwc';
import { HostError, type Data } from '../../shared/host';
import { modelProtocol, type ModelProtocol } from '../../shared/provider-presets';
import { createChatGptSseUnwrapper, normalizeChatGptResponsesRequest } from './chatgpt-siwc-adapter';
import { applyAnthropicCompat, applyOpenAiChatCompat, resolveProviderCompat } from './model-compat';
import { endpoint } from './network';
import { SAFE_GEMINI_MODEL_ID, sanitizeProxyQuery } from './pi-proxy-helpers';
import { safeCancelBody } from './pi-proxy-outbound';
import { record, type Connection, type Credentials, type RuntimeCompactionInput } from './types';

export const MAX_COMPACT_BODY_BYTES = 8 * 1024 * 1024;
export const MAX_PI_COMPACT_REQUESTS = 6;

function isChatGptCodexDestination(destination?: string): boolean {
  if (!destination) return false;
  try {
    const parsed = new URL(destination);
    return parsed.hostname === 'chatgpt.com' && parsed.pathname.startsWith('/backend-api/codex');
  } catch {
    return false;
  }
}

async function readJsonBody(request: IncomingMessage, limit = MAX_COMPACT_BODY_BYTES): Promise<Data> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > limit) throw new HostError('MODEL_FRAME_TOO_LARGE');
    parts.push(bytes);
  }
  return record(JSON.parse(Buffer.concat(parts).toString('utf8')));
}

export type PiCompactActionPath =
  | 'v1/messages'
  | 'responses'
  | `responses?${string}`
  | 'chat/completions'
  | 'v1/chat/completions'
  | `models/${string}`
  | `v1beta/models/${string}`;

export interface PiCompactForwardParams {
  readonly connection: Connection;
  readonly modelId: string;
  readonly protocol: ModelProtocol;
  readonly destination: string;
  readonly actionPath: PiCompactActionPath;
  readonly isChatGptSiwc: boolean;
  readonly content: Data;
  readonly incomingHeaders: Record<string, string | string[] | undefined>;
  readonly activeCredentials: Credentials;
  readonly refreshCredentials?: () => Promise<Credentials | undefined>;
  readonly upstreamSignal: AbortSignal;
  readonly response: ServerResponse;
  readonly isClosed: () => boolean;
  readonly onActivity?: () => void;
}

export interface PiCompactForwardResult {
  readonly activeCredentials: Credentials;
  readonly error?: string;
}

/**
 * Shared zero-tool HTTP forwarding primitive for Pi native compaction summarization calls
 * (used both by standalone `pi.compactSession()` and by `piProxy` during mid-turn
 * `compaction_start` -> `compaction_end` native auto-compaction).
 */
export async function forwardPiCompactUpstream(params: PiCompactForwardParams): Promise<PiCompactForwardResult> {
  const {
    modelId,
    protocol,
    destination,
    actionPath,
    isChatGptSiwc,
    content,
    incomingHeaders,
    refreshCredentials,
    upstreamSignal,
    response,
    isClosed,
    onActivity,
  } = params;
  if (protocol !== 'google-generative-ai' && content.model !== modelId) {
    throw new HostError('INVALID_MODEL_DESTINATION');
  }
  if (
    (Array.isArray(content.tools) && content.tools.length > 0) ||
    (Array.isArray(content.functions) && content.functions.length > 0)
  ) {
    throw new HostError('MODEL_TOOL_DENIED');
  }

  let activeCredentials = params.activeCredentials;
  let sanitizedPayload: Data = { ...content };
  delete sanitizedPayload.tools;
  delete sanitizedPayload.tool_choice;
  delete sanitizedPayload.functions;
  delete sanitizedPayload.function_call;

  const compat = resolveProviderCompat({
    presetId: params.connection.presetId,
    baseUrl: destination,
    modelId,
    protocol,
  });
  if (protocol === 'openai-chat' || protocol === 'mistral-conversations') {
    sanitizedPayload = applyOpenAiChatCompat(sanitizedPayload, compat);
  } else if (protocol === 'anthropic-messages') {
    sanitizedPayload = applyAnthropicCompat(sanitizedPayload, compat);
  }

  let outboundBody: string;
  let extraHeaders: Record<string, string> | undefined;
  if (isChatGptSiwc) {
    const normalized = normalizeChatGptResponsesRequest({
      payload: sanitizedPayload,
      messages: [],
      incomingHeaders,
    });
    outboundBody = normalized.bodyText;
    extraHeaders = normalized.extraHeaders;
  } else {
    outboundBody = JSON.stringify(sanitizedPayload);
  }

  const upstreamPath: PiCompactActionPath | 'messages' =
    protocol === 'anthropic-messages' && destination.endsWith('/v1')
      ? 'messages'
      : protocol === 'mistral-conversations'
        ? 'chat/completions'
        : protocol === 'google-generative-ai' && destination.endsWith('/v1beta')
          ? (actionPath.replace(/^v1beta\//u, '') as `models/${string}`)
          : actionPath;
  const sendUpstream = (creds: Credentials) =>
    endpoint(destination, upstreamPath, creds, {
      protocol,
      authMode: params.connection.authMode,
      presetId: params.connection.presetId,
      body: outboundBody,
      signal: upstreamSignal,
      ...(extraHeaders ? { extraHeaders } : {}),
    });

  let upstream = await sendUpstream(activeCredentials);
  if (upstream.status === 401 && refreshCredentials) {
    safeCancelBody(upstream);
    const refreshed = await refreshCredentials().catch(() => undefined);
    if (refreshed) {
      activeCredentials = refreshed;
      upstream = await sendUpstream(activeCredentials);
    }
  }

  if (!upstream.ok || !upstream.body) {
    safeCancelBody(upstream);
    const error =
      upstream.status === 401 || upstream.status === 403
        ? 'MODEL_AUTH_FAILED'
        : upstream.status === 429
          ? 'MODEL_RATE_LIMITED'
          : 'MODEL_ENDPOINT_FAILED';
    response.writeHead(upstream.status >= 300 && upstream.status < 400 ? 502 : upstream.status || 502, {
      'Content-Type': 'application/json',
    });
    response.end('{"error":{"message":"Compaction upstream rejected the request"}}');
    return { activeCredentials, error };
  }

  const contentType = upstream.headers.get('Content-Type') || 'application/json';
  response.writeHead(200, { 'Content-Type': contentType });
  const activityTap = new Transform({
    transform(chunk, _encoding, callback) {
      onActivity?.();
      callback(null, chunk);
    },
  });
  const sourceStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
  try {
    if (isChatGptSiwc && contentType.toLowerCase().includes('text/event-stream')) {
      await pipeline(sourceStream, createChatGptSseUnwrapper(), activityTap, response);
    } else {
      await pipeline(sourceStream, activityTap, response);
    }
  } catch (error) {
    const errCode = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
    if (!isClosed() && errCode !== 'ERR_STREAM_PREMATURE_CLOSE') {
      throw error;
    }
    void upstream.body?.cancel().catch(() => {});
  }
  return { activeCredentials };
}

export interface PiCompactProxy {
  readonly baseUrl: string;
  readonly requestCount: () => number;
  readonly error: () => string | undefined;
  close(): void;
}

/**
 * Hardened, tool-less loopback proxy exclusively for Pi native `compact` RPC
 * summarization requests. Validates loopback token, route path, model identity,
 * zero-tool policy, and request budget while forwarding Pi's summarization prompt
 * upstream with host-managed credentials.
 */
export async function createPiCompactProxy(
  input: RuntimeCompactionInput,
  options: { onActivity?: () => void } = {},
): Promise<PiCompactProxy> {
  const token = randomUUID();
  const protocol = modelProtocol(input.protocol ?? input.connection.protocol);
  const destination = input.endpoint ?? input.connection.baseUrl;
  const isResponsesProtocol = protocol === 'openai-responses' || protocol === 'azure-openai-responses';
  const isGeminiProtocol = protocol === 'google-generative-ai';
  const isMistralProtocol = protocol === 'mistral-conversations';
  if (isGeminiProtocol && (!SAFE_GEMINI_MODEL_ID.test(input.modelId) || input.modelId.includes('..'))) {
    throw new HostError('INVALID_MODEL_DESTINATION');
  }
  const isChatGptSiwc =
    protocol === 'openai-responses' &&
    (input.connection.presetId === CHATGPT_SIWC_PRESET_ID || isChatGptCodexDestination(destination));
  const actionPath: PiCompactActionPath =
    protocol === 'anthropic-messages'
      ? 'v1/messages'
      : isResponsesProtocol
        ? 'responses'
        : isGeminiProtocol
          ? (`models/${input.modelId}:streamGenerateContent` as `models/${string}`)
          : 'chat/completions';

  let activeCredentials = input.credentials;
  let requestsHandled = 0;
  let closed = false;
  let lastError: string | undefined;
  const proxyAbort = new AbortController();
  const upstreamSignal = AbortSignal.any([input.signal, proxyAbort.signal]);

  const server = createServer((request, response) => {
    void handle(request, response).catch((error) => {
      const code = error instanceof HostError ? error.code : 'MODEL_ENDPOINT_FAILED';
      lastError ??= code;
      if (!response.headersSent) {
        const status =
          code === 'MODEL_TOOL_DENIED'
            ? 403
            : code === 'MODEL_FRAME_TOO_LARGE'
              ? 413
              : code === 'INVALID_MODEL_DESTINATION'
                ? 400
                : 502;
        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Compaction gateway rejected the request', code } }));
      } else {
        response.destroy();
      }
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 0;

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const parsedUrl = new URL(request.url ?? '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    if (request.method !== 'POST' || !pathname.startsWith(`/${token}/`)) {
      response.writeHead(404).end();
      return;
    }
    const action = pathname.slice(token.length + 2);
    const validAction = isGeminiProtocol
      ? action === `models/${input.modelId}:streamGenerateContent` ||
        action === `models/${input.modelId}:generateContent` ||
        action === `v1beta/models/${input.modelId}:streamGenerateContent` ||
        action === `v1beta/models/${input.modelId}:generateContent`
      : isMistralProtocol
        ? action === 'chat/completions' || action === 'v1/chat/completions'
        : action === actionPath || (protocol === 'anthropic-messages' && action === 'messages');
    if (!validAction || !destination) {
      throw new HostError('INVALID_MODEL_DESTINATION');
    }
    if (requestsHandled >= MAX_PI_COMPACT_REQUESTS) {
      throw new HostError('MODEL_DUPLICATE_DISPATCH');
    }
    requestsHandled += 1;

    const rawQuery = parsedUrl.search.startsWith('?') ? parsedUrl.search.slice(1) : '';
    const safeQuery = sanitizeProxyQuery(rawQuery, protocol);
    const effectiveActionPath: PiCompactActionPath = isGeminiProtocol
      ? (`${action}${safeQuery ? `?${safeQuery}` : ''}` as `models/${string}` | `v1beta/models/${string}`)
      : protocol === 'azure-openai-responses' && safeQuery
        ? (`responses?${safeQuery}` as `responses?${string}`)
        : actionPath;

    const content = await readJsonBody(request);
    const result = await forwardPiCompactUpstream({
      connection: input.connection,
      modelId: input.modelId,
      protocol,
      destination,
      actionPath: effectiveActionPath,
      isChatGptSiwc,
      content,
      incomingHeaders: request.headers as Record<string, string | string[] | undefined>,
      activeCredentials,
      refreshCredentials: input.refreshCredentials,
      upstreamSignal,
      response,
      isClosed: () => closed,
      onActivity: options.onActivity,
    });
    activeCredentials = result.activeCredentials;
    if (result.error) lastError ??= result.error;
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new HostError('MODEL_GATEWAY_UNAVAILABLE');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}/${token}`,
    requestCount: () => requestsHandled,
    error: () => lastError,
    close() {
      closed = true;
      proxyAbort.abort();
      server.close();
      server.closeAllConnections();
    },
  };
}
