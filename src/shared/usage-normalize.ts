import type { Data, RunUsage } from './host';

export type TokenCounterSnapshot = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
};

function nonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

function nonNegFloat(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function asObj(value: unknown): Data {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Data) : {};
}

function finalizeUsage(parts: {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  reasoningTokens?: number;
  contextTokens?: number;
  totalTokens?: number;
  reportedCostUsd?: number;
  incomplete?: boolean;
}): RunUsage | undefined {
  const {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheWrite5mTokens,
    cacheWrite1hTokens,
    reasoningTokens,
    contextTokens,
    reportedCostUsd,
  } = parts;
  const hasAny =
    inputTokens !== undefined ||
    outputTokens !== undefined ||
    cacheReadTokens !== undefined ||
    cacheWriteTokens !== undefined ||
    cacheWrite5mTokens !== undefined ||
    cacheWrite1hTokens !== undefined ||
    reasoningTokens !== undefined ||
    parts.totalTokens !== undefined ||
    reportedCostUsd !== undefined;
  if (!hasAny) return undefined;

  const computedTotal =
    (inputTokens ?? 0) +
    (outputTokens ?? 0) +
    (cacheReadTokens ?? 0) +
    (cacheWriteTokens ?? 0) +
    (reasoningTokens ?? 0);
  const totalTokens = computedTotal > 0 ? computedTotal : (parts.totalTokens ?? 0);
  const incomplete = parts.incomplete === true || inputTokens === undefined || outputTokens === undefined;

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens, cachedTokens: cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(cacheWrite5mTokens !== undefined && cacheWrite5mTokens > 0 ? { cacheWrite5mTokens } : {}),
    ...(cacheWrite1hTokens !== undefined && cacheWrite1hTokens > 0 ? { cacheWrite1hTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    totalTokens,
    ...(reportedCostUsd !== undefined ? { reportedCostUsd } : {}),
    ...(incomplete ? { incomplete: true } : {}),
  };
}

/**
 * Normalizes OpenAI Chat Completions and OpenAI Responses API usage objects.
 * OpenAI's prompt_tokens/input_tokens include cached tokens, and completion_tokens/output_tokens
 * include reasoning_tokens when reported under details; this splits them without double-counting.
 */
export function normalizeOpenAiUsage(raw: unknown): RunUsage | undefined {
  const obj = asObj(raw);
  const promptTotal = nonNegInt(obj.prompt_tokens) ?? nonNegInt(obj.input_tokens) ?? nonNegInt(obj.inputTokens);
  const completionTotal =
    nonNegInt(obj.completion_tokens) ?? nonNegInt(obj.output_tokens) ?? nonNegInt(obj.outputTokens);
  const promptDetails = asObj(obj.prompt_tokens_details ?? obj.input_tokens_details);
  const completionDetails = asObj(obj.completion_tokens_details ?? obj.output_tokens_details);
  const cacheRead =
    nonNegInt(promptDetails.cached_tokens) ??
    nonNegInt(obj.prompt_cache_hit_tokens) ??
    nonNegInt(obj.cached_tokens) ??
    nonNegInt(obj.cachedInputTokens) ??
    0;
  const cacheWrite =
    nonNegInt(promptDetails.cache_creation_tokens) ??
    nonNegInt(obj.cache_creation_input_tokens) ??
    nonNegInt(obj.cacheWriteInputTokens) ??
    0;
  const reasoning =
    nonNegInt(completionDetails.reasoning_tokens) ??
    nonNegInt(obj.reasoning_tokens) ??
    nonNegInt(obj.reasoningOutputTokens) ??
    0;

  const inputTokens = promptTotal !== undefined ? Math.max(0, promptTotal - cacheRead - cacheWrite) : undefined;
  const outputTokens = completionTotal !== undefined ? Math.max(0, completionTotal - reasoning) : undefined;
  const totalTokens = nonNegInt(obj.total_tokens) ?? nonNegInt(obj.totalTokens);
  const reportedCostUsd = nonNegFloat(obj.cost) ?? nonNegFloat(obj.cost_usd) ?? nonNegFloat(obj.total_cost_usd);

  return finalizeUsage({
    inputTokens,
    outputTokens,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    reasoningTokens: reasoning,
    contextTokens: promptTotal,
    totalTokens,
    reportedCostUsd,
  });
}

/**
 * Normalizes Anthropic Messages API and Claude Agent SDK usage objects.
 * Anthropic's input_tokens is already uncached input, separate from cache_read/cache_creation.
 */
export function normalizeAnthropicUsage(raw: unknown, reportedCostUsd?: number): RunUsage | undefined {
  const obj = asObj(raw);
  const inputTokens = nonNegInt(obj.input_tokens) ?? nonNegInt(obj.inputTokens);
  const outputTokens = nonNegInt(obj.output_tokens) ?? nonNegInt(obj.outputTokens);
  const cacheRead = nonNegInt(obj.cache_read_input_tokens) ?? nonNegInt(obj.cacheReadInputTokens) ?? 0;
  const cacheWrite = nonNegInt(obj.cache_creation_input_tokens) ?? nonNegInt(obj.cacheCreationInputTokens) ?? 0;
  const cacheCreation = asObj(obj.cache_creation);
  const cacheWrite5m = nonNegInt(cacheCreation.ephemeral_5m_input_tokens) ?? nonNegInt(obj.cacheWrite5mTokens);
  const cacheWrite1h = nonNegInt(cacheCreation.ephemeral_1h_input_tokens) ?? nonNegInt(obj.cacheWrite1hTokens);
  const reasoning = nonNegInt(obj.reasoning_tokens) ?? nonNegInt(obj.thinking_tokens) ?? 0;
  const contextTokens = inputTokens !== undefined ? inputTokens + cacheRead + cacheWrite : undefined;
  const cost = nonNegFloat(reportedCostUsd) ?? nonNegFloat(obj.total_cost_usd) ?? nonNegFloat(obj.costUSD);

  return finalizeUsage({
    inputTokens,
    outputTokens,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    cacheWrite5mTokens: cacheWrite5m,
    cacheWrite1hTokens: cacheWrite1h,
    reasoningTokens: reasoning,
    contextTokens,
    reportedCostUsd: cost,
  });
}

/**
 * Extracts a monotonic counter snapshot from a Codex tokenUsage block (`total` or `last`).
 * Codex's `inputTokens` includes `cachedInputTokens`, and `outputTokens` includes `reasoningOutputTokens`.
 */
export function parseCodexCounter(raw: unknown): TokenCounterSnapshot | undefined {
  const obj = asObj(raw);
  const rawInput = nonNegInt(obj.inputTokens) ?? nonNegInt(obj.input_tokens);
  const rawOutput = nonNegInt(obj.outputTokens) ?? nonNegInt(obj.output_tokens);
  if (rawInput === undefined && rawOutput === undefined) return undefined;
  const cacheRead = nonNegInt(obj.cachedInputTokens) ?? nonNegInt(obj.cached_input_tokens) ?? 0;
  const cacheWrite = nonNegInt(obj.cacheWriteInputTokens) ?? nonNegInt(obj.cache_write_input_tokens) ?? 0;
  const reasoning = nonNegInt(obj.reasoningOutputTokens) ?? nonNegInt(obj.reasoning_output_tokens) ?? 0;
  return {
    inputTokens: Math.max(0, (rawInput ?? 0) - cacheRead - cacheWrite),
    outputTokens: Math.max(0, (rawOutput ?? 0) - reasoning),
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    reasoningTokens: reasoning,
  };
}

/**
 * Computes an accurate per-turn Codex usage delta using a monotonic thread checkpoint.
 * Prevents double-counting across resumed multi-turn threads while still capturing
 * multi-step tool calls inside a single turn.
 */
export function computeCodexTurnDelta(params: {
  total?: TokenCounterSnapshot;
  last?: TokenCounterSnapshot;
  previous?: TokenCounterSnapshot;
  resumedWithoutCheckpoint?: boolean;
}): { usage?: RunUsage; nextCheckpoint?: TokenCounterSnapshot } {
  const { total, last, previous, resumedWithoutCheckpoint } = params;
  if (!total && !last) return {};

  const baseline: TokenCounterSnapshot | undefined =
    previous ??
    (resumedWithoutCheckpoint && total && last
      ? {
          inputTokens: Math.max(0, total.inputTokens - last.inputTokens),
          outputTokens: Math.max(0, total.outputTokens - last.outputTokens),
          cacheReadTokens: Math.max(0, total.cacheReadTokens - last.cacheReadTokens),
          cacheWriteTokens: Math.max(0, total.cacheWriteTokens - last.cacheWriteTokens),
          reasoningTokens: Math.max(0, total.reasoningTokens - last.reasoningTokens),
        }
      : undefined);

  const delta: TokenCounterSnapshot = total
    ? {
        inputTokens: Math.max(0, total.inputTokens - (baseline?.inputTokens ?? 0)),
        outputTokens: Math.max(0, total.outputTokens - (baseline?.outputTokens ?? 0)),
        cacheReadTokens: Math.max(0, total.cacheReadTokens - (baseline?.cacheReadTokens ?? 0)),
        cacheWriteTokens: Math.max(0, total.cacheWriteTokens - (baseline?.cacheWriteTokens ?? 0)),
        reasoningTokens: Math.max(0, total.reasoningTokens - (baseline?.reasoningTokens ?? 0)),
      }
    : last!;

  const nextCheckpoint: TokenCounterSnapshot | undefined = total
    ? {
        inputTokens: Math.max(total.inputTokens, previous?.inputTokens ?? 0),
        outputTokens: Math.max(total.outputTokens, previous?.outputTokens ?? 0),
        cacheReadTokens: Math.max(total.cacheReadTokens, previous?.cacheReadTokens ?? 0),
        cacheWriteTokens: Math.max(total.cacheWriteTokens, previous?.cacheWriteTokens ?? 0),
        reasoningTokens: Math.max(total.reasoningTokens, previous?.reasoningTokens ?? 0),
      }
    : undefined;

  const contextTokens = last
    ? last.inputTokens + last.cacheReadTokens + last.cacheWriteTokens
    : delta.inputTokens + delta.cacheReadTokens + delta.cacheWriteTokens;

  return {
    usage: finalizeUsage({
      ...delta,
      contextTokens: contextTokens > 0 ? contextTokens : undefined,
    }),
    nextCheckpoint,
  };
}

/**
 * Normalizes usage payloads emitted by OpenCode, ACP plugins, Pi message_end events, or legacy runs.
 */
export function normalizeGenericUsage(raw: unknown): RunUsage | undefined {
  const obj = asObj(raw);
  if (!Object.keys(obj).length) return undefined;

  // Detect Anthropic-shaped payloads first (input_tokens + cache_read_input_tokens).
  if ('cache_read_input_tokens' in obj || 'cache_creation_input_tokens' in obj || 'cacheReadInputTokens' in obj) {
    return normalizeAnthropicUsage(obj);
  }
  // Detect OpenAI-shaped payloads.
  if (
    'prompt_tokens' in obj ||
    'completion_tokens' in obj ||
    'prompt_tokens_details' in obj ||
    'input_tokens_details' in obj
  ) {
    return normalizeOpenAiUsage(obj);
  }

  // Already normalized or ACP/Pi generic usage shape.
  const cacheRead =
    nonNegInt(obj.cacheReadTokens) ??
    nonNegInt(obj.cachedReadTokens) ??
    nonNegInt(obj.cachedTokens) ??
    nonNegInt(obj.cacheRead) ??
    nonNegInt(obj.cachedInputTokens);
  const cacheWrite = nonNegInt(obj.cacheWriteTokens) ?? nonNegInt(obj.cachedWriteTokens) ?? nonNegInt(obj.cacheWrite);
  const reasoning =
    nonNegInt(obj.reasoningTokens) ?? nonNegInt(obj.thoughtTokens) ?? nonNegInt(obj.reasoningOutputTokens);
  const rawInput = nonNegInt(obj.inputTokens) ?? nonNegInt(obj.input_tokens) ?? nonNegInt(obj.input);
  const rawOutput = nonNegInt(obj.outputTokens) ?? nonNegInt(obj.output_tokens) ?? nonNegInt(obj.output);
  const totalTokens = nonNegInt(obj.totalTokens) ?? nonNegInt(obj.total_tokens);
  // If inputTokens already came from a normalized RunUsage object or pi-ai's
  // `{ input, output, cacheRead, cacheWrite }` shape (where `input` is already uncached),
  // keep it as-is instead of subtracting cache tokens a second time, and include cache tokens
  // when deriving `contextTokens` so high prompt-cache hit steps never under-report context size.
  const alreadyNormalized =
    'cacheReadTokens' in obj ||
    'cacheWriteTokens' in obj ||
    'incomplete' in obj ||
    ('input' in obj && ('cacheRead' in obj || 'cacheWrite' in obj));
  const contextTokens =
    nonNegInt(obj.contextTokens) ??
    (rawInput !== undefined
      ? alreadyNormalized
        ? rawInput + (cacheRead ?? 0) + (cacheWrite ?? 0)
        : rawInput
      : undefined);
  const inputTokens =
    rawInput !== undefined
      ? alreadyNormalized
        ? rawInput
        : Math.max(0, rawInput - (cacheRead ?? 0) - (cacheWrite ?? 0))
      : undefined;

  const costObj = asObj(obj.cost);
  const reportedCostUsd =
    nonNegFloat(obj.reportedCostUsd) ??
    nonNegFloat(obj.costUsd) ??
    nonNegFloat(obj.cost_usd) ??
    nonNegFloat(costObj.total);

  return finalizeUsage({
    inputTokens,
    outputTokens: rawOutput,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    reasoningTokens: reasoning,
    contextTokens,
    totalTokens,
    reportedCostUsd,
    incomplete: obj.incomplete === true,
  });
}

/**
 * Sums two per-request RunUsage snapshots into an accumulated turn usage total,
 * keeping the latest non-empty contextTokens and propagating incomplete flags.
 */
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
