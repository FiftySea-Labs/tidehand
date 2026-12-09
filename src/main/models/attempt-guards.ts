import { HostError, type Data, type Run, type Store, type ToolDefinition } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { resolveToolEffectClass } from './tool-effect';
import { ToolLoopGuard } from './tool-loop-guard';
import { ToolLoopMonitor, type HardToolLoopVerdict, type ToolLoopReviewer } from './tool-loop-monitor';
import {
  createAuxiliaryToolLoopReviewer,
  hasAuxiliaryReviewerConfigured,
  type AuxiliaryToolLoopReviewerDeps,
} from './tool-loop-reviewer';
import { TurnStallWatchdog, type TurnStallSnapshot } from './turn-stall-watchdog';

export interface AttemptGuardsOptions {
  readonly baseSignal: AbortSignal;
  readonly sessionId: string;
  readonly modelId: string;
  readonly userGoal?: string;
  readonly tools: readonly ToolDefinition[];
  readonly readOnlySafeMcpTools?: ReadonlySet<string>;
  readonly reviewer?: ToolLoopReviewer;
  readonly reviewerDeps?: AuxiliaryToolLoopReviewerDeps;
  readonly turnStallMs?: number;
  readonly isWaitingOnInteraction?: () => boolean;
  readonly store?: Store;
  readonly runId?: string;
}

export interface AttemptGuards {
  readonly signal: AbortSignal;
  readonly abortError: () => HostError | undefined;
  noteActivity(eventType: string): void;
  onAssistantText(text: string): void;
  onToolStart(callId: string, toolName: string, input: Data): void;
  onToolFinish(callId: string, output: unknown, isError: boolean): void;
  holdForInteraction(): () => void;
  dispose(): void;
}

const MAX_TOOL_OUTPUT_GUARD_CHARS = 32_000;
const LOOP_STOP_DRAIN_TIMEOUT_MS = 15_000;

function unwrapDeferredToolCall(toolName: string, input: Data): { name: string; input: Data } {
  if (toolName !== 'tool_call') return { name: toolName, input };
  const nestedName =
    typeof input.name === 'string' && input.name.trim()
      ? input.name.trim()
      : typeof input.tool === 'string' && input.tool.trim()
        ? input.tool.trim()
        : undefined;
  if (!nestedName) return { name: toolName, input };
  const rawArgs = input.arguments ?? input.args;
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return { name: nestedName, input: rawArgs as Data };
  }
  if (typeof rawArgs === 'string') {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { name: nestedName, input: parsed as Data };
      }
    } catch {
      return { name: nestedName, input: { rawArguments: rawArgs } };
    }
  }
  return { name: nestedName, input: {} };
}

function serializeToolOutputForGuard(output: unknown): string | null {
  if (output === undefined || output === null) return '';
  if (typeof output === 'string') {
    return output.length > MAX_TOOL_OUTPUT_GUARD_CHARS ? null : output;
  }
  try {
    const serialized = JSON.stringify(output);
    if (typeof serialized !== 'string' || serialized.length > MAX_TOOL_OUTPUT_GUARD_CHARS) return null;
    return serialized;
  } catch {
    return null;
  }
}

/**
 * Coordinates the product-level `TurnStallWatchdog` (45m inactivity safety net) and
 * two-tier `ToolLoopMonitor` for a single model dispatch attempt, translating any
 * stall or confirmed tool loop into a deterministic abort error (`MODEL_TURN_STALL_TIMEOUT`
 * or `MODEL_TOOL_LOOP_DETECTED`) while pausing cleanly during human approvals.
 */
export function createAttemptGuards(options: AttemptGuardsOptions): AttemptGuards {
  const controller = new AbortController();
  let triggeredError: HostError | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  const activeCallIds = new Set<string>();
  const callBatchById = new Map<string, string>();
  let waveBatchSeq = 0;

  const clearDrainTimer = () => {
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = undefined;
    }
  };

  const triggerAbortNow = (err: HostError) => {
    clearDrainTimer();
    if (!triggeredError) triggeredError = err;
    if (!controller.signal.aborted) {
      controller.abort(triggeredError);
    }
  };

  const triggerLoopStop = (err: HostError) => {
    if (!triggeredError) triggeredError = err;
    if (activeCallIds.size === 0) {
      triggerAbortNow(triggeredError);
      return;
    }
    // Let sibling in-flight calls in the current tool batch settle before aborting so
    // non-read-only siblings do not force a false `EXECUTION_UNKNOWN` classification.
    if (!drainTimer) {
      drainTimer = setTimeout(() => {
        drainTimer = undefined;
        if (triggeredError) triggerAbortNow(triggeredError);
      }, LOOP_STOP_DRAIN_TIMEOUT_MS);
      drainTimer.unref?.();
    }
  };

  const onStall = (snapshot: TurnStallSnapshot) => {
    triggerAbortNow(
      new HostError('MODEL_TURN_STALL_TIMEOUT', {
        timeoutKind: 'stall',
        timeoutMs: snapshot.turnStallMs,
        lastEventType: snapshot.lastEventType,
        ...(snapshot.msSinceLastEvent !== null ? { msSinceLastEvent: snapshot.msSinceLastEvent } : {}),
        ...(snapshot.activeTools.length > 0 ? { activeTools: snapshot.activeTools } : {}),
      }),
    );
  };

  const onLoopStop = (verdict: HardToolLoopVerdict) => {
    triggerLoopStop(
      new HostError('MODEL_TOOL_LOOP_DETECTED', {
        toolLoop: {
          kind: verdict.reason,
          count: verdict.count,
          toolName: verdict.toolName,
        },
      }),
    );
  };

  const isPaused =
    options.isWaitingOnInteraction ??
    (options.store && options.runId
      ? () => {
          const status = options.store?.get<Run>(STORE_TABLES.runs, options.runId!)?.status;
          return status === 'waiting_approval' || status === 'waiting_input';
        }
      : undefined);

  const watchdog = new TurnStallWatchdog({
    ...(options.turnStallMs !== undefined ? { turnStallMs: options.turnStallMs } : {}),
    ...(isPaused ? { isPaused } : {}),
    onStall,
  });

  const guard = new ToolLoopGuard({
    isReadOnlyTool: (toolName, input) => {
      const def = options.tools.find((t) => t.name === toolName);
      const dataInput = input && typeof input === 'object' && !Array.isArray(input) ? (input as Data) : undefined;
      return (
        resolveToolEffectClass(def, toolName, dataInput, options.tools, options.readOnlySafeMcpTools) === 'readonly'
      );
    },
  });

  const resolvedReviewer =
    options.reviewer ??
    (options.reviewerDeps && hasAuxiliaryReviewerConfigured(options.reviewerDeps.store)
      ? createAuxiliaryToolLoopReviewer(options.reviewerDeps)
      : undefined);

  const monitor = new ToolLoopMonitor(guard, {
    reviewer: resolvedReviewer,
    context: () => ({
      sessionId: options.sessionId,
      modelId: options.modelId,
      ...(options.userGoal ? { userGoal: options.userGoal } : {}),
    }),
    onReviewedStop: onLoopStop,
  });

  watchdog.arm();

  const signal = AbortSignal.any([options.baseSignal, controller.signal]);

  return {
    signal,
    abortError: () => triggeredError,
    noteActivity(eventType: string) {
      watchdog.noteActivity(eventType);
    },
    onAssistantText(text: string) {
      watchdog.noteActivity('delta');
      monitor.onAssistantText(text);
    },
    onToolStart(callId: string, toolName: string, input: Data) {
      if (activeCallIds.size === 0) {
        waveBatchSeq += 1;
      }
      activeCallIds.add(callId);
      callBatchById.set(callId, `wave:${waveBatchSeq}`);
      const unwrapped = unwrapDeferredToolCall(toolName, input);
      watchdog.trackActiveTool(callId, unwrapped.name);
      monitor.onToolUse(callId, unwrapped.name, unwrapped.input);
    },
    onToolFinish(callId: string, output: unknown, isError: boolean) {
      const batchId = callBatchById.get(callId);
      callBatchById.delete(callId);
      activeCallIds.delete(callId);
      watchdog.untrackActiveTool(callId);
      const verdict = monitor.onToolResult(callId, serializeToolOutputForGuard(output), isError, batchId);
      if (verdict.kind === 'hard') {
        onLoopStop(verdict);
      }
      if (triggeredError && activeCallIds.size === 0) {
        triggerAbortNow(triggeredError);
      }
    },
    holdForInteraction() {
      return watchdog.hold();
    },
    dispose() {
      clearDrainTimer();
      activeCallIds.clear();
      callBatchById.clear();
      watchdog.dispose();
      monitor.dispose();
    },
  };
}
