import type { Data } from '../../shared/host';
import type { ModelProtocol } from '../../shared/provider-presets';
import { resolveModelMetadata } from './metadata-catalog';
import { record } from './types';

export type ThinkingPatchMode = 'none' | 'qwen_enable_thinking' | 'zhipu_thinking' | 'minimax_reasoning_split';

export const MINIMAX_M4_CN_MAX_TOKENS_CAP = 262_144;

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
  const isDeepSeek = preset === 'deepseek' || host === 'api.deepseek.com' || host.endsWith('.deepseek.com');
  const isMoonshot =
    preset.startsWith('moonshot-') ||
    host.endsWith('.moonshot.cn') ||
    host.endsWith('.moonshot.ai') ||
    host === 'api.kimi.com';
  const isZhipu =
    preset.startsWith('zhipu-') ||
    preset.startsWith('zai-') ||
    host === 'open.bigmodel.cn' ||
    host === 'api.z.ai' ||
    host.endsWith('.bigmodel.cn');
  const isQwen =
    preset.includes('bailian') ||
    preset.includes('qwen') ||
    host.endsWith('.dashscope.aliyuncs.com') ||
    host === 'dashscope.aliyuncs.com';
  const isMiniMaxCn =
    preset === 'minimax-cn' ||
    preset.startsWith('minimax-cn-') ||
    host === 'api.minimaxi.com' ||
    host.endsWith('.minimaxi.com');
  const isMiniMax =
    isMiniMaxCn || preset.startsWith('minimax-') || host === 'api.minimax.io' || host.endsWith('.minimax.io');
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
    isMistral || isDeepSeek || isMoonshot || isZhipu || isTogether || isNvidia || isCloudflareGateway || isLocalServer;

  const supportsReasoningEffort = !(isXai || isMoonshot || isZhipu || isNvidia || isTogether);

  let thinkingPatchMode: ThinkingPatchMode = 'none';
  if (isQwen) thinkingPatchMode = 'qwen_enable_thinking';
  else if (isZhipu) thinkingPatchMode = 'zhipu_thinking';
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

export function applyOpenAiChatCompat(payload: Data, compat: ProviderCompatProfile, effort?: string): Data {
  const next: Data = { ...payload };

  if (compat.maxTokensField === 'max_tokens') {
    if (next.max_tokens === undefined && typeof next.max_completion_tokens === 'number') {
      next.max_tokens = next.max_completion_tokens;
    }
    delete next.max_completion_tokens;
  }

  if (!compat.supportsReasoningEffort) {
    delete next.reasoning_effort;
  }

  if (effort === 'none') {
    if (compat.thinkingPatchMode === 'qwen_enable_thinking' && next.enable_thinking === undefined) {
      next.enable_thinking = false;
    } else if (compat.thinkingPatchMode === 'zhipu_thinking' && next.thinking === undefined) {
      next.thinking = { type: 'disabled' };
    } else if (compat.thinkingPatchMode === 'minimax_reasoning_split' && next.reasoning_split === undefined) {
      next.reasoning_split = false;
    }
  } else if (effort) {
    if (compat.thinkingPatchMode === 'qwen_enable_thinking' && next.enable_thinking === undefined) {
      next.enable_thinking = true;
    } else if (compat.thinkingPatchMode === 'zhipu_thinking' && next.thinking === undefined) {
      next.thinking = { type: 'enabled' };
    } else if (compat.thinkingPatchMode === 'minimax_reasoning_split' && next.reasoning_split === undefined) {
      next.reasoning_split = true;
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

export function applyAnthropicCompat(payload: Data, compat: ProviderCompatProfile, effort?: string): Data {
  let next: Data = payload;
  let mutated = false;
  const ensureCopy = () => {
    if (!mutated) {
      next = { ...payload };
      mutated = true;
    }
  };

  const activeEffort = effort && effort !== 'none' ? effort : undefined;
  if (compat.forceAdaptiveThinking) {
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
