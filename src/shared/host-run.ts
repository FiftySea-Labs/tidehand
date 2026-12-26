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
