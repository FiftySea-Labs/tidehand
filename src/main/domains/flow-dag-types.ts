/**
 * Shared leaf types and cancellation constants for the host DAG execution engine
 * (`flow-dag-runner.ts`, `flow-dag-step-executor.ts`, `flow-dag-map-executor.ts`).
 */

import type {
  FlowAnswerRecord,
  FlowBranch,
  FlowMapProgress,
  FlowStepExecutionState,
  FlowStepUsageSummary,
} from '../../shared/flow-graph';
import type { Execution, ExecutionResult } from '../../shared/host';

export const MAX_STEP_OUTPUT_CHARS = 32_000;

export type ModelStepExecutor = (execution: Execution) => Promise<ExecutionResult>;

export interface FlowDagStepStreamEvent {
  runId: string;
  stepId: string;
  iteration: number;
  kind: 'delta' | 'reasoning_delta';
  chunk: string;
  seq: number;
}

export interface FlowDagStreamHooks {
  onStepDelta?: (event: FlowDagStepStreamEvent) => void;
  /** Returns true when `onStepDelta` already forwarded streamed text to `execution.delta` (optionally for a specific stepId). */
  hasStreamedToExecution?: (stepId?: string) => boolean;
}

export interface StepRuntimeEntry {
  state: FlowStepExecutionState;
  seq: number;
  iterations: number;
  /** Cumulative billing from earlier loop iterations preserved outside reset pending state. */
  priorUsage?: FlowStepUsageSummary;
  priorModelCalls?: number;
}

export type StepExecutionOutcome = {
  status: 'succeeded' | 'failed' | 'cancelled';
  output?: string;
  typedAnswer?: FlowAnswerRecord;
  branch?: FlowBranch;
  error?: string;
  childRunId?: string;
  mapProgress?: FlowMapProgress;
};

export function isCancellationCode(code: string | undefined): boolean {
  return code === 'EXECUTION_CANCELLED' || code === 'RUN_CANCELLED';
}

/**
 * Returns true only when the parent DAG run itself has been aborted.
 */
export function isCancellationError(_err: unknown, signal: AbortSignal): boolean {
  return signal.aborted;
}
