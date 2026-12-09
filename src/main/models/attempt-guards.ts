import { HostError, type Data, type Run, type Store, type ToolDefinition } from '../../shared/host';
import type { OutputLimitDetails } from '../../shared/models/output-limit';
import { STORE_TABLES } from '../../shared/store-tables';
import {
  appendWrapUpNoticeToToolOutput,
  EffectTracker,
  type EffectSummary,
  type RuntimeHarnessKind,
  type RuntimeObservationEvent,
} from './runtime-events';
import { resolveToolEffectClass, type ToolEffectClass } from './tool-effect';
import { ToolLoopGuard } from './tool-loop-guard';
import { ToolLoopMonitor, type HardToolLoopVerdict, type ToolLoopReviewer } from './tool-loop-monitor';
import {
  createAuxiliaryToolLoopReviewer,
  hasAuxiliaryReviewerConfigured,
  type AuxiliaryToolLoopReviewerDeps,
} from './tool-loop-reviewer';
import { TurnStallWatchdog, type TurnStallSnapshot } from './turn-stall-watchdog';
import { WrapUpNudgeController, type WrapUpNudgeOptions } from './wrap-up-nudge';

export interface AttemptGuardsOptions {
  readonly baseSignal: AbortSignal;
  readonly sessionId: string;
  readonly modelId: string;
  readonly harnessKind?: RuntimeHarnessKind;
  readonly userGoal?: string;
  readonly tools: readonly ToolDefinition[];
  readonly readOnlySafeMcpTools?: ReadonlySet<string>;
  readonly reviewer?: ToolLoopReviewer;
  readonly reviewerDeps?: AuxiliaryToolLoopReviewerDeps;
  readonly turnStallMs?: number;
  readonly isWaitingOnInteraction?: () => boolean;
  readonly store?: Store;
  readonly runId?: string;
  /** Enable cross-harness Soft/Final wrap-up notices (defaults to true for non-Pi harnesses). */
  readonly enableCrossHarnessWrapUp?: boolean;
  readonly wrapUpOptions?: WrapUpNudgeOptions;
  /** Optional steer callback used when a pure native-tool marathon crosses Soft/Final budget. */
  readonly onWrapUpSteer?: (prompt: string) => void;
  readonly now?: () => number;
}

export interface AttemptGuards {
  readonly signal: AbortSignal;
  readonly abortError: () => HostError | undefined;
  readonly outputLimitDetails: () => OutputLimitDetails | undefined;
  readonly effectSummary: () => EffectSummary;
  noteActivity(eventType: string): void;
  onAssistantText(text: string): void;
  onToolStart(callId: string, toolName: string, input: Data, effectClass?: ToolEffectClass): void;
  onToolFinish(callId: string, output: unknown, isError: boolean): unknown;
  onRuntimeEvent(event: RuntimeObservationEvent): void;
  holdForInteraction(): () => void;
  dispose(): void;
}

const MAX_TOOL_OUTPUT_GUARD_CHARS = 32_000;
const LOOP_STOP_DRAIN_TIMEOUT_MS = 15_000;
const CODEX_BURST_REPEAT_GAP_MS = 2_000;
const MAX_LOOP_MONITOR_SCOPES = 32;
const ROOT_SCOPE_ID = '__root__';

interface ScopeLoopState {
  readonly monitor: ToolLoopMonitor;
  readonly activeCallIds: Set<string>;
  readonly callBatchById: Map<string, string>;
  waveBatchSeq: number;
}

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
 * Coordinates the product-level `TurnStallWatchdog` (45m inactivity safety net),
 * scoped two-tier `ToolLoopMonitor` (root + subagents), unified `EffectTracker`
 * (covering both host-bridged `input.callTool` and CLI-native tools with strict
 * zero-double-counting deduplication), and cross-harness Soft/Final wrap-up nudges.
 */
export function createAttemptGuards(options: AttemptGuardsOptions): AttemptGuards {
  const harnessKind = options.harnessKind ?? 'pi';
  const controller = new AbortController();
  const effectTracker = new EffectTracker();
  const bridgedCallIds = new Set<string>();
  const nativeCallEffectById = new Map<string, ToolEffectClass>();
  const nativeCallScopeById = new Map<string, string>();
  const allActiveCallIds = new Set<string>();
  let triggeredError: HostError | undefined;
  let observedOutputLimit: OutputLimitDetails | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;

  // Cross-harness Soft/Final wrap-up wave tracking (non-Pi harnesses; Pi owns its proxy controller).
  const wrapUpEnabled = options.enableCrossHarnessWrapUp ?? harnessKind !== 'pi';
  const wrapUpController = wrapUpEnabled ? new WrapUpNudgeController(options.wrapUpOptions) : undefined;
  let currentWaveBridgedIds: string[] = [];
  let currentWaveNativeIds: string[] = [];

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
    if (allActiveCallIds.size === 0) {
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

  const resolvedReviewer =
    options.reviewer ??
    (options.reviewerDeps && hasAuxiliaryReviewerConfigured(options.reviewerDeps.store)
      ? createAuxiliaryToolLoopReviewer(options.reviewerDeps)
      : undefined);

  const sharedReviewBudget = { used: 0 };
  const scopes = new Map<string, ScopeLoopState>();

  const createScopeState = (scopeId: string): ScopeLoopState => {
    const isChildScope = scopeId !== ROOT_SCOPE_ID;
    const guard = new ToolLoopGuard({
      ...(harnessKind === 'codex' ? { burstRepeatGapMs: CODEX_BURST_REPEAT_GAP_MS } : {}),
      ...(options.now ? { now: options.now } : {}),
      isReadOnlyTool: (toolName, input) => {
        const nativeEffect = nativeCallEffectById.get(toolName);
        if (nativeEffect !== undefined) return nativeEffect === 'readonly';
        const def = options.tools.find((t) => t.name === toolName);
        const dataInput = input && typeof input === 'object' && !Array.isArray(input) ? (input as Data) : undefined;
        return (
          resolveToolEffectClass(def, toolName, dataInput, options.tools, options.readOnlySafeMcpTools) === 'readonly'
        );
      },
    });
    const monitor = new ToolLoopMonitor(guard, {
      reviewer: resolvedReviewer,
      reviewBudget: sharedReviewBudget,
      context: () => ({
        sessionId: options.sessionId,
        modelId: options.modelId,
        ...(options.userGoal ? { userGoal: options.userGoal } : {}),
      }),
      onReviewedStop: onLoopStop,
    });
    const state: ScopeLoopState = {
      monitor,
      activeCallIds: new Set(),
      callBatchById: new Map(),
      waveBatchSeq: 0,
    };
    if (isChildScope && scopes.size >= MAX_LOOP_MONITOR_SCOPES) {
      for (const [key, oldState] of scopes.entries()) {
        if (key !== ROOT_SCOPE_ID) {
          oldState.monitor.dispose();
          scopes.delete(key);
          break;
        }
      }
    }
    scopes.set(scopeId, state);
    return state;
  };

  const getScopeState = (rawScopeId?: string): ScopeLoopState => {
    const scopeId = rawScopeId?.trim() || ROOT_SCOPE_ID;
    const existing = scopes.get(scopeId);
    if (existing) return existing;
    return createScopeState(scopeId);
  };

  // Pre-create root scope so assistant text events attach immediately.
  createScopeState(ROOT_SCOPE_ID);
  watchdog.arm();

  const signal = AbortSignal.any([options.baseSignal, controller.signal]);

  const recordToolStartInScope = (scopeId: string, callId: string, toolName: string, input: Data): void => {
    const state = getScopeState(scopeId);
    if (state.activeCallIds.size === 0) {
      state.waveBatchSeq += 1;
    }
    state.activeCallIds.add(callId);
    allActiveCallIds.add(callId);
    state.callBatchById.set(callId, `wave:${state.waveBatchSeq}`);
    watchdog.trackActiveTool(callId, toolName);
    state.monitor.onToolUse(callId, toolName, input);
  };

  const recordToolFinishInScope = (scopeId: string, callId: string, output: unknown, isError: boolean): void => {
    const state = getScopeState(scopeId);
    const batchId = state.callBatchById.get(callId);
    state.callBatchById.delete(callId);
    state.activeCallIds.delete(callId);
    allActiveCallIds.delete(callId);
    watchdog.untrackActiveTool(callId);
    const verdict = state.monitor.onToolResult(callId, serializeToolOutputForGuard(output), isError, batchId);
    if (verdict.kind === 'hard') {
      // For nested child subagent scopes, require `final` before terminating the entire root turn
      // unless an async reviewer explicitly confirmed STOP (handled via `onReviewedStop`).
      if (scopeId === ROOT_SCOPE_ID || verdict.final) {
        onLoopStop(verdict);
      }
    }
    if (triggeredError && allActiveCallIds.size === 0) {
      triggerAbortNow(triggeredError);
    }
  };

  return {
    signal,
    abortError: () => triggeredError,
    outputLimitDetails: () => observedOutputLimit,
    effectSummary: () => effectTracker.summary(),
    noteActivity(eventType: string) {
      watchdog.noteActivity(eventType);
    },
    onAssistantText(text: string) {
      watchdog.noteActivity('delta');
      getScopeState(ROOT_SCOPE_ID).monitor.onAssistantText(text);
    },
    onToolStart(callId: string, toolName: string, input: Data, effectClass?: ToolEffectClass) {
      bridgedCallIds.add(callId);
      const resolvedEffect =
        effectClass ??
        resolveToolEffectClass(
          options.tools.find((t) => t.name === toolName),
          toolName,
          input,
          options.tools,
          options.readOnlySafeMcpTools,
        );
      effectTracker.start(callId, resolvedEffect);
      if (wrapUpController) {
        currentWaveBridgedIds.push(callId);
      }
      const unwrapped = unwrapDeferredToolCall(toolName, input);
      recordToolStartInScope(ROOT_SCOPE_ID, callId, unwrapped.name, unwrapped.input);
    },
    onToolFinish(callId: string, output: unknown, isError: boolean): unknown {
      effectTracker.finish(callId);
      recordToolFinishInScope(ROOT_SCOPE_ID, callId, output, isError);
      if (!wrapUpController || triggeredError || isError) {
        if (allActiveCallIds.size === 0) {
          currentWaveBridgedIds = [];
          currentWaveNativeIds = [];
        }
        return output;
      }
      if (allActiveCallIds.size === 0 && currentWaveBridgedIds.length > 0) {
        const waveIds = [...currentWaveBridgedIds, ...currentWaveNativeIds];
        currentWaveBridgedIds = [];
        currentWaveNativeIds = [];
        const tier = wrapUpController.observeWave(waveIds);
        if (tier) {
          const note =
            wrapUpController.getLockedNote(waveIds[waveIds.length - 1]!) ?? wrapUpController.getLockedNote(callId);
          if (note) {
            return appendWrapUpNoticeToToolOutput(output, note);
          }
        }
      }
      return output;
    },
    onRuntimeEvent(event: RuntimeObservationEvent) {
      if (event.kind === 'activity') {
        watchdog.noteActivity(event.source);
        return;
      }
      if (event.kind === 'compaction') {
        watchdog.noteActivity(`compaction_${event.phase}`);
        return;
      }
      if (event.kind === 'output_limit') {
        if (event.details) observedOutputLimit = event.details;
        watchdog.noteActivity('output_limit');
        return;
      }
      if (event.kind === 'native_tool_start') {
        watchdog.noteActivity('native_tool_start');
        if (event.isBridged === true) {
          bridgedCallIds.add(event.callId);
          return;
        }
        if (bridgedCallIds.has(event.callId)) {
          return;
        }
        const scopeId = event.scopeId?.trim() || ROOT_SCOPE_ID;
        nativeCallScopeById.set(event.callId, scopeId);
        nativeCallEffectById.set(event.toolName, event.effectClass);
        effectTracker.start(event.callId, event.effectClass);
        if (wrapUpController && scopeId === ROOT_SCOPE_ID) {
          currentWaveNativeIds.push(event.callId);
        }
        recordToolStartInScope(scopeId, event.callId, event.toolName, event.input ?? {});
        return;
      }
      if (event.kind === 'native_tool_end') {
        watchdog.noteActivity('native_tool_end');
        if (event.isBridged === true || bridgedCallIds.has(event.callId)) {
          return;
        }
        const scopeId = event.scopeId?.trim() || nativeCallScopeById.get(event.callId) || ROOT_SCOPE_ID;
        nativeCallScopeById.delete(event.callId);
        effectTracker.finish(event.callId);
        recordToolFinishInScope(scopeId, event.callId, event.output, event.isError === true);
        if (
          wrapUpController &&
          !triggeredError &&
          allActiveCallIds.size === 0 &&
          currentWaveBridgedIds.length === 0 &&
          currentWaveNativeIds.length > 0
        ) {
          const waveIds = [...currentWaveNativeIds];
          currentWaveNativeIds = [];
          const tier = wrapUpController.observeWave(waveIds);
          if (tier && options.onWrapUpSteer) {
            const note = wrapUpController.getLockedNote(waveIds[waveIds.length - 1]!);
            if (note) options.onWrapUpSteer(note.trim());
          }
        }
      }
    },
    holdForInteraction() {
      return watchdog.hold();
    },
    dispose() {
      clearDrainTimer();
      allActiveCallIds.clear();
      bridgedCallIds.clear();
      nativeCallEffectById.clear();
      nativeCallScopeById.clear();
      currentWaveBridgedIds = [];
      currentWaveNativeIds = [];
      for (const state of scopes.values()) {
        state.activeCallIds.clear();
        state.callBatchById.clear();
        state.monitor.dispose();
      }
      scopes.clear();
      watchdog.dispose();
    },
  };
}
