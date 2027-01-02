import type { Data } from '../../shared/host';
import type { ModelProtocol } from '../../shared/provider-presets';
import { resolveModelMetadata } from './metadata-catalog';
import { record } from './types';

export type ThinkingPatchMode =
  | 'none'
  | 'qwen_enable_thinking'
  | 'thinking_type_toggle'
  | 'zhipu_thinking'
  | 'minimax_reasoning_split';

export const MINIMAX_M4_CN_MAX_TOKENS_CAP = 262_144;
const ACTIVE_REASONING_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export type ProviderCompatProfile = {
  maxTokensField: 'max_tokens' | 'max_completion_tokens';
  supportsReasoningEffort: boolean;
  requiresReasoningContentOnAssistantMessages: boolean;
  thinkingPatchMode: ThinkingPatchMode;
  stripAnthropicThinkingDisplay: boolean;
  forceAdaptiveThinking: boolean;
  maxOutputTokensCap?: number;
};

function hostnameOf(rawUrl?: string): string {
  if (!rawUrl) return '';
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function resolveProviderCompat(input: {
  presetId?: string;
  baseUrl?: string;
  modelId: string;
  protocol: ModelProtocol;
}): ProviderCompatProfile {
  const preset = (input.presetId ?? '').toLowerCase();
  const host = hostnameOf(input.baseUrl);
  const model = input.modelId.toLowerCase();

  const isOfficialAnthropic = host === 'api.anthropic.com';
  const isMistral = preset === 'mistral' || host === 'api.mistral.ai' || host.endsWith('.mistral.ai');
  const isDeepSeek =
    preset === 'deepseek' ||
    preset.startsWith('deepseek-') ||
    host === 'api.deepseek.com' ||
    host.endsWith('.deepseek.com');
  const isVolcengine =
    preset === 'volcengine' ||
    preset.startsWith('volcengine-') ||
    preset === 'doubao' ||
    preset.startsWith('doubao-') ||
    host === 'volces.com' ||
    host.endsWith('.volces.com');
  const isMoonshot =
    preset === 'moonshot' ||
    preset.startsWith('moonshot-') ||
    preset === 'kimi' ||
    preset.startsWith('kimi-') ||
    host === 'moonshot.cn' ||
    host.endsWith('.moonshot.cn') ||
    host === 'moonshot.ai' ||
    host.endsWith('.moonshot.ai') ||
    host === 'api.kimi.com' ||
    host.endsWith('.kimi.com');
  const isZhipu =
    preset === 'zhipu' ||
    preset.startsWith('zhipu-') ||
    preset === 'zai' ||
    preset.startsWith('zai-') ||
    host === 'open.bigmodel.cn' ||
    host === 'bigmodel.cn' ||
    host === 'api.z.ai' ||
    host.endsWith('.bigmodel.cn') ||
    host.endsWith('.z.ai');
  const isQwen =
    preset.includes('bailian') ||
    preset.includes('qwen') ||
    host.endsWith('.dashscope.aliyuncs.com') ||
    host === 'dashscope.aliyuncs.com' ||
    host.endsWith('.maas.aliyuncs.com') ||
    host.endsWith('.qwencloudapi.com');
  const isMiniMaxCn =
    preset === 'minimax-cn' ||
    preset.startsWith('minimax-cn-') ||
    host === 'api.minimaxi.com' ||
    host.endsWith('.minimaxi.com');
  const isMiniMax =
    isMiniMaxCn ||
    preset === 'minimax' ||
    preset.startsWith('minimax-') ||
    host === 'api.minimax.io' ||
    host.endsWith('.minimax.io');
  const isMiniMaxM4 = /(?:^|\/)minimax-m4(?:$|[.-])/u.test(model);
  const isMiniMaxAdaptive = isMiniMaxM4 || /(?:^|\/)minimax-m3\.1(?:$|[.-])/u.test(model);
  const isXai = preset === 'xai-api' || host === 'api.x.ai';
  const isTogether = preset === 'together' || host === 'api.together.xyz';
  const isNvidia = preset === 'nvidia' || host === 'integrate.api.nvidia.com';
  const isCloudflareGateway = preset === 'cloudflare-ai-gateway' || host === 'gateway.ai.cloudflare.com';
  const isMagpie = preset === 'magpie';
  const isLocalServer =
    !isMagpie &&
    (preset === 'ollama' ||
      preset === 'lmstudio' ||
      preset === 'llamacpp' ||
      preset === 'vllm' ||
      host === '127.0.0.1' ||
      host === 'localhost');

  const useLegacyMaxTokens =
    isMistral ||
    isDeepSeek ||
    isVolcengine ||
    isMoonshot ||
    isZhipu ||
    isTogether ||
    isNvidia ||
    isCloudflareGateway ||
    isLocalServer;

  const supportsReasoningEffort = !(isXai || isVolcengine || isMoonshot || isZhipu || isNvidia || isTogether);

  let thinkingPatchMode: ThinkingPatchMode = 'none';
  if (isQwen) thinkingPatchMode = 'qwen_enable_thinking';
  else if (isDeepSeek || isVolcengine || isZhipu || isMoonshot) thinkingPatchMode = 'thinking_type_toggle';
  else if (isMiniMax) thinkingPatchMode = 'minimax_reasoning_split';

  const metadataAdaptive =
    input.protocol === 'anthropic-messages'
      ? resolveModelMetadata({
          modelId: input.modelId,
          presetId: input.presetId,
          baseUrl: input.baseUrl,
        })?.forceAdaptiveThinking === true
      : false;
  const forceAdaptiveThinking =
    input.protocol === 'anthropic-messages' &&
    (metadataAdaptive ||
      (isOfficialAnthropic &&
        (/claude-(?:opus|sonnet)-(?:4-[7-9]|5)/u.test(model) || /claude-(?:opus|sonnet)-4\.(?:[7-9])/u.test(model))) ||
      (isMiniMax && isMiniMaxAdaptive));

  const maxOutputTokensCap =
    isMiniMaxCn && isMiniMaxM4 && input.protocol === 'anthropic-messages' ? MINIMAX_M4_CN_MAX_TOKENS_CAP : undefined;

  return {
    maxTokensField: useLegacyMaxTokens ? 'max_tokens' : 'max_completion_tokens',
    supportsReasoningEffort,
    requiresReasoningContentOnAssistantMessages: isDeepSeek,
    thinkingPatchMode,
    stripAnthropicThinkingDisplay: input.protocol === 'anthropic-messages' && !isOfficialAnthropic,
    forceAdaptiveThinking,
    ...(maxOutputTokensCap !== undefined ? { maxOutputTokensCap } : {}),
  };
}

export function applyOpenAiChatCompat(
  payload: Data,
  compat: ProviderCompatProfile,
  effort?: string,
  options?: { allowThinkingPatch?: boolean },
): Data {
  const next: Data = { ...payload };

  if (compat.maxTokensField === 'max_tokens') {
    if (next.max_tokens === undefined && typeof next.max_completion_tokens === 'number') {
      next.max_tokens = next.max_completion_tokens;
    }
    delete next.max_completion_tokens;
  }

  if (!compat.supportsReasoningEffort || effort === 'none') {
    delete next.reasoning_effort;
  }

  if (options?.allowThinkingPatch !== false) {
    const isThinkingTypeToggle =
      compat.thinkingPatchMode === 'thinking_type_toggle' || compat.thinkingPatchMode === 'zhipu_thinking';
    if (effort === 'none') {
      if (compat.thinkingPatchMode === 'qwen_enable_thinking' && next.enable_thinking === undefined) {
        next.enable_thinking = false;
      } else if (isThinkingTypeToggle && next.thinking === undefined) {
        next.thinking = { type: 'disabled' };
      } else if (compat.thinkingPatchMode === 'minimax_reasoning_split' && next.reasoning_split === undefined) {
        next.reasoning_split = false;
      }
    } else if (effort && ACTIVE_REASONING_EFFORTS.has(effort)) {
      if (compat.thinkingPatchMode === 'qwen_enable_thinking' && next.enable_thinking === undefined) {
        next.enable_thinking = true;
      } else if (isThinkingTypeToggle && next.thinking === undefined) {
        next.thinking = { type: 'enabled' };
      } else if (compat.thinkingPatchMode === 'minimax_reasoning_split' && next.reasoning_split === undefined) {
        next.reasoning_split = true;
      }
    }
  }

  if (compat.requiresReasoningContentOnAssistantMessages && Array.isArray(next.messages)) {
    next.messages = next.messages.map((entry) => {
      const msg = record(entry);
      if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        if (typeof msg.reasoning_content !== 'string') {
          return { ...msg, reasoning_content: '' };
        }
      }
      return entry;
    });
  }

  return next;
}

export function applyAnthropicCompat(
  payload: Data,
  compat: ProviderCompatProfile,
  effort?: string,
  options?: { allowThinkingPatch?: boolean },
): Data {
  let next: Data = payload;
  let mutated = false;
  const ensureCopy = () => {
    if (!mutated) {
      next = { ...payload };
      mutated = true;
    }
  };

  if (options?.allowThinkingPatch !== false) {
    if (effort === 'none') {
      if (!next.thinking) {
        ensureCopy();
        next.thinking = { type: 'disabled' };
      }
    } else if (compat.forceAdaptiveThinking) {
      const activeEffort = effort && ACTIVE_REASONING_EFFORTS.has(effort) ? effort : effort;
      const existingThinking = next.thinking && typeof next.thinking === 'object' ? record(next.thinking) : undefined;
      if (existingThinking && existingThinking.type !== 'adaptive') {
        ensureCopy();
        next.thinking = { type: 'adaptive' };
      } else if (!existingThinking && activeEffort) {
        ensureCopy();
        next.thinking = { type: 'adaptive' };
      }
      if (activeEffort) {
        const existingOut =
          next.output_config && typeof next.output_config === 'object' ? record(next.output_config) : undefined;
        if (!existingOut?.effort) {
          ensureCopy();
          next.output_config = { ...(existingOut ?? {}), effort: activeEffort };
        }
      }
    }
  }

  if (compat.stripAnthropicThinkingDisplay && next.thinking && typeof next.thinking === 'object') {
    const thinking = record(next.thinking);
    if ('display' in thinking) {
      ensureCopy();
      const { display: _omitted, ...cleanThinking } = thinking;
      next.thinking = cleanThinking;
    }
  }

  if (
    compat.maxOutputTokensCap !== undefined &&
    typeof next.max_tokens === 'number' &&
    next.max_tokens > compat.maxOutputTokensCap
  ) {
    ensureCopy();
    next.max_tokens = compat.maxOutputTokensCap;
  }

  return next;
}

export function didInjectThinkingPatch(before: Data, after: Data): boolean {
  return (
    after.thinking !== before.thinking ||
    after.enable_thinking !== before.enable_thinking ||
    after.reasoning_split !== before.reasoning_split ||
    after.output_config !== before.output_config
  );
}

export function classifyThinkingParamRejection(status: number, errBody: string): 'explicit' | 'opaque' | undefined {
  if (status !== 400) return undefined;
  const sample = errBody.slice(0, 16_384);
  if (/\b(?:thinking|enable_thinking|reasoning_split|output_config)\b/iu.test(sample)) {
    return 'explicit';
  }
  if (
    /\b(?:prompt_cache_key|prompt_cache_retention|cache_control|extended[-_]cache[-_]ttl|stream_options|web_search)\b/iu.test(
      sample,
    )
  ) {
    return undefined;
  }
  if (/(?:unknown[\s_-]*field|extra_forbidden|\bunrecognized\b)/iu.test(sample)) {
    return 'opaque';
  }
  return undefined;
}

export function isMissingReasoningItemError(status: number, errBody: string): boolean {
  if (status !== 400 && status !== 404) return false;
  return (
    /item\s+with\s+id\s+['"]?rs_[^'"]+['"]?\s+not\s+found/iu.test(errBody) ||
    /not\s+persisted\s+when\s+store\s+is\s+set\s+to\s+false/iu.test(errBody)
  );
}

export function stripResponsesReasoningItems(payload: Data): { payload: Data; stripped: number } {
  if (!Array.isArray(payload.input)) return { payload, stripped: 0 };
  let stripped = 0;
  const filtered = payload.input.filter((entry) => {
    if (record(entry).type === 'reasoning') {
      stripped += 1;
      return false;
    }
    return true;
  });
  if (stripped === 0) return { payload, stripped: 0 };
  return { payload: { ...payload, input: filtered }, stripped };
}

const MAX_RETRY_AFTER_MS = 24 * 60 * 60_000;

export function parseRetryAfterMs(headerValue: string | null | undefined, nowMs = Date.now()): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed || trimmed === '0') return undefined;
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const secs = Number(trimmed);
    if (!Number.isFinite(secs) || secs <= 0) return undefined;
    return Math.min(Math.max(Math.round(secs * 1000), 1_000), MAX_RETRY_AFTER_MS);
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isFinite(parsedDate)) return undefined;
  const delta = parsedDate - nowMs;
  if (delta <= 0) return undefined;
  return Math.min(Math.max(delta, 1_000), MAX_RETRY_AFTER_MS);
}
