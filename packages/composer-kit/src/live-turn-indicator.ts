/**
 * Single-source-of-truth predicates governing visibility and mutual exclusion
 * between the collapsible execution/thinking rail (`MessageSteps` / `RunActivityPanel`)
 * and the body-level streaming wait placeholder (`StreamingIndicator`).
 *
 * Sharing these predicates across Desktop and Mobile guarantees that a live turn
 * never renders two simultaneous "Thinking…" indicators (e.g. when GPT/Codex archives
 * pre-tool narration into `stepNotes` while `steps` and `reasoning` are still empty)
 * and never drops to zero indicators when `reasoning` or `stepNotes` contain only whitespace.
 */

export interface RunStepNoteLike {
  text?: string | null;
}

export interface RunActivityPresenceInput {
  reasoning?: string | null;
  steps?: readonly unknown[] | null;
  stepNotes?: readonly RunStepNoteLike[] | null;
  declaredSteps?: readonly unknown[] | null;
  toolPreparing?: { active?: boolean } | null;
}

export interface LiveTurnWaitIndicatorInput extends RunActivityPresenceInput {
  streaming: boolean;
  runStatus?: string | null;
  hasVisibleBodyText?: boolean;
  /** True when a live visual block (such as image generation or interactive UI blocks) already occupies the body slot. */
  hasBlockingUiBlock?: boolean;
  /** True when an inline approval/input attention card is currently displayed for this turn. */
  hasInlineAttentions?: boolean;
}

/** Counts step notes that contain non-whitespace text. */
export function countNonEmptyStepNotes(stepNotes?: readonly RunStepNoteLike[] | null): number {
  if (!stepNotes || stepNotes.length === 0) return 0;
  let count = 0;
  for (let i = 0; i < stepNotes.length; i += 1) {
    const text = stepNotes[i]?.text;
    if (typeof text === 'string' && text.trim().length > 0) count += 1;
  }
  return count;
}

/** Returns true when at least one step note has non-whitespace text. */
export function hasNonEmptyStepNotes(stepNotes?: readonly RunStepNoteLike[] | null): boolean {
  return countNonEmptyStepNotes(stepNotes) > 0;
}

/** Returns the latest non-empty trimmed step-note text, or an empty string when none exist. */
export function getLatestStepNoteText(stepNotes?: readonly RunStepNoteLike[] | null): string {
  if (!stepNotes || stepNotes.length === 0) return '';
  for (let i = stepNotes.length - 1; i >= 0; i -= 1) {
    const text = stepNotes[i]?.text;
    if (typeof text === 'string') {
      const trimmed = text.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return '';
}

/**
 * Returns true when the run has any visible execution activity that causes
 * `MessageSteps` (Desktop) or `RunActivityPanel` (Mobile) to render.
 */
export function hasVisibleRunActivity(input: RunActivityPresenceInput): boolean {
  if (typeof input.reasoning === 'string' && input.reasoning.trim().length > 0) return true;
  if (input.steps && input.steps.length > 0) return true;
  if (hasNonEmptyStepNotes(input.stepNotes)) return true;
  if (input.declaredSteps && input.declaredSteps.length > 0) return true;
  if (input.toolPreparing?.active === true) return true;
  return false;
}

/** Returns true when a run is paused awaiting user approval or structured input. */
export function isRunWaitingForUser(runStatus?: string | null): boolean {
  return runStatus === 'waiting_approval' || runStatus === 'waiting_input';
}

/**
 * Returns true iff the body-level waiting `StreamingIndicator` should render.
 * Mutually exclusive with `hasVisibleRunActivity`, visible body text, blocking UI blocks,
 * and approval/input wait states.
 */
export function shouldShowStreamingWait(input: LiveTurnWaitIndicatorInput): boolean {
  if (!input.streaming) return false;
  if (isRunWaitingForUser(input.runStatus)) return false;
  if (input.hasInlineAttentions) return false;
  if (input.hasVisibleBodyText) return false;
  if (input.hasBlockingUiBlock) return false;
  if (hasVisibleRunActivity(input)) return false;
  return true;
}
