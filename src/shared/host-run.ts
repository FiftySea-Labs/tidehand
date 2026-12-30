import { isUnansweredReply, type DismissedBotReply } from '@tidehand/remote-protocol';
import type {
  Data,
  Item,
  RunErrorDetail,
  RunRequest,
  RunStatus,
  RunStepNote,
  RunTiming,
  RunUsage,
  SwitchOffer,
  ToolPreparingProgress,
  UiBlock,
} from './host-primitives';
import type { RunStepSubagentMeta } from './subagents';

export type RunWrapUpNudge = {
  tier: 'soft' | 'final';
  reason: 'elapsed' | 'effective_waves_and_elapsed' | 'effective_calls_and_elapsed' | 'hard_wave_cap' | 'hard_call_cap';
  effectiveWaves: number;
  rawWaves: number;
  effectiveCalls: number;
  rawCalls: number;
  elapsedMs: number;
};

export type RunStep = {
  id: string;
  kind: 'tool' | 'child_run' | 'memory';
  name: string;
  label: string;
  status: 'running' | 'confirmed' | 'failed' | 'unknown';
  startedAt: number;
  endedAt?: number;
  summary?: string;
  inputPreview?: string;
  outputPreview?: string;
  outputBytes?: number;
  outputTruncated?: boolean;
  error?: string;
  errorDetail?: string;
  subagent?: RunStepSubagentMeta;
};

export type Run = Item & {
  id: string;
  request: RunRequest;
  status: RunStatus;
  lastSeq: number;
  createdAt: number;
  queueOrder?: number;
  editLockedAt?: number;
  restorePaused?: boolean;
  restorePauseReason?: 'stale' | 'interrupted_predecessor';
  /** User-toggled single-item queue pause; skipped by pump() until explicitly resumed. */
  userPaused?: boolean;
  userPausedAt?: number;
  startedAt?: number;
  endedAt?: number;
  text: string;
  reasoning?: string;
  /** True when `runs.list` (`projection: 'chat'`) returned a truncated settled reasoning prefix; full text loads via `runs.get`. */
  reasoningTruncated?: boolean;
  steps?: RunStep[];
  /** Monotonic total tool/child step count for this run, unaffected by the bounded `steps` window. */
  totalStepCount?: number;
  stepNotes?: RunStepNote[];
  uiBlocks?: UiBlock[];
  steeredInputs?: Array<{ id: string; text: string; createdAt: number }>;
  /** Populated on a queued placeholder run that was promoted/steered into an active run. */
  steeredIntoRunId?: string;
  usage?: RunUsage;
  timing?: RunTiming;
  error?: string;
  errorDetail?: RunErrorDetail;
  errorDismissed?: boolean;
  modelRetryAt?: number;
  /** Runtime pacing advisories injected during extended multi-wave runs. */
  wrapUpNudges?: RunWrapUpNudge[];
  /** Ephemeral live indicator while a slow streaming tool call is still generating parameters. */
  toolPreparing?: ToolPreparingProgress;
  needsVerification?: boolean;
  actualModel?: Data;
  switchOffer?: SwitchOffer;
  result?: Data;
};

export type RunEvent = { runId: string; seq: number; type: string; payload: Data };

/**
 * Returns true for a cancelled queued placeholder run whose message was promoted/steered
 * into an active turn (covering both current `steeredIntoRunId` records and legacy
 * persisted `error: 'STEERED_INTO_ACTIVE'` records).
 */
export function isSupersededSteerRun(
  run: { status?: unknown; error?: unknown; steeredIntoRunId?: unknown } | undefined | null,
): boolean {
  if (run?.status !== 'cancelled') return false;
  return (
    (typeof run.steeredIntoRunId === 'string' && run.steeredIntoRunId.length > 0) || run.error === 'STEERED_INTO_ACTIVE'
  );
}

/**
 * Returns true strictly when a terminal run represents a visible turn failure or interruption
 * that should render an inline error card (never cancelled/steered placeholder runs).
 */
export function isFailedDisplayRun(
  run: { status?: unknown; error?: unknown; errorDismissed?: unknown; steeredIntoRunId?: unknown } | undefined | null,
): boolean {
  if (!run || run.errorDismissed === true || isSupersededSteerRun(run)) return false;
  return (
    (run.status === 'failed' || run.status === 'interrupted') && typeof run.error === 'string' && run.error.length > 0
  );
}

/** A session-scoped runs.list is newest first. Never skip a newer visible turn to revive an old error. */
export function findUnansweredSessionRun(
  runs: readonly Run[],
  botId: string,
  sessionId: string,
  tail: { id: string; role: string; runId?: string },
): Run | undefined {
  const newest = runs.find((run) => {
    const req = run?.request;
    if (req?.executor?.kind !== 'bot' || req.executor.id !== botId || req.target?.sessionId !== sessionId) return false;
    if (isSupersededSteerRun(run) || req.origin?.ephemeralSubagent === true) return false;
    const mode = req.origin?.kind ?? req.input?.mode;
    return req.trigger !== 'proactive' || (mode !== 'heartbeat_bootstrap' && mode !== 'loop_capture');
  });
  if (newest?.request.trigger !== 'bot_message' || newest.request.origin?.delegationWakeup === true) return;
  const id = newest.request.input?.messageId;
  return isUnansweredReply({ runId: newest.id, userMessageId: typeof id === 'string' ? id : undefined }, tail)
    ? newest
    : undefined;
}

/** Preserve just the identity and state of an acknowledged interactive failure. */
export function dismissedBotReply(run: Run | undefined, localDismissal?: string | null): DismissedBotReply | undefined {
  if (
    !run ||
    (!run.errorDismissed && localDismissal !== run.id) ||
    (run.status !== 'failed' && run.status !== 'interrupted') ||
    !run.error ||
    run.request.trigger !== 'bot_message' ||
    run.request.origin?.delegationWakeup === true
  )
    return undefined;
  const messageId = run.request.input?.messageId;
  return {
    runId: run.id,
    status: run.status,
    error: /^[A-Z][A-Z0-9_]{0,127}$/.test(run.error) ? run.error : 'EXECUTION_FAILED',
    ...(typeof messageId === 'string' ? { userMessageId: messageId } : {}),
    triggerKind: 'bot_message',
    errorDismissed: true,
  };
}

export interface Runs {
  start(request: RunRequest): Run;
  get(runId: string): Run | undefined;
  events(runId: string, afterSeq: number, limit?: number): RunEvent[];
  wait(runId: string, signal?: AbortSignal): Promise<Run>;
  cancel(runId: string): Run;
  resumePausedQueue?(runId: string): Run;
  liveSessionUsage?(
    botId: string,
    sessionId: string,
  ): { runId: string; usage: RunUsage; principalId?: string } | undefined;
  /** Read-only lookup of strictly in-memory active `tool_preparing` state for a running run. */
  getActiveToolPreparing?(runId: string): ToolPreparingProgress | undefined;
  settleBotApprovalsOnTrustedUpgrade?(botId: string): number;
  settleFlowApprovalsOnTrustedUpgrade?(flowId: string): number;
}
