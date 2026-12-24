import { HostError, type Data, type Run, type Store, type ToolDefinition } from '../../shared/host';
import type { OutputLimitDetails } from '../../shared/models/output-limit';
import { STORE_TABLES } from '../../shared/store-tables';
import { isPostIntentToolError } from '../../shared/tool-errors';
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
  /** Returns whether a live steer channel is currently ready for pure native-tool wrap-up. */
  readonly canWrapUpSteer?: () => boolean;
  /** Optional steer callback used when a pure native-tool marathon crosses Soft/Final budget. */
  readonly onWrapUpSteer?: (prompt: string) => Promise<boolean> | boolean | undefined;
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
  onToolFinish(callId: string, output: unknown, isError: boolean, options?: { readonly unexecuted?: boolean }): unknown;
  onRuntimeEvent(event: RuntimeObservationEvent): void;
  holdForInteraction(): () => void;
  dispose(): void;
}

const MAX_TOOL_OUTPUT_GUARD_CHARS = 32_000;

/**
 * HostError codes guaranteed to be thrown strictly BEFORE `receipt.markIntent()` / external
 * side-effect execution (schema validation, input bounds, policy/ACL/URL/Vault preflight, or
 * approval denial). Runtime errors after execution remain strictly fail-closed.
 */
const PROVEN_PRE_EXECUTION_TOOL_ERROR_CODES = new Set([
  'INVALID_TOOL_ARGUMENTS',
  'MCP_INVALID_TOOL_INPUT',
  'INVALID_TOOL_INPUT',
  'TOOL_NOT_AVAILABLE',
  'MODEL_TOOL_DENIED',
  'PLAN_MODE_READ_ONLY',
  'PROACTIVE_READ_ONLY_BLOCKED',
  'SENSITIVE_PATH_BLOCKED',
  'VAULT_ACCESS_DENIED',
  'WEB_URL_INVALID',
  'WEB_URL_BLOCKED',
  'SETTINGS_SECRET_FIELD_FORBIDDEN',
  'TOOL_APPROVAL_DENIED',
  'TOOL_GRANT_CHANGED',
]);

export function isProvenPreExecutionToolError(error: unknown): boolean {
  if (isPostIntentToolError(error)) return false;
  return error instanceof HostError && PROVEN_PRE_EXECUTION_TOOL_ERROR_CODES.has(error.code);
}
const LOOP_STOP_DRAIN_TIMEOUT_MS = 15_000;
const CODEX_BURST_REPEAT_GAP_MS = 2_000;
const SAME_TURN_WAVE_COALESCE_MS = 250;
const MAX_SOFT_WAVE_SPAN_MS = 1_500;
const MAX_SOFT_WAVE_BURSTS = 8;
const MAX_LOOP_MONITOR_SCOPES = 32;
const ROOT_SCOPE_ID = '__root__';
const NATIVE_ROOT_SCOPE_ID = '__native_root__';

interface ScopeLoopState {
  readonly monitor: ToolLoopMonitor;
  readonly activeCallIds: Set<string>;
  readonly callBatchById: Map<string, string>;
  waveBatchSeq: number;
  modelTurnSeq: number;
  turnBoundaryDriven: boolean;
  softTurnBoundaryDriven: boolean;
  pendingWaveAdvance: boolean;
  lastWaveEndedAt: number | null;
  waveFirstEndedAt: number | null;
  waveCoalescedBursts: number;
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
 * scoped two-tier `ToolLoopMonitor` (root bridged, native root, and child subagents),
 * unified `EffectTracker` (covering both host-bridged `input.callTool` and CLI-native
 * tools with zero-double-counting deduplication), and cross-harness Soft/Final wrap-up.
 */
export function createAttemptGuards(options: AttemptGuardsOptions): AttemptGuards {
  const harnessKind = options.harnessKind ?? 'pi';
  const controller = new AbortController();
  const effectTracker = new EffectTracker();
  const bridgedCallIds = new Set<string>();
  const nativeBridgedCallIds = new Set<string>();
  const nativeCallScopeById = new Map<string, string>();
  const allActiveCallIds = new Set<string>();
  let pendingNativeEffect: ToolEffectClass | undefined;
  let triggeredError: HostError | undefined;
  let observedOutputLimit: OutputLimitDetails | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;

  // Cross-harness Soft/Final wrap-up wave tracking (non-Pi harnesses; Pi owns its proxy controller).
  const wrapUpEnabled = options.enableCrossHarnessWrapUp ?? harnessKind !== 'pi';
  const wrapUpController = wrapUpEnabled ? new WrapUpNudgeController(options.wrapUpOptions) : undefined;
  let currentWaveBridgedIds: string[] = [];
  let currentWaveNativeIds: string[] = [];
  let wrapUpSteerInFlight = false;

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

  const now = options.now ?? (() => Date.now());
  const sharedReviewBudget = { used: 0 };
  const scopes = new Map<string, ScopeLoopState>();
  let rootTurnBoundaryDriven = false;
  let rootSoftTurnBoundaryDriven = harnessKind === 'acp';
  let rootModelTurnSeq = 0;

  const isPinnedScope = (id: string): boolean => id === ROOT_SCOPE_ID || id === NATIVE_ROOT_SCOPE_ID;

  const createScopeState = (scopeId: string): ScopeLoopState => {
    const isNativeScope = scopeId !== ROOT_SCOPE_ID;
    const disableNativeContract = isNativeScope && (harnessKind === 'codex' || harnessKind === 'acp');
    const enableCodexBurstFilter = isNativeScope && harnessKind === 'codex';
    const guard = new ToolLoopGuard({
      ...(enableCodexBurstFilter ? { burstRepeatGapMs: CODEX_BURST_REPEAT_GAP_MS } : {}),
      ...(disableNativeContract ? { contractConsecutiveLimit: Number.POSITIVE_INFINITY } : {}),
      ...(options.now ? { now: options.now } : {}),
      isReadOnlyTool: (toolName, input) => {
        if (pendingNativeEffect !== undefined) {
          return pendingNativeEffect === 'readonly';
        }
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
      modelTurnSeq: isPinnedScope(scopeId) ? rootModelTurnSeq : 0,
      turnBoundaryDriven: isPinnedScope(scopeId) ? rootTurnBoundaryDriven : false,
      softTurnBoundaryDriven: isPinnedScope(scopeId) ? rootSoftTurnBoundaryDriven : false,
      pendingWaveAdvance: false,
      lastWaveEndedAt: null,
      waveFirstEndedAt: null,
      waveCoalescedBursts: 0,
    };
    if (!isPinnedScope(scopeId) && scopes.size >= MAX_LOOP_MONITOR_SCOPES) {
      // Evict only the least-recently-used *idle* child scope so active subagents are never orphaned.
      for (const [key, oldState] of scopes.entries()) {
        if (!isPinnedScope(key) && oldState.activeCallIds.size === 0) {
          oldState.monitor.dispose();
          scopes.delete(key);
          break;
        }
      }
    }
    scopes.set(scopeId, state);
    return state;
  };

  const getScopeState = (scopeId: string): ScopeLoopState => {
    const existing = scopes.get(scopeId);
    if (existing) {
      // Refresh LRU ordering for child scopes.
      if (!isPinnedScope(scopeId)) {
        scopes.delete(scopeId);
        scopes.set(scopeId, existing);
      }
      return existing;
    }
    return createScopeState(scopeId);
  };

  createScopeState(ROOT_SCOPE_ID);
  watchdog.arm();

  const signal = AbortSignal.any([options.baseSignal, controller.signal]);

  const recordToolStartInScope = (
    scopeId: string,
    callId: string,
    toolName: string,
    input: Data,
    nativeEffect?: ToolEffectClass,
  ): void => {
    const state = getScopeState(scopeId);
    if (state.activeCallIds.size === 0) {
      const nowMs = now();
      const canCoalesceSoftWave =
        state.waveBatchSeq > 0 &&
        state.softTurnBoundaryDriven &&
        !state.pendingWaveAdvance &&
        state.lastWaveEndedAt !== null &&
        state.waveFirstEndedAt !== null &&
        nowMs - state.lastWaveEndedAt < SAME_TURN_WAVE_COALESCE_MS &&
        nowMs - state.waveFirstEndedAt < MAX_SOFT_WAVE_SPAN_MS &&
        state.waveCoalescedBursts < MAX_SOFT_WAVE_BURSTS;
      if (canCoalesceSoftWave) {
        state.waveCoalescedBursts += 1;
      } else {
        state.waveBatchSeq += 1;
        state.waveFirstEndedAt = null;
        state.waveCoalescedBursts = 0;
      }
      state.pendingWaveAdvance = false;
    }
    state.activeCallIds.add(callId);
    allActiveCallIds.add(callId);
    const batchId = state.turnBoundaryDriven ? `turn:${state.modelTurnSeq}` : `wave:${state.waveBatchSeq}`;
    state.callBatchById.set(callId, batchId);
    watchdog.trackActiveTool(callId, toolName);
    pendingNativeEffect = nativeEffect;
    try {
      state.monitor.onToolUse(callId, toolName, input);
    } finally {
      pendingNativeEffect = undefined;
    }
  };

  const recordToolFinishInScope = (scopeId: string, callId: string, output: unknown, isError: boolean): void => {
    const state = getScopeState(scopeId);
    const batchId = state.callBatchById.get(callId);
    state.callBatchById.delete(callId);
    state.activeCallIds.delete(callId);
    if (state.activeCallIds.size === 0) {
      const endedMs = now();
      state.lastWaveEndedAt = endedMs;
      if (state.waveFirstEndedAt === null) {
        state.waveFirstEndedAt = endedMs;
      }
    }
    allActiveCallIds.delete(callId);
    watchdog.untrackActiveTool(callId);
    const verdict = state.monitor.onToolResult(callId, serializeToolOutputForGuard(output), isError, batchId);
    if (verdict.kind === 'hard') {
      // For nested child subagent scopes, require `final` before terminating the entire root turn
      // unless an async reviewer explicitly confirmed STOP (handled via `onReviewedStop`).
      if (isPinnedScope(scopeId) || verdict.final) {
        onLoopStop(verdict);
      }
    }
    if (triggeredError && allActiveCallIds.size === 0) {
      triggerAbortNow(triggeredError);
    }
  };

  const trySteerWrapUp = (tier: 'soft' | 'final', note: string): void => {
    if (!options.onWrapUpSteer || !wrapUpController || wrapUpSteerInFlight) return;
    wrapUpSteerInFlight = true;
    try {
      const result = options.onWrapUpSteer(note.trim());
      if (result && typeof (result as Promise<boolean>).then === 'function') {
        void (result as Promise<boolean>)
          .then(
            (accepted) => {
              if (accepted !== false) wrapUpController.markTierDelivered(tier);
            },
            () => {
              // Best-effort steer failure leaves tier pending for a subsequent wave.
            },
          )
          .finally(() => {
            wrapUpSteerInFlight = false;
          });
      } else {
        if (result !== false) wrapUpController.markTierDelivered(tier);
        wrapUpSteerInFlight = false;
      }
    } catch {
      wrapUpSteerInFlight = false;
    }
  };

  const flushCompletedWave = (tailOutput?: unknown, tailCanDecorate = false): unknown => {
    if (!wrapUpController || allActiveCallIds.size > 0) return tailOutput;
    const waveIds = [...currentWaveBridgedIds, ...currentWaveNativeIds];
    currentWaveBridgedIds = [];
    currentWaveNativeIds = [];
    if (triggeredError || waveIds.length === 0) return tailOutput;

    // Always advance wave/call progress unconditionally so waves without an immediate
    // delivery channel (e.g. non-steer ACP or JSON/error waves) still count toward budget.
    const pendingTier = wrapUpController.recordWaveProgress(waveIds.length);
    if (!pendingTier) return tailOutput;

    const note = wrapUpController.noteForTier(pendingTier);
    const tailCallId = waveIds[waveIds.length - 1]!;
    if (tailCanDecorate) {
      const decorated = appendWrapUpNoticeToToolOutput(tailOutput, note);
      if (decorated.applied) {
        wrapUpController.markTierDelivered(pendingTier, tailCallId);
        return decorated.value;
      }
    }

    const canSteer = Boolean(options.onWrapUpSteer) && (options.canWrapUpSteer ? options.canWrapUpSteer() : true);
    if (canSteer) {
      trySteerWrapUp(pendingTier, note);
    }
    return tailOutput;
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
      const nativeRoot = scopes.get(NATIVE_ROOT_SCOPE_ID);
      nativeRoot?.monitor.onAssistantText(text);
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
      effectTracker.start(callId, resolvedEffect, { deferCommitUntilFinish: true });
      if (wrapUpController) {
        currentWaveBridgedIds.push(callId);
      }
      const unwrapped = unwrapDeferredToolCall(toolName, input);
      recordToolStartInScope(ROOT_SCOPE_ID, callId, unwrapped.name, unwrapped.input);
    },
    onToolFinish(
      callId: string,
      output: unknown,
      isError: boolean,
      finishOptions?: { readonly unexecuted?: boolean },
    ): unknown {
      effectTracker.finish(callId, finishOptions);
      recordToolFinishInScope(ROOT_SCOPE_ID, callId, output, isError);
      return flushCompletedWave(output, !isError);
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
      if (event.kind === 'tool_preparing') {
        watchdog.noteActivity(event.active ? 'tool_preparing' : 'tool_preparing_end');
        return;
      }
      if (event.kind === 'output_limit') {
        if (event.details) observedOutputLimit = event.details;
        watchdog.noteActivity('output_limit');
        return;
      }
      if (event.kind === 'assistant_turn_start') {
        watchdog.noteActivity('assistant_turn_start');
        const root = getScopeState(ROOT_SCOPE_ID);
        const nativeRoot = scopes.get(NATIVE_ROOT_SCOPE_ID);
        if (event.authoritative === false) {
          rootSoftTurnBoundaryDriven = true;
          root.softTurnBoundaryDriven = true;
          root.pendingWaveAdvance = true;
          if (nativeRoot) {
            nativeRoot.softTurnBoundaryDriven = true;
            nativeRoot.pendingWaveAdvance = true;
          }
          return;
        }
        rootTurnBoundaryDriven = true;
        rootModelTurnSeq += 1;
        root.turnBoundaryDriven = true;
        root.modelTurnSeq = rootModelTurnSeq;
        if (nativeRoot) {
          nativeRoot.turnBoundaryDriven = true;
          nativeRoot.modelTurnSeq = rootModelTurnSeq;
        }
        return;
      }
      if (event.kind === 'native_tool_start') {
        watchdog.noteActivity('native_tool_start');
        if (event.isBridged === true) {
          nativeBridgedCallIds.add(event.callId);
          return;
        }
        // Only Codex shares the same item ID namespace between `input.callTool` and native items;
        // Claude/ACP HTTP MCP bridges mint independent integer JSON-RPC IDs (`"1"`, `"2"`).
        if (harnessKind === 'codex' && bridgedCallIds.has(event.callId)) {
          nativeBridgedCallIds.add(event.callId);
          return;
        }
        const rawScope = event.scopeId?.trim();
        const scopeId = rawScope || NATIVE_ROOT_SCOPE_ID;
        nativeCallScopeById.set(event.callId, scopeId);
        effectTracker.start(event.callId, event.effectClass);
        if (wrapUpController && scopeId === NATIVE_ROOT_SCOPE_ID) {
          currentWaveNativeIds.push(event.callId);
        }
        recordToolStartInScope(scopeId, event.callId, event.toolName, event.input ?? {}, event.effectClass);
        return;
      }
      if (event.kind === 'native_tool_end') {
        watchdog.noteActivity('native_tool_end');
        if (event.isBridged === true || nativeBridgedCallIds.has(event.callId)) {
          nativeBridgedCallIds.delete(event.callId);
          return;
        }
        const recordedScopeId = nativeCallScopeById.get(event.callId);
        if (!recordedScopeId) {
          // Orphan native_tool_end without a matching start: keep watchdog warm and never allocate a scope.
          return;
        }
        nativeCallScopeById.delete(event.callId);
        effectTracker.finish(event.callId);
        recordToolFinishInScope(recordedScopeId, event.callId, event.output, event.isError === true);
        flushCompletedWave(undefined, false);
      }
    },
    holdForInteraction() {
      return watchdog.hold();
    },
    dispose() {
      clearDrainTimer();
      allActiveCallIds.clear();
      bridgedCallIds.clear();
      nativeBridgedCallIds.clear();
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
