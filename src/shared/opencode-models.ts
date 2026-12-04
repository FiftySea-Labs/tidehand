import type { ModelPrice } from './model-routing';

/**
 * Domain helpers for OpenCode Zen / Go model identification, free-tier
 * classification, ranking, and static fallback metadata.
 */

export const OPENCODE_FREE_MODEL_IDS = new Set(['opencode/big-pickle']);

export const OPENCODE_RECOMMENDED_FREE_MODELS: readonly string[] = [
  'opencode/deepseek-v4.1-flash-free',
  'opencode/big-pickle',
  'opencode/flint-40b-free',
  'opencode/mimo-v2.6-flash-free',
  'opencode/nemotron-3.5-lightning-free',
];

/**
 * OpenCode Zen free models enforce a hard 128-tool cap per request.
 * Keeping TideHand's eager MCP bridge declarations at or below 96 leaves safe
 * headroom for OpenCode's own built-in tools (~24 declarations).
 */
export const OPENCODE_EAGER_TOOL_CAP = 96;

export type OpenCodeFallbackModel = {
  modelId: string;
  name: string;
  efforts?: string[];
  price: ModelPrice;
  tools: boolean;
};

/**
 * Static free-tier fallback catalog used only if live `opencode acp` catalog
 * discovery transiently times out during onboarding while the runtime is ready.
 */
export const OPENCODE_FREE_FALLBACK_MODELS: readonly OpenCodeFallbackModel[] = [
  {
    modelId: 'opencode/deepseek-v4.1-flash-free',
    name: 'Zen · DeepSeek V4.1 Flash Free',
    price: { input: 0, output: 0 },
    tools: true,
  },
  {
    modelId: 'opencode/big-pickle',
    name: 'Zen · Big Pickle',
    price: { input: 0, output: 0 },
    tools: true,
  },
  {
    modelId: 'opencode/flint-40b-free',
    name: 'Zen · Flint 40B Free',
    price: { input: 0, output: 0 },
    tools: true,
  },
  {
    modelId: 'opencode/mimo-v2.6-flash-free',
    name: 'Zen · MiMo-V2.6-Flash Free',
    price: { input: 0, output: 0 },
    tools: true,
  },
  {
    modelId: 'opencode/nemotron-3.5-lightning-free',
    name: 'Zen · Nemotron 3.5 Lightning Free',
    price: { input: 0, output: 0 },
    tools: true,
  },
  {
    modelId: 'opencode/nemotron-3.5-super-vl-free',
    name: 'Zen · Nemotron 3.5 Super VL Free',
    price: { input: 0, output: 0 },
    tools: true,
  },
];

export function isOpenCodeZenModel(modelId: string): boolean {
  return /^opencode\//iu.test(modelId.trim());
}

export function isOpenCodeGoModel(modelId: string): boolean {
  return /^opencode-go\//iu.test(modelId.trim());
}

/**
 * Identifies whether an OpenCode model belongs to Zen's free tier strictly from
 * its canonical model ID (and optional authoritative zero pricing). Display names
 * are intentionally ignored so catalog discovery and run-time authorization always
 * enforce the exact same invariant.
 */
export function isFreeOpenCodeModel(modelId: string, price?: { input?: number; output?: number }): boolean {
  const normalizedId = modelId.trim().toLowerCase();
  if (!normalizedId) return false;
  if (normalizedId.includes('/') && !isOpenCodeZenModel(normalizedId)) return false;
  if (typeof price?.input === 'number' && typeof price?.output === 'number') {
    if (price.input === 0 && price.output === 0) return true;
    if (price.input > 0 || price.output > 0) return false;
  }
  if (OPENCODE_FREE_MODEL_IDS.has(normalizedId)) return true;
  if (/(?:^|[-_/])free$/iu.test(normalizedId)) return true;
  return false;
}

export function openCodeModelRank(model: {
  modelId: string;
  name?: string;
  price?: { input?: number; output?: number };
}): number {
  const normalizedId = model.modelId.trim().toLowerCase();
  const recommendedCount = OPENCODE_RECOMMENDED_FREE_MODELS.length;
  if (isFreeOpenCodeModel(model.modelId, model.price)) {
    const idx = OPENCODE_RECOMMENDED_FREE_MODELS.indexOf(normalizedId);
    return idx >= 0 ? idx : recommendedCount;
  }
  if (isOpenCodeZenModel(normalizedId) || isOpenCodeGoModel(normalizedId)) {
    return recommendedCount + 1;
  }
  return recommendedCount + 2;
}

export function sortOpenCodeModels<
  T extends { modelId: string; name?: string; price?: { input?: number; output?: number } },
>(models: readonly T[]): T[] {
  return models
    .map((model, index) => ({ model, index, rank: openCodeModelRank(model) }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map((entry) => entry.model);
}
