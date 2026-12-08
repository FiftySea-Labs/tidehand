import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CHATGPT_SIWC_PRESET_ID } from '../../../shared/chatgpt-siwc';
import { modelProtocol, type ModelProtocol } from '../../../shared/provider-presets';
import type { Data } from '../../../shared/host';
import { redactText } from '../../diagnostics/redact';
import { normalizeChatGptResponsesRequest, stripTidehandNamespacePrefix } from '../chatgpt-siwc-adapter';
import { applyAnthropicCompat, applyOpenAiChatCompat, resolveProviderCompat } from '../model-compat';
import { endpoint, readLimited } from '../network';
import { sanitizeProxyQuery } from '../pi-proxy-helpers';
import { record, str, type Connection, type Credentials } from '../types';

const MAX_BRIDGE_BODY_BYTES = 16 * 1024 * 1024;
const MAX_SSE_BUFFER_BYTES = 4 * 1024 * 1024;
const SAFE_GEMINI_MODEL_ID_RE = /^[A-Za-z0-9._:@-]+$/u;

export interface LoopbackBridgeHandle {
  baseUrl: string;
  token: string;
  close(): Promise<void>;
}

function tokenMatches(supplied: string | undefined, expected: string): boolean {
  if (!supplied) return false;
  const a = Buffer.from(supplied, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function isAuthorized(req: IncomingMessage, expectedToken: string): boolean {
  const xApiKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined;
  if (tokenMatches(xApiKey, expectedToken)) return true;
  const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
  if (auth?.startsWith('Bearer ') && tokenMatches(auth.slice('Bearer '.length), expectedToken)) return true;
  return false;
}

async function readJsonBody(req: IncomingMessage): Promise<Data> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_BRIDGE_BODY_BYTES) {
      throw new Error('Bridge request body exceeded 16 MiB limit');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw.trim() ? record(JSON.parse(raw)) : {};
}

function extractAnthropicSystemText(system: unknown): string {
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    return system
      .map((item) => (typeof item === 'string' ? item : (str(record(item).text) ?? '')))
      .filter(Boolean)
      .join('\n\n');
  }
  return '';
}

function anthropicToOpenAiChatPayload(
  body: Data,
  modelId: string,
  connection: Connection,
  destination: string,
  protocol: ModelProtocol,
): Data {
  const messages: Data[] = [];
  const systemText = extractAnthropicSystemText(body.system);
  if (systemText) {
    messages.push({ role: 'system', content: systemText });
  }
  const rawMessages = Array.isArray(body.messages) ? body.messages.map(record) : [];
  for (const msg of rawMessages) {
    const role = str(msg.role) === 'assistant' ? 'assistant' : 'user';
    if (typeof msg.content === 'string') {
      messages.push({ role, content: msg.content });
      continue;
    }
    if (!Array.isArray(msg.content)) continue;
    if (role === 'assistant') {
      let text = '';
      let reasoning = '';
      const toolCalls: Data[] = [];
      for (const rawBlock of msg.content) {
        const block = record(rawBlock);
        const type = str(block.type);
        if (type === 'text') text += str(block.text) ?? '';
        else if (type === 'thinking') reasoning += str(block.thinking) ?? '';
        else if (type === 'tool_use') {
          toolCalls.push({
            id: str(block.id) ?? `call_${randomUUID().slice(0, 8)}`,
            type: 'function',
            function: {
              name: str(block.name) ?? 'tool',
              arguments: JSON.stringify(block.input ?? {}),
            },
          });
        }
      }
      messages.push({
        role: 'assistant',
        content: text || null,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
    } else {
      const contentParts: Data[] = [];
      const toolResults: Data[] = [];
      for (const rawBlock of msg.content) {
        const block = record(rawBlock);
        const type = str(block.type);
        if (type === 'text') {
          const t = str(block.text);
          if (t) contentParts.push({ type: 'text', text: t });
        } else if (type === 'image') {
          const src = record(block.source);
          if (src.type === 'base64' && str(src.data) && str(src.media_type)) {
            contentParts.push({
              type: 'image_url',
              image_url: { url: `data:${str(src.media_type)};base64,${str(src.data)}` },
            });
          }
        } else if (type === 'tool_result') {
          const toolContent =
            typeof block.content === 'string'
              ? block.content
              : Array.isArray(block.content)
                ? block.content
                    .map((item) => str(record(item).text) ?? '')
                    .filter(Boolean)
                    .join('\n')
                : JSON.stringify(block.content ?? '');
          toolResults.push({
            role: 'tool',
            tool_call_id: str(block.tool_use_id) ?? '',
            content: toolContent,
          });
        }
      }
      for (const tr of toolResults) messages.push(tr);
      if (contentParts.length > 0) {
        messages.push({
          role: 'user',
          content: contentParts.length === 1 && contentParts[0]?.type === 'text' ? contentParts[0].text : contentParts,
        });
      }
    }
  }
  const tools = Array.isArray(body.tools)
    ? body.tools.map((rawTool) => {
        const tool = record(rawTool);
        return {
          type: 'function',
          function: {
            name: str(tool.name) ?? 'tool',
            description: str(tool.description) ?? '',
            parameters: record(tool.input_schema),
          },
        };
      })
    : undefined;
  const compat = resolveProviderCompat({
    presetId: connection.presetId,
    baseUrl: destination,
    modelId,
    protocol,
  });
  return applyOpenAiChatCompat(
    {
      model: modelId,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      ...(typeof body.max_tokens === 'number' ? { max_tokens: body.max_tokens } : {}),
      ...(tools && tools.length > 0 ? { tools } : {}),
    },
    compat,
  );
}

export function anthropicToResponsesPayload(body: Data, modelId: string): Data {
  const instructions = extractAnthropicSystemText(body.system) || undefined;
  const inputItems: Data[] = [];
  const rawMessages = Array.isArray(body.messages) ? body.messages.map(record) : [];
  for (const msg of rawMessages) {
    const role = str(msg.role) === 'assistant' ? 'assistant' : 'user';
    if (typeof msg.content === 'string') {
      inputItems.push({ role, content: msg.content });
      continue;
    }
    if (!Array.isArray(msg.content)) continue;
    const contentParts: Data[] = [];
    const flushContent = () => {
      if (contentParts.length === 0) return;
      inputItems.push({
        role,
        content:
          contentParts.length === 1 && contentParts[0]?.type === 'input_text'
            ? contentParts[0].text
            : [...contentParts],
      });
      contentParts.length = 0;
    };
    for (const rawBlock of msg.content) {
      const block = record(rawBlock);
      const type = str(block.type);
      if (type === 'text' && str(block.text)) {
        contentParts.push({ type: role === 'assistant' ? 'output_text' : 'input_text', text: str(block.text) });
      } else if (type === 'image') {
        const src = record(block.source);
        if (src.type === 'base64' && str(src.data) && str(src.media_type)) {
          contentParts.push({
            type: 'input_image',
            image_url: `data:${str(src.media_type)};base64,${str(src.data)}`,
          });
        }
      } else if (type === 'tool_use') {
        flushContent();
        inputItems.push({
          type: 'function_call',
          call_id: str(block.id) ?? `call_${randomUUID().slice(0, 8)}`,
          name: str(block.name) ?? 'tool',
          arguments: JSON.stringify(block.input ?? {}),
        });
      } else if (type === 'tool_result') {
        flushContent();
        const output = typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '');
        inputItems.push({
          type: 'function_call_output',
          call_id: str(block.tool_use_id) ?? '',
          output,
        });
      }
    }
    flushContent();
  }
  const tools = Array.isArray(body.tools)
    ? body.tools.map((rawTool) => {
        const tool = record(rawTool);
        return {
          type: 'function',
          name: str(tool.name) ?? 'tool',
          description: str(tool.description) ?? '',
          parameters: record(tool.input_schema),
        };
      })
    : undefined;
  return {
    model: modelId,
    input: inputItems,
    ...(instructions ? { instructions } : {}),
    stream: true,
    store: false,
    ...(typeof body.max_tokens === 'number' ? { max_output_tokens: body.max_tokens } : {}),
    ...(tools && tools.length > 0 ? { tools } : {}),
  };
}

export function anthropicToGeminiPayload(body: Data, thoughtSignatures?: ReadonlyMap<string, string>): Data {
  const systemText = extractAnthropicSystemText(body.system);
  const contents: Data[] = [];
  const toolUseIdToName = new Map<string, string>();
  const rawMessages = Array.isArray(body.messages) ? body.messages.map(record) : [];
  for (const msg of rawMessages) {
    const role = str(msg.role) === 'assistant' ? 'model' : 'user';
    const parts: Data[] = [];
    if (typeof msg.content === 'string') {
      parts.push({ text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const rawBlock of msg.content) {
        const block = record(rawBlock);
        const type = str(block.type);
        if (type === 'text' && str(block.text)) parts.push({ text: str(block.text) });
        else if (type === 'image') {
          const src = record(block.source);
          if (src.type === 'base64' && str(src.data) && str(src.media_type)) {
            parts.push({ inlineData: { mimeType: str(src.media_type), data: str(src.data) } });
          }
        } else if (type === 'tool_use') {
          const toolId = str(block.id);
          const toolName = str(block.name) ?? 'tool';
          if (toolId) toolUseIdToName.set(toolId, toolName);
          const thoughtSignature =
            str(block.thoughtSignature) ??
            str(block.thought_signature) ??
            (toolId ? thoughtSignatures?.get(toolId) : undefined);
          parts.push({
            functionCall: {
              ...(toolId ? { id: toolId } : {}),
              name: toolName,
              args: record(block.input),
            },
            ...(thoughtSignature ? { thoughtSignature } : {}),
          });
        } else if (type === 'tool_result') {
          const toolId = str(block.tool_use_id) ?? '';
          const toolName = toolUseIdToName.get(toolId) ?? 'tool';
          const resultText =
            typeof block.content === 'string'
              ? block.content
              : Array.isArray(block.content)
                ? block.content
                    .map((item) => str(record(item).text) ?? '')
                    .filter(Boolean)
                    .join('\n')
                : JSON.stringify(block.content ?? '');
          parts.push({
            functionResponse: {
              ...(toolId ? { id: toolId } : {}),
              name: toolName,
              response: { result: resultText },
            },
          });
        }
      }
    }
    if (parts.length > 0) contents.push({ role, parts });
  }
  const tools =
    Array.isArray(body.tools) && body.tools.length > 0
      ? [
          {
            functionDeclarations: body.tools.map((rawTool) => {
              const tool = record(rawTool);
              return {
                name: str(tool.name) ?? 'tool',
                description: str(tool.description) ?? '',
                parameters: record(tool.input_schema),
              };
            }),
          },
        ]
      : undefined;
  return {
    contents,
    ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
    ...(tools ? { tools } : {}),
  };
}

function mergeAnthropicBetaHeader(
  existingHeaders: Record<string, string> | undefined,
  incomingRaw: string | string[] | undefined,
): Record<string, string> | undefined {
  const rawList = Array.isArray(incomingRaw) ? incomingRaw : typeof incomingRaw === 'string' ? [incomingRaw] : [];
  const incomingTokens = rawList
    .flatMap((entry) => entry.split(','))
    .map((entry) => entry.replace(/[\r\n\u0000-\u001f\u007f]/gu, '').trim())
    .filter((entry) => entry.length > 0 && entry.length <= 128);
  if (incomingTokens.length === 0) return existingHeaders;

  const merged: Record<string, string> = { ...(existingHeaders ?? {}) };
  let existingKey = 'anthropic-beta';
  const existingTokens: string[] = [];
  for (const [k, v] of Object.entries(merged)) {
    if (k.toLowerCase() === 'anthropic-beta') {
      existingKey = k;
      for (const token of v.split(',')) {
        const cleaned = token.trim();
        if (cleaned) existingTokens.push(cleaned);
      }
    }
  }
  const deduped = [...new Set([...existingTokens, ...incomingTokens])];
  merged[existingKey] = deduped.join(',');
  return merged;
}

function mergeExtraHeaders(
  existingHeaders: Record<string, string> | undefined,
  extraHeaders: Record<string, string>,
): Record<string, string> | undefined {
  const entries = Object.entries(extraHeaders);
  if (entries.length === 0) return existingHeaders;
  return { ...(existingHeaders ?? {}), ...extraHeaders };
}

function writeAnthropicSse(res: ServerResponse, event: string, data: Data): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

async function streamTranslatedToAnthropicSse(
  upstream: Response,
  protocol: ModelProtocol,
  modelId: string,
  res: ServerResponse,
  options: {
    nonStreaming?: boolean;
    geminiThoughtSignatures?: Map<string, string>;
    isChatGptSiwc?: boolean;
  } = {},
): Promise<void> {
  const nonStreaming = options.nonStreaming === true;
  const msgId = `msg_${randomUUID().replace(/-/gu, '').slice(0, 24)}`;
  if (!nonStreaming) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
    writeAnthropicSse(res, 'message_start', {
      type: 'message_start',
      message: {
        id: msgId,
        type: 'message',
        role: 'assistant',
        model: modelId,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  }

  let nextBlockIndex = 0;
  let thinkingBlockIndex: number | undefined;
  let textBlockIndex: number | undefined;
  let collectedThinking = '';
  let collectedText = '';
  const collectedTools = new Map<string, { id: string; name: string; partialJson: string }>();
  const toolBlocksByKey = new Map<string, number>();
  const itemIdToCallId = new Map<string, string>();
  let stopReason = 'end_turn';
  let inputTokens = 0;
  let cacheReadInputTokens = 0;
  let outputTokens = 0;
  let sawTerminalEvent = false;
  let upstreamStreamError: string | undefined;

  const closeOpenTextOrThinking = () => {
    if (thinkingBlockIndex !== undefined) {
      if (!nonStreaming) {
        writeAnthropicSse(res, 'content_block_stop', { type: 'content_block_stop', index: thinkingBlockIndex });
      }
      thinkingBlockIndex = undefined;
    }
    if (textBlockIndex !== undefined) {
      if (!nonStreaming) {
        writeAnthropicSse(res, 'content_block_stop', { type: 'content_block_stop', index: textBlockIndex });
      }
      textBlockIndex = undefined;
    }
  };
  const emitThinking = (delta: string) => {
    if (!delta) return;
    collectedThinking += delta;
    if (nonStreaming) return;
    if (thinkingBlockIndex === undefined) {
      thinkingBlockIndex = nextBlockIndex++;
      writeAnthropicSse(res, 'content_block_start', {
        type: 'content_block_start',
        index: thinkingBlockIndex,
        content_block: { type: 'thinking', thinking: '' },
      });
    }
    writeAnthropicSse(res, 'content_block_delta', {
      type: 'content_block_delta',
      index: thinkingBlockIndex,
      delta: { type: 'thinking_delta', thinking: delta },
    });
  };
  const emitText = (delta: string) => {
    if (!delta) return;
    collectedText += delta;
    if (nonStreaming) return;
    if (thinkingBlockIndex !== undefined) {
      writeAnthropicSse(res, 'content_block_stop', { type: 'content_block_stop', index: thinkingBlockIndex });
      thinkingBlockIndex = undefined;
    }
    if (textBlockIndex === undefined) {
      textBlockIndex = nextBlockIndex++;
      writeAnthropicSse(res, 'content_block_start', {
        type: 'content_block_start',
        index: textBlockIndex,
        content_block: { type: 'text', text: '' },
      });
    }
    writeAnthropicSse(res, 'content_block_delta', {
      type: 'content_block_delta',
      index: textBlockIndex,
      delta: { type: 'text_delta', text: delta },
    });
  };
  const emitToolDelta = (key: string, id: string, name: string, partialJson: string) => {
    let collected = collectedTools.get(key);
    if (!collected) {
      collected = { id, name, partialJson: '' };
      collectedTools.set(key, collected);
    }
    if (partialJson) collected.partialJson += partialJson;
    if (nonStreaming) return;
    closeOpenTextOrThinking();
    let idx = toolBlocksByKey.get(key);
    if (idx === undefined) {
      idx = nextBlockIndex++;
      toolBlocksByKey.set(key, idx);
      writeAnthropicSse(res, 'content_block_start', {
        type: 'content_block_start',
        index: idx,
        content_block: { type: 'tool_use', id, name, input: {} },
      });
    }
    if (partialJson) {
      writeAnthropicSse(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: idx,
        delta: { type: 'input_json_delta', partial_json: partialJson },
      });
    }
  };

  if (upstream.body) {
    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const processSseLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) return;
      const rawData = trimmed.slice(5).trim();
      if (!rawData) return;
      if (rawData === '[DONE]') {
        if (protocol === 'openai-chat' || protocol === 'mistral-conversations') {
          sawTerminalEvent = true;
        }
        return;
      }
      let parsed: Data;
      try {
        parsed = record(JSON.parse(rawData));
      } catch {
        return;
      }
      if (protocol === 'openai-chat' || protocol === 'mistral-conversations') {
        if (parsed.error) {
          upstreamStreamError = str(record(parsed.error).message) ?? 'Upstream stream error';
          return;
        }
        const usage = record(parsed.usage);
        if (typeof usage.prompt_tokens === 'number') inputTokens = Math.round(usage.prompt_tokens);
        if (typeof usage.completion_tokens === 'number') outputTokens = Math.round(usage.completion_tokens);
        const promptDetails = record(usage.prompt_tokens_details);
        if (typeof promptDetails.cached_tokens === 'number') {
          cacheReadInputTokens = Math.round(promptDetails.cached_tokens);
        } else if (typeof usage.prompt_cache_hit_tokens === 'number') {
          cacheReadInputTokens = Math.round(usage.prompt_cache_hit_tokens);
        }
        const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
        const choice = choices.length > 0 ? record(choices[0]) : undefined;
        if (!choice) return;
        const delta = record(choice.delta);
        if (typeof delta.reasoning_content === 'string') emitThinking(delta.reasoning_content);
        if (typeof delta.content === 'string') emitText(delta.content);
        if (Array.isArray(delta.tool_calls)) {
          for (const rawTc of delta.tool_calls) {
            const tc = record(rawTc);
            const fn = record(tc.function);
            const key = String(tc.index ?? tc.id ?? '0');
            const tcId = str(tc.id) ?? `toolu_${key}`;
            const tcName = str(fn.name) ?? 'tool';
            const tcArgs = typeof fn.arguments === 'string' ? fn.arguments : '';
            emitToolDelta(key, tcId, tcName, tcArgs);
          }
        }
        const finish = str(choice.finish_reason);
        if (finish) {
          sawTerminalEvent = true;
          if (finish === 'tool_calls') stopReason = 'tool_use';
          else if (finish === 'length') stopReason = 'max_tokens';
        }
      } else if (protocol === 'openai-responses' || protocol === 'azure-openai-responses') {
        const evType = str(parsed.type);
        if (evType === 'response.reasoning_summary_text.delta' || evType === 'response.reasoning_text.delta') {
          if (typeof parsed.delta === 'string') emitThinking(parsed.delta);
        } else if (evType === 'response.output_text.delta') {
          if (typeof parsed.delta === 'string') emitText(parsed.delta);
        } else if (evType === 'response.output_item.added') {
          const item = record(parsed.item);
          if (item.type === 'function_call') {
            const callId = str(item.call_id) ?? str(item.id) ?? `toolu_${nextBlockIndex}`;
            const itemId = str(item.id);
            if (itemId) itemIdToCallId.set(itemId, callId);
            const rawName = str(item.name) ?? 'tool';
            const fnName = options.isChatGptSiwc ? stripTidehandNamespacePrefix(rawName) : rawName;
            emitToolDelta(callId, callId, fnName, '');
          }
        } else if (evType === 'response.function_call_arguments.delta') {
          const rawItemId = str(parsed.item_id);
          const key =
            str(parsed.call_id) ?? (rawItemId ? itemIdToCallId.get(rawItemId) : undefined) ?? rawItemId ?? '0';
          if (typeof parsed.delta === 'string') {
            emitToolDelta(key, key, 'tool', parsed.delta);
          }
        } else if (evType === 'response.completed' || evType === 'response.incomplete') {
          sawTerminalEvent = true;
          const respObj = record(parsed.response);
          const usage = record(respObj.usage);
          if (typeof usage.input_tokens === 'number') inputTokens = Math.round(usage.input_tokens);
          if (typeof usage.output_tokens === 'number') outputTokens = Math.round(usage.output_tokens);
          const inputDetails = record(usage.input_tokens_details);
          if (typeof inputDetails.cached_tokens === 'number') {
            cacheReadInputTokens = Math.round(inputDetails.cached_tokens);
          }
          if (collectedTools.size > 0) stopReason = 'tool_use';
          else if (evType === 'response.incomplete') stopReason = 'max_tokens';
        } else if (evType === 'response.failed' || evType === 'error') {
          const respErr = record(record(parsed.response).error);
          upstreamStreamError = str(respErr.message) ?? str(record(parsed.error).message) ?? 'Upstream response failed';
        }
      } else if (protocol === 'google-generative-ai') {
        if (parsed.error) {
          upstreamStreamError = str(record(parsed.error).message) ?? 'Upstream Gemini stream error';
          return;
        }
        const meta = record(parsed.usageMetadata);
        if (typeof meta.promptTokenCount === 'number') inputTokens = Math.round(meta.promptTokenCount);
        if (typeof meta.candidatesTokenCount === 'number') outputTokens = Math.round(meta.candidatesTokenCount);
        if (typeof meta.cachedContentTokenCount === 'number') {
          cacheReadInputTokens = Math.round(meta.cachedContentTokenCount);
        }
        const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
        const first = candidates.length > 0 ? record(candidates[0]) : undefined;
        const parts = Array.isArray(record(first?.content).parts) ? (record(first?.content).parts as Data[]) : [];
        for (const rawPart of parts) {
          const part = record(rawPart);
          if (part.thought === true && typeof part.text === 'string') emitThinking(part.text);
          else if (typeof part.text === 'string') emitText(part.text);
          else if (part.functionCall && typeof part.functionCall === 'object') {
            const fc = record(part.functionCall);
            const callId = str(fc.id) ?? `toolu_${randomUUID().slice(0, 8)}`;
            const thoughtSig =
              str(part.thoughtSignature) ??
              str(part.thought_signature) ??
              str(fc.thoughtSignature) ??
              str(fc.thought_signature);
            if (thoughtSig && options.geminiThoughtSignatures) {
              if (options.geminiThoughtSignatures.has(callId)) {
                options.geminiThoughtSignatures.delete(callId);
              } else if (options.geminiThoughtSignatures.size >= 256) {
                const oldest = options.geminiThoughtSignatures.keys().next().value;
                if (oldest !== undefined) options.geminiThoughtSignatures.delete(oldest);
              }
              options.geminiThoughtSignatures.set(callId, thoughtSig);
            }
            emitToolDelta(callId, callId, str(fc.name) ?? 'tool', JSON.stringify(fc.args ?? {}));
            stopReason = 'tool_use';
          }
        }
        const finishReason = str(first?.finishReason);
        if (finishReason) {
          sawTerminalEvent = true;
          if (finishReason === 'MAX_TOKENS' && collectedTools.size === 0) {
            stopReason = 'max_tokens';
          }
        }
      }
    };
    let finished = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          finished = true;
          buf += decoder.decode();
          break;
        }
        buf += decoder.decode(value, { stream: true });
        if (buf.length > MAX_SSE_BUFFER_BYTES) {
          throw new Error('Upstream SSE event exceeded buffer limit');
        }
        const lines = buf.split(/\r?\n/u);
        buf = lines.pop() ?? '';
        for (const line of lines) {
          processSseLine(line);
        }
      }
      if (buf.trim()) {
        for (const line of buf.split(/\r?\n/u)) {
          processSseLine(line);
        }
      }
    } finally {
      if (!finished) {
        await reader.cancel().catch(() => {});
      }
      reader.releaseLock();
    }
  }

  if (upstreamStreamError) {
    throw new Error(upstreamStreamError);
  }
  if (!sawTerminalEvent) {
    throw new Error('Upstream SSE stream ended before terminal completion event');
  }

  const uncachedInputTokens = Math.max(0, inputTokens - cacheReadInputTokens);
  const anthropicUsage: Data = {
    input_tokens: uncachedInputTokens,
    output_tokens: outputTokens,
    ...(cacheReadInputTokens > 0 ? { cache_read_input_tokens: cacheReadInputTokens } : {}),
  };

  if (nonStreaming) {
    const content: Data[] = [];
    if (collectedThinking) content.push({ type: 'thinking', thinking: collectedThinking });
    if (collectedText) content.push({ type: 'text', text: collectedText });
    for (const tool of collectedTools.values()) {
      let parsedInput: Data = {};
      try {
        parsedInput = tool.partialJson.trim() ? record(JSON.parse(tool.partialJson)) : {};
      } catch {
        parsedInput = {};
      }
      content.push({ type: 'tool_use', id: tool.id, name: tool.name, input: parsedInput });
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: msgId,
        type: 'message',
        role: 'assistant',
        model: modelId,
        content,
        stop_reason: stopReason,
        stop_sequence: null,
        usage: anthropicUsage,
      }),
    );
    return;
  }

  closeOpenTextOrThinking();
  for (const idx of toolBlocksByKey.values()) {
    writeAnthropicSse(res, 'content_block_stop', { type: 'content_block_stop', index: idx });
  }
  writeAnthropicSse(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: anthropicUsage,
  });
  writeAnthropicSse(res, 'message_stop', { type: 'message_stop' });
  res.end();
}

function resolveAzureResponsesTarget(
  destination: string,
  rawQuery: string,
  protocol: ModelProtocol,
): { destination: string; path: 'responses' | `responses?${string}` } {
  if (protocol !== 'azure-openai-responses') {
    return { destination, path: 'responses' };
  }
  let cleanDestination = destination;
  let baseQuery = '';
  try {
    const parsed = new URL(destination);
    if (parsed.search) {
      baseQuery = sanitizeProxyQuery(parsed.search.slice(1), protocol);
      cleanDestination = `${parsed.origin}${parsed.pathname.replace(/\/+$/u, '')}`;
    }
  } catch {
    // Keep original destination; endpoint() validates URLs.
  }
  const reqQuery = sanitizeProxyQuery(rawQuery, protocol);
  const effectiveQuery = reqQuery || baseQuery;
  return {
    destination: cleanDestination,
    path: effectiveQuery ? (`responses?${effectiveQuery}` as `responses?${string}`) : 'responses',
  };
}

/**
 * Starts an ephemeral 127.0.0.1 Anthropic Messages compatibility bridge so Claude Code CLI
 * can execute turns against any third-party API or OAuth provider without exposing credentials.
 */
export async function startAnthropicCompatBridge(params: {
  connection: Connection;
  credentials: Credentials;
  refreshCredentials?: () => Promise<Credentials | undefined>;
  modelId: string;
  endpointOverride?: string;
  protocolOverride?: ModelProtocol;
  geminiThoughtSignatures?: Map<string, string>;
  signal: AbortSignal;
}): Promise<LoopbackBridgeHandle> {
  const token = randomBytes(32).toString('hex');
  const protocol = modelProtocol(params.protocolOverride ?? params.connection.protocol);
  const destination = params.endpointOverride ?? params.connection.baseUrl;
  if (!destination) {
    throw new Error('Bridge requires a configured upstream baseUrl');
  }
  const isChatGptSiwc = params.connection.presetId === CHATGPT_SIWC_PRESET_ID && protocol === 'openai-responses';
  let activeCredentials = params.credentials;
  let inflightRefresh: Promise<Credentials | undefined> | undefined;
  const geminiThoughtSignatures = params.geminiThoughtSignatures ?? new Map<string, string>();
  const refreshOnce = async (): Promise<Credentials | undefined> => {
    if (!params.refreshCredentials) return undefined;
    if (!inflightRefresh) {
      inflightRefresh = params
        .refreshCredentials()
        .then((refreshed) => {
          if (refreshed) {
            activeCredentials = { ...activeCredentials, ...refreshed };
          }
          return refreshed;
        })
        .catch(() => undefined)
        .finally(() => {
          inflightRefresh = undefined;
        });
    }
    return await inflightRefresh;
  };
  const dispatchWithRefresh = async (send: (creds: Credentials) => Promise<Response>): Promise<Response> => {
    const usedCreds = activeCredentials;
    let upstream = await send(usedCreds);
    if (upstream.status === 401 && params.refreshCredentials) {
      void upstream.body?.cancel().catch(() => {});
      if (usedCreds !== activeCredentials) {
        upstream = await send(activeCredentials);
      } else {
        const refreshed = await refreshOnce();
        if (refreshed) {
          upstream = await send(activeCredentials);
        }
      }
    }
    return upstream;
  };

  const bridgeAbort = new AbortController();
  const onOuterAbort = () => bridgeAbort.abort();
  params.signal.addEventListener('abort', onOuterAbort, { once: true });

  const server = createServer((req, res) => {
    void (async () => {
      try {
        if (req.method !== 'POST') {
          res.writeHead(405).end();
          return;
        }
        const reqUrl = req.url ?? '';
        const qIdx = reqUrl.indexOf('?');
        const pathOnly = qIdx >= 0 ? reqUrl.slice(0, qIdx) : reqUrl;
        const rawQuery = qIdx >= 0 ? reqUrl.slice(qIdx + 1) : '';
        if (pathOnly !== '/v1/messages' && pathOnly !== '/messages') {
          res.writeHead(404).end();
          return;
        }
        if (!isAuthorized(req, token)) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'Unauthorized' } }));
          return;
        }
        const incoming = await readJsonBody(req);
        const nonStreaming = incoming.stream === false;
        const reqAbort = new AbortController();
        res.once('close', () => {
          if (!res.writableEnded) reqAbort.abort();
        });
        const signal = AbortSignal.any([bridgeAbort.signal, params.signal, reqAbort.signal]);
        if (protocol === 'anthropic-messages') {
          const upstreamPath = destination.endsWith('/v1') ? 'messages' : 'v1/messages';
          const compat = resolveProviderCompat({
            presetId: params.connection.presetId,
            baseUrl: destination,
            modelId: params.modelId,
            protocol,
          });
          const effort = str(record(incoming.output_config).effort);
          const passthroughBody = JSON.stringify(
            applyAnthropicCompat({ ...incoming, model: params.modelId }, compat, effort),
          );
          const incomingBeta = req.headers['anthropic-beta'];
          const upstream = await dispatchWithRefresh((creds) =>
            endpoint(
              destination,
              upstreamPath,
              {
                ...creds,
                headers: mergeAnthropicBetaHeader(creds.headers, incomingBeta),
              },
              {
                signal,
                protocol,
                authMode: params.connection.authMode,
                presetId: params.connection.presetId,
                body: passthroughBody,
              },
            ),
          );
          if (!upstream.ok || !upstream.body) {
            const errText = redactText(await readLimited(upstream.body, 16_384).catch(() => ''), { maxLength: 512 });
            res.writeHead(upstream.status || 502, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({ type: 'error', error: { type: 'api_error', message: errText || 'Upstream failed' } }),
            );
            return;
          }
          res.writeHead(200, { 'Content-Type': upstream.headers.get('content-type') || 'text/event-stream' });
          await pipeline(Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]), res);
          return;
        }

        let upstreamRes: Response;
        if (protocol === 'openai-chat' || protocol === 'mistral-conversations') {
          const chatBody = JSON.stringify(
            anthropicToOpenAiChatPayload(incoming, params.modelId, params.connection, destination, protocol),
          );
          upstreamRes = await dispatchWithRefresh((creds) =>
            endpoint(destination, 'chat/completions', creds, {
              signal,
              protocol,
              authMode: params.connection.authMode,
              presetId: params.connection.presetId,
              body: chatBody,
            }),
          );
        } else if (protocol === 'openai-responses' || protocol === 'azure-openai-responses') {
          const target = resolveAzureResponsesTarget(destination, rawQuery, protocol);
          const translatedPayload = anthropicToResponsesPayload(incoming, params.modelId);
          const normalizedSiwc = isChatGptSiwc
            ? normalizeChatGptResponsesRequest({
                payload: translatedPayload,
                incomingHeaders: req.headers as Record<string, string | string[] | undefined>,
              })
            : undefined;
          const responsesBody = normalizedSiwc ? normalizedSiwc.bodyText : JSON.stringify(translatedPayload);
          upstreamRes = await dispatchWithRefresh((creds) =>
            endpoint(
              target.destination,
              target.path,
              normalizedSiwc
                ? { ...creds, headers: mergeExtraHeaders(creds.headers, normalizedSiwc.extraHeaders) }
                : creds,
              {
                signal,
                protocol,
                authMode: params.connection.authMode,
                presetId: params.connection.presetId,
                body: responsesBody,
              },
            ),
          );
        } else if (protocol === 'google-generative-ai') {
          if (!SAFE_GEMINI_MODEL_ID_RE.test(params.modelId) || params.modelId.includes('..')) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Invalid model ID' } }),
            );
            return;
          }
          const geminiBody = JSON.stringify(anthropicToGeminiPayload(incoming, geminiThoughtSignatures));
          const normalizedDestination = destination.replace(/\/+$/u, '');
          const geminiPath: `models/${string}` | `v1beta/models/${string}` = normalizedDestination.endsWith('/v1beta')
            ? `models/${encodeURIComponent(params.modelId)}:streamGenerateContent?alt=sse`
            : `v1beta/models/${encodeURIComponent(params.modelId)}:streamGenerateContent?alt=sse`;
          upstreamRes = await dispatchWithRefresh((creds) =>
            endpoint(destination, geminiPath, creds, {
              signal,
              protocol,
              authMode: params.connection.authMode,
              presetId: params.connection.presetId,
              body: geminiBody,
            }),
          );
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              type: 'error',
              error: { type: 'invalid_request_error', message: `Unsupported bridge upstream protocol: ${protocol}` },
            }),
          );
          return;
        }

        if (!upstreamRes.ok) {
          const errText = redactText(await readLimited(upstreamRes.body, 16_384).catch(() => ''), { maxLength: 512 });
          res.writeHead(upstreamRes.status || 502, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({ type: 'error', error: { type: 'api_error', message: errText || 'Upstream failed' } }),
          );
          return;
        }
        await streamTranslatedToAnthropicSse(upstreamRes, protocol, params.modelId, res, {
          nonStreaming,
          geminiThoughtSignatures,
          isChatGptSiwc,
        });
      } catch (err) {
        if (!res.headersSent) {
          const msg = redactText(err instanceof Error ? err.message : 'Bridge error', { maxLength: 512 });
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: msg } }));
        } else if (!res.writableEnded) {
          res.destroy();
        }
      }
    })();
  });
  server.requestTimeout = 0;
  server.headersTimeout = 0;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Failed to bind Anthropic compatibility bridge');
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    token,
    async close() {
      params.signal.removeEventListener('abort', onOuterAbort);
      bridgeAbort.abort();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
