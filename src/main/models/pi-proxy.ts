import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CHATGPT_SIWC_MAX_BODY_BYTES, CHATGPT_SIWC_PRESET_ID } from '../../shared/chatgpt-siwc';
import { modelProtocol } from '../../shared/provider-presets';
import { HostError, type Data, type RunUsage } from '../../shared/host';
import { formatToolErrorPayload } from '../../shared/tool-errors';
import { createLogger, getLogContext } from '../diagnostics/logger';
import { redactText } from '../diagnostics/redact';
import { classifyChatGptUpstreamError, createChatGptSseUnwrapper } from './chatgpt-siwc-adapter';
import { appendSystemBlocks, promptBlock, renderSystemSegments } from '../context/segments';
import { ContinuationCompactor } from './continuation-compactor';
import { parseRetryAfterMs } from './model-compat';
import { forwardPiCompactUpstream, MAX_COMPACT_BODY_BYTES, MAX_PI_COMPACT_REQUESTS } from './pi-compact-proxy';
import {
  buildVerifiedAnthropicContinuation,
  createAuthorizedSteerLedger,
  normalizePiToolCallId,
} from './pi-proxy-continuation';
import { dispatchPiProxyUpstream, safeCancelBody, type PiProxyExposedTool } from './pi-proxy-outbound';
import { createUsageTap, mergeRunUsage } from './pi-proxy-usage-tap';
import { defaultInlineMediaBudget } from './request-size-control';
import { failureCode, isContextOverflowErrorMessage, record, str, type RuntimeInput } from './types';

export { mergeRunUsage };

const LIMIT = 16 * 1024 * 1024;
const MID_TURN_STATE_WAIT_MS = 250;
const COMPACTION_SUMMARY_PREFIX = 'Compacted conversation summary:\n';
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
  retryAfterMs?: number;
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

export { normalizePiToolCallId };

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
  const isResponsesProtocol = protocol === 'openai-responses' || protocol === 'azure-openai-responses';
  const isGeminiProtocol = protocol === 'google-generative-ai';
  const isMistralProtocol = protocol === 'mistral-conversations';
  const actionPath =
    protocol === 'anthropic-messages'
      ? 'v1/messages'
      : isResponsesProtocol
        ? 'responses'
        : isGeminiProtocol
          ? (`models/${input.modelId}:streamGenerateContent` as `models/${string}`)
          : 'chat/completions';
  const isChatGptSiwc = input.connection.presetId === CHATGPT_SIWC_PRESET_ID && protocol === 'openai-responses';
  const maxBodyBytes = isChatGptSiwc ? CHATGPT_SIWC_MAX_BODY_BYTES : LIMIT;
  let activeCredentials = input.credentials;
  const continuationCompactor = new ContinuationCompactor({ contextWindow: input.contextWindow });
  // Never pass the 2 MiB loopback IPC frame limit as the upstream image budget for non-SIWC models:
  // images are base64-encoded inside the proxy only when forwarding upstream (default 12 MiB trigger).
  let mediaBudget = defaultInlineMediaBudget(input.modelId, isChatGptSiwc ? CHATGPT_SIWC_MAX_BODY_BYTES : undefined);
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
  const steerLedger = createAuthorizedSteerLedger(JSON.stringify(input.messages));
  let providerError: string | undefined;
  let providerErrorDetail: PiProxyErrorDetail | undefined;
  let capturedUsage: RunUsage | undefined;
  let midTurnCompacting = false;
  let midTurnCompactCalls = 0;
  let midTurnCompactionResumePending = false;
  const midTurnStateWaiters = new Set<() => void>();
  const notifyMidTurnState = () => {
    for (const wake of [...midTurnStateWaiters]) {
      midTurnStateWaiters.delete(wake);
      wake();
    }
  };
  const waitForMidTurnStateChange = (predicate: () => boolean, timeoutMs = MID_TURN_STATE_WAIT_MS): Promise<void> => {
    if (predicate() || closed || input.signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        midTurnStateWaiters.delete(onChange);
        resolve();
      };
      const onChange = () => {
        if (predicate() || closed || input.signal.aborted) done();
      };
      midTurnStateWaiters.add(onChange);
      timer = setTimeout(done, timeoutMs);
    });
  };
  const writeIsolatedCompactError = (response: ServerResponse, error: unknown) => {
    const code = error instanceof HostError ? error.code : 'MODEL_ENDPOINT_FAILED';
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
      response.end(JSON.stringify({ error: { message: 'Mid-turn compaction request rejected', code } }));
    } else {
      response.destroy();
    }
  };
  const forwardIsolatedMidTurnCompact = async (
    content: Data,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    if (!destination) {
      writeIsolatedCompactError(response, new HostError('INVALID_MODEL_DESTINATION'));
      return;
    }
    try {
      if (midTurnCompactCalls >= MAX_PI_COMPACT_REQUESTS) {
        throw new HostError('MODEL_DUPLICATE_DISPATCH', { reason: 'mid_turn_compaction_budget_exceeded' });
      }
      midTurnCompactCalls += 1;
      const forwardResult = await forwardPiCompactUpstream({
        connection: input.connection,
        modelId: input.modelId,
        protocol,
        destination,
        actionPath,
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
      activeCredentials = forwardResult.activeCredentials;
    } catch (error) {
      // Mid-turn auto-compaction failures are non-fatal to the main turn; never poison providerError.
      writeIsolatedCompactError(response, error);
    }
  };
  let effectiveInput: RuntimeInput = input;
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
      if (!response.headersSent) {
        const isHostErr = error instanceof HostError;
        const status =
          isHostErr && error.code === 'MODEL_TOOL_DENIED'
            ? 403
            : isHostErr && error.code === 'INVALID_TOOL_INPUT'
              ? 413
              : 502;
        response.writeHead(status, { 'Content-Type': 'application/json' });
        if (!response.writableEnded) {
          const payload = isHostErr
            ? {
                error: {
                  code: error.code,
                  message:
                    typeof error.details?.message === 'string'
                      ? error.details.message
                      : `TideHand rejected the request (${error.code})`,
                  ...(typeof error.details?.reason === 'string' ? { reason: error.details.reason } : {}),
                },
              }
            : { error: { message: 'TideHand model gateway rejected the request' } };
          response.end(JSON.stringify(payload));
        }
      } else if (!response.writableEnded) {
        response.end('{"error":{"message":"TideHand model gateway rejected the request"}}');
      }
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
    const bodyLimit =
      action !== 'tool' && (midTurnCompacting || typeof input.autoCompactTargetTokens === 'number')
        ? Math.max(maxBodyBytes, MAX_COMPACT_BODY_BYTES)
        : maxBodyBytes;
    let content: Data;
    try {
      content = await body(request, bodyLimit);
    } catch (error) {
      if (midTurnCompacting && action !== 'tool') {
        writeIsolatedCompactError(response, error);
        return;
      }
      throw error;
    }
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
      const canonicalId = normalizePiToolCallId(id, protocol);
      if (canonicalId !== id) completedTools.add(canonicalId);
      if (!clientDisconnected && !response.writableEnded) {
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ result }));
      }
      return;
    }
    const rawQuery = request.url?.includes('?') ? request.url.slice(request.url.indexOf('?') + 1) : '';
    const geminiActionMatches =
      isGeminiProtocol &&
      (action === `models/${input.modelId}:streamGenerateContent` ||
        action === `models/${input.modelId}:generateContent` ||
        action === `v1beta/models/${input.modelId}:streamGenerateContent` ||
        action === `v1beta/models/${input.modelId}:generateContent`);
    const mistralActionMatches =
      isMistralProtocol && (action === 'v1/chat/completions' || action === 'chat/completions');
    const pathMatches = geminiActionMatches || mistralActionMatches || action === actionPath;
    if (!pathMatches || (!isGeminiProtocol && content.model !== input.modelId) || !destination) {
      throw new HostError('INVALID_MODEL_DESTINATION');
    }
    const hasDeclaredTools =
      (Array.isArray(content.tools) && content.tools.length > 0) ||
      (Array.isArray(content.functions) && content.functions.length > 0);
    // Race B guard: a resumed main-turn request (with tools) can arrive on TCP slightly before
    // Pi's `compaction_end` arrives on stdout. Wait briefly for `compaction_end` before rejecting.
    if (midTurnCompacting && hasDeclaredTools) {
      await waitForMidTurnStateChange(() => !midTurnCompacting);
    }
    if (midTurnCompacting) {
      await forwardIsolatedMidTurnCompact(content, request, response);
      return;
    }
    const effectiveActionPath:
      | 'v1/messages'
      | 'responses'
      | `responses?${string}`
      | 'chat/completions'
      | 'v1/chat/completions'
      | `models/${string}` = isGeminiProtocol
      ? (`${action.replace(/^v1beta\//u, '')}${rawQuery ? `?${rawQuery}` : ''}` as `models/${string}`)
      : protocol === 'azure-openai-responses' && rawQuery
        ? (`responses?${rawQuery}` as `responses?${string}`)
        : actionPath;
    const upstreamMessages = Array.isArray(content.messages) ? content.messages.map(record) : [];
    const upstreamResponsesItems = isResponsesProtocol && Array.isArray(content.input) ? content.input.map(record) : [];
    const upstreamGeminiContents =
      isGeminiProtocol && Array.isArray(content.contents) ? content.contents.map(record) : [];
    const declared = isGeminiProtocol
      ? Array.isArray(content.tools)
        ? content.tools.flatMap((entry) => {
            const decls = record(entry).functionDeclarations;
            return Array.isArray(decls) ? decls.map((decl) => str(record(decl).name)) : [];
          })
        : []
      : Array.isArray(content.tools)
        ? content.tools.map((tool) => {
            const rec = record(tool);
            return str(rec.name) ?? str(record(rec.function).name);
          })
        : [];
    if (declared.some((name) => !name || !tools.has(name))) throw new HostError('MODEL_TOOL_DENIED');
    const canonId = (rawId: string) => normalizePiToolCallId(rawId, protocol);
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
      if (protocol === 'anthropic-messages' && message.role === 'assistant' && Array.isArray(message.content)) {
        for (const block of message.content) {
          const rec = record(block);
          if (rec.type === 'tool_use') {
            const callId = str(rec.id);
            const fnName = str(rec.name);
            if (callId && fnName) assistantCallNameById.set(callId, fnName);
          }
        }
      }
    }
    for (const item of upstreamResponsesItems) {
      if (item.type === 'function_call') {
        const rawCallId = str(item.call_id) ?? str(item.id);
        const fnName = str(item.name);
        if (rawCallId && fnName) {
          assistantCallNameById.set(rawCallId, fnName);
          const canonical = canonId(rawCallId);
          if (canonical !== rawCallId) assistantCallNameById.set(canonical, fnName);
        }
      }
    }
    const returnedTools = upstreamMessages.filter(
      (message) =>
        message.role === 'tool' && typeof message.tool_call_id === 'string' && completedTools.has(message.tool_call_id),
    );
    const returnedResponsesTools = upstreamResponsesItems.filter(
      (item) =>
        item.type === 'function_call_output' &&
        typeof item.call_id === 'string' &&
        completedTools.has(canonId(item.call_id)),
    );
    const returnedAnthropicToolIds: string[] = [];
    if (protocol === 'anthropic-messages') {
      for (const message of upstreamMessages) {
        if (message.role !== 'user' || !Array.isArray(message.content)) continue;
        for (const block of message.content) {
          const rec = record(block);
          if (
            rec.type === 'tool_result' &&
            typeof rec.tool_use_id === 'string' &&
            completedTools.has(rec.tool_use_id)
          ) {
            returnedAnthropicToolIds.push(rec.tool_use_id);
          }
        }
      }
    }
    const returnedGeminiToolIds: string[] = [];
    if (isGeminiProtocol) {
      let geminiRespSeq = 0;
      for (const item of upstreamGeminiContents) {
        const parts = Array.isArray(item.parts) ? item.parts.map(record) : [];
        for (const part of parts) {
          const fnResp = record(part.functionResponse);
          const fnName = str(fnResp.name);
          if (!fnName) continue;
          geminiRespSeq += 1;
          const fnId = str(fnResp.id);
          if (fnId && completedTools.has(fnId)) {
            returnedGeminiToolIds.push(fnId);
          } else if (completedTools.size >= geminiRespSeq) {
            returnedGeminiToolIds.push(`gemini:${fnName}:${geminiRespSeq}`);
          }
        }
      }
    }
    const newChatToolIds = returnedTools
      .map((message) => String(message.tool_call_id))
      .filter((callId) => !includedTools.has(callId));
    const newResponsesToolIds = returnedResponsesTools
      .map((item) => canonId(String(item.call_id)))
      .filter((callId) => !includedTools.has(callId));
    const newAnthropicToolIds = returnedAnthropicToolIds.filter((callId) => !includedTools.has(callId));
    const newGeminiToolIds = returnedGeminiToolIds.filter((callId) => !includedTools.has(callId));
    const newToolIds = [...newChatToolIds, ...newResponsesToolIds, ...newAnthropicToolIds, ...newGeminiToolIds];
    const seenLocalErrorIds = new Set<string>();
    const seenUnknownErrorIds = new Set<string>();
    const pendingSanitizedContent = new Map<string, string>();
    const classifyLocalError = (rawCallId: string, rawText: string): boolean => {
      const callId = canonId(rawCallId);
      if (completedTools.has(callId) || includedTools.has(callId) || seenLocalErrorIds.has(callId)) return false;
      const calledName = assistantCallNameById.get(callId) ?? assistantCallNameById.get(rawCallId);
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
    const localErrorAnthropicToolIds: string[] = [];
    if (started && protocol === 'anthropic-messages') {
      for (const message of upstreamMessages) {
        if (message.role !== 'user' || !Array.isArray(message.content)) continue;
        for (const block of message.content) {
          const rec = record(block);
          if (rec.type !== 'tool_result' || typeof rec.tool_use_id !== 'string') continue;
          if (classifyLocalError(rec.tool_use_id, extractToolMessageText(rec))) {
            localErrorAnthropicToolIds.push(rec.tool_use_id);
          }
        }
      }
    }
    const totalLocalErrorCount =
      localErrorTools.length + localErrorResponsesTools.length + localErrorAnthropicToolIds.length;
    const nextConsecutiveLocalRecoveries =
      newToolIds.length > 0 ? 0 : totalLocalErrorCount > 0 ? consecutiveLocalRecoveries + 1 : 0;
    const exceededRecoveryBudget =
      totalLocalErrorCount > 0 &&
      (nextConsecutiveLocalRecoveries > MAX_CONSECUTIVE_LOCAL_TOOL_RECOVERIES ||
        recoveredUnknownToolCalls.size + seenUnknownErrorIds.size > MAX_UNKNOWN_TOOL_RECOVERIES ||
        recoveredToolCalls.size + totalLocalErrorCount > MAX_TOTAL_LOCAL_TOOL_RECOVERIES);
    const canRecoverLocalToolError = totalLocalErrorCount > 0 && !exceededRecoveryBudget;
    const steerMatch = started
      ? steerLedger.matchContinuation({ protocol, upstreamMessages, upstreamResponsesItems })
      : undefined;
    const authorizedMessageSteerByIndex = steerMatch?.messageSteerByIndex ?? new Map<number, string>();
    const authorizedResponsesSteerByIndex = steerMatch?.responsesSteerByIndex ?? new Map<number, string>();
    const hasAuthorizedSteer = steerMatch?.hasNewSteer === true;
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
    // Race A guard: a tool-less mid-turn compaction summary (or tool-less post-compaction resume)
    // can reach loopback TCP slightly before Pi's `compaction_start` / `compaction_end` stdout line.
    if (
      !inFlight &&
      !exceededRecoveryBudget &&
      started &&
      newToolIds.length === 0 &&
      !canRecoverLocalToolError &&
      !hasAuthorizedSteer &&
      !midTurnCompactionResumePending &&
      !hasDeclaredTools &&
      typeof input.autoCompactTargetTokens === 'number'
    ) {
      await waitForMidTurnStateChange(() => midTurnCompacting || midTurnCompactionResumePending);
      if (midTurnCompacting) {
        await forwardIsolatedMidTurnCompact(content, request, response);
        return;
      }
    }
    if (
      providerError ||
      inFlight ||
      exceededRecoveryBudget ||
      (started &&
        newToolIds.length === 0 &&
        !canRecoverLocalToolError &&
        !hasAuthorizedSteer &&
        !midTurnCompactionResumePending)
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
        const callId = canonId(item.call_id);
        if (completedTools.has(callId) || includedTools.has(callId)) continue;
        const outputText = typeof item.output === 'string' ? item.output : extractToolMessageText(item);
        unmatchedTools.push({
          name: assistantCallNameById.get(callId) ?? assistantCallNameById.get(item.call_id) ?? 'unknown',
          preview: outputText.trim().slice(0, 160),
        });
      }
      if (protocol === 'anthropic-messages') {
        for (const message of upstreamMessages) {
          if (unmatchedTools.length >= 4) break;
          if (message.role !== 'user' || !Array.isArray(message.content)) continue;
          for (const block of message.content) {
            if (unmatchedTools.length >= 4) break;
            const rec = record(block);
            if (rec.type !== 'tool_result' || typeof rec.tool_use_id !== 'string') continue;
            if (completedTools.has(rec.tool_use_id) || includedTools.has(rec.tool_use_id)) continue;
            unmatchedTools.push({
              name: assistantCallNameById.get(rec.tool_use_id) ?? 'unknown',
              preview: extractToolMessageText(rec).trim().slice(0, 160),
            });
          }
        }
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
          const callId = canonId(String(item.call_id));
          recoveredToolCalls.add(callId);
          includedTools.add(callId);
          const sanitized = pendingSanitizedContent.get(callId);
          if (sanitized !== undefined) sanitizedLocalErrorContent.set(callId, sanitized);
        }
        for (const callId of localErrorAnthropicToolIds) {
          recoveredToolCalls.add(callId);
          includedTools.add(callId);
          const sanitized = pendingSanitizedContent.get(callId);
          if (sanitized !== undefined) sanitizedLocalErrorContent.set(callId, sanitized);
        }
      } else if (newToolIds.length > 0 || hasAuthorizedSteer) {
        consecutiveLocalRecoveries = 0;
      }
      const allowedToolCallIds = new Set<string>([...completedTools, ...recoveredToolCalls]);
      const retainedAssistantMessages = new Set<Data>();
      const retainedCallIds = new Set<string>();
      const lastAuthorizedSteerIdx =
        authorizedMessageSteerByIndex.size > 0 ? Math.max(...authorizedMessageSteerByIndex.keys()) : -1;
      for (let idx = 0; idx < upstreamMessages.length; idx += 1) {
        const message = upstreamMessages[idx]!;
        if (message.role !== 'assistant') continue;
        if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
          if (message.tool_calls.every((call) => allowedToolCallIds.has(String(record(call).id)))) {
            retainedAssistantMessages.add(message);
            for (const call of message.tool_calls) {
              const callId = str(record(call).id);
              if (callId) retainedCallIds.add(callId);
            }
          }
        } else if (idx < lastAuthorizedSteerIdx && extractToolMessageText(message).trim().length > 0) {
          retainedAssistantMessages.add(message);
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
      const rawContinuation = upstreamMessages.flatMap((message, idx): Data[] => {
        if (retainedAssistantMessages.has(message)) return [message];
        if (
          allowedToolMessages.has(message) &&
          typeof message.tool_call_id === 'string' &&
          retainedCallIds.has(message.tool_call_id)
        ) {
          const sanitized = sanitizedLocalErrorContent.get(message.tool_call_id);
          return [sanitized !== undefined ? { ...message, content: sanitized } : message];
        }
        const steerText = authorizedMessageSteerByIndex.get(idx);
        if (steerText !== undefined) {
          return [{ role: 'user', content: steerText }];
        }
        return [];
      });
      const continuation = continuationCompactor.compactChatContinuation(rawContinuation, assistantCallNameById).items;
      const retainedResponsesCallIds = new Set<string>();
      for (const item of upstreamResponsesItems) {
        if (item.type === 'function_call') {
          const rawCallId = str(item.call_id) ?? str(item.id);
          const callId = rawCallId ? canonId(rawCallId) : undefined;
          if (callId && allowedToolCallIds.has(callId)) {
            retainedResponsesCallIds.add(callId);
          }
        }
      }
      // Strictly keep verified Responses continuation items and host-authorized steers
      // (never pass through pi's JSON-stringified placeholder user item).
      const rawResponsesContinuation = upstreamResponsesItems.flatMap((item, idx): Data[] => {
        if (item.type === 'function_call') {
          const rawCallId = str(item.call_id) ?? str(item.id);
          const callId = rawCallId ? canonId(rawCallId) : undefined;
          return callId && retainedResponsesCallIds.has(callId) ? [item] : [];
        }
        if (item.type === 'function_call_output') {
          const rawCallId = str(item.call_id);
          const callId = rawCallId ? canonId(rawCallId) : undefined;
          if (!callId || !allowedToolCallIds.has(callId) || !retainedResponsesCallIds.has(callId)) return [];
          const sanitized = sanitizedLocalErrorContent.get(callId);
          return [sanitized !== undefined ? { ...item, output: sanitized } : item];
        }
        if (item.type === 'reasoning') return [item];
        if (item.type === 'message' && item.role === 'assistant') return [item];
        const steerText = authorizedResponsesSteerByIndex.get(idx);
        if (steerText !== undefined) {
          return [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: steerText }] }];
        }
        return [];
      });
      const responsesContinuation = continuationCompactor.compactResponsesContinuation(
        rawResponsesContinuation,
        assistantCallNameById,
      ).items;
      // Strictly keep verified Anthropic assistant/user tool continuation pairs and authorized steers
      // (never pass through pi's JSON-stringified placeholder initial user message).
      const rawAnthropicContinuation =
        protocol === 'anthropic-messages'
          ? buildVerifiedAnthropicContinuation(
              upstreamMessages,
              allowedToolCallIds,
              sanitizedLocalErrorContent,
              authorizedMessageSteerByIndex,
              steerMatch?.anthropicToolResultSteersByIndex,
            )
          : [];
      const anthropicContinuation = continuationCompactor.compactAnthropicContinuation(
        rawAnthropicContinuation,
        assistantCallNameById,
      ).items;
      const exposedTools: PiProxyExposedTool[] = declared.flatMap((name) => {
        if (!name) return [];
        const tool = tools.get(name);
        if (!tool) return [];
        const rawDescription = tool.description || tool.name;
        const description =
          name === tool.name || rawDescription.startsWith(`[${tool.name}]`)
            ? rawDescription
            : `[${tool.name}] ${rawDescription}`;
        return [{ type: 'function', function: { name, description, parameters: tool.inputSchema } }];
      });
      const geminiContinuation = isGeminiProtocol
        ? upstreamGeminiContents.filter((item) => {
            const parts = Array.isArray(item.parts) ? item.parts.map(record) : [];
            return parts.some((part) => Boolean(part.functionCall || part.functionResponse));
          })
        : [];
      const dispatched = await dispatchPiProxyUpstream({
        input: effectiveInput,
        protocol,
        destination,
        actionPath: effectiveActionPath,
        isChatGptSiwc,
        activeCredentials,
        mediaBudget,
        content,
        continuation,
        responsesContinuation,
        anthropicContinuation,
        geminiContinuation,
        exposedTools,
        incomingHeaders: request.headers as Record<string, string | string[] | undefined>,
        upstreamSignal,
        accepted,
      });
      activeCredentials = dispatched.activeCredentials;
      mediaBudget = dispatched.mediaBudget;
      if (dispatched.providerError) providerError = dispatched.providerError;
      const { upstream, readBoundedErrorText } = dispatched;
      if (!upstream.ok || !upstream.body) {
        let siwcErrorCode: string | undefined;
        let overflowErrorText: string | undefined;
        let rawErrorBody = '';
        if (!upstream.ok) {
          rawErrorBody = await readBoundedErrorText(upstream);
          if (isChatGptSiwc) {
            siwcErrorCode = isContextOverflowErrorMessage(rawErrorBody)
              ? 'MODEL_CONTEXT_OVERFLOW'
              : classifyChatGptUpstreamError(upstream.status, rawErrorBody);
            if (siwcErrorCode === 'MODEL_CONTEXT_OVERFLOW') overflowErrorText = rawErrorBody;
          } else if (
            (upstream.status === 400 || upstream.status === 413 || upstream.status === 422) &&
            isContextOverflowErrorMessage(rawErrorBody)
          ) {
            overflowErrorText = rawErrorBody;
          }
        } else {
          safeCancelBody(upstream);
        }
        const retryAfterHeader = upstream.headers.get('retry-after');
        const retryAfterMs = parseRetryAfterMs(retryAfterHeader);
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
                      ? retryAfterHeader === '0'
                        ? 'MODEL_UPSTREAM_TEMPORARY'
                        : 'MODEL_RATE_LIMITED'
                      : upstream.status === 502 || upstream.status === 503 || upstream.status === 529
                        ? 'MODEL_UPSTREAM_TEMPORARY'
                        : 'MODEL_ENDPOINT_FAILED');
        rejectionProven =
          !accepted &&
          (providerError === 'MODEL_CONTEXT_OVERFLOW' ||
            [400, 401, 402, 403, 404, 429, 500, 502, 503, 529].includes(upstream.status));
        const sanitizedErrorText = (overflowErrorText ?? rawErrorBody).trim();
        providerErrorDetail ??= {
          protocolCode: upstream.status,
          reason: overflowErrorText
            ? 'CONTEXT_LENGTH_EXCEEDED'
            : upstream.ok
              ? 'EMPTY_UPSTREAM_BODY'
              : `HTTP_${upstream.status}`,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          ...(sanitizedErrorText ? { protocolMessage: redactText(sanitizedErrorText, { maxLength: 512 }) } : {}),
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
      midTurnCompactionResumePending = false;
      steerMatch?.markConsumed();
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
    markStarted: () => {
      started = true;
    },
    rejectedBeforeExecution: () => rejectionProven,
    usage: () => capturedUsage,
    authorizeSteer: steerLedger.authorize,
    setMidTurnCompacting(active: boolean) {
      midTurnCompacting = active;
      notifyMidTurnState();
    },
    applyMidTurnCompaction(summary: string, opts?: { clearOverflowError?: boolean }) {
      const cleaned = summary.trim();
      if (!cleaned) return;
      if (opts?.clearOverflowError && providerError === 'MODEL_CONTEXT_OVERFLOW') {
        providerError = undefined;
        providerErrorDetail = undefined;
        rejectionProven = false;
      }
      const baseSegments = effectiveInput.systemSegments;
      const nextSegments = baseSegments
        ? appendSystemBlocks(
            {
              ...baseSegments,
              context: baseSegments.context.filter((block) => block.source !== 'compaction_summary'),
            },
            'context',
            [promptBlock('bot:compaction_summary', 'compaction_summary', cleaned)],
          )
        : undefined;
      const latestUser = effectiveInput.messages.findLast((msg) => msg.role === 'user');
      const systemMessages = nextSegments
        ? [{ role: 'system' as const, content: renderSystemSegments(nextSegments) }]
        : [
            ...effectiveInput.messages.filter(
              (msg) =>
                msg.role === 'system' &&
                !(typeof msg.content === 'string' && msg.content.startsWith(COMPACTION_SUMMARY_PREFIX)),
            ),
            { role: 'system' as const, content: `${COMPACTION_SUMMARY_PREFIX}${cleaned}` },
          ];
      effectiveInput = {
        ...effectiveInput,
        ...(nextSegments ? { systemSegments: nextSegments } : {}),
        messages: latestUser ? [...systemMessages, latestUser] : systemMessages,
      };
      midTurnCompactionResumePending = true;
      notifyMidTurnState();
    },
    close() {
      closed = true;
      notifyMidTurnState();
      proxyAbort.abort();
      server.close();
      server.closeAllConnections();
    },
  };
}
