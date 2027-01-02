import type { Readable } from 'node:stream';
import type { ModelProtocol } from '../../shared/provider-presets';
import { HostError, type Data, type PromptMessage } from '../../shared/host';
import {
  computeTransientRetryDelayMs,
  isTransientUpstreamHttpStatus,
  isTransientUpstreamStreamError,
  parseBoundedRetryAfterMs,
  probePreOutputSseStream,
  runWithPreHeaderTransientRetry,
  waitWithSignal,
} from './stream-resilience';
import {
  DEFAULT_MAX_SINGLE_INLINE_IMAGE_BYTES,
  defaultInlineImagePreprocessor,
  readImageDimensions,
} from './inline-image-preprocessor';
import {
  applyAnthropicPromptCaching,
  buildAnthropicSystemBlocks,
  stripAnthropicCacheControl,
  type AnthropicCacheTtl,
} from './anthropic-prompt-cache';
import { cacheCompatRouteKey, classifyCacheOptionRejection, isUnrelatedClient400 } from './cache-compat';
import { normalizeChatGptResponsesRequest } from './chatgpt-siwc-adapter';
import {
  applyAnthropicCompat,
  applyOpenAiChatCompat,
  classifyThinkingParamRejection,
  didInjectThinkingPatch,
  isMissingReasoningItemError,
  resolveProviderCompat,
  stripResponsesReasoningItems,
} from './model-compat';
import { endpoint } from './network';
import { sanitizePromptMessageNul, sanitizeToolOutputNul } from './nul-sanitize';
import {
  applyInlineImageHysteresis,
  isRequestSizeOrImageLimitError,
  tightenMediaBudgetAfterRejection,
  type InlineMediaBudget,
} from './request-size-control';
import { isContextOverflowErrorMessage, type RuntimeInput } from './types';
import { resolveNativeApiWebSearchTool } from './web-search-native';

export interface PiProxyExposedTool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Data;
  };
}

export interface PiProxyDispatchParams {
  input: RuntimeInput;
  protocol: ModelProtocol;
  destination: string;
  actionPath:
    | 'v1/messages'
    | 'responses'
    | `responses?${string}`
    | 'chat/completions'
    | 'v1/chat/completions'
    | `models/${string}`
    | `v1beta/models/${string}`;
  isChatGptSiwc: boolean;
  activeCredentials: RuntimeInput['credentials'];
  mediaBudget: InlineMediaBudget;
  content: Data;
  continuation: Data[];
  responsesContinuation: Data[];
  anthropicContinuation?: Data[];
  geminiContinuation?: Data[];
  exposedTools: PiProxyExposedTool[];
  incomingHeaders: Record<string, string | string[] | undefined>;
  upstreamSignal: AbortSignal;
  accepted: boolean;
}

export interface PiProxyDispatchResult {
  upstream: Response;
  activeCredentials: RuntimeInput['credentials'];
  mediaBudget: InlineMediaBudget;
  providerError?: string;
  readBoundedErrorText: (res: Response) => Promise<string>;
}

function normalizeAnthropicInputSchema(schema: unknown): Data {
  if (schema && typeof schema === 'object' && !Array.isArray(schema)) {
    const rec = schema as Data;
    return {
      type: 'object',
      properties: {},
      ...rec,
      ...(rec.type !== 'object' ? { type: 'object' } : {}),
    };
  }
  return { type: 'object', properties: {} };
}

function toAnthropicContentBlocks(content: unknown): Data[] {
  if (Array.isArray(content)) return content as Data[];
  if (typeof content === 'string' && content.length > 0) return [{ type: 'text', text: content }];
  return [];
}

function appendAnthropicContinuation(encodedTurns: Data[], anthropicContinuation: Data[]): Data[] {
  if (anthropicContinuation.length === 0) return encodedTurns;
  if (encodedTurns.length === 0) return anthropicContinuation;
  const out = [...encodedTurns];
  for (const msg of anthropicContinuation) {
    const prev = out[out.length - 1];
    if (prev && prev.role === msg.role) {
      out[out.length - 1] = {
        ...prev,
        content: [...toAnthropicContentBlocks(prev.content), ...toAnthropicContentBlocks(msg.content)],
      };
    } else {
      out.push(msg);
    }
  }
  return out;
}

export function safeCancelBody(res: Response): void {
  if (res.body && !res.body.locked) {
    void res.body.cancel().catch(() => {});
  }
}

const XAI_MIN_IMAGE_AREA_PX = 512;

function shouldFilterTinyProviderImages(
  protocol: PiProxyDispatchParams['protocol'],
  connection: RuntimeInput['connection'],
  destination: string,
  modelId: string,
): number | undefined {
  if (protocol !== 'openai-chat' && protocol !== 'openai-responses') return undefined;
  if (connection.presetId === 'xai-api') return XAI_MIN_IMAGE_AREA_PX;
  if (/(?:^|[^a-z])grok/iu.test(modelId)) return XAI_MIN_IMAGE_AREA_PX;
  try {
    const host = new URL(destination).hostname.toLowerCase();
    if (host === 'api.x.ai' || host.endsWith('.x.ai')) return XAI_MIN_IMAGE_AREA_PX;
  } catch {
    // Ignore malformed destination URLs; presetId and modelId checks already ran.
  }
  return undefined;
}

function readBase64ImageDimensions(base64: string, mimeType?: string): { width: number; height: number } | null {
  const headChars = Math.min(base64.length, 64);
  const alignedHead = headChars - (headChars % 4);
  if (alignedHead < 12) return null;
  const headBytes = Buffer.from(base64.slice(0, alignedHead), 'base64');
  // PNG, GIF, and WebP headers fit comfortably within the first 48 bytes.
  const isJpeg = headBytes.length >= 2 && headBytes[0] === 0xff && headBytes[1] === 0xd8;
  if (!isJpeg) {
    return readImageDimensions(headBytes, mimeType);
  }
  // JPEG SOF markers can appear after EXIF/APP segments; inspect a bounded prefix first.
  const prefixChars = Math.min(base64.length, 131_072);
  const alignedPrefix = prefixChars - (prefixChars % 4);
  const prefixDims = readImageDimensions(Buffer.from(base64.slice(0, alignedPrefix), 'base64'), mimeType);
  if (prefixDims || alignedPrefix >= base64.length) return prefixDims;
  return readImageDimensions(Buffer.from(base64, 'base64'), mimeType);
}

function buildTinyImageOmittedNotice(
  imgName: string,
  base64: string,
  mimeType: string,
  minImageAreaPx?: number,
): string | undefined {
  if (!minImageAreaPx) return undefined;
  const dims = readBase64ImageDimensions(base64, mimeType);
  if (!dims || dims.width * dims.height >= minImageAreaPx) return undefined;
  const formatPrefix = mimeType.toLowerCase().includes('png') ? 'PNG ' : '';
  return `[Image omitted: ${formatPrefix}${imgName} (${dims.width}x${dims.height}, <${minImageAreaPx} px) is below provider minimum dimensions]`;
}

async function encodeOpenAiMessage(
  message: PromptMessage,
  imageOptions?: { maxBytes?: number; signal?: AbortSignal; minImageAreaPx?: number },
): Promise<Data> {
  const images = message.parts?.filter((part) => part.type === 'image') ?? [];
  if (!images.length || message.role !== 'user') return { role: message.role, content: message.content };
  const blocks: Data[] = message.content.trim().length > 0 ? [{ type: 'text', text: message.content }] : [];
  for (const img of images) {
    const encoded = await defaultInlineImagePreprocessor.prepareFromPath({
      path: img.path,
      name: img.name,
      mimeType: img.mimeType,
      maxBytes: imageOptions?.maxBytes,
      signal: imageOptions?.signal,
    });
    if ('base64' in encoded) {
      const tinyNotice = buildTinyImageOmittedNotice(
        img.name,
        encoded.base64,
        encoded.mimeType,
        imageOptions?.minImageAreaPx,
      );
      if (tinyNotice) {
        blocks.push({ type: 'text', text: tinyNotice });
        continue;
      }
      blocks.push({ type: 'image_url', image_url: { url: `data:${encoded.mimeType};base64,${encoded.base64}` } });
    } else {
      blocks.push({ type: 'text', text: encoded.omittedNotice });
    }
  }
  return { role: message.role, content: blocks };
}

async function encodeAnthropicMessage(
  message: PromptMessage,
  imageOptions?: { maxBytes?: number; signal?: AbortSignal },
): Promise<Data> {
  const images = message.parts?.filter((part) => part.type === 'image') ?? [];
  if (!images.length || message.role !== 'user') return { role: message.role, content: message.content };
  const blocks: Data[] = message.content.trim().length > 0 ? [{ type: 'text', text: message.content }] : [];
  for (const img of images) {
    const encoded = await defaultInlineImagePreprocessor.prepareFromPath({
      path: img.path,
      name: img.name,
      mimeType: img.mimeType,
      maxBytes: imageOptions?.maxBytes,
      signal: imageOptions?.signal,
    });
    if ('base64' in encoded) {
      blocks.push({ type: 'image', source: { type: 'base64', media_type: encoded.mimeType, data: encoded.base64 } });
    } else {
      blocks.push({ type: 'text', text: encoded.omittedNotice });
    }
  }
  return { role: message.role, content: blocks };
}

async function encodeResponsesMessage(
  message: PromptMessage,
  roleOverride?: string,
  imageOptions?: { maxBytes?: number; signal?: AbortSignal; minImageAreaPx?: number },
): Promise<Data> {
  const role = roleOverride ?? message.role;
  const images = message.parts?.filter((part) => part.type === 'image') ?? [];
  if (!images.length || message.role !== 'user') return { role, content: message.content };
  const blocks: Data[] = [{ type: 'input_text', text: message.content }];
  for (const img of images) {
    const encoded = await defaultInlineImagePreprocessor.prepareFromPath({
      path: img.path,
      name: img.name,
      mimeType: img.mimeType,
      maxBytes: imageOptions?.maxBytes,
      signal: imageOptions?.signal,
    });
    if ('base64' in encoded) {
      const tinyNotice = buildTinyImageOmittedNotice(
        img.name,
        encoded.base64,
        encoded.mimeType,
        imageOptions?.minImageAreaPx,
      );
      if (tinyNotice) {
        blocks.push({ type: 'input_text', text: tinyNotice });
        continue;
      }
      blocks.push({ type: 'input_image', image_url: `data:${encoded.mimeType};base64,${encoded.base64}` });
    } else {
      blocks.push({ type: 'input_text', text: encoded.omittedNotice });
    }
  }
  return { role, content: blocks };
}

async function encodeGeminiMessage(
  message: PromptMessage,
  imageOptions?: { maxBytes?: number; signal?: AbortSignal },
): Promise<Data> {
  const role = message.role === 'assistant' ? 'model' : 'user';
  const parts: Data[] = [];
  if (message.content.trim().length > 0) {
    parts.push({ text: message.content });
  }
  const images = message.role === 'user' ? (message.parts?.filter((part) => part.type === 'image') ?? []) : [];
  for (const img of images) {
    const encoded = await defaultInlineImagePreprocessor.prepareFromPath({
      path: img.path,
      name: img.name,
      mimeType: img.mimeType,
      maxBytes: imageOptions?.maxBytes,
      signal: imageOptions?.signal,
    });
    if ('base64' in encoded) {
      parts.push({ inlineData: { mimeType: encoded.mimeType, data: encoded.base64 } });
    } else {
      parts.push({ text: encoded.omittedNotice });
    }
  }
  if (parts.length === 0) {
    parts.push({ text: '' });
  }
  return { role, parts };
}

/**
 * Builds protocol-specific outbound payloads with prompt-caching controls and executes
 * upstream dispatch with single-flight 401 credential refresh, reactive 413/400 inline
 * media tightening, and stepped HTTP 400 cache-option fallback learning.
 */
export async function dispatchPiProxyUpstream(params: PiProxyDispatchParams): Promise<PiProxyDispatchResult> {
  const {
    input,
    protocol,
    destination,
    actionPath,
    isChatGptSiwc,
    content,
    continuation,
    responsesContinuation,
    anthropicContinuation = [],
    geminiContinuation = [],
    exposedTools,
    incomingHeaders,
    upstreamSignal,
    accepted,
  } = params;
  let activeCredentials = params.activeCredentials;
  let mediaBudget = params.mediaBudget;
  let providerError: string | undefined;

  const routeKey = cacheCompatRouteKey({
    connectionId: input.connection.id,
    destination,
    protocol,
    modelId: input.modelId,
  });
  const routePolicy = input.cacheCompat?.readPolicy(routeKey) ?? {
    allowPromptCache: true,
    allowExtendedTtl: true,
    allowThinkingParam: true,
  };
  const allowThinkingParam = routePolicy.allowThinkingParam !== false;
  const cleanContinuation = sanitizeToolOutputNul(continuation);
  const cleanResponsesContinuation = sanitizeToolOutputNul(responsesContinuation);
  const cleanAnthropicContinuation = sanitizeToolOutputNul(anthropicContinuation);
  const cleanGeminiContinuation = sanitizeToolOutputNul(geminiContinuation);
  const isOpenAiChatWire = protocol === 'openai-chat' || protocol === 'mistral-conversations';
  const isResponsesWire = protocol === 'openai-responses' || protocol === 'azure-openai-responses';
  const injectedStreamOptions = isOpenAiChatWire && content.stream === true && content.stream_options === undefined;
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
  const injectedResponsesCacheKey = isResponsesWire && Boolean(promptCacheKey);
  const path =
    protocol === 'anthropic-messages' && destination.endsWith('/v1')
      ? 'messages'
      : protocol === 'mistral-conversations'
        ? 'chat/completions'
        : actionPath;

  const minImageAreaPx = shouldFilterTinyProviderImages(protocol, input.connection, destination, input.modelId);
  const compat = resolveProviderCompat({
    presetId: input.connection.presetId,
    baseUrl: destination,
    modelId: input.modelId,
    protocol,
  });

  let activeSingleImageMaxBytes: number | undefined;
  const buildOutbound = async (
    rawActiveMessages: PromptMessage[],
    singleImageMaxBytes?: number,
    allowThinking = allowThinkingParam,
  ) => {
    activeSingleImageMaxBytes = singleImageMaxBytes;
    const activeMessages = rawActiveMessages.map(sanitizePromptMessageNul);
    const imageOpts = {
      maxBytes: singleImageMaxBytes ?? DEFAULT_MAX_SINGLE_INLINE_IMAGE_BYTES,
      signal: upstreamSignal,
      ...(minImageAreaPx !== undefined ? { minImageAreaPx } : {}),
    };
    const systemText = activeMessages
      .filter((item) => item.role === 'system')
      .map((item) => item.content)
      .join('\n\n');
    const turns = activeMessages.filter((item) => item.role === 'user' || item.role === 'assistant');

    let nextPayload: Data = {};
    let nextNativePayloadFallbackBase: Data = {};
    let nextNativePayload: Data = {};
    let nextAnthropicBasePayload: Data | undefined;
    let nextAnthropicSystem: ReturnType<typeof buildAnthropicSystemBlocks> | undefined;
    let nextInjectedAnthropicCacheControl = false;
    let nextUsedAnthropic1hTtl = false;
    let injectedThinkingPatch = false;
    let nextOutboundBody: string;
    let nextExtraHeaders: Record<string, string> | undefined;

    if (isChatGptSiwc) {
      const siwcInput: Data[] = [
        ...(await Promise.all(
          activeMessages.map((msg) =>
            encodeResponsesMessage(msg, msg.role === 'system' ? 'developer' : msg.role, imageOpts),
          ),
        )),
        ...cleanResponsesContinuation,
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
        incomingHeaders,
      });
      nextOutboundBody = normalized.bodyText;
      nextExtraHeaders = normalized.extraHeaders;
    } else if (isOpenAiChatWire) {
      const rawChatPayload: Data = {
        model: content.model,
        messages: [
          ...(await Promise.all(activeMessages.map((msg) => encodeOpenAiMessage(msg, imageOpts)))),
          ...cleanContinuation,
        ],
        stream: content.stream === true,
        tools: exposedTools.length ? exposedTools : undefined,
        tool_choice: content.tool_choice,
        max_tokens: content.max_tokens,
        max_completion_tokens: content.max_completion_tokens,
        reasoning_effort: content.reasoning_effort,
        stream_options: injectedStreamOptions ? { include_usage: true } : content.stream_options,
        ...(injectedOpenAiCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
      };
      nextPayload = applyOpenAiChatCompat(rawChatPayload, compat, input.effort, {
        allowThinkingPatch: allowThinking,
      });
      injectedThinkingPatch = didInjectThinkingPatch(rawChatPayload, nextPayload);
      nextOutboundBody = JSON.stringify(nextPayload);
    } else if (protocol === 'google-generative-ai') {
      const encodedGeminiTurns = await Promise.all(turns.map((item) => encodeGeminiMessage(item, imageOpts)));
      const geminiTools: Data[] = [];
      if (exposedTools.length > 0) {
        geminiTools.push({
          functionDeclarations: exposedTools.map((tool) => ({
            name: tool.function.name,
            description: tool.function.description,
            parameters: tool.function.parameters,
          })),
        });
      }
      if (nativeSearchTool) {
        geminiTools.push(nativeSearchTool);
      }
      nextNativePayload = {
        contents: [...encodedGeminiTurns, ...cleanGeminiContinuation],
        ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
        ...(content.generationConfig ? { generationConfig: content.generationConfig } : {}),
        ...(content.safetySettings ? { safetySettings: content.safetySettings } : {}),
        ...(content.toolConfig ? { toolConfig: content.toolConfig } : {}),
        ...(geminiTools.length > 0 ? { tools: geminiTools } : {}),
      };
      nextOutboundBody = JSON.stringify(nextNativePayload);
    } else if (protocol === 'anthropic-messages') {
      const exposedAnthropicTools: Data[] = exposedTools.map((tool) => ({
        name: tool.function.name,
        description: tool.function.description,
        input_schema: normalizeAnthropicInputSchema(tool.function.parameters),
      }));
      const allAnthropicTools = [...exposedAnthropicTools, ...(nativeSearchTool ? [nativeSearchTool] : [])];
      const encodedTurns = await Promise.all(turns.map((item) => encodeAnthropicMessage(item, imageOpts)));
      const mergedAnthropicMessages = appendAnthropicContinuation(encodedTurns, cleanAnthropicContinuation);
      nextAnthropicSystem = buildAnthropicSystemBlocks({ systemSegments: input.systemSegments, systemText });
      const rawAnthropicPayload: Data = {
        model: content.model,
        messages: mergedAnthropicMessages,
        system: systemText || undefined,
        stream: content.stream === true,
        max_tokens: content.max_tokens,
        thinking: content.thinking,
        output_config: content.output_config,
        ...(exposedAnthropicTools.length > 0 ? { tools: exposedAnthropicTools } : {}),
      };
      nextNativePayloadFallbackBase = applyAnthropicCompat(rawAnthropicPayload, compat, input.effort, {
        allowThinkingPatch: allowThinking,
      });
      injectedThinkingPatch = didInjectThinkingPatch(rawAnthropicPayload, nextNativePayloadFallbackBase);
      nextAnthropicBasePayload = {
        ...nextNativePayloadFallbackBase,
        system: nextAnthropicSystem?.blocks ?? (systemText || undefined),
        ...(allAnthropicTools.length > 0 ? { tools: allAnthropicTools } : {}),
      };
      const cached = applyAnthropicPromptCaching(nextAnthropicBasePayload, {
        enabled: !input.probe && routePolicy.allowPromptCache,
        cacheableSystemBlockIndex: nextAnthropicSystem?.cacheableBlockIndex,
        ttl: requestedAnthropicTtl,
      });
      nextNativePayload = cached.payload;
      nextInjectedAnthropicCacheControl = cached.breakpointsApplied > 0;
      nextUsedAnthropic1hTtl = nextInjectedAnthropicCacheControl && requestedAnthropicTtl === '1h';
      nextOutboundBody = JSON.stringify(nextNativePayload);
      const rawIncomingBeta = incomingHeaders['anthropic-beta'];
      const incomingBetaValues = Array.isArray(rawIncomingBeta)
        ? rawIncomingBeta.flatMap((v) => v.split(','))
        : typeof rawIncomingBeta === 'string'
          ? rawIncomingBeta.split(',')
          : [];
      const existingBetaEntry = Object.entries(activeCredentials.headers ?? {}).find(
        ([k]) => k.toLowerCase() === 'anthropic-beta',
      );
      const mergedBetas = Array.from(
        new Set(
          [
            ...(existingBetaEntry?.[1]?.split(',') ?? []),
            ...incomingBetaValues,
            ...(nextUsedAnthropic1hTtl ? ['extended-cache-ttl-2025-04-11'] : []),
          ]
            .map((v) => v.trim())
            .filter(Boolean),
        ),
      );
      if (mergedBetas.length > 0) {
        nextExtraHeaders = { 'anthropic-beta': mergedBetas.join(',') };
      }
    } else {
      const responsesInclude = Array.isArray(content.include) ? content.include : ['reasoning.encrypted_content'];
      nextNativePayloadFallbackBase = {
        model: content.model,
        input: [
          ...(await Promise.all(turns.map((item) => encodeResponsesMessage(item, undefined, imageOpts)))),
          ...cleanResponsesContinuation,
        ],
        instructions: systemText || undefined,
        stream: content.stream === true,
        store: false,
        include: responsesInclude,
        reasoning: content.reasoning,
        max_output_tokens: content.max_output_tokens,
        ...(content.tool_choice !== undefined ? { tool_choice: content.tool_choice } : {}),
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
      nextOutboundBody = JSON.stringify(nextNativePayload);
    }

    return {
      payload: nextPayload,
      nativePayload: nextNativePayload,
      nativePayloadFallbackBase: nextNativePayloadFallbackBase,
      anthropicBasePayload: nextAnthropicBasePayload,
      anthropicSystem: nextAnthropicSystem,
      injectedAnthropicCacheControl: nextInjectedAnthropicCacheControl,
      usedAnthropic1hTtl: nextUsedAnthropic1hTtl,
      injectedThinkingPatch,
      outboundBody: nextOutboundBody,
      extraHeaders: nextExtraHeaders,
    };
  };

  let mediaControl = applyInlineImageHysteresis(input.messages, mediaBudget);
  let outbound = await buildOutbound(mediaControl.messages);

  const hasContinuation =
    continuation.length > 0 ||
    responsesContinuation.length > 0 ||
    anthropicContinuation.length > 0 ||
    geminiContinuation.length > 0;
  const endpointMeta = {
    signal: upstreamSignal,
    protocol,
    authMode: input.connection.authMode,
    presetId: input.connection.presetId,
    sessionId: input.handle ?? input.promptCacheKey ?? input.connection.id,
    initiator: hasContinuation ? ('agent' as const) : ('user' as const),
  };
  const sendUpstream = (body: string, extraHeaders?: Record<string, string>) =>
    endpoint(destination, path, activeCredentials, {
      ...endpointMeta,
      body,
      extraHeaders,
    });

  let currentUpstreamBodyText: string | undefined;
  let upstream = await sendUpstream(outbound.outboundBody, outbound.extraHeaders);
  const setUpstream = (res: Response): void => {
    upstream = res;
    currentUpstreamBodyText = undefined;
  };
  const readBoundedErrorText = async (res: Response): Promise<string> => {
    if (currentUpstreamBodyText !== undefined) return currentUpstreamBodyText;
    if (res.bodyUsed) return '';
    try {
      currentUpstreamBodyText = (await res.text()).slice(0, 16_384);
      return currentUpstreamBodyText;
    } catch {
      // Ignore stream read errors when inspecting non-OK response bodies.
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
        setUpstream(await sendUpstream(outbound.outboundBody, outbound.extraHeaders));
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
      const nextBudget = tightenMediaBudgetAfterRejection(mediaBudget, {
        retainedBytes: mediaControl.retainedBytes,
        retainedImages: mediaControl.retainedImages,
      });
      const tightened = applyInlineImageHysteresis(input.messages, nextBudget, {
        preserveLatestUserFirstImage: mediaControl.retainedImages <= 1,
      });
      if (tightened.removedImages > mediaControl.removedImages || tightened.retainedImages > 0) {
        mediaBudget = nextBudget;
        mediaControl = tightened;
        // Account for ~4/3 base64 wire expansion when converting target payload bytes into raw image bytes.
        const rawTargetBytes = Math.floor(nextBudget.targetBytes * 0.75);
        const tightenedSingleCap = Math.max(
          256 * 1024,
          Math.min(
            DEFAULT_MAX_SINGLE_INLINE_IMAGE_BYTES,
            Math.floor(rawTargetBytes / Math.max(1, tightened.retainedImages)),
          ),
        );
        outbound = await buildOutbound(mediaControl.messages, tightenedSingleCap);
        setUpstream(await sendUpstream(outbound.outboundBody, outbound.extraHeaders));
      }
    }
  }

  // Single-shot HTTP 400 auto-demotion when upstream rejects injected provider thinking fields:
  // strip injected thinking fields once before headers commit and record `'thinking_param'` compatibility.
  if (!accepted && upstream.status === 400 && outbound.injectedThinkingPatch) {
    const errText = await readBoundedErrorText(upstream);
    const thinkingEvidence = !isContextOverflowErrorMessage(errText)
      ? classifyThinkingParamRejection(400, errText)
      : undefined;
    if (thinkingEvidence) {
      safeCancelBody(upstream);
      outbound = await buildOutbound(mediaControl.messages, activeSingleImageMaxBytes, false);
      setUpstream(await sendUpstream(outbound.outboundBody, outbound.extraHeaders));
      if (upstream.ok || thinkingEvidence === 'explicit') {
        input.cacheCompat?.recordRejection(routeKey, 'thinking_param', thinkingEvidence);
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

  // Transparent one-shot recovery when upstream rejects replayed unencrypted rs_* reasoning items.
  if (isResponsesWire && !isChatGptSiwc && !accepted && (upstream.status === 400 || upstream.status === 404)) {
    const errText = await readBoundedErrorText(upstream);
    if (isMissingReasoningItemError(upstream.status, errText)) {
      const recovered = stripResponsesReasoningItems(nativePayload);
      if (recovered.stripped > 0) {
        setUpstream(await sendUpstream(JSON.stringify(recovered.payload), outbound.extraHeaders));
      }
    }
  }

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
        setUpstream(await sendUpstream(JSON.stringify(withoutCacheKey)));
        if (upstream.ok) {
          input.cacheCompat?.recordRejection(routeKey, 'prompt_cache', rejection.evidence);
        }
      }
      if (upstream.status === 400 && (injectedStreamOptions || (injectedOpenAiCacheKey && !retriedWithoutCacheKey))) {
        const nextErrText = await readBoundedErrorText(upstream);
        const skipUnrelated = !/\bstream_options\b/iu.test(nextErrText) && isUnrelatedClient400(nextErrText);
        if (!isContextOverflowErrorMessage(nextErrText) && !skipUnrelated) {
          safeCancelBody(upstream);
          const { stream_options: _ignoredStream, prompt_cache_key: _ignoredKey, ...fallbackPayload } = payload;
          setUpstream(await sendUpstream(JSON.stringify(fallbackPayload)));
        }
      }
    }
  } else if (
    protocol === 'anthropic-messages' &&
    (injectedAnthropicCacheControl || nativeSearchTool || Array.isArray(nativePayload.system)) &&
    upstream.status === 400
  ) {
    let err400Text = await readBoundedErrorText(upstream);
    if (!isContextOverflowErrorMessage(err400Text)) {
      const retryHeadersWithoutExtendedTtl = (() => {
        const betaHeader = outbound.extraHeaders?.['anthropic-beta'];
        if (!betaHeader) return outbound.extraHeaders;
        const remaining = betaHeader
          .split(',')
          .map((value) => value.trim())
          .filter((value) => value && value !== 'extended-cache-ttl-2025-04-11');
        if (remaining.length === 0) return undefined;
        return { ...outbound.extraHeaders, 'anthropic-beta': remaining.join(',') };
      })();
      let rejection = injectedAnthropicCacheControl ? classifyCacheOptionRejection(400, err400Text) : undefined;
      // Tier 1: Step down 1h extended TTL to default 5m ephemeral caching.
      if (usedAnthropic1hTtl && anthropicBasePayload && rejection) {
        const cached5m = applyAnthropicPromptCaching(anthropicBasePayload, {
          enabled: true,
          cacheableSystemBlockIndex: anthropicSystem?.cacheableBlockIndex,
          ttl: '5m',
        });
        setUpstream(await sendUpstream(JSON.stringify(cached5m.payload), retryHeadersWithoutExtendedTtl));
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
        setUpstream(await sendUpstream(JSON.stringify(withoutCache), retryHeadersWithoutExtendedTtl));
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
        (/\b(?:web_search|tools|system)\b/iu.test(err400Text) || !isUnrelatedClient400(err400Text)) &&
        (nativeSearchTool || Array.isArray(nativePayload.system))
      ) {
        safeCancelBody(upstream);
        setUpstream(await sendUpstream(JSON.stringify(nativePayloadFallbackBase), retryHeadersWithoutExtendedTtl));
      }
    }
  } else if (
    isResponsesWire &&
    !isChatGptSiwc &&
    (nativeSearchTool || injectedResponsesCacheKey) &&
    upstream.status === 400
  ) {
    let err400Text = await readBoundedErrorText(upstream);
    if (!isContextOverflowErrorMessage(err400Text)) {
      const rejection = injectedResponsesCacheKey ? classifyCacheOptionRejection(400, err400Text) : undefined;
      if (injectedResponsesCacheKey && rejection) {
        const { prompt_cache_key: _ignoredKey, ...withoutCacheKey } = nativePayload;
        setUpstream(await sendUpstream(JSON.stringify(withoutCacheKey)));
        if (upstream.ok) {
          input.cacheCompat?.recordRejection(routeKey, 'prompt_cache', rejection.evidence);
        } else if (upstream.status === 400) {
          err400Text = await readBoundedErrorText(upstream);
        }
      }
      if (
        upstream.status === 400 &&
        !isContextOverflowErrorMessage(err400Text) &&
        (/\b(?:web_search|tools)\b/iu.test(err400Text) || !isUnrelatedClient400(err400Text)) &&
        nativeSearchTool
      ) {
        safeCancelBody(upstream);
        setUpstream(await sendUpstream(JSON.stringify(nativePayloadFallbackBase)));
      }
    }
  }

  return { upstream, activeCredentials, mediaBudget, providerError, readBoundedErrorText };
}

export interface PiProxyRetryDispatchResult extends PiProxyDispatchResult {
  probedSourceStream?: Readable;
}

/**
 * Wraps `dispatchPiProxyUpstream` with bounded single-step pre-header retries for
 * transient connect errors, HTTP 500/502/503/529 responses, and pre-output SSE
 * `api_error` / `overloaded_error` frames before any headers are committed to Pi.
 */
export async function dispatchPiProxyUpstreamWithRetry(params: {
  dispatchParams: PiProxyDispatchParams;
  canRetry: () => boolean;
  canRetryConnect?: () => boolean;
  consumeRetryBudget: () => { stepRetryAttempt: number; runRetryAttempt: number };
  delayMsForAttempt?: (attempt: number) => number;
  onRetryLog: (kind: 'connect' | 'http' | 'sse', meta: Record<string, unknown>) => void;
  onActivity?: () => void;
}): Promise<PiProxyRetryDispatchResult> {
  let activeCredentials = params.dispatchParams.activeCredentials;
  let mediaBudget = params.dispatchParams.mediaBudget;
  const canRetryConnect = params.canRetryConnect ?? params.canRetry;

  while (true) {
    const dispatched = await runWithPreHeaderTransientRetry({
      run: () =>
        dispatchPiProxyUpstream({
          ...params.dispatchParams,
          activeCredentials,
          mediaBudget,
        }),
      canRetry: (connectErr) => canRetryConnect() && isTransientUpstreamStreamError(connectErr),
      delayMsForAttempt: params.delayMsForAttempt,
      signal: params.dispatchParams.upstreamSignal,
      onRetry: (_attempt, delayMs, errorMessage) => {
        const counts = params.consumeRetryBudget();
        params.onRetryLog('connect', { ...counts, delayMs, errorMessage });
        params.onActivity?.();
      },
    });
    activeCredentials = dispatched.activeCredentials;
    mediaBudget = dispatched.mediaBudget;

    if (!dispatched.upstream.ok && isTransientUpstreamHttpStatus(dispatched.upstream.status) && params.canRetry()) {
      const retryAfterMs = parseBoundedRetryAfterMs(dispatched.upstream.headers.get('retry-after'));
      safeCancelBody(dispatched.upstream);
      const counts = params.consumeRetryBudget();
      const delayMs =
        retryAfterMs ??
        (params.delayMsForAttempt
          ? params.delayMsForAttempt(counts.stepRetryAttempt)
          : computeTransientRetryDelayMs(counts.stepRetryAttempt));
      params.onRetryLog('http', { status: dispatched.upstream.status, ...counts, delayMs });
      params.onActivity?.();
      await waitWithSignal(delayMs, params.dispatchParams.upstreamSignal);
      continue;
    }

    const contentType = dispatched.upstream.headers.get('Content-Type') || 'application/json';
    if (
      dispatched.upstream.ok &&
      dispatched.upstream.body &&
      contentType.toLowerCase().includes('text/event-stream') &&
      params.canRetry()
    ) {
      let probed: Awaited<ReturnType<typeof probePreOutputSseStream>>;
      try {
        probed = await probePreOutputSseStream(dispatched.upstream.body, {
          signal: params.dispatchParams.upstreamSignal,
          onActivity: params.onActivity,
        });
      } catch (probeErr) {
        if (params.canRetry() && isTransientUpstreamStreamError(probeErr)) {
          const counts = params.consumeRetryBudget();
          const delayMs = params.delayMsForAttempt
            ? params.delayMsForAttempt(counts.stepRetryAttempt)
            : computeTransientRetryDelayMs(counts.stepRetryAttempt);
          params.onRetryLog('sse', {
            ...counts,
            delayMs,
            reason: probeErr instanceof Error ? probeErr.message : String(probeErr),
          });
          params.onActivity?.();
          await waitWithSignal(delayMs, params.dispatchParams.upstreamSignal);
          continue;
        }
        throw probeErr;
      }
      if (probed.kind === 'transient_error') {
        const counts = params.consumeRetryBudget();
        const delayMs = params.delayMsForAttempt
          ? params.delayMsForAttempt(counts.stepRetryAttempt)
          : computeTransientRetryDelayMs(counts.stepRetryAttempt);
        params.onRetryLog('sse', { ...counts, delayMs, reason: probed.reason });
        params.onActivity?.();
        await waitWithSignal(delayMs, params.dispatchParams.upstreamSignal);
        continue;
      }
      return { ...dispatched, probedSourceStream: probed.stream };
    }

    return dispatched;
  }
}
