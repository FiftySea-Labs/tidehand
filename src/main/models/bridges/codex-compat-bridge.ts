import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CHATGPT_SIWC_PRESET_ID } from '../../../shared/chatgpt-siwc';
import { modelProtocol, type ModelProtocol } from '../../../shared/provider-presets';
import type { Data } from '../../../shared/host';
import { redactText } from '../../diagnostics/redact';
import { createChatGptSseUnwrapper, normalizeChatGptResponsesRequest } from '../chatgpt-siwc-adapter';
import { applyAnthropicCompat, applyOpenAiChatCompat, resolveProviderCompat } from '../model-compat';
import { endpoint, readLimited } from '../network';
import { sanitizeProxyQuery } from '../pi-proxy-helpers';
import { record, str, type Connection, type Credentials } from '../types';
import type { LoopbackBridgeHandle } from './anthropic-compat-bridge';

const MAX_BRIDGE_BODY_BYTES = 16 * 1024 * 1024;
const MAX_SSE_BUFFER_BYTES = 4 * 1024 * 1024;

function bearerMatches(auth: string | undefined, expected: string): boolean {
  if (!auth?.startsWith('Bearer ')) return false;
  const supplied = auth.slice('Bearer '.length);
  const a = Buffer.from(supplied, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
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

export function responsesToOpenAiChatPayload(
  body: Data,
  modelId: string,
  connection: Connection,
  destination: string,
  protocol: ModelProtocol,
): Data {
  const messages: Data[] = [];
  if (typeof body.instructions === 'string' && body.instructions.trim()) {
    messages.push({ role: 'system', content: body.instructions });
  }
  const rawInput = Array.isArray(body.input)
    ? body.input.map(record)
    : typeof body.input === 'string'
      ? [{ role: 'user', content: body.input }]
      : [];
  for (const item of rawInput) {
    const type = str(item.type);
    if (type === 'function_call') {
      const toolCall = {
        id: str(item.call_id) ?? str(item.id) ?? `call_${randomUUID().slice(0, 8)}`,
        type: 'function',
        function: {
          name: str(item.name) ?? 'tool',
          arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
        },
      };
      // Coalesce consecutive function_call items (and preceding assistant text) into a single
      // assistant message so parallel tool calls never produce invalid assistant->assistant turns.
      const prev = messages[messages.length - 1];
      if (prev && prev.role === 'assistant') {
        const existingCalls = Array.isArray(prev.tool_calls) ? (prev.tool_calls as Data[]) : [];
        prev.tool_calls = [...existingCalls, toolCall];
      } else {
        messages.push({ role: 'assistant', content: null, tool_calls: [toolCall] });
      }
      continue;
    }
    if (type === 'function_call_output') {
      messages.push({
        role: 'tool',
        tool_call_id: str(item.call_id) ?? '',
        content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? ''),
      });
      continue;
    }
    const role = str(item.role) === 'assistant' ? 'assistant' : str(item.role) === 'developer' ? 'system' : 'user';
    if (typeof item.content === 'string') {
      messages.push({ role, content: item.content });
    } else if (Array.isArray(item.content)) {
      const parts: Data[] = [];
      for (const rawPart of item.content) {
        const part = record(rawPart);
        const pType = str(part.type);
        if ((pType === 'input_text' || pType === 'output_text' || pType === 'text') && str(part.text)) {
          parts.push({ type: 'text', text: str(part.text) });
        } else if (pType === 'input_image' && str(part.image_url)) {
          parts.push({ type: 'image_url', image_url: { url: str(part.image_url) } });
        }
      }
      if (parts.length > 0) {
        messages.push({
          role,
          content: parts.length === 1 && parts[0]?.type === 'text' ? parts[0].text : parts,
        });
      }
    }
  }
  const tools = Array.isArray(body.tools)
    ? body.tools
        .map(record)
        .filter((t) => t.type === 'function')
        .map((t) => ({
          type: 'function',
          function: {
            name: str(t.name) ?? str(record(t.function).name) ?? 'tool',
            description: str(t.description) ?? str(record(t.function).description) ?? '',
            parameters: record(t.parameters ?? record(t.function).parameters),
          },
        }))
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
      ...(typeof body.max_output_tokens === 'number' ? { max_tokens: body.max_output_tokens } : {}),
      ...(tools && tools.length > 0 ? { tools } : {}),
    },
    compat,
  );
}

export function responsesToAnthropicPayload(body: Data, modelId: string): Data {
  const systemParts: string[] = [];
  if (typeof body.instructions === 'string' && body.instructions.trim()) {
    systemParts.push(body.instructions.trim());
  }
  const messages: Array<{ role: 'user' | 'assistant'; content: Data[] }> = [];
  const appendBlocks = (role: 'user' | 'assistant', blocks: Data[]) => {
    if (blocks.length === 0) return;
    const prev = messages[messages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      messages.push({ role, content: [...blocks] });
    }
  };
  const rawInput = Array.isArray(body.input)
    ? body.input.map(record)
    : typeof body.input === 'string'
      ? [{ role: 'user', content: body.input }]
      : [];
  for (const item of rawInput) {
    const type = str(item.type);
    if (type === 'function_call') {
      let parsedArgs: Data = {};
      try {
        parsedArgs = typeof item.arguments === 'string' ? record(JSON.parse(item.arguments)) : record(item.arguments);
      } catch {
        parsedArgs = {};
      }
      appendBlocks('assistant', [
        {
          type: 'tool_use',
          id: str(item.call_id) ?? str(item.id) ?? `toolu_${randomUUID().slice(0, 8)}`,
          name: str(item.name) ?? 'tool',
          input: parsedArgs,
        },
      ]);
      continue;
    }
    if (type === 'function_call_output') {
      appendBlocks('user', [
        {
          type: 'tool_result',
          tool_use_id: str(item.call_id) ?? '',
          content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? ''),
        },
      ]);
      continue;
    }
    const rawRole = str(item.role);
    if (rawRole === 'developer' || rawRole === 'system') {
      if (typeof item.content === 'string' && item.content.trim()) {
        systemParts.push(item.content.trim());
      } else if (Array.isArray(item.content)) {
        const devText = item.content
          .map((p) => str(record(p).text) ?? '')
          .filter(Boolean)
          .join('\n');
        if (devText.trim()) systemParts.push(devText.trim());
      }
      continue;
    }
    const role: 'user' | 'assistant' = rawRole === 'assistant' ? 'assistant' : 'user';
    if (typeof item.content === 'string') {
      if (item.content.length > 0) appendBlocks(role, [{ type: 'text', text: item.content }]);
    } else if (Array.isArray(item.content)) {
      const blocks: Data[] = [];
      for (const rawPart of item.content) {
        const part = record(rawPart);
        const pType = str(part.type);
        if ((pType === 'input_text' || pType === 'output_text' || pType === 'text') && str(part.text)) {
          blocks.push({ type: 'text', text: str(part.text) });
        } else if (pType === 'input_image' && str(part.image_url)) {
          const dataMatch = /^data:([^;]+);base64,(.+)$/u.exec(str(part.image_url)!);
          if (dataMatch) {
            blocks.push({
              type: 'image',
              source: { type: 'base64', media_type: dataMatch[1], data: dataMatch[2] },
            });
          }
        }
      }
      appendBlocks(role, blocks);
    }
  }
  const system = systemParts.join('\n\n') || undefined;
  const tools = Array.isArray(body.tools)
    ? body.tools
        .map(record)
        .filter((t) => t.type === 'function')
        .map((t) => ({
          name: str(t.name) ?? str(record(t.function).name) ?? 'tool',
          description: str(t.description) ?? str(record(t.function).description) ?? '',
          input_schema: {
            type: 'object',
            properties: {},
            ...record(t.parameters ?? record(t.function).parameters),
          },
        }))
    : undefined;
  return {
    model: modelId,
    messages,
    ...(system ? { system } : {}),
    stream: true,
    max_tokens: typeof body.max_output_tokens === 'number' ? body.max_output_tokens : 8192,
    ...(tools && tools.length > 0 ? { tools } : {}),
  };
}

function writeResponsesSse(res: ServerResponse, event: string, data: Data): void {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

async function streamTranslatedToResponsesSse(
  upstream: Response,
  protocol: ModelProtocol,
  modelId: string,
  res: ServerResponse,
): Promise<void> {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
  const responseId = `resp_${randomUUID().replace(/-/gu, '').slice(0, 24)}`;
  const msgItemId = `msg_${randomUUID().replace(/-/gu, '').slice(0, 16)}`;
  writeResponsesSse(res, 'response.created', {
    type: 'response.created',
    response: { id: responseId, object: 'response', status: 'in_progress', model: modelId, output: [] },
  });

  let nextOutputIndex = 0;
  let reasoningOutputIndex: number | undefined;
  const reasoningItemId = `rs_${responseId.slice(5, 17)}`;
  let accumulatedReasoning = '';
  let textOutputIndex: number | undefined;
  let accumulatedText = '';
  const toolCalls = new Map<string, { id: string; callId: string; name: string; args: string; outputIndex: number }>();
  let inputTokens = 0;
  let baseInputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteInputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let incompleteReason: 'max_output_tokens' | 'content_filter' | undefined;
  let sawTerminalEvent = false;
  let upstreamStreamError: string | undefined;

  const ensureReasoningItem = () => {
    if (reasoningOutputIndex !== undefined) return;
    reasoningOutputIndex = nextOutputIndex++;
    writeResponsesSse(res, 'response.output_item.added', {
      type: 'response.output_item.added',
      output_index: reasoningOutputIndex,
      item: { id: reasoningItemId, type: 'reasoning', status: 'in_progress', summary: [] },
    });
  };
  const ensureTextItem = () => {
    if (textOutputIndex !== undefined) return;
    textOutputIndex = nextOutputIndex++;
    writeResponsesSse(res, 'response.output_item.added', {
      type: 'response.output_item.added',
      output_index: textOutputIndex,
      item: { id: msgItemId, type: 'message', role: 'assistant', status: 'in_progress', content: [] },
    });
  };
  const emitText = (delta: string) => {
    if (!delta) return;
    ensureTextItem();
    accumulatedText += delta;
    writeResponsesSse(res, 'response.output_text.delta', {
      type: 'response.output_text.delta',
      item_id: msgItemId,
      output_index: textOutputIndex,
      content_index: 0,
      delta,
    });
  };
  const emitReasoning = (delta: string) => {
    if (!delta) return;
    ensureReasoningItem();
    accumulatedReasoning += delta;
    writeResponsesSse(res, 'response.reasoning_summary_text.delta', {
      type: 'response.reasoning_summary_text.delta',
      item_id: reasoningItemId,
      output_index: reasoningOutputIndex,
      summary_index: 0,
      delta,
    });
  };
  const emitToolDelta = (key: string, callId: string, name: string, argDelta: string) => {
    let entry = toolCalls.get(key);
    if (!entry) {
      entry = { id: `fc_${randomUUID().slice(0, 12)}`, callId, name, args: '', outputIndex: nextOutputIndex++ };
      toolCalls.set(key, entry);
      writeResponsesSse(res, 'response.output_item.added', {
        type: 'response.output_item.added',
        output_index: entry.outputIndex,
        item: { id: entry.id, type: 'function_call', call_id: entry.callId, name: entry.name, arguments: '' },
      });
    }
    if (argDelta) {
      entry.args += argDelta;
      writeResponsesSse(res, 'response.function_call_arguments.delta', {
        type: 'response.function_call_arguments.delta',
        item_id: entry.id,
        output_index: entry.outputIndex,
        call_id: entry.callId,
        delta: argDelta,
      });
    }
  };

  if (upstream.body) {
    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const anthropicIndexToKey = new Map<number, string>();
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
        const completionDetails = record(usage.completion_tokens_details);
        if (typeof completionDetails.reasoning_tokens === 'number') {
          reasoningTokens = Math.round(completionDetails.reasoning_tokens);
        }
        const promptDetails = record(usage.prompt_tokens_details);
        if (typeof promptDetails.cached_tokens === 'number') {
          cachedInputTokens = Math.round(promptDetails.cached_tokens);
        } else if (typeof usage.prompt_cache_hit_tokens === 'number') {
          cachedInputTokens = Math.round(usage.prompt_cache_hit_tokens);
        }
        const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
        const choice = choices.length > 0 ? record(choices[0]) : undefined;
        if (!choice) return;
        const delta = record(choice.delta);
        if (typeof delta.reasoning_content === 'string') emitReasoning(delta.reasoning_content);
        if (typeof delta.content === 'string') emitText(delta.content);
        if (Array.isArray(delta.tool_calls)) {
          for (const rawTc of delta.tool_calls) {
            const tc = record(rawTc);
            const fn = record(tc.function);
            const key = String(tc.index ?? tc.id ?? '0');
            emitToolDelta(
              key,
              str(tc.id) ?? `call_${key}`,
              str(fn.name) ?? 'tool',
              typeof fn.arguments === 'string' ? fn.arguments : '',
            );
          }
        }
        const finishReason = str(choice.finish_reason);
        if (finishReason) {
          sawTerminalEvent = true;
          if (finishReason === 'length') incompleteReason = 'max_output_tokens';
          else if (finishReason === 'content_filter') incompleteReason = 'content_filter';
          else incompleteReason = undefined;
        }
      } else if (protocol === 'anthropic-messages') {
        const type = str(parsed.type);
        if (type === 'message_start') {
          const u = record(record(parsed.message).usage);
          let touchedInput = false;
          if (typeof u.input_tokens === 'number') {
            baseInputTokens = Math.round(u.input_tokens);
            touchedInput = true;
          }
          if (typeof u.cache_read_input_tokens === 'number') {
            cachedInputTokens = Math.round(u.cache_read_input_tokens);
            touchedInput = true;
          }
          if (typeof u.cache_creation_input_tokens === 'number') {
            cacheWriteInputTokens = Math.round(u.cache_creation_input_tokens);
            touchedInput = true;
          }
          if (touchedInput) {
            inputTokens = baseInputTokens + cachedInputTokens + cacheWriteInputTokens;
          }
        } else if (type === 'content_block_start') {
          const cb = record(parsed.content_block);
          const idx = typeof parsed.index === 'number' ? parsed.index : 0;
          if (cb.type === 'tool_use') {
            const cid = str(cb.id) ?? `call_${idx}`;
            anthropicIndexToKey.set(idx, cid);
            emitToolDelta(cid, cid, str(cb.name) ?? 'tool', '');
          }
        } else if (type === 'content_block_delta') {
          const delta = record(parsed.delta);
          const dType = str(delta.type);
          const idx = typeof parsed.index === 'number' ? parsed.index : 0;
          if (dType === 'text_delta' && typeof delta.text === 'string') emitText(delta.text);
          else if (dType === 'thinking_delta' && typeof delta.thinking === 'string') emitReasoning(delta.thinking);
          else if (dType === 'input_json_delta' && typeof delta.partial_json === 'string') {
            const key = anthropicIndexToKey.get(idx) ?? `call_${idx}`;
            emitToolDelta(key, key, 'tool', delta.partial_json);
          }
        } else if (type === 'message_delta') {
          const deltaStopReason = str(record(parsed.delta).stop_reason);
          if (deltaStopReason === 'max_tokens') incompleteReason = 'max_output_tokens';
          else if (deltaStopReason === 'refusal') incompleteReason = 'content_filter';
          else if (deltaStopReason) incompleteReason = undefined;
          const u = record(parsed.usage);
          if (typeof u.output_tokens === 'number') outputTokens = Math.round(u.output_tokens);
          let touchedInput = false;
          if (typeof u.input_tokens === 'number') {
            baseInputTokens = Math.round(u.input_tokens);
            touchedInput = true;
          }
          if (typeof u.cache_read_input_tokens === 'number') {
            cachedInputTokens = Math.round(u.cache_read_input_tokens);
            touchedInput = true;
          }
          if (typeof u.cache_creation_input_tokens === 'number') {
            cacheWriteInputTokens = Math.round(u.cache_creation_input_tokens);
            touchedInput = true;
          }
          if (touchedInput) {
            inputTokens = baseInputTokens + cachedInputTokens + cacheWriteInputTokens;
          }
        } else if (type === 'message_stop') {
          sawTerminalEvent = true;
        } else if (type === 'error') {
          upstreamStreamError = str(record(parsed.error).message) ?? 'Upstream Anthropic stream error';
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

  const itemTerminalStatus = incompleteReason ? 'incomplete' : 'completed';
  const completedEntries: Array<{ outputIndex: number; item: Data }> = [];
  if (reasoningOutputIndex !== undefined) {
    const reasoningItem = {
      id: reasoningItemId,
      type: 'reasoning',
      status: itemTerminalStatus,
      summary: [{ type: 'summary_text', text: accumulatedReasoning }],
    };
    completedEntries.push({ outputIndex: reasoningOutputIndex, item: reasoningItem });
  }
  if (textOutputIndex !== undefined) {
    const msgItem = {
      id: msgItemId,
      type: 'message',
      role: 'assistant',
      status: itemTerminalStatus,
      content: [{ type: 'output_text', text: accumulatedText }],
    };
    completedEntries.push({ outputIndex: textOutputIndex, item: msgItem });
  }
  for (const tc of toolCalls.values()) {
    const fcItem = {
      id: tc.id,
      type: 'function_call',
      call_id: tc.callId,
      name: tc.name,
      arguments: tc.args || '{}',
      status: itemTerminalStatus,
    };
    completedEntries.push({ outputIndex: tc.outputIndex, item: fcItem });
  }
  completedEntries.sort((a, b) => a.outputIndex - b.outputIndex);
  const outputItems: Data[] = [];
  for (const entry of completedEntries) {
    outputItems.push(entry.item);
    writeResponsesSse(res, 'response.output_item.done', {
      type: 'response.output_item.done',
      output_index: entry.outputIndex,
      item: entry.item,
    });
  }
  const terminalEventType = incompleteReason ? 'response.incomplete' : 'response.completed';
  writeResponsesSse(res, terminalEventType, {
    type: terminalEventType,
    response: {
      id: responseId,
      object: 'response',
      status: incompleteReason ? 'incomplete' : 'completed',
      ...(incompleteReason ? { incomplete_details: { reason: incompleteReason } } : {}),
      model: modelId,
      output: outputItems,
      usage: {
        input_tokens: inputTokens,
        ...(cachedInputTokens > 0 ? { input_tokens_details: { cached_tokens: cachedInputTokens } } : {}),
        output_tokens: outputTokens,
        ...(reasoningTokens > 0 ? { output_tokens_details: { reasoning_tokens: reasoningTokens } } : {}),
        total_tokens: inputTokens + outputTokens,
      },
    },
  });
  res.end();
}

function resolveResponsesTarget(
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
 * Starts an ephemeral 127.0.0.1 OpenAI Responses compatibility bridge so Codex app-server
 * can execute turns against third-party Chat/Anthropic/Responses providers without exposing secrets.
 */
export async function startCodexCompatBridge(params: {
  connection: Connection;
  credentials: Credentials;
  refreshCredentials?: () => Promise<Credentials | undefined>;
  modelId: string;
  endpointOverride?: string;
  protocolOverride?: ModelProtocol;
  signal: AbortSignal;
}): Promise<LoopbackBridgeHandle> {
  const token = randomBytes(32).toString('hex');
  const protocol = modelProtocol(params.protocolOverride ?? params.connection.protocol);
  const destination = params.endpointOverride ?? params.connection.baseUrl;
  if (!destination) {
    throw new Error('Bridge requires a configured upstream baseUrl');
  }
  let activeCredentials = params.credentials;
  let inflightRefresh: Promise<Credentials | undefined> | undefined;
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
        if (pathOnly !== '/v1/responses' && pathOnly !== '/responses') {
          res.writeHead(404).end();
          return;
        }
        const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
        if (!bearerMatches(auth, token)) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Unauthorized' } }));
          return;
        }
        const incoming = await readJsonBody(req);
        const reqAbort = new AbortController();
        res.once('close', () => {
          if (!res.writableEnded) reqAbort.abort();
        });
        const signal = AbortSignal.any([bridgeAbort.signal, params.signal, reqAbort.signal]);
        if (protocol === 'openai-responses' || protocol === 'azure-openai-responses') {
          const target = resolveResponsesTarget(destination, rawQuery, protocol);
          const isChatGptSiwc =
            params.connection.presetId === CHATGPT_SIWC_PRESET_ID && protocol === 'openai-responses';
          const normalizedSiwc = isChatGptSiwc
            ? normalizeChatGptResponsesRequest({
                payload: { ...incoming, model: params.modelId },
                incomingHeaders: req.headers as Record<string, string | string[] | undefined>,
              })
            : undefined;
          const responsesBody = normalizedSiwc
            ? normalizedSiwc.bodyText
            : JSON.stringify({ ...incoming, model: params.modelId });
          const upstream = await dispatchWithRefresh((creds) =>
            endpoint(
              target.destination,
              target.path,
              normalizedSiwc && Object.keys(normalizedSiwc.extraHeaders).length > 0
                ? { ...creds, headers: { ...(creds.headers ?? {}), ...normalizedSiwc.extraHeaders } }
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
          if (!upstream.ok || !upstream.body) {
            const errText = redactText(await readLimited(upstream.body, 16_384).catch(() => ''), { maxLength: 512 });
            res.writeHead(upstream.status || 502, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: errText || 'Upstream failed' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': upstream.headers.get('content-type') || 'text/event-stream' });
          const upstreamStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
          if (isChatGptSiwc) {
            await pipeline(upstreamStream, createChatGptSseUnwrapper(), res);
          } else {
            await pipeline(upstreamStream, res);
          }
          return;
        }

        let upstreamRes: Response;
        if (protocol === 'openai-chat' || protocol === 'mistral-conversations') {
          const chatBody = JSON.stringify(
            responsesToOpenAiChatPayload(incoming, params.modelId, params.connection, destination, protocol),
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
        } else if (protocol === 'anthropic-messages') {
          const upstreamPath = destination.endsWith('/v1') ? 'messages' : 'v1/messages';
          const compat = resolveProviderCompat({
            presetId: params.connection.presetId,
            baseUrl: destination,
            modelId: params.modelId,
            protocol,
          });
          const effort = str(record(incoming.reasoning).effort);
          const anthropicBody = JSON.stringify(
            applyAnthropicCompat(responsesToAnthropicPayload(incoming, params.modelId), compat, effort),
          );
          upstreamRes = await dispatchWithRefresh((creds) =>
            endpoint(destination, upstreamPath, creds, {
              signal,
              protocol,
              authMode: params.connection.authMode,
              presetId: params.connection.presetId,
              body: anthropicBody,
            }),
          );
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: `Unsupported Codex bridge upstream protocol: ${protocol}` } }));
          return;
        }

        if (!upstreamRes.ok) {
          const errText = redactText(await readLimited(upstreamRes.body, 16_384).catch(() => ''), { maxLength: 512 });
          res.writeHead(upstreamRes.status || 502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: errText || 'Upstream failed' } }));
          return;
        }
        await streamTranslatedToResponsesSse(upstreamRes, protocol, params.modelId, res);
      } catch (err) {
        if (!res.headersSent) {
          const msg = redactText(err instanceof Error ? err.message : 'Bridge error', { maxLength: 512 });
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: msg } }));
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
    throw new Error('Failed to bind Codex compatibility bridge');
  }

  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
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
