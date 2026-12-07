import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { CHATGPT_SIWC_MAX_BODY_BYTES, CHATGPT_SIWC_NAMESPACE } from '../../shared/chatgpt-siwc';
import { HostError, type Data, type PromptMessage } from '../../shared/host';
import { record, str } from './types';

const STRIPPED_REQUEST_FIELDS = new Set([
  'prompt_cache_options',
  'prompt_cache_retention',
  'max_output_tokens',
  'temperature',
  'top_p',
]);
const ALLOWED_AFFINITY_HEADERS = ['session-id', 'x-client-request-id'] as const;

export interface ChatGptNormalizedRequest {
  body: Data;
  bodyText: string;
  extraHeaders: Record<string, string>;
}

/**
 * Converts flat function tool definitions into the reserved `tidehand` Responses API
 * namespace while preserving hosted tools (e.g. `web_search`) untouched.
 */
export function wrapToolsIntoTidehandNamespace(rawTools: unknown): Data[] | undefined {
  if (!Array.isArray(rawTools) || rawTools.length === 0) return undefined;
  const functionTools: Data[] = [];
  const passthroughTools: Data[] = [];

  for (const item of rawTools) {
    const tool = record(item);
    const type = str(tool.type);
    if (type === 'function') {
      // Support both flat Responses function definitions and nested Chat Completions shape.
      const nestedFn = tool.function && typeof tool.function === 'object' ? record(tool.function) : undefined;
      const name = str(tool.name) ?? str(nestedFn?.name);
      if (!name) continue;
      const description = str(tool.description) ?? str(nestedFn?.description);
      const parameters = tool.parameters ?? nestedFn?.parameters;
      functionTools.push({
        type: 'function',
        name,
        ...(description ? { description } : {}),
        ...(parameters !== undefined ? { parameters } : {}),
        ...(typeof tool.strict === 'boolean' ? { strict: tool.strict } : {}),
      });
    } else if (type === 'namespace' && str(tool.name) === CHATGPT_SIWC_NAMESPACE) {
      passthroughTools.push(tool);
    } else {
      passthroughTools.push(tool);
    }
  }

  const out: Data[] = [...passthroughTools];
  if (functionTools.length > 0) {
    out.push({
      type: 'namespace',
      name: CHATGPT_SIWC_NAMESPACE,
      description: 'TideHand workspace tools',
      tools: functionTools,
    });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Attaches the `tidehand` namespace onto replayed `function_call` input items that lack
 * a namespace so multi-turn Responses API history remains schema-consistent.
 */
function normalizeInputItems(rawInput: unknown, fallbackMessages?: PromptMessage[]): Data[] {
  if (Array.isArray(rawInput)) {
    return rawInput.map((entry) => {
      const item = { ...record(entry) };
      if (item.role === 'system') {
        item.role = 'developer';
      }
      if (item.type === 'function_call' && !str(item.namespace)) {
        item.namespace = CHATGPT_SIWC_NAMESPACE;
      }
      return item;
    });
  }
  if (!fallbackMessages) return [];
  return fallbackMessages.map((msg) => ({
    role: msg.role === 'system' ? 'developer' : msg.role,
    content: msg.content,
  }));
}

/**
 * Normalizes an OpenAI Responses API payload for official OpenAI SIWC (`chatgpt.tokens.use.direct`):
 * - Enforces 32 MiB payload limit
 * - Forces `store: false` and `stream: true`
 * - Strips unsupported `prompt_cache_options` / `prompt_cache_retention`
 * - Preserves prompt prefix cache by keeping system messages inline as `developer` role items
 *   instead of hoisting them into top-level `instructions`
 * - Adds `reasoning.encrypted_content` to `include` when reasoning effort is active
 * - Wraps flat function tools into the `tidehand` namespace while preserving leaf `tool_choice`
 * - Extracts allowlisted session affinity headers (`session-id`, `x-client-request-id`)
 */
export function normalizeChatGptResponsesRequest(params: {
  payload: Data;
  messages?: PromptMessage[];
  incomingHeaders?: Record<string, string | string[] | undefined>;
}): ChatGptNormalizedRequest {
  const source = record(params.payload);
  const body: Data = {};
  for (const [key, value] of Object.entries(source)) {
    if (STRIPPED_REQUEST_FIELDS.has(key)) continue;
    if (key === 'instructions') continue; // Inline developer items preserve prefix caching.
    if (value !== undefined) body[key] = value;
  }

  // Convert top-level instructions or system messages inline as `developer` role items.
  const inputItems = normalizeInputItems(source.input, params.messages);
  const topInstructions = str(source.instructions);
  if (topInstructions && !inputItems.some((item) => item.role === 'developer' && item.content === topInstructions)) {
    inputItems.unshift({ role: 'developer', content: topInstructions });
  }

  body.input = inputItems;
  body.store = false;
  body.stream = true;

  const wrappedTools = wrapToolsIntoTidehandNamespace(source.tools);
  if (wrappedTools) {
    body.tools = wrappedTools;
  } else {
    delete body.tools;
  }

  // Preserve leaf function name in tool_choice without adding a namespace prefix.
  if (source.tool_choice && typeof source.tool_choice === 'object') {
    const tc = { ...record(source.tool_choice) };
    if (tc.type === 'function' && typeof tc.name === 'string') {
      tc.name = stripTidehandNamespacePrefix(tc.name);
    }
    body.tool_choice = tc;
  }

  // Attach encrypted reasoning content when reasoning effort is active.
  const reasoning = source.reasoning && typeof source.reasoning === 'object' ? record(source.reasoning) : undefined;
  const effort = str(reasoning?.effort) ?? str(source.reasoning_effort);
  if (effort && effort !== 'none') {
    const existingInclude = Array.isArray(source.include)
      ? source.include.filter((item): item is string => typeof item === 'string')
      : [];
    if (!existingInclude.includes('reasoning.encrypted_content')) {
      existingInclude.push('reasoning.encrypted_content');
    }
    body.include = existingInclude;
  }

  // Allowlist session affinity headers, falling back to `prompt_cache_key` for `session-id`.
  const extraHeaders: Record<string, string> = {};
  if (params.incomingHeaders) {
    for (const key of ALLOWED_AFFINITY_HEADERS) {
      const raw = params.incomingHeaders[key];
      const val = Array.isArray(raw) ? raw[0] : raw;
      if (typeof val === 'string' && val.trim()) {
        extraHeaders[key] = val.trim().slice(0, 256);
      }
    }
  }
  if (!extraHeaders['session-id']) {
    const cacheKey = str(source.prompt_cache_key);
    if (cacheKey) extraHeaders['session-id'] = cacheKey.slice(0, 256);
  }

  const bodyText = JSON.stringify(body);
  if (Buffer.byteLength(bodyText, 'utf8') > CHATGPT_SIWC_MAX_BODY_BYTES) {
    throw new HostError('MODEL_FRAME_TOO_LARGE');
  }
  return { body, bodyText, extraHeaders };
}

export function stripTidehandNamespacePrefix(name: string): string {
  const dotPrefix = `${CHATGPT_SIWC_NAMESPACE}.`;
  const colonPrefix = `${CHATGPT_SIWC_NAMESPACE}:`;
  if (name.startsWith(dotPrefix)) return name.slice(dotPrefix.length);
  if (name.startsWith(colonPrefix)) return name.slice(colonPrefix.length);
  return name;
}

function unwrapOutputItem(item: unknown): unknown {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
  const rec = { ...(item as Data) };
  if (rec.type === 'function_call') {
    if (rec.namespace === CHATGPT_SIWC_NAMESPACE) {
      delete rec.namespace;
    }
    if (typeof rec.name === 'string') {
      rec.name = stripTidehandNamespacePrefix(rec.name);
    }
  }
  return rec;
}

/**
 * Unwraps `tidehand` namespace metadata from a parsed Responses API SSE JSON payload
 * so downstream `pi` and TideHand tool dispatchers see canonical un-namespaced tool names.
 */
export function unwrapChatGptResponsesEvent(rawJson: string): string {
  let parsed: Data;
  try {
    parsed = record(JSON.parse(rawJson));
  } catch {
    return rawJson;
  }

  let mutated = false;
  if (parsed.item && typeof parsed.item === 'object') {
    const nextItem = unwrapOutputItem(parsed.item);
    if (nextItem !== parsed.item) {
      parsed.item = nextItem;
      mutated = true;
    }
  }
  if (parsed.response && typeof parsed.response === 'object') {
    const resp = { ...record(parsed.response) };
    if (Array.isArray(resp.output)) {
      resp.output = resp.output.map(unwrapOutputItem);
      parsed.response = resp;
      mutated = true;
    }
  }
  if (Array.isArray(parsed.output)) {
    parsed.output = parsed.output.map(unwrapOutputItem);
    mutated = true;
  }
  return mutated ? JSON.stringify(parsed) : rawJson;
}

/**
 * Streaming SSE transform that buffers only complete SSE event blocks (preserving multi-line
 * `data:` fields and chunked UTF-8 byte sequences) and strips `tidehand` tool namespace
 * markers from Responses API tool call events.
 */
export function createChatGptSseUnwrapper(): Transform {
  const decoder = new StringDecoder('utf8');
  let buffer = '';

  const rewriteBlock = (block: string): string => {
    const lines = block.split(/\r?\n/u);
    const dataLines: string[] = [];
    const headerLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).replace(/^ /u, ''));
      } else {
        headerLines.push(line);
      }
    }
    if (dataLines.length === 0) return block;
    const joined = dataLines.join('\n').trim();
    if (!joined || joined === '[DONE]') return block;
    if (!joined.includes(CHATGPT_SIWC_NAMESPACE) && !joined.includes('function_call')) {
      return block;
    }
    const rewritten = unwrapChatGptResponsesEvent(joined);
    if (rewritten === joined) return block;
    return [...headerLines, `data: ${rewritten}`].join('\n');
  };

  return new Transform({
    transform(chunk, _encoding, callback) {
      buffer += Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
      const out: string[] = [];
      let match: RegExpExecArray | null;
      const boundary = /\r?\n\r?\n/gu;
      let lastIndex = 0;
      while ((match = boundary.exec(buffer)) !== null) {
        const block = buffer.slice(lastIndex, match.index);
        out.push(rewriteBlock(block) + match[0]);
        lastIndex = match.index + match[0].length;
      }
      if (lastIndex > 0) {
        buffer = buffer.slice(lastIndex);
      }
      callback(null, out.length > 0 ? out.join('') : undefined);
    },
    flush(callback) {
      const tail = buffer + decoder.end();
      buffer = '';
      if (tail.length > 0) {
        callback(null, rewriteBlock(tail));
      } else {
        callback();
      }
    },
  });
}

/**
 * Extracts OpenAI SIWC `subscription_sharing_*` upstream error codes so the desktop UI
 * can present precise recovery guidance (e.g. plan usage disabled vs quota exhausted).
 */
export function classifyChatGptUpstreamError(status: number, bodyText: string): string | undefined {
  let code: string | undefined;
  try {
    const parsed = record(JSON.parse(bodyText));
    const err = parsed.error && typeof parsed.error === 'object' ? record(parsed.error) : parsed;
    code = str(err.code) ?? str(err.type);
  } catch {
    // Plain-text body; inspect substrings below.
  }
  const normalized = (code ?? bodyText).toLowerCase();
  if (normalized.includes('subscription_sharing_disabled') || normalized.includes('plan_usage_disabled')) {
    return 'MODEL_PLAN_USAGE_DISABLED';
  }
  if (normalized.includes('subscription_sharing_quota') || normalized.includes('usage_limit_reached')) {
    return 'MODEL_RATE_LIMITED';
  }
  if (normalized.includes('subscription_sharing_plan_required')) {
    return 'MODEL_PAYMENT_REQUIRED';
  }
  if (status >= 300 && status < 400) return 'MODEL_REDIRECT_BLOCKED';
  return undefined;
}
