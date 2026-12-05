export type StepsDisclosureOverride = 'auto' | 'expanded' | 'collapsed';

/**
 * Resolves whether the thinking & execution steps panel should currently be open.
 * Explicit user overrides always take precedence over live auto-expansion.
 */
export function resolveStepsOpenState(input: {
  userOverride: StepsDisclosureOverride;
  isLiveThinking: boolean;
}): boolean {
  if (input.userOverride === 'expanded') return true;
  if (input.userOverride === 'collapsed') return false;
  return input.isLiveThinking;
}

/**
 * Computes the next manual override when the user clicks the steps disclosure toggle.
 */
export function nextStepsOverrideOnToggle(currentOpen: boolean): 'expanded' | 'collapsed' {
  return currentOpen ? 'collapsed' : 'expanded';
}

/**
 * Returns true only when transitioning away from a previously tracked run ID to a
 * different run ID. Same-run streaming updates and initial hydration (`undefined -> id`)
 * must preserve the user's current disclosure and scroll-pause state.
 */
export function shouldResetRunDisclosure(prevRunId: string | undefined, nextRunId: string | undefined): boolean {
  return prevRunId !== undefined && nextRunId !== prevRunId;
}
