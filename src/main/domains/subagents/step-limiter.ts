import { HostError, type Data, type Run } from '../../../shared/host';
import { DISCOVERY_TOOL_NAMES } from '../tool-registry';

interface StepLimitState {
  count: number;
  softWarned: boolean;
}

/**
 * Per-run step budget tracker for ephemeral subagents.
 *
 * On the first tool call past `maxSteps`, returns a non-fatal wrap-up guidance
 * payload so the model can synthesize partial findings cleanly. If the model
 * ignores the guidance and calls another tool, throws `SUBAGENT_STEP_LIMIT_EXCEEDED`.
 */
export class SubagentStepLimiter {
  private readonly states = new Map<string, StepLimitState>();
  private readonly reachedFlags = new Set<string>();

  checkBeforeTool(run: Run, toolName: string): Data | undefined {
    if (run.request.origin?.ephemeralSubagent !== true) return undefined;
    const rawLimit = run.request.origin?.subagentMaxSteps;
    if (typeof rawLimit !== 'number' || !Number.isFinite(rawLimit) || rawLimit < 1) return undefined;
    if (DISCOVERY_TOOL_NAMES.has(toolName)) return undefined;

    const maxSteps = Math.trunc(rawLimit);
    const state = this.states.get(run.id) ?? { count: 0, softWarned: false };
    if (this.states.size >= 512 && !this.states.has(run.id)) {
      const oldest = this.states.keys().next().value;
      if (oldest) this.states.delete(oldest);
    }
    state.count += 1;
    this.states.set(run.id, state);

    if (state.count <= maxSteps) return undefined;
    this.reachedFlags.add(run.id);

    if (!state.softWarned) {
      state.softWarned = true;
      return {
        stepLimitReached: true,
        maxSteps,
        guidance:
          'Step budget reached. Do not call any further tools. Immediately synthesize your current findings, partial results, and remaining gaps in plain text.',
      };
    }

    throw new HostError('SUBAGENT_STEP_LIMIT_EXCEEDED', { maxSteps });
  }

  consumeReachedFlag(runId: string): boolean {
    this.states.delete(runId);
    const hit = this.reachedFlags.has(runId);
    this.reachedFlags.delete(runId);
    return hit;
  }

  clear(runId: string): void {
    this.states.delete(runId);
    this.reachedFlags.delete(runId);
  }
}
