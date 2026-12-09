/**
 * Shared parser and classifier for output-token-limit diagnostics on truncated model turns.
 */

export interface OutputLimitDetails {
  readonly outputTokens: number;
  readonly reasoningTokens?: number;
  readonly reasoningDominated?: boolean;
}

export function parseOutputLimitDetails(value: unknown): OutputLimitDetails | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as {
    outputTokens?: unknown;
    reasoningTokens?: unknown;
    reasoningDominated?: unknown;
  };
  const hasValidOutput =
    typeof raw.outputTokens === 'number' && Number.isSafeInteger(raw.outputTokens) && raw.outputTokens >= 1;
  const reasoningDominated = raw.reasoningDominated === true;
  if (!hasValidOutput) {
    return reasoningDominated ? { outputTokens: 0, reasoningDominated: true } : undefined;
  }
  const outputTokens = raw.outputTokens as number;
  const reasoning = raw.reasoningTokens;
  const validReasoning =
    typeof reasoning === 'number' && Number.isSafeInteger(reasoning) && reasoning >= 0 && reasoning <= outputTokens
      ? reasoning
      : undefined;
  return {
    outputTokens,
    ...(validReasoning !== undefined ? { reasoningTokens: validReasoning } : {}),
    ...(reasoningDominated ? { reasoningDominated: true } : {}),
  };
}

/**
 * Returns true when reasoning tokens consumed >= 90% of the output token budget
 * or when the model hit the output limit during pure reasoning with no visible reply text.
 */
export function isReasoningDominatedOutputLimit(details: OutputLimitDetails | undefined): boolean {
  if (!details) return false;
  if (details.reasoningDominated === true) return true;
  return (
    details.reasoningTokens !== undefined &&
    details.outputTokens > 0 &&
    details.reasoningTokens / details.outputTokens >= 0.9
  );
}
