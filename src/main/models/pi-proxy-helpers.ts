import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { HostError, type Data } from '../../shared/host';
import { appendSystemBlocks, promptBlock, renderSystemSegments } from '../context/segments';
import { redactText } from '../diagnostics/redact';
import { classifyChatGptUpstreamError } from './chatgpt-siwc-adapter';
import { parseRetryAfterMs } from './model-compat';
import {
  isContentFilteredErrorMessage,
  isContextOverflowErrorMessage,
  isQuotaExhaustedErrorMessage,
  record,
  str,
  type RuntimeInput,
} from './types';
import type { WrapUpWaveCall } from './wrap-up-nudge';

export interface SummarizedProxyError {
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

export function summarizeProxyError(error: unknown): SummarizedProxyError {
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
const MAX_SANITIZED_VALIDATION_ERROR_CHARS = 1_200;
const LOCAL_VALIDATION_ERROR_RE =
  /^(?:Validation failed for tool|Invalid arguments for tool)\s+"([^"]+)"\s*:\s*([\s\S]*)$/u;

export function sanitizeLocalValidationError(calledName: string, rawText: string): string | undefined {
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

export function extractToolMessageText(message: Data): string {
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

export const SAFE_GEMINI_MODEL_ID = /^[A-Za-z0-9._:@-]+$/u;
const SAFE_AZURE_API_VERSION = /^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:-[a-z0-9]+)?$/iu;

export async function readProxyJsonBody(request: IncomingMessage, limit: number): Promise<Data> {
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

export function extractProxyAction(pathName: string | undefined, token: string): string | undefined {
  if (!pathName?.startsWith('/')) return undefined;
  const slashIdx = pathName.indexOf('/', 1);
  if (slashIdx <= 1) return undefined;
  const candidate = pathName.slice(1, slashIdx);
  const bufA = Buffer.from(candidate, 'utf8');
  const bufB = Buffer.from(token, 'utf8');
  if (bufA.length !== bufB.length || !timingSafeEqual(bufA, bufB)) return undefined;
  return pathName.slice(slashIdx + 1);
}

export function sanitizeProxyQuery(rawQuery: string, protocol: string): string {
  if (!rawQuery) return '';
  const incoming = new URLSearchParams(rawQuery);
  const out = new URLSearchParams();
  if (protocol === 'google-generative-ai') {
    if (incoming.get('alt') === 'sse') out.set('alt', 'sse');
  } else if (protocol === 'azure-openai-responses') {
    const apiVersion = incoming.get('api-version');
    if (apiVersion && SAFE_AZURE_API_VERSION.test(apiVersion)) {
      out.set('api-version', apiVersion);
    }
  }
  return out.toString();
}

/**
 * Collects up to 4 unmatched continuation tool outputs for `MODEL_DUPLICATE_DISPATCH` diagnostics.
 */
export function collectUnmatchedContinuationTools(params: {
  protocol: string;
  upstreamMessages: readonly Data[];
  upstreamResponsesItems: readonly Data[];
  completedTools: ReadonlySet<string>;
  includedTools: ReadonlySet<string>;
  assistantCallNameById: ReadonlyMap<string, string>;
  canonId: (raw: string) => string;
}): Array<{ name: string; preview: string }> {
  const unmatchedTools: Array<{ name: string; preview: string }> = [];
  for (const message of params.upstreamMessages) {
    if (unmatchedTools.length >= 4) break;
    if (message.role !== 'tool' || typeof message.tool_call_id !== 'string') continue;
    if (params.completedTools.has(message.tool_call_id) || params.includedTools.has(message.tool_call_id)) continue;
    unmatchedTools.push({
      name: params.assistantCallNameById.get(message.tool_call_id) ?? 'unknown',
      preview: extractToolMessageText(message).trim().slice(0, 160),
    });
  }
  for (const item of params.upstreamResponsesItems) {
    if (unmatchedTools.length >= 4) break;
    if (item.type !== 'function_call_output' || typeof item.call_id !== 'string') continue;
    const callId = params.canonId(item.call_id);
    if (params.completedTools.has(callId) || params.includedTools.has(callId)) continue;
    const outputText = typeof item.output === 'string' ? item.output : extractToolMessageText(item);
    unmatchedTools.push({
      name: params.assistantCallNameById.get(callId) ?? params.assistantCallNameById.get(item.call_id) ?? 'unknown',
      preview: outputText.trim().slice(0, 160),
    });
  }
  if (params.protocol === 'anthropic-messages') {
    for (const message of params.upstreamMessages) {
      if (unmatchedTools.length >= 4) break;
      if (message.role !== 'user' || !Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (unmatchedTools.length >= 4) break;
        const rec = record(block);
        if (rec.type !== 'tool_result' || typeof rec.tool_use_id !== 'string') continue;
        if (params.completedTools.has(rec.tool_use_id) || params.includedTools.has(rec.tool_use_id)) continue;
        unmatchedTools.push({
          name: params.assistantCallNameById.get(rec.tool_use_id) ?? 'unknown',
          preview: extractToolMessageText(rec).trim().slice(0, 160),
        });
      }
    }
  }
  return unmatchedTools;
}

const COMPACTION_SUMMARY_PREFIX = 'Compacted conversation summary:\n';

/**
 * Rebuilds effective `RuntimeInput` messages/segments after a mid-turn native compaction summary.
 */
export function applyMidTurnCompactionToInput(effectiveInput: RuntimeInput, cleanedSummary: string): RuntimeInput {
  const baseSegments = effectiveInput.systemSegments;
  const nextSegments = baseSegments
    ? appendSystemBlocks(
        {
          ...baseSegments,
          context: baseSegments.context.filter((block) => block.source !== 'compaction_summary'),
        },
        'context',
        [promptBlock('bot:compaction_summary', 'compaction_summary', cleanedSummary)],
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
        { role: 'system' as const, content: `${COMPACTION_SUMMARY_PREFIX}${cleanedSummary}` },
      ];
  return {
    ...effectiveInput,
    ...(nextSegments ? { systemSegments: nextSegments } : {}),
    messages: latestUser ? [...systemMessages, latestUser] : systemMessages,
  };
}

export function resolveModelActionMatcher(
  protocol: string,
  modelId: string,
): {
  isResponsesProtocol: boolean;
  isGeminiProtocol: boolean;
  isMistralProtocol: boolean;
  actionPath: 'v1/messages' | 'responses' | 'chat/completions' | `models/${string}`;
  matchesModelAction: (action: string | undefined) => boolean;
} {
  const isResponsesProtocol = protocol === 'openai-responses' || protocol === 'azure-openai-responses';
  const isGeminiProtocol = protocol === 'google-generative-ai';
  const isMistralProtocol = protocol === 'mistral-conversations';
  const actionPath =
    protocol === 'anthropic-messages'
      ? ('v1/messages' as const)
      : isResponsesProtocol
        ? ('responses' as const)
        : isGeminiProtocol
          ? (`models/${modelId}:streamGenerateContent` as `models/${string}`)
          : ('chat/completions' as const);
  const matchesModelAction = (action: string | undefined): boolean => {
    if (!action) return false;
    if (isGeminiProtocol) {
      return (
        action === `models/${modelId}:streamGenerateContent` ||
        action === `models/${modelId}:generateContent` ||
        action === `v1beta/models/${modelId}:streamGenerateContent` ||
        action === `v1beta/models/${modelId}:generateContent`
      );
    }
    if (isMistralProtocol) {
      return action === 'v1/chat/completions' || action === 'chat/completions';
    }
    return action === actionPath;
  };
  return { isResponsesProtocol, isGeminiProtocol, isMistralProtocol, actionPath, matchesModelAction };
}

export function classifyPiProxyHttpError(params: {
  status: number;
  ok: boolean;
  rawErrorBody: string;
  retryAfterHeader: string | null;
  isChatGptSiwc: boolean;
  accepted: boolean;
}): {
  providerError: string;
  rejectionProven: boolean;
  detail: {
    protocolCode: number;
    reason: string;
    retryAfterMs?: number;
    protocolMessage?: string;
  };
} {
  const { status, ok, rawErrorBody, retryAfterHeader, isChatGptSiwc, accepted } = params;
  let siwcErrorCode: string | undefined;
  let overflowErrorText: string | undefined;
  let contentFilteredErrorText: string | undefined;
  let quotaExhaustedErrorText: string | undefined;
  if (!ok) {
    if (isChatGptSiwc) {
      siwcErrorCode = isContextOverflowErrorMessage(rawErrorBody)
        ? 'MODEL_CONTEXT_OVERFLOW'
        : isContentFilteredErrorMessage(rawErrorBody)
          ? 'MODEL_CONTENT_FILTERED'
          : classifyChatGptUpstreamError(status, rawErrorBody);
      if (siwcErrorCode === 'MODEL_CONTEXT_OVERFLOW') overflowErrorText = rawErrorBody;
      if (siwcErrorCode === 'MODEL_CONTENT_FILTERED') contentFilteredErrorText = rawErrorBody;
    } else if ((status === 400 || status === 413 || status === 422) && isContextOverflowErrorMessage(rawErrorBody)) {
      overflowErrorText = rawErrorBody;
    } else if ((status === 400 || status === 422 || status === 451) && isContentFilteredErrorMessage(rawErrorBody)) {
      contentFilteredErrorText = rawErrorBody;
    } else if (
      (status === 400 || status === 402 || status === 403 || status === 429 || status === 500) &&
      isQuotaExhaustedErrorMessage(rawErrorBody)
    ) {
      quotaExhaustedErrorText = rawErrorBody;
    }
  }
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader);
  const providerError =
    siwcErrorCode ??
    (overflowErrorText
      ? 'MODEL_CONTEXT_OVERFLOW'
      : contentFilteredErrorText
        ? 'MODEL_CONTENT_FILTERED'
        : quotaExhaustedErrorText
          ? 'MODEL_QUOTA_EXHAUSTED'
          : status >= 300 && status < 400
            ? 'MODEL_REDIRECT_BLOCKED'
            : status === 401 || status === 403
              ? 'MODEL_AUTH_FAILED'
              : status === 402
                ? 'MODEL_PAYMENT_REQUIRED'
                : status === 404
                  ? 'MODEL_NOT_FOUND'
                  : status === 429
                    ? retryAfterHeader === '0'
                      ? 'MODEL_UPSTREAM_TEMPORARY'
                      : 'MODEL_RATE_LIMITED'
                    : status === 502 || status === 503 || status === 529
                      ? 'MODEL_UPSTREAM_TEMPORARY'
                      : 'MODEL_ENDPOINT_FAILED');
  const rejectionProven =
    !accepted &&
    (providerError === 'MODEL_CONTEXT_OVERFLOW' ||
      providerError === 'MODEL_CONTENT_FILTERED' ||
      providerError === 'MODEL_QUOTA_EXHAUSTED' ||
      [400, 401, 402, 403, 404, 429, 500, 502, 503, 529].includes(status));
  const sanitizedErrorText = (
    overflowErrorText ??
    contentFilteredErrorText ??
    quotaExhaustedErrorText ??
    rawErrorBody
  ).trim();
  return {
    providerError,
    rejectionProven,
    detail: {
      protocolCode: status,
      reason: overflowErrorText
        ? 'CONTEXT_LENGTH_EXCEEDED'
        : contentFilteredErrorText
          ? 'CONTENT_FILTERED'
          : quotaExhaustedErrorText
            ? 'QUOTA_EXHAUSTED'
            : ok
              ? 'EMPTY_UPSTREAM_BODY'
              : `HTTP_${status}`,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(sanitizedErrorText ? { protocolMessage: redactText(sanitizedErrorText, { maxLength: 512 }) } : {}),
    },
  };
}

export function collectAssistantCallNames(params: {
  protocol: string;
  upstreamMessages: readonly Data[];
  upstreamResponsesItems: readonly Data[];
  canonId: (rawId: string) => string;
}): Map<string, string> {
  const { protocol, upstreamMessages, upstreamResponsesItems, canonId } = params;
  const callNames = new Map<string, string>();
  for (const message of upstreamMessages) {
    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        const rec = record(call);
        const callId = str(rec.id);
        const fnName = str(record(rec.function).name);
        if (callId && fnName) callNames.set(callId, fnName);
      }
    }
    if (protocol === 'anthropic-messages' && message.role === 'assistant' && Array.isArray(message.content)) {
      for (const block of message.content) {
        const rec = record(block);
        if (rec.type === 'tool_use') {
          const callId = str(rec.id);
          const fnName = str(rec.name);
          if (callId && fnName) callNames.set(callId, fnName);
        }
      }
    }
  }
  for (const item of upstreamResponsesItems) {
    if (item.type === 'function_call') {
      const rawCallId = str(item.call_id) ?? str(item.id);
      const fnName = str(item.name);
      if (rawCallId && fnName) {
        callNames.set(rawCallId, fnName);
        const canonical = canonId(rawCallId);
        if (canonical !== rawCallId) callNames.set(canonical, fnName);
      }
    }
  }
  return callNames;
}

export function resolvePiWrapUpWaveCalls(
  newToolIds: readonly string[],
  completedToolMetaById: ReadonlyMap<string, WrapUpWaveCall>,
  assistantCallNameById: ReadonlyMap<string, string>,
  canonId: (rawId: string) => string,
): WrapUpWaveCall[] {
  return newToolIds.map((callId) => {
    const recorded = completedToolMetaById.get(callId) ?? completedToolMetaById.get(canonId(callId));
    if (recorded) return { ...recorded, callId };
    const fallbackName = assistantCallNameById.get(callId) ?? assistantCallNameById.get(canonId(callId));
    return { callId, ...(fallbackName ? { toolName: fallbackName } : {}) };
  });
}

export function writeIsolatedCompactError(response: ServerResponse, error: unknown): void {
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
}
