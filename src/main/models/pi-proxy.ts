import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CHATGPT_SIWC_MAX_BODY_BYTES, CHATGPT_SIWC_PRESET_ID } from '../../shared/chatgpt-siwc';
import { modelProtocol } from '../../shared/provider-presets';
import { HostError, type Data, type PromptMessage, type RunUsage } from '../../shared/host';
import { formatToolErrorPayload } from '../../shared/tool-errors';
import { createLogger, getLogContext } from '../diagnostics/logger';
import { redactText } from '../diagnostics/redact';
import { normalizeAnthropicUsage, normalizeOpenAiUsage } from '../usage/normalize';
import {
  applyAnthropicPromptCaching,
  buildAnthropicSystemBlocks,
  stripAnthropicCacheControl,
  type AnthropicCacheTtl,
} from './anthropic-prompt-cache';
import { cacheCompatRouteKey, classifyCacheOptionRejection } from './cache-compat';
import {
  classifyChatGptUpstreamError,
  createChatGptSseUnwrapper,
  normalizeChatGptResponsesRequest,
} from './chatgpt-siwc-adapter';
import { ContinuationCompactor } from './continuation-compactor';
import { endpoint } from './network';
import {
  applyInlineImageHysteresis,
  defaultInlineMediaBudget,
  isRequestSizeOrImageLimitError,
  tightenMediaBudgetAfterRejection,
} from './request-size-control';
import { resolveNativeApiWebSearchTool } from './web-search-native';
import { failureCode, isContextOverflowErrorMessage, record, str, type RuntimeInput } from './types';

function mergeRunUsage(acc: RunUsage | undefined, next: RunUsage | undefined): RunUsage | undefined {
  if (!next) return acc;
  if (!acc) return { ...next };
  const addOpt = (a?: number, b?: number) => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));
  const inputTokens = addOpt(acc.inputTokens, next.inputTokens);
  const outputTokens = addOpt(acc.outputTokens, next.outputTokens);
  const cacheReadTokens = addOpt(acc.cacheReadTokens, next.cacheReadTokens);
  const cacheWriteTokens = addOpt(acc.cacheWriteTokens, next.cacheWriteTokens);
  const cacheWrite5mTokens = addOpt(acc.cacheWrite5mTokens, next.cacheWrite5mTokens);
  const cacheWrite1hTokens = addOpt(acc.cacheWrite1hTokens, next.cacheWrite1hTokens);
  const reasoningTokens = addOpt(acc.reasoningTokens, next.reasoningTokens);
  const reportedCostUsd = addOpt(acc.reportedCostUsd, next.reportedCostUsd);
  const totalTokens =
    (inputTokens ?? 0) +
    (outputTokens ?? 0) +
    (cacheReadTokens ?? 0) +
    (cacheWriteTokens ?? 0) +
    (reasoningTokens ?? 0);
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens, cachedTokens: cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(cacheWrite5mTokens !== undefined && cacheWrite5mTokens > 0 ? { cacheWrite5mTokens } : {}),
    ...(cacheWrite1hTokens !== undefined && cacheWrite1hTokens > 0 ? { cacheWrite1hTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(next.contextTokens !== undefined
      ? { contextTokens: next.contextTokens }
      : acc.contextTokens !== undefined
        ? { contextTokens: acc.contextTokens }
        : {}),
    totalTokens: totalTokens > 0 ? totalTokens : (acc.totalTokens ?? 0) + (next.totalTokens ?? 0),
    ...(reportedCostUsd !== undefined ? { reportedCostUsd } : {}),
    ...(acc.incomplete || next.incomplete ? { incomplete: true } : {}),
  };
}

/**
 * Non-blocking stream tap that inspects SSE or JSON upstream responses to extract
 * normalized usage metrics and detect protocol completion sentinels without
 * delaying or mutating forwarded bytes.
 */
function createUsageTap(
  protocol: string,
  contentType: string,
  onUsage: (usage: RunUsage) => void,
  onTerminal?: () => void,
  onActivity?: () => void,
  onChunkBytes?: (bytes: number) => void,
): { stream: Transform; flushCapturedUsage: () => void } {
  const isSse = contentType.toLowerCase().includes('text/event-stream');
  let sseBuffer = '';
  let jsonBuffer = '';
  let jsonBytes = 0;
  let captured: RunUsage | undefined;
  let usageFlushed = false;
  let anthropicInput: number | undefined;
  let anthropicCacheRead = 0;
  let anthropicCacheWrite = 0;
  let anthropicCacheWrite5m = 0;
  let anthropicCacheWrite1h = 0;
  let anthropicOutput: number | undefined;

  const flushCapturedUsage = () => {
    if (usageFlushed) return;
    usageFlushed = true;
    if (captured) onUsage(captured);
  };

  const inspectJson = (raw: string) => {
    try {
      const parsed = record(JSON.parse(raw));
      if (protocol === 'anthropic-messages') {
        if (parsed.type === 'message_stop') {
          onTerminal?.();
        }
        if (parsed.type === 'message_start') {
          const msgUsage = record(record(parsed.message).usage);
          const norm = normalizeAnthropicUsage(msgUsage);
          if (norm) {
            anthropicInput = norm.inputTokens;
            anthropicCacheRead = norm.cacheReadTokens ?? 0;
            anthropicCacheWrite = norm.cacheWriteTokens ?? 0;
            anthropicCacheWrite5m = norm.cacheWrite5mTokens ?? 0;
            anthropicCacheWrite1h = norm.cacheWrite1hTokens ?? 0;
            if (norm.outputTokens !== undefined) anthropicOutput = norm.outputTokens;
          }
        } else if (parsed.type === 'message_delta') {
          const deltaUsage = record(parsed.usage);
          const out = typeof deltaUsage.output_tokens === 'number' ? Math.round(deltaUsage.output_tokens) : undefined;
          if (out !== undefined) anthropicOutput = out;
        } else if ('usage' in parsed) {
          const norm = normalizeAnthropicUsage(parsed.usage);
          if (norm) captured = norm;
        }
        if (anthropicInput !== undefined || anthropicOutput !== undefined) {
          captured = normalizeAnthropicUsage({
            input_tokens: anthropicInput,
            output_tokens: anthropicOutput,
            cache_read_input_tokens: anthropicCacheRead,
            cache_creation_input_tokens: anthropicCacheWrite,
            ...(anthropicCacheWrite5m > 0 || anthropicCacheWrite1h > 0
              ? {
                  cache_creation: {
                    ...(anthropicCacheWrite5m > 0 ? { ephemeral_5m_input_tokens: anthropicCacheWrite5m } : {}),
                    ...(anthropicCacheWrite1h > 0 ? { ephemeral_1h_input_tokens: anthropicCacheWrite1h } : {}),
                  },
                }
              : {}),
          });
        }
        return;
      }
      if (
        protocol === 'openai-responses' &&
        (parsed.type === 'response.completed' ||
          parsed.type === 'response.incomplete' ||
          parsed.type === 'response.failed')
      ) {
        onTerminal?.();
      }
      // OpenAI Responses API emits usage under response.completed -> response.usage
      const responseObj = record(parsed.response);
      const usageObj =
        'usage' in parsed && parsed.usage
          ? parsed.usage
          : 'usage' in responseObj && responseObj.usage
            ? responseObj.usage
            : undefined;
      if (usageObj) {
        const norm = normalizeOpenAiUsage(usageObj);
        if (norm) captured = norm;
      }
    } catch {
      // Ignore malformed chunks; never interrupt streaming.
    }
  };

  const stream = new Transform({
    transform(chunk, _encoding, callback) {
      onActivity?.();
      const byteLength = Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(String(chunk), 'utf8');
      onChunkBytes?.(byteLength);
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      if (isSse) {
        sseBuffer += text;
        const lines = sseBuffer.split(/\r?\n/);
        sseBuffer = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed === 'event: message_stop' && protocol === 'anthropic-messages') {
            onTerminal?.();
            continue;
          }
          if (!trimmed.startsWith('data:')) continue;
          const payload = trimmed.slice(5).trim();
          if (!payload) continue;
          if (payload === '[DONE]') {
            onTerminal?.();
            continue;
          }
          if (
            payload.includes('usage') ||
            payload.includes('message_start') ||
            payload.includes('message_delta') ||
            payload.includes('message_stop') ||
            payload.includes('response.completed') ||
            payload.includes('response.incomplete') ||
            payload.includes('response.failed')
          ) {
            inspectJson(payload);
          }
        }
      } else if (jsonBytes < 512_000) {
        jsonBytes += Buffer.byteLength(text, 'utf8');
        jsonBuffer += text;
      }
      callback(null, chunk);
    },
    flush(callback) {
      if (isSse && sseBuffer.trim().startsWith('data:')) {
        const payload = sseBuffer.trim().slice(5).trim();
        if (payload === '[DONE]') onTerminal?.();
        else if (payload) inspectJson(payload);
      } else if (!isSse && jsonBuffer.trim()) {
        inspectJson(jsonBuffer);
      }
      flushCapturedUsage();
      callback();
    },
  });

  return { stream, flushCapturedUsage };
}

function encodeOpenAiMessage(message: PromptMessage): Data {
  const images = message.parts?.filter((part) => part.type === 'image') ?? [];
  if (!images.length || message.role !== 'user') return { role: message.role, content: message.content };
  const blocks: Data[] = [{ type: 'text', text: message.content }];
  for (const img of images) {
    try {
      const base64 = readFileSync(img.path).toString('base64');
      blocks.push({ type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${base64}` } });
    } catch {
      // Skip unreadable attachment gracefully; textual summary remains in message.content.
    }
  }
  return { role: message.role, content: blocks };
}

function encodeAnthropicMessage(message: PromptMessage): Data {
  const images = message.parts?.filter((part) => part.type === 'image') ?? [];
  if (!images.length || message.role !== 'user') return { role: message.role, content: message.content };
  const blocks: Data[] = [{ type: 'text', text: message.content }];
  for (const img of images) {
    try {
      const data = readFileSync(img.path).toString('base64');
      blocks.push({ type: 'image', source: { type: 'base64', media_type: img.mimeType, data } });
    } catch {
      // Skip unreadable attachment gracefully.
    }
  }
  return { role: message.role, content: blocks };
}

const LIMIT = 2 * 1024 * 1024;
async function body(request: IncomingMessage, limit = LIMIT): Promise<Data> {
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

export interface PiProxyOptions {
  onActivity?: () => void;
  holdIdle?: () => () => void;
}

export interface PiProxyErrorDetail {
  reason?: string;
  protocolCode?: number;
  protocolMessage?: string;
  errorName?: string;
}

interface SummarizedProxyError {
  errorName?: string;
  errorCode?: string;
  causeCode?: string;
  summary: string;
}

function readErrorCode(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  // Ignore legacy numeric DOMException codes (e.g. 23 for TimeoutError, 20 for AbortError)
  // so readable names like TimeoutError are preferred over opaque integers.
  if (typeof DOMException !== 'undefined' && value instanceof DOMException) return undefined;
  const code = (value as { code?: unknown }).code;
  if (typeof code === 'string' && code.trim()) return code.trim().slice(0, 64);
  if (typeof code === 'number' && Number.isFinite(code)) return String(code);
  return undefined;
}

function summarizeProxyError(error: unknown): SummarizedProxyError {
  const errObj =
    error && typeof error === 'object' ? (error as { name?: unknown; message?: unknown; cause?: unknown }) : undefined;
  const errorName =
    typeof errObj?.name === 'string' && errObj.name.trim() ? errObj.name.trim().slice(0, 64) : undefined;
  const errorCode = readErrorCode(error);
  const rawMessage =
    typeof errObj?.message === 'string' && errObj.message.trim()
      ? errObj.message.trim()
      : typeof error === 'string' && error.trim()
        ? error.trim()
        : '';
  const primaryMessage = rawMessage ? redactText(rawMessage, { maxLength: 240 }) : '';

  let causeCode: string | undefined;
  let causeMessage = '';
  let cursor: unknown = errObj?.cause;
  for (let depth = 0; depth < 3 && cursor && typeof cursor === 'object'; depth += 1) {
    const rec = cursor as { message?: unknown; cause?: unknown };
    const code = readErrorCode(cursor);
    if (code && !causeCode && code !== errorCode) causeCode = code;
    const msg =
      typeof rec.message === 'string' && rec.message.trim() ? redactText(rec.message.trim(), { maxLength: 180 }) : '';
    if (msg && !causeMessage && msg !== primaryMessage) causeMessage = msg;
    cursor = rec.cause;
  }

  const parts: string[] = [];
  if (primaryMessage) {
    parts.push(primaryMessage);
  } else if (errorName) {
    parts.push(errorName);
  }
  const causeLabel = [causeCode, causeMessage].filter(Boolean).join(': ');
  if (causeLabel && !parts.some((p) => p.includes(causeLabel))) {
    parts.push(causeLabel);
  } else if (errorCode && !parts.some((p) => p.includes(errorCode))) {
    parts.push(errorCode);
  }

  const summary = redactText(parts.join(' — ') || 'Unknown stream error', { maxLength: 320 });
  return {
    ...(errorName ? { errorName } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(causeCode ? { causeCode } : {}),
    summary,
  };
}

const SAFE_PI_TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/u;
const MAX_UNKNOWN_TOOL_RECOVERIES = 2;
const MAX_CONSECUTIVE_LOCAL_TOOL_RECOVERIES = 2;
const MAX_TOTAL_LOCAL_TOOL_RECOVERIES = 6;
const MAX_SANITIZED_VALIDATION_ERROR_CHARS = 1_200;
const IN_FLIGHT_TERMINATED_DRAIN_MS = 500;
const LOCAL_TOOL_ERROR_RE = /\b(not found|unknown tool|does not exist|invalid tool|no such tool)\b/iu;
const LOCAL_VALIDATION_ERROR_RE =
  /^(?:Validation failed for tool|Invalid arguments for tool)\s+"([^"]+)"\s*:\s*([\s\S]*)$/u;
const piProxyLogger = createLogger('models:pi-proxy', { stream: 'runtime' });

function sanitizeLocalValidationError(calledName: string, rawText: string): string | undefined {
  const trimmed = rawText.trim();
  const match = LOCAL_VALIDATION_ERROR_RE.exec(trimmed);
  if (!match || match[1] !== calledName) return undefined;
  // Strip any echoed raw argument dump so large or untrusted payloads are never bounced back verbatim.
  const withoutArgsEcho = (match[2] ?? '').split(/\r?\n\r?\nReceived arguments:/u, 1)[0]?.trim() ?? '';
  const detail = withoutArgsEcho.slice(0, MAX_SANITIZED_VALIDATION_ERROR_CHARS);
  return detail
    ? `Tool argument validation failed for "${calledName}" (tool did NOT execute; fix the arguments and retry):\n${detail}`
    : `Tool argument validation failed for "${calledName}" (tool did NOT execute; fix the arguments and retry).`;
}

function extractToolMessageText(message: Data): string {
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => {
        const rec = record(part);
        return typeof rec.text === 'string' ? rec.text : '';
      })
      .join(' ');
  }
  return '';
}

export interface PiToolBinding {
  exposedName: string;
  legacyName: string;
  tool: RuntimeInput['tools'][number];
}

/**
 * Resolves deterministic exposed tool names for Pi (`--no-builtin-tools`).
 * Safe canonical tool names are exposed directly so models do not mismatch
 * prompt instructions against opaque `tidehand_N` aliases; unsafe, overly long,
 * or colliding names fall back to a unique `tidehand_<index>` identifier.
 */
export function resolvePiToolBindings(tools: RuntimeInput['tools']): PiToolBinding[] {
  const claimed = new Set<string>();
  return tools.map((tool, index) => {
    const legacyName = `tidehand_${index}`;
    const candidate = tool.name.trim();
    let exposedName: string;
    if (SAFE_PI_TOOL_NAME.test(candidate) && !claimed.has(candidate)) {
      exposedName = candidate;
    } else {
      exposedName = legacyName;
      let suffix = 0;
      while (claimed.has(exposedName)) {
        suffix += 1;
        exposedName = `${legacyName}_${suffix}`;
      }
    }
    claimed.add(exposedName);
    return { exposedName, legacyName, tool };
  });
}

export async function piProxy(input: RuntimeInput, options: PiProxyOptions = {}) {
  const activeLogContext = getLogContext();
  const token = randomUUID();
  const protocol = modelProtocol(input.protocol ?? input.connection.protocol);
  const destination = input.endpoint ?? input.connection.baseUrl;
  const actionPath =
    protocol === 'anthropic-messages'
      ? 'v1/messages'
      : protocol === 'openai-responses'
        ? 'responses'
        : 'chat/completions';
  const isChatGptSiwc = input.connection.presetId === CHATGPT_SIWC_PRESET_ID && protocol === 'openai-responses';
  const maxBodyBytes = isChatGptSiwc ? CHATGPT_SIWC_MAX_BODY_BYTES : LIMIT;
  let activeCredentials = input.credentials;
  const continuationCompactor = new ContinuationCompactor({ contextWindow: input.contextWindow });
  let mediaBudget = defaultInlineMediaBudget(input.modelId, maxBodyBytes);
  const pathname = (request: IncomingMessage) => request.url?.split('?', 1)[0];
  const bindings = resolvePiToolBindings(input.tools);
  const tools = new Map<string, RuntimeInput['tools'][number]>();
  for (const binding of bindings) {
    tools.set(binding.exposedName, binding.tool);
    if (!tools.has(binding.legacyName)) {
      tools.set(binding.legacyName, binding.tool);
    }
  }
  let started = false;
  let inFlight = false;
  let inFlightTerminated = false;
  let inFlightDone: Promise<void> | undefined;
  let resolveInFlightDone: (() => void) | undefined;
  let accepted = false;
  let rejectionProven = false;
  const completedTools = new Set<string>();
  const recoveredToolCalls = new Set<string>();
  const recoveredUnknownToolCalls = new Set<string>();
  const sanitizedLocalErrorContent = new Map<string, string>();
  let consecutiveLocalRecoveries = 0;
  const includedTools = new Set<string>();
  let providerError: string | undefined;
  let providerErrorDetail: PiProxyErrorDetail | undefined;
  let capturedUsage: RunUsage | undefined;
  let closed = false;
  const proxyAbort = new AbortController();
  const upstreamSignal = AbortSignal.any([input.signal, proxyAbort.signal]);
  const server = createServer((request, response) => {
    let requestErrorLogged = false;
    void respond(request, response, () => {
      requestErrorLogged = true;
    }).catch((error: unknown) => {
      if (pathname(request) === '/' + token + '/' + actionPath && !closed && !input.signal.aborted) {
        if (error instanceof HostError) {
          providerError ??= error.code;
        } else {
          const fallbackCode = inFlight ? 'EXECUTION_UNKNOWN' : 'MODEL_ENDPOINT_FAILED';
          providerError ??= fallbackCode;
          if (!requestErrorLogged) {
            const summary = summarizeProxyError(error);
            const codeTag = summary.causeCode ?? summary.errorCode ?? summary.errorName;
            const reason = redactText(codeTag ? `GATEWAY_REQUEST_FAILED (${codeTag})` : 'GATEWAY_REQUEST_FAILED', {
              maxLength: 256,
            });
            const protocolMessage = redactText(`Model gateway request failed: ${summary.summary}`, { maxLength: 512 });
            providerErrorDetail ??= {
              reason,
              protocolMessage,
              ...(summary.errorName ? { errorName: summary.errorName } : {}),
            };
            piProxyLogger.warn(
              'Pi proxy gateway request failed',
              {
                stage: 'request_read',
                providerError: fallbackCode,
                protocol,
                modelId: input.modelId,
                accepted,
                inFlight,
                errorName: summary.errorName,
                errorCode: summary.errorCode,
                causeCode: summary.causeCode,
                errorMessage: summary.summary,
              },
              activeLogContext,
            );
          }
        }
      }
      if (!response.headersSent) response.writeHead(502, { 'Content-Type': 'application/json' });
      if (!response.writableEnded) response.end('{"error":{"message":"TideHand model gateway rejected the request"}}');
    });
  });
  // Disable Node's default 300s HTTP request/headers timeout on the loopback tool bridge
  // so legitimate human-in-the-loop approvals or long-running tools never disconnect mid-wait.
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.keepAliveTimeout = 95_000;
  async function respond(request: IncomingMessage, response: ServerResponse, markErrorLogged: () => void) {
    const pathName = pathname(request);
    if (request.method !== 'POST' || !pathName?.startsWith('/' + token + '/')) {
      response.writeHead(404).end();
      return;
    }
    const action = pathName.slice(token.length + 2);
    const content = await body(request, maxBodyBytes);
    if (action === 'tool') {
      const tool = tools.get(String(content.name));
      const id = str(content.id);
      if (!tool || !id || !started || closed || input.signal.aborted) throw new HostError('MODEL_TOOL_DENIED');
      let result: unknown;
      let clientDisconnected = false;
      const onClose = () => {
        if (!response.writableEnded && !closed) {
          clientDisconnected = true;
          piProxyLogger.warn(
            'Loopback tool bridge client closed before tool completed',
            {
              toolName: tool.name,
              toolCallId: id,
            },
            activeLogContext,
          );
        }
      };
      response.once('close', onClose);
      const releaseIdle = options.holdIdle?.();
      try {
        result = await input.callTool(id, tool.name, record(content.input));
      } catch (error) {
        const code = failureCode(error, 'MODEL_TOOL_DENIED');
        if (code === 'EXECUTION_UNKNOWN') {
          providerError = code;
          throw error;
        }
        result = formatToolErrorPayload(error, code);
      } finally {
        response.off('close', onClose);
        releaseIdle?.();
      }
      completedTools.add(id);
      if (!clientDisconnected && !response.writableEnded) {
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ result }));
      }
      return;
    }
    if (action !== actionPath || content.model !== input.modelId || !destination) {
      throw new HostError('INVALID_MODEL_DESTINATION');
    }
    const upstreamMessages = Array.isArray(content.messages) ? content.messages.map(record) : [];
    const upstreamResponsesItems =
      protocol === 'openai-responses' && Array.isArray(content.input) ? content.input.map(record) : [];
    const declared = Array.isArray(content.tools)
      ? content.tools.map((tool) => {
          const rec = record(tool);
          return str(rec.name) ?? str(record(rec.function).name);
        })
      : [];
    if (declared.some((name) => !name || !tools.has(name))) throw new HostError('MODEL_TOOL_DENIED');
    const assistantCallNameById = new Map<string, string>();
    for (const message of upstreamMessages) {
      if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          const rec = record(call);
          const callId = str(rec.id);
          const fnName = str(record(rec.function).name);
          if (callId && fnName) assistantCallNameById.set(callId, fnName);
        }
      }
    }
    for (const item of upstreamResponsesItems) {
      if (item.type === 'function_call') {
        const callId = str(item.call_id) ?? str(item.id);
        const fnName = str(item.name);
        if (callId && fnName) assistantCallNameById.set(callId, fnName);
      }
    }
    const returnedTools = upstreamMessages.filter(
      (message) =>
        message.role === 'tool' && typeof message.tool_call_id === 'string' && completedTools.has(message.tool_call_id),
    );
    const returnedResponsesTools = upstreamResponsesItems.filter(
      (item) =>
        item.type === 'function_call_output' && typeof item.call_id === 'string' && completedTools.has(item.call_id),
    );
    const newChatToolIds = returnedTools
      .map((message) => String(message.tool_call_id))
      .filter((callId) => !includedTools.has(callId));
    const newResponsesToolIds = returnedResponsesTools
      .map((item) => String(item.call_id))
      .filter((callId) => !includedTools.has(callId));
    const newToolIds = [...newChatToolIds, ...newResponsesToolIds];
    const seenLocalErrorIds = new Set<string>();
    const seenUnknownErrorIds = new Set<string>();
    const pendingSanitizedContent = new Map<string, string>();
    const classifyLocalError = (callId: string, rawText: string): boolean => {
      if (completedTools.has(callId) || includedTools.has(callId) || seenLocalErrorIds.has(callId)) return false;
      const calledName = assistantCallNameById.get(callId);
      if (!calledName) return false;
      if (!tools.has(calledName)) {
        if (!LOCAL_TOOL_ERROR_RE.test(rawText)) return false;
        seenLocalErrorIds.add(callId);
        seenUnknownErrorIds.add(callId);
        return true;
      }
      // For registered tools, strictly permit only harness-generated argument validation / JSON parse errors
      // (blocking forged tool success payloads) and rewrite them into a bounded, explicit error notice.
      const sanitized = sanitizeLocalValidationError(calledName, rawText);
      if (!sanitized) return false;
      seenLocalErrorIds.add(callId);
      pendingSanitizedContent.set(callId, sanitized);
      return true;
    };
    const localErrorTools = started
      ? upstreamMessages.filter((message) => {
          if (message.role !== 'tool' || typeof message.tool_call_id !== 'string') return false;
          return classifyLocalError(message.tool_call_id, extractToolMessageText(message));
        })
      : [];
    const localErrorResponsesTools = started
      ? upstreamResponsesItems.filter((item) => {
          if (item.type !== 'function_call_output' || typeof item.call_id !== 'string') return false;
          const outputText = typeof item.output === 'string' ? item.output : extractToolMessageText(item);
          return classifyLocalError(item.call_id, outputText);
        })
      : [];
    const totalLocalErrorCount = localErrorTools.length + localErrorResponsesTools.length;
    const nextConsecutiveLocalRecoveries =
      newToolIds.length > 0 ? 0 : totalLocalErrorCount > 0 ? consecutiveLocalRecoveries + 1 : 0;
    const exceededRecoveryBudget =
      totalLocalErrorCount > 0 &&
      (nextConsecutiveLocalRecoveries > MAX_CONSECUTIVE_LOCAL_TOOL_RECOVERIES ||
        recoveredUnknownToolCalls.size + seenUnknownErrorIds.size > MAX_UNKNOWN_TOOL_RECOVERIES ||
        recoveredToolCalls.size + totalLocalErrorCount > MAX_TOTAL_LOCAL_TOOL_RECOVERIES);
    const canRecoverLocalToolError = totalLocalErrorCount > 0 && !exceededRecoveryBudget;
    // If the previous stream already received its terminal sentinel (e.g. `data: [DONE]`) and the
    // child process synchronously fired a local-error continuation before the HTTP socket finished
    // draining, wait briefly for cleanup instead of falsely flagging `inFlight`.
    if (inFlight && inFlightTerminated && inFlightDone) {
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          inFlightDone,
          new Promise<void>((resolve) => {
            drainTimer = setTimeout(resolve, IN_FLIGHT_TERMINATED_DRAIN_MS);
          }),
        ]);
      } finally {
        if (drainTimer !== undefined) clearTimeout(drainTimer);
      }
    }
    if (
      providerError ||
      inFlight ||
      exceededRecoveryBudget ||
      (started && newToolIds.length === 0 && !canRecoverLocalToolError)
    ) {
      const reason = providerError
        ? 'provider_error'
        : inFlight
          ? 'in_flight'
          : exceededRecoveryBudget
            ? 'recovery_budget_exceeded'
            : 'no_new_tool_result';
      const unmatchedTools: Array<{ name: string; preview: string }> = [];
      for (const message of upstreamMessages) {
        if (unmatchedTools.length >= 4) break;
        if (message.role !== 'tool' || typeof message.tool_call_id !== 'string') continue;
        if (completedTools.has(message.tool_call_id) || includedTools.has(message.tool_call_id)) continue;
        unmatchedTools.push({
          name: assistantCallNameById.get(message.tool_call_id) ?? 'unknown',
          preview: extractToolMessageText(message).trim().slice(0, 160),
        });
      }
      for (const item of upstreamResponsesItems) {
        if (unmatchedTools.length >= 4) break;
        if (item.type !== 'function_call_output' || typeof item.call_id !== 'string') continue;
        if (completedTools.has(item.call_id) || includedTools.has(item.call_id)) continue;
        const outputText = typeof item.output === 'string' ? item.output : extractToolMessageText(item);
        unmatchedTools.push({
          name: assistantCallNameById.get(item.call_id) ?? 'unknown',
          preview: outputText.trim().slice(0, 160),
        });
      }
      const details: Data = {
        reason,
        inFlight,
        newToolIdsCount: newToolIds.length,
        localErrorCount: totalLocalErrorCount,
        recoveredCount: recoveredToolCalls.size,
        consecutiveLocalRecoveries,
        ...(unmatchedTools.length > 0 ? { unmatchedTools } : {}),
      };
      piProxyLogger.warn('Rejected continuation dispatch: MODEL_DUPLICATE_DISPATCH', details, activeLogContext);
      throw new HostError('MODEL_DUPLICATE_DISPATCH', details);
    }
    input.sent();
    started = true;
    inFlight = true;
    inFlightTerminated = false;
    inFlightDone = new Promise<void>((resolve) => {
      resolveInFlightDone = resolve;
    });
    let streamStage: 'upstream_connect' | 'upstream_stream' = 'upstream_connect';
    let upstreamStatus: number | undefined;
    let upstreamTerminated = false;
    let bytesForwarded = 0;
    let chunksForwarded = 0;
    let upstreamStreamError: unknown;
    let firstStreamFault: 'upstream_stream_error' | 'loopback_client_closed' | undefined;
    try {
      for (const callId of newToolIds) includedTools.add(callId);
      if (canRecoverLocalToolError) {
        consecutiveLocalRecoveries = nextConsecutiveLocalRecoveries;
        for (const callId of seenUnknownErrorIds) {
          recoveredUnknownToolCalls.add(callId);
        }
        for (const message of localErrorTools) {
          const callId = String(message.tool_call_id);
          recoveredToolCalls.add(callId);
          includedTools.add(callId);
          const sanitized = pendingSanitizedContent.get(callId);
          if (sanitized !== undefined) sanitizedLocalErrorContent.set(callId, sanitized);
        }
        for (const item of localErrorResponsesTools) {
          const callId = String(item.call_id);
          recoveredToolCalls.add(callId);
          includedTools.add(callId);
          const sanitized = pendingSanitizedContent.get(callId);
          if (sanitized !== undefined) sanitizedLocalErrorContent.set(callId, sanitized);
        }
      } else if (newToolIds.length > 0) {
        consecutiveLocalRecoveries = 0;
      }
      const allowedToolCallIds = new Set<string>([...completedTools, ...recoveredToolCalls]);
      const retainedAssistantMessages = new Set<Data>();
      const retainedCallIds = new Set<string>();
      for (const message of upstreamMessages) {
        if (
          message.role === 'assistant' &&
          Array.isArray(message.tool_calls) &&
          message.tool_calls.length > 0 &&
          message.tool_calls.every((call) => allowedToolCallIds.has(String(record(call).id)))
        ) {
          retainedAssistantMessages.add(message);
          for (const call of message.tool_calls) {
            const callId = str(record(call).id);
            if (callId) retainedCallIds.add(callId);
          }
        }
      }
      const allowedToolMessages = new Set<Data>([
        ...returnedTools,
        ...upstreamMessages.filter(
          (message) =>
            message.role === 'tool' &&
            typeof message.tool_call_id === 'string' &&
            recoveredToolCalls.has(message.tool_call_id),
        ),
      ]);
      const rawContinuation = upstreamMessages
        .filter(
          (message) =>
            retainedAssistantMessages.has(message) ||
            (allowedToolMessages.has(message) &&
              typeof message.tool_call_id === 'string' &&
              retainedCallIds.has(message.tool_call_id)),
        )
        .map((message) => {
          if (message.role === 'tool' && typeof message.tool_call_id === 'string') {
            const sanitized = sanitizedLocalErrorContent.get(message.tool_call_id);
            if (sanitized !== undefined) return { ...message, content: sanitized };
          }
          return message;
        });
      const continuation = continuationCompactor.compactChatContinuation(rawContinuation, assistantCallNameById).items;
      const retainedResponsesCallIds = new Set<string>();
      for (const item of upstreamResponsesItems) {
        if (item.type === 'function_call') {
          const callId = str(item.call_id) ?? str(item.id);
          if (callId && allowedToolCallIds.has(callId)) {
            retainedResponsesCallIds.add(callId);
          }
        }
      }
      // Strictly keep verified Responses continuation items (never pass through pi's JSON-stringified placeholder user item).
      const rawResponsesContinuation = upstreamResponsesItems
        .filter((item) => {
          if (item.type === 'function_call') {
            const callId = str(item.call_id) ?? str(item.id);
            return Boolean(callId && retainedResponsesCallIds.has(callId));
          }
          if (item.type === 'function_call_output') {
            const callId = str(item.call_id);
            return Boolean(callId && allowedToolCallIds.has(callId) && retainedResponsesCallIds.has(callId));
          }
          if (item.type === 'reasoning') return true;
          if (item.type === 'message' && item.role === 'assistant') return true;
          return false;
        })
        .map((item) => {
          if (item.type === 'function_call_output' && typeof item.call_id === 'string') {
            const sanitized = sanitizedLocalErrorContent.get(item.call_id);
            if (sanitized !== undefined) return { ...item, output: sanitized };
          }
          return item;
        });
      const responsesContinuation = continuationCompactor.compactResponsesContinuation(
        rawResponsesContinuation,
        assistantCallNameById,
      ).items;
      const exposedTools = declared.flatMap((name) => {
        const tool = name ? tools.get(name) : undefined;
        if (!tool) return [];
        const rawDescription = tool.description || tool.name;
        const description =
          name === tool.name || rawDescription.startsWith(`[${tool.name}]`)
            ? rawDescription
            : `[${tool.name}] ${rawDescription}`;
        return [{ type: 'function', function: { name, description, parameters: tool.inputSchema } }];
      });
      const routeKey = cacheCompatRouteKey({
        connectionId: input.connection.id,
        destination,
        protocol,
        modelId: input.modelId,
      });
      const routePolicy = input.cacheCompat?.readPolicy(routeKey) ?? {
        allowPromptCache: true,
        allowExtendedTtl: true,
      };
      const injectedStreamOptions =
        protocol === 'openai-chat' && content.stream === true && content.stream_options === undefined;
      const rawPromptCacheKey =
        !input.probe && typeof input.promptCacheKey === 'string' && input.promptCacheKey.trim()
          ? input.promptCacheKey.trim().slice(0, 64)
          : undefined;
      const promptCacheKey = isChatGptSiwc || routePolicy.allowPromptCache ? rawPromptCacheKey : undefined;
      const injectedOpenAiCacheKey =
        protocol === 'openai-chat' && Boolean(promptCacheKey) && content.prompt_cache_key === undefined;
      const requestedAnthropicTtl: AnthropicCacheTtl =
        input.promptCacheTtl === '1h' && routePolicy.allowExtendedTtl ? '1h' : '5m';
      const nativeSearchTool =
        input.allowWebSearch === true && exposedTools.length === 0
          ? resolveNativeApiWebSearchTool(input.connection, protocol)
          : undefined;
      const injectedResponsesCacheKey = protocol === 'openai-responses' && Boolean(promptCacheKey);
      const path = protocol === 'anthropic-messages' && destination.endsWith('/v1') ? 'messages' : actionPath;

      const buildOutbound = (activeMessages: PromptMessage[]) => {
        const nextPayload: Data = {
          model: content.model,
          messages: [...activeMessages.map(encodeOpenAiMessage), ...continuation],
          stream: content.stream === true,
          tools: exposedTools.length ? exposedTools : undefined,
          tool_choice: content.tool_choice,
          max_tokens: content.max_tokens,
          max_completion_tokens: content.max_completion_tokens,
          reasoning_effort: content.reasoning_effort,
          stream_options: injectedStreamOptions ? { include_usage: true } : content.stream_options,
          ...(injectedOpenAiCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
        };
        const systemText = activeMessages
          .filter((item) => item.role === 'system')
          .map((item) => item.content)
          .join('\n\n');
        const turns = activeMessages.filter((item) => item.role === 'user' || item.role === 'assistant');
        const nextAnthropicSystem =
          protocol === 'anthropic-messages'
            ? buildAnthropicSystemBlocks({ systemSegments: input.systemSegments, systemText })
            : undefined;
        const nextNativePayloadFallbackBase: Data =
          protocol === 'anthropic-messages'
            ? {
                model: content.model,
                messages: turns.map(encodeAnthropicMessage),
                system: systemText || undefined,
                stream: content.stream === true,
                max_tokens: content.max_tokens,
                thinking: content.thinking,
                output_config: content.output_config,
              }
            : {
                model: content.model,
                input: [...turns.map((item) => ({ role: item.role, content: item.content })), ...responsesContinuation],
                instructions: systemText || undefined,
                stream: content.stream === true,
                store: false,
                reasoning: content.reasoning,
                max_output_tokens: content.max_output_tokens,
                ...(exposedTools.length > 0
                  ? {
                      tools: exposedTools.map((tool) => ({
                        type: 'function',
                        name: tool.function.name,
                        description: tool.function.description,
                        parameters: tool.function.parameters,
                      })),
                    }
                  : {}),
              };
        let nextNativePayload: Data;
        let nextAnthropicBasePayload: Data | undefined;
        let nextInjectedAnthropicCacheControl = false;
        let nextUsedAnthropic1hTtl = false;
        if (protocol === 'anthropic-messages') {
          nextAnthropicBasePayload = {
            ...nextNativePayloadFallbackBase,
            system: nextAnthropicSystem?.blocks ?? (systemText || undefined),
            ...(nativeSearchTool ? { tools: [nativeSearchTool] } : {}),
          };
          const cached = applyAnthropicPromptCaching(nextAnthropicBasePayload, {
            enabled: !input.probe && routePolicy.allowPromptCache,
            cacheableSystemBlockIndex: nextAnthropicSystem?.cacheableBlockIndex,
            ttl: requestedAnthropicTtl,
          });
          nextNativePayload = cached.payload;
          nextInjectedAnthropicCacheControl = cached.breakpointsApplied > 0;
          nextUsedAnthropic1hTtl = nextInjectedAnthropicCacheControl && requestedAnthropicTtl === '1h';
        } else {
          const responsesBase: Data = {
            ...nextNativePayloadFallbackBase,
            ...(injectedResponsesCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
          };
          nextNativePayload = nativeSearchTool
            ? {
                ...responsesBase,
                tools: [...(Array.isArray(responsesBase.tools) ? responsesBase.tools : []), nativeSearchTool],
              }
            : responsesBase;
        }
        let nextOutboundBody: string;
        let nextExtraHeaders: Record<string, string> | undefined;
        if (isChatGptSiwc) {
          const siwcInput: Data[] = [
            ...activeMessages.map((msg) => ({
              role: msg.role === 'system' ? 'developer' : msg.role,
              content: msg.content,
            })),
            ...responsesContinuation,
          ];
          const siwcBasePayload: Data = {
            ...content,
            model: content.model,
            input: siwcInput,
            instructions: undefined,
            ...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
            ...(exposedTools.length > 0
              ? { tools: [...exposedTools, ...(nativeSearchTool ? [nativeSearchTool] : [])] }
              : nativeSearchTool
                ? { tools: [nativeSearchTool] }
                : {}),
          };
          const normalized = normalizeChatGptResponsesRequest({
            payload: siwcBasePayload,
            messages: activeMessages,
            incomingHeaders: request.headers as Record<string, string | string[] | undefined>,
          });
          nextOutboundBody = normalized.bodyText;
          nextExtraHeaders = normalized.extraHeaders;
        } else {
          nextOutboundBody = JSON.stringify(protocol === 'openai-chat' ? nextPayload : nextNativePayload);
          if (nextUsedAnthropic1hTtl) {
            nextExtraHeaders = { 'anthropic-beta': 'extended-cache-ttl-2025-04-11' };
          }
        }
        return {
          payload: nextPayload,
          nativePayload: nextNativePayload,
          nativePayloadFallbackBase: nextNativePayloadFallbackBase,
          anthropicBasePayload: nextAnthropicBasePayload,
          anthropicSystem: nextAnthropicSystem,
          injectedAnthropicCacheControl: nextInjectedAnthropicCacheControl,
          usedAnthropic1hTtl: nextUsedAnthropic1hTtl,
          outboundBody: nextOutboundBody,
          extraHeaders: nextExtraHeaders,
        };
      };

      let mediaControl = applyInlineImageHysteresis(input.messages, mediaBudget);
      let outbound = buildOutbound(mediaControl.messages);

      let currentUpstreamBodyText: string | undefined;
      let upstream = await endpoint(destination, path, activeCredentials, {
        body: outbound.outboundBody,
        signal: upstreamSignal,
        protocol,
        extraHeaders: outbound.extraHeaders,
      });
      const setUpstream = (res: Response): void => {
        upstream = res;
        currentUpstreamBodyText = undefined;
      };
      const safeCancelBody = (res: Response): void => {
        if (res.body && !res.body.locked) {
          void res.body.cancel().catch(() => {});
        }
      };
      const readBoundedErrorText = async (res: Response): Promise<string> => {
        if (currentUpstreamBodyText !== undefined) return currentUpstreamBodyText;
        if (res.bodyUsed) return '';
        try {
          currentUpstreamBodyText = (await res.text()).slice(0, 16_384);
          return currentUpstreamBodyText;
        } catch {
          return '';
        }
      };

      // Single-flight 401 refresh retry before any SSE bytes are forwarded (SIWC & OAuth).
      if (upstream.status === 401 && !accepted && input.refreshCredentials) {
        safeCancelBody(upstream);
        try {
          const refreshed = await input.refreshCredentials();
          if (refreshed?.apiKey) {
            activeCredentials = { ...activeCredentials, ...refreshed };
            setUpstream(
              await endpoint(destination, path, activeCredentials, {
                body: outbound.outboundBody,
                signal: upstreamSignal,
                protocol,
                extraHeaders: outbound.extraHeaders,
              }),
            );
          }
        } catch (refreshError) {
          if (refreshError instanceof HostError) {
            providerError = refreshError.code;
          }
        }
      }

      // Single reactive tighten retry when upstream rejects inline image count or request body size (413 / 400).
      if (
        !upstream.ok &&
        !accepted &&
        (upstream.status === 413 || upstream.status === 400) &&
        mediaControl.retainedImages > 0
      ) {
        const errText = await readBoundedErrorText(upstream);
        if (isRequestSizeOrImageLimitError(upstream.status, errText)) {
          const nextBudget = tightenMediaBudgetAfterRejection(mediaBudget);
          const tightened = applyInlineImageHysteresis(input.messages, nextBudget);
          if (tightened.removedImages > mediaControl.removedImages) {
            mediaBudget = nextBudget;
            mediaControl = tightened;
            outbound = buildOutbound(mediaControl.messages);
            setUpstream(
              await endpoint(destination, path, activeCredentials, {
                body: outbound.outboundBody,
                signal: upstreamSignal,
                protocol,
                extraHeaders: outbound.extraHeaders,
              }),
            );
          }
        }
      }

      const {
        payload,
        nativePayload,
        nativePayloadFallbackBase,
        anthropicBasePayload,
        anthropicSystem,
        injectedAnthropicCacheControl,
        usedAnthropic1hTtl,
      } = outbound;

      // Stepped HTTP 400 fallback with route-level negative cache learning (explicit 7d / opaque 1d):
      // never drop native web_search or stream_options before isolating rejected prompt-cache options,
      // and never waste cache-stripping retries on genuine context-length overflow errors.
      if (protocol === 'openai-chat' && (injectedStreamOptions || injectedOpenAiCacheKey) && upstream.status === 400) {
        const err400Text = await readBoundedErrorText(upstream);
        if (!isContextOverflowErrorMessage(err400Text)) {
          const rejection = injectedOpenAiCacheKey ? classifyCacheOptionRejection(400, err400Text) : undefined;
          let retriedWithoutCacheKey = false;
          if (injectedOpenAiCacheKey && rejection) {
            retriedWithoutCacheKey = true;
            const { prompt_cache_key: _ignoredKey, ...withoutCacheKey } = payload;
            setUpstream(
              await endpoint(destination, path, activeCredentials, {
                body: JSON.stringify(withoutCacheKey),
                signal: upstreamSignal,
                protocol,
              }),
            );
            if (upstream.ok) {
              input.cacheCompat?.recordRejection(routeKey, 'prompt_cache', rejection.evidence);
            }
          }
          if (
            upstream.status === 400 &&
            (injectedStreamOptions || (injectedOpenAiCacheKey && !retriedWithoutCacheKey))
          ) {
            const nextErrText = await readBoundedErrorText(upstream);
            if (!isContextOverflowErrorMessage(nextErrText)) {
              safeCancelBody(upstream);
              const { stream_options: _ignoredStream, prompt_cache_key: _ignoredKey, ...fallbackPayload } = payload;
              setUpstream(
                await endpoint(destination, path, activeCredentials, {
                  body: JSON.stringify(fallbackPayload),
                  signal: upstreamSignal,
                  protocol,
                }),
              );
            }
          }
        }
      } else if (
        protocol === 'anthropic-messages' &&
        (injectedAnthropicCacheControl || nativeSearchTool) &&
        upstream.status === 400
      ) {
        let err400Text = await readBoundedErrorText(upstream);
        if (!isContextOverflowErrorMessage(err400Text)) {
          let rejection = injectedAnthropicCacheControl ? classifyCacheOptionRejection(400, err400Text) : undefined;
          // Tier 1: Step down 1h extended TTL to default 5m ephemeral caching.
          if (usedAnthropic1hTtl && anthropicBasePayload && rejection) {
            const cached5m = applyAnthropicPromptCaching(anthropicBasePayload, {
              enabled: true,
              cacheableSystemBlockIndex: anthropicSystem?.cacheableBlockIndex,
              ttl: '5m',
            });
            setUpstream(
              await endpoint(destination, path, activeCredentials, {
                body: JSON.stringify(cached5m.payload),
                signal: upstreamSignal,
                protocol,
              }),
            );
            if (upstream.ok) {
              input.cacheCompat?.recordRejection(routeKey, 'extended_ttl', rejection.evidence);
            } else if (upstream.status === 400) {
              err400Text = await readBoundedErrorText(upstream);
              rejection = classifyCacheOptionRejection(400, err400Text);
            }
          }
          // Tier 2: Strip cache_control completely while keeping nativeSearchTool intact.
          if (
            upstream.status === 400 &&
            !isContextOverflowErrorMessage(err400Text) &&
            injectedAnthropicCacheControl &&
            rejection
          ) {
            const withoutCache = stripAnthropicCacheControl(nativePayload);
            setUpstream(
              await endpoint(destination, path, activeCredentials, {
                body: JSON.stringify(withoutCache),
                signal: upstreamSignal,
                protocol,
              }),
            );
            if (upstream.ok) {
              input.cacheCompat?.recordRejection(routeKey, 'prompt_cache', rejection.evidence);
            } else if (upstream.status === 400) {
              err400Text = await readBoundedErrorText(upstream);
            }
          }
          // Tier 3: Final fallback to plain systemText without nativeSearchTool.
          if (
            upstream.status === 400 &&
            !isContextOverflowErrorMessage(err400Text) &&
            (nativeSearchTool || Array.isArray(nativePayload.system))
          ) {
            safeCancelBody(upstream);
            setUpstream(
              await endpoint(destination, path, activeCredentials, {
                body: JSON.stringify(nativePayloadFallbackBase),
                signal: upstreamSignal,
                protocol,
              }),
            );
          }
        }
      } else if (
        protocol === 'openai-responses' &&
        !isChatGptSiwc &&
        (nativeSearchTool || injectedResponsesCacheKey) &&
        upstream.status === 400
      ) {
        let err400Text = await readBoundedErrorText(upstream);
        if (!isContextOverflowErrorMessage(err400Text)) {
          const rejection = injectedResponsesCacheKey ? classifyCacheOptionRejection(400, err400Text) : undefined;
          if (injectedResponsesCacheKey && rejection) {
            const { prompt_cache_key: _ignoredKey, ...withoutCacheKey } = nativePayload;
            setUpstream(
              await endpoint(destination, path, activeCredentials, {
                body: JSON.stringify(withoutCacheKey),
                signal: upstreamSignal,
                protocol,
              }),
            );
            if (upstream.ok) {
              input.cacheCompat?.recordRejection(routeKey, 'prompt_cache', rejection.evidence);
            } else if (upstream.status === 400) {
              err400Text = await readBoundedErrorText(upstream);
            }
          }
          if (upstream.status === 400 && !isContextOverflowErrorMessage(err400Text) && nativeSearchTool) {
            safeCancelBody(upstream);
            setUpstream(
              await endpoint(destination, path, activeCredentials, {
                body: JSON.stringify(nativePayloadFallbackBase),
                signal: upstreamSignal,
                protocol,
              }),
            );
          }
        }
      }
      if (!upstream.ok || !upstream.body) {
        let siwcErrorCode: string | undefined;
        let overflowErrorText: string | undefined;
        if (isChatGptSiwc) {
          const errBody = await readBoundedErrorText(upstream);
          siwcErrorCode = isContextOverflowErrorMessage(errBody)
            ? 'MODEL_CONTEXT_OVERFLOW'
            : classifyChatGptUpstreamError(upstream.status, errBody);
          if (siwcErrorCode === 'MODEL_CONTEXT_OVERFLOW') overflowErrorText = errBody;
        } else if (upstream.status === 400 || upstream.status === 413 || upstream.status === 422) {
          const errBody = await readBoundedErrorText(upstream);
          if (isContextOverflowErrorMessage(errBody)) {
            overflowErrorText = errBody;
          }
        } else {
          safeCancelBody(upstream);
        }
        providerError =
          siwcErrorCode ??
          (overflowErrorText
            ? 'MODEL_CONTEXT_OVERFLOW'
            : upstream.status >= 300 && upstream.status < 400
              ? 'MODEL_REDIRECT_BLOCKED'
              : upstream.status === 401 || upstream.status === 403
                ? 'MODEL_AUTH_FAILED'
                : upstream.status === 402
                  ? 'MODEL_PAYMENT_REQUIRED'
                  : upstream.status === 404
                    ? 'MODEL_NOT_FOUND'
                    : upstream.status === 429
                      ? upstream.headers.get('retry-after') === '0'
                        ? 'MODEL_UPSTREAM_TEMPORARY'
                        : 'MODEL_RATE_LIMITED'
                      : 'MODEL_ENDPOINT_FAILED');
        rejectionProven =
          !accepted &&
          (providerError === 'MODEL_CONTEXT_OVERFLOW' || [401, 402, 403, 404, 429].includes(upstream.status));
        providerErrorDetail ??= {
          protocolCode: upstream.status,
          reason: overflowErrorText
            ? 'CONTEXT_LENGTH_EXCEEDED'
            : upstream.ok
              ? 'EMPTY_UPSTREAM_BODY'
              : `HTTP_${upstream.status}`,
          ...(overflowErrorText ? { protocolMessage: redactText(overflowErrorText, { maxLength: 512 }) } : {}),
        };
        piProxyLogger.warn(
          'Upstream model endpoint returned error status',
          {
            status: upstream.status,
            protocol,
            modelId: input.modelId,
            providerError,
            accepted,
          },
          activeLogContext,
        );
        response.writeHead(
          upstream.ok ? 502 : upstream.status >= 300 && upstream.status < 400 ? 502 : upstream.status,
          {
            'Content-Type': 'application/json',
          },
        );
        response.end('{"error":{"message":"Model endpoint rejected the request"}}');
        return;
      }
      accepted = true;
      input.accepted();
      streamStage = 'upstream_stream';
      upstreamStatus = upstream.status;
      const contentType = upstream.headers.get('Content-Type') || 'application/json';
      response.writeHead(200, { 'Content-Type': contentType });
      const tap = createUsageTap(
        protocol,
        contentType,
        (usage) => {
          capturedUsage = mergeRunUsage(capturedUsage, usage);
        },
        () => {
          upstreamTerminated = true;
          inFlightTerminated = true;
        },
        options.onActivity,
        (bytes) => {
          bytesForwarded += bytes;
          chunksForwarded += 1;
        },
      );
      const sourceStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
      const onSourceError = (err: unknown) => {
        upstreamStreamError ??= err;
        firstStreamFault ??= 'upstream_stream_error';
      };
      const onResponseClose = () => {
        if (!response.writableEnded) {
          firstStreamFault ??= 'loopback_client_closed';
        }
      };
      sourceStream.once('error', onSourceError);
      response.once('close', onResponseClose);
      try {
        if (isChatGptSiwc && contentType.toLowerCase().includes('text/event-stream')) {
          await pipeline(sourceStream, createChatGptSseUnwrapper(), tap.stream, response);
        } else {
          await pipeline(sourceStream, tap.stream, response);
        }
      } catch (error) {
        const errCode = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
        const clientClosedAfterTerminal =
          upstreamTerminated &&
          (errCode === 'ERR_STREAM_PREMATURE_CLOSE' || response.destroyed || response.writableEnded);
        if (!clientClosedAfterTerminal) throw error;
        // OpenAI SDK inside Pi calls reader.cancel() immediately on receiving `data: [DONE]`
        // (or equivalent terminal SSE event), which can close the loopback HTTP response before
        // the remote upstream TCP FIN arrives. Flush captured usage and cancel the trailing body
        // cleanly instead of misclassifying a completed turn as EXECUTION_UNKNOWN.
        tap.flushCapturedUsage();
        void upstream.body?.cancel().catch(() => {});
      } finally {
        sourceStream.off('error', onSourceError);
        response.off('close', onResponseClose);
      }
    } catch (error) {
      if (!closed && !input.signal.aborted && !(error instanceof HostError)) {
        providerError ??= 'EXECUTION_UNKNOWN';
        const faultSource =
          streamStage === 'upstream_connect'
            ? 'upstream_connect_error'
            : (firstStreamFault ??
              (upstreamStreamError !== undefined
                ? 'upstream_stream_error'
                : response.destroyed
                  ? 'loopback_client_closed'
                  : 'upstream_stream_error'));
        const primaryError = upstreamStreamError ?? error;
        const summary = summarizeProxyError(primaryError);
        const codeTag = summary.causeCode ?? summary.errorCode ?? summary.errorName;
        const rawReason =
          faultSource === 'upstream_connect_error'
            ? codeTag
              ? `UPSTREAM_CONNECT_FAILED (${codeTag})`
              : 'UPSTREAM_CONNECT_FAILED'
            : faultSource === 'loopback_client_closed'
              ? codeTag
                ? `LOOPBACK_STREAM_CLOSED (${codeTag})`
                : 'LOOPBACK_STREAM_CLOSED'
              : codeTag
                ? `UPSTREAM_STREAM_INTERRUPTED (${codeTag})`
                : 'UPSTREAM_STREAM_INTERRUPTED';
        const reason = redactText(rawReason, { maxLength: 256 });
        const protocolMessage = redactText(
          faultSource === 'upstream_connect_error'
            ? `Upstream model request failed before response headers: ${summary.summary}`
            : faultSource === 'loopback_client_closed'
              ? `Model stream closed before completion (${bytesForwarded} bytes forwarded): ${summary.summary}`
              : `Upstream stream interrupted before completion (${bytesForwarded} bytes forwarded): ${summary.summary}`,
          { maxLength: 512 },
        );
        providerErrorDetail ??= {
          reason,
          protocolMessage,
          ...(summary.errorName ? { errorName: summary.errorName } : {}),
        };
        markErrorLogged();
        piProxyLogger.warn(
          'Pi proxy upstream request/stream interrupted',
          {
            stage: streamStage,
            faultSource,
            providerError,
            protocol,
            modelId: input.modelId,
            accepted,
            upstreamStatus,
            upstreamTerminated,
            bytesForwarded,
            chunksForwarded,
            responseDestroyed: response.destroyed,
            errorName: summary.errorName,
            errorCode: summary.errorCode,
            causeCode: summary.causeCode,
            errorMessage: summary.summary,
          },
          activeLogContext,
        );
      }
      throw error;
    } finally {
      inFlight = false;
      inFlightTerminated = false;
      resolveInFlightDone?.();
      resolveInFlightDone = undefined;
      inFlightDone = undefined;
    }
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
    baseUrl: 'http://127.0.0.1:' + address.port + '/' + token,
    error: () => providerError,
    errorDetail: () => providerErrorDetail,
    started: () => started,
    rejectedBeforeExecution: () => rejectionProven,
    usage: () => capturedUsage,
    close() {
      closed = true;
      proxyAbort.abort();
      server.close();
      server.closeAllConnections();
    },
  };
}
