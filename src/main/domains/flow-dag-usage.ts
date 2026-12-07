/**
 * Deterministic token usage extraction and aggregation for Flow DAG execution.
 *
 * Guarantees:
 * - Zero dropped usage across instruction/tool steps, LLM condition fallbacks,
 *   answerSpec self-correction retries, and controlled loop iterations.
 * - Zero double-counting: cached upstream steps and delegated child runs
 *   (`object_call` / `flow_call`, billed independently on their own Run records)
 *   are excluded from parent DAG usage accumulation.
 * - Peak context window tracking via `Math.max()` rather than summing disjoint
 *   per-step context windows.
 */

import type { FlowStepUsageSummary } from '../../shared/flow-graph';
import type { Data, RunUsage } from '../../shared/host';
import { normalizeGenericUsage } from '../../shared/usage-normalize';

function nonNegPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

/**
 * Extracts and normalizes a `RunUsage` payload from a single model execution's
 * result `data`, preserving Anthropic tiered cache-write breakdowns when present.
 */
export function extractUsageFromResult(data: Data | undefined): RunUsage | undefined {
  const raw = data?.usage;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const normalized = normalizeGenericUsage(raw);
  if (!normalized) return undefined;
  const obj = raw as Record<string, unknown>;
  const cacheWrite5m = normalized.cacheWrite5mTokens ?? nonNegPositiveInt(obj.cacheWrite5mTokens);
  const cacheWrite1h = normalized.cacheWrite1hTokens ?? nonNegPositiveInt(obj.cacheWrite1hTokens);
  return {
    ...normalized,
    ...(cacheWrite5m !== undefined ? { cacheWrite5mTokens: cacheWrite5m } : {}),
    ...(cacheWrite1h !== undefined ? { cacheWrite1hTokens: cacheWrite1h } : {}),
  };
}

/**
 * Merges two normalized `RunUsage` objects deterministically.
 * Sums token counts and reported USD costs (rounded to 6 decimal places), while
 * keeping `contextTokens` as the peak context size across individual steps.
 */
export function mergeRunUsage(acc: RunUsage | undefined, next: RunUsage | undefined): RunUsage | undefined {
  if (!next) return acc;
  if (!acc) return { ...next };

  const sumOpt = (a?: number, b?: number): number | undefined =>
    a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);

  const inputTokens = sumOpt(acc.inputTokens, next.inputTokens);
  const outputTokens = sumOpt(acc.outputTokens, next.outputTokens);
  const cacheReadTokens = sumOpt(acc.cacheReadTokens ?? acc.cachedTokens, next.cacheReadTokens ?? next.cachedTokens);
  const cacheWriteTokens = sumOpt(acc.cacheWriteTokens, next.cacheWriteTokens);
  const cacheWrite5mTokens = sumOpt(acc.cacheWrite5mTokens, next.cacheWrite5mTokens);
  const cacheWrite1hTokens = sumOpt(acc.cacheWrite1hTokens, next.cacheWrite1hTokens);
  const reasoningTokens = sumOpt(acc.reasoningTokens, next.reasoningTokens);
  const reportedCostUsd =
    acc.reportedCostUsd === undefined && next.reportedCostUsd === undefined
      ? undefined
      : Math.round(((acc.reportedCostUsd ?? 0) + (next.reportedCostUsd ?? 0)) * 1_000_000) / 1_000_000;

  // Each DAG step runs in its own ephemeral context window, so track peak context size.
  const contextTokens =
    acc.contextTokens === undefined && next.contextTokens === undefined
      ? undefined
      : Math.max(acc.contextTokens ?? 0, next.contextTokens ?? 0);

  const computedTotal =
    (inputTokens ?? 0) +
    (outputTokens ?? 0) +
    (cacheReadTokens ?? 0) +
    (cacheWriteTokens ?? 0) +
    (reasoningTokens ?? 0);
  const summedRawTotal = (acc.totalTokens ?? 0) + (next.totalTokens ?? 0);
  const totalTokens = Math.max(computedTotal, summedRawTotal);
  const incomplete = acc.incomplete === true || next.incomplete === true;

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
 * Converts a `RunUsage` into a serializable `FlowStepUsageSummary` snapshot.
 */
export function toStepUsageSummary(usage: RunUsage | undefined): FlowStepUsageSummary | undefined {
  if (!usage) return undefined;
  return { ...usage };
}

export interface DagUsageAccumulator {
  recordDirectModelCall(usage: RunUsage | undefined): void;
  getRunUsage(): RunUsage | undefined;
  getTotalModelCalls(): number;
}

/**
 * Creates a mutable run-scoped accumulator for direct model invocations executed
 * inside a DAG Flow run.
 */
export function createDagUsageAccumulator(): DagUsageAccumulator {
  let runUsage: RunUsage | undefined;
  let totalModelCalls = 0;

  return {
    recordDirectModelCall(usage: RunUsage | undefined): void {
      totalModelCalls += 1;
      if (usage) {
        runUsage = mergeRunUsage(runUsage, usage);
      }
    },
    getRunUsage(): RunUsage | undefined {
      return runUsage ? { ...runUsage } : undefined;
    },
    getTotalModelCalls(): number {
      return totalModelCalls;
    },
  };
}
