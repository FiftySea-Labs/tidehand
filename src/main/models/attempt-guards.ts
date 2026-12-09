import { HostError, type Data, type ToolDefinition } from '../../shared/host';
import { resolveToolEffectClass } from './tool-effect';
import { ToolLoopGuard } from './tool-loop-guard';
import { ToolLoopMonitor, type HardToolLoopVerdict, type ToolLoopReviewer } from './tool-loop-monitor';
import { TurnStallWatchdog, type TurnStallSnapshot } from './turn-stall-watchdog';

export interface AttemptGuardsOptions {
  readonly baseSignal: AbortSignal;
  readonly sessionId: string;
  readonly modelId: string;
  readonly userGoal?: string;
  readonly tools: readonly ToolDefinition[];
  readonly readOnlySafeMcpTools?: ReadonlySet<string>;
  readonly reviewer?: ToolLoopReviewer;
  readonly turnStallMs?: number;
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

  const triggerAbort = (err: HostError) => {
    if (triggeredError) return;
    triggeredError = err;
    controller.abort(err);
  };

  const onStall = (snapshot: TurnStallSnapshot) => {
    triggerAbort(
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
    triggerAbort(
      new HostError('MODEL_TOOL_LOOP_DETECTED', {
        toolLoop: {
          kind: verdict.reason,
          count: verdict.count,
          toolName: verdict.toolName,
        },
      }),
    );
  };

  const watchdog = new TurnStallWatchdog({
    ...(options.turnStallMs !== undefined ? { turnStallMs: options.turnStallMs } : {}),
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

  const monitor = new ToolLoopMonitor(guard, {
    reviewer: options.reviewer,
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
      watchdog.trackActiveTool(callId, toolName);
      monitor.onToolUse(callId, toolName, input);
    },
    onToolFinish(callId: string, output: unknown, isError: boolean) {
      watchdog.untrackActiveTool(callId);
      const verdict = monitor.onToolResult(callId, serializeToolOutputForGuard(output), isError);
      if (verdict.kind === 'hard') {
        onLoopStop(verdict);
      }
    },
    holdForInteraction() {
      return watchdog.hold();
    },
    dispose() {
      watchdog.dispose();
      monitor.dispose();
    },
  };
}
