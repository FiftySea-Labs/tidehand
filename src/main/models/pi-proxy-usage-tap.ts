import { Transform } from 'node:stream';
import type { RunUsage } from '../../shared/host';
import { normalizeAnthropicUsage, normalizeOpenAiUsage } from '../../shared/usage-normalize';
import { record, str } from './types';

export function mergeRunUsage(acc: RunUsage | undefined, next: RunUsage | undefined): RunUsage | undefined {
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
export function createUsageTap(
  protocol: string,
  contentType: string,
  onUsage: (usage: RunUsage) => void,
  onTerminal?: () => void,
  onActivity?: () => void,
  onChunkBytes?: (bytes: number) => void,
  onToolCall?: () => void,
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
        if (parsed.type === 'content_block_start') {
          const blockType = str(record(parsed.content_block).type);
          if (blockType === 'tool_use' || blockType === 'server_tool_use') {
            onToolCall?.();
          }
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
          const normDelta = normalizeAnthropicUsage(deltaUsage);
          if (normDelta) {
            if (normDelta.inputTokens !== undefined && anthropicInput === undefined)
              anthropicInput = normDelta.inputTokens;
            if (normDelta.cacheReadTokens) anthropicCacheRead = normDelta.cacheReadTokens;
            if (normDelta.cacheWriteTokens) anthropicCacheWrite = normDelta.cacheWriteTokens;
            if (normDelta.cacheWrite5mTokens) anthropicCacheWrite5m = normDelta.cacheWrite5mTokens;
            if (normDelta.cacheWrite1hTokens) anthropicCacheWrite1h = normDelta.cacheWrite1hTokens;
            if (normDelta.outputTokens !== undefined) anthropicOutput = normDelta.outputTokens;
          }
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
      if (protocol === 'google-generative-ai') {
        const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
        const firstCandidate = candidates.length > 0 ? record(candidates[0]) : undefined;
        if (firstCandidate && str(firstCandidate.finishReason)) {
          onTerminal?.();
        }
        if (firstCandidate && onToolCall) {
          const parts = Array.isArray(record(firstCandidate.content).parts)
            ? (record(firstCandidate.content).parts as unknown[])
            : [];
          if (parts.some((part) => part && typeof part === 'object' && 'functionCall' in part)) {
            onToolCall();
          }
        }
        const meta = record(parsed.usageMetadata);
        const promptRaw = typeof meta.promptTokenCount === 'number' ? Math.round(meta.promptTokenCount) : undefined;
        const outputRaw =
          typeof meta.candidatesTokenCount === 'number' ? Math.round(meta.candidatesTokenCount) : undefined;
        const cacheRead =
          typeof meta.cachedContentTokenCount === 'number' ? Math.round(meta.cachedContentTokenCount) : 0;
        const thoughts = typeof meta.thoughtsTokenCount === 'number' ? Math.round(meta.thoughtsTokenCount) : 0;
        if (promptRaw !== undefined || outputRaw !== undefined) {
          const inputTokens = promptRaw !== undefined ? Math.max(0, promptRaw - cacheRead) : undefined;
          const totalTokens =
            typeof meta.totalTokenCount === 'number'
              ? Math.round(meta.totalTokenCount)
              : (inputTokens ?? 0) + (outputRaw ?? 0) + cacheRead + thoughts;
          captured = {
            ...(inputTokens !== undefined ? { inputTokens } : {}),
            ...(outputRaw !== undefined ? { outputTokens: outputRaw } : {}),
            ...(cacheRead > 0 ? { cacheReadTokens: cacheRead, cachedTokens: cacheRead } : {}),
            ...(thoughts > 0 ? { reasoningTokens: thoughts } : {}),
            ...(promptRaw !== undefined ? { contextTokens: promptRaw } : {}),
            totalTokens,
          };
        }
        return;
      }
      if (protocol === 'openai-responses' || protocol === 'azure-openai-responses') {
        if (
          parsed.type === 'response.completed' ||
          parsed.type === 'response.incomplete' ||
          parsed.type === 'response.failed'
        ) {
          onTerminal?.();
        }
        if (
          onToolCall &&
          ((parsed.type === 'response.output_item.added' && str(record(parsed.item).type) === 'function_call') ||
            parsed.type === 'response.function_call_arguments.delta')
        ) {
          onToolCall();
        }
      }
      const responseObj = record(parsed.response);
      const firstChoice = Array.isArray(parsed.choices) ? record(parsed.choices[0]) : undefined;
      if (firstChoice && onToolCall) {
        const deltaTools = record(firstChoice.delta).tool_calls;
        const msgTools = record(firstChoice.message).tool_calls;
        if ((Array.isArray(deltaTools) && deltaTools.length > 0) || (Array.isArray(msgTools) && msgTools.length > 0)) {
          onToolCall();
        }
      }
      const usageObj =
        'usage' in parsed && parsed.usage
          ? parsed.usage
          : 'usage' in responseObj && responseObj.usage
            ? responseObj.usage
            : firstChoice && 'usage' in firstChoice && firstChoice.usage
              ? firstChoice.usage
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
            payload.includes('usageMetadata') ||
            payload.includes('finishReason') ||
            payload.includes('message_start') ||
            payload.includes('message_delta') ||
            payload.includes('message_stop') ||
            payload.includes('response.completed') ||
            payload.includes('response.incomplete') ||
            payload.includes('response.failed') ||
            (onToolCall !== undefined &&
              (payload.includes('tool_use') ||
                payload.includes('tool_calls') ||
                payload.includes('function_call') ||
                payload.includes('functionCall')))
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
