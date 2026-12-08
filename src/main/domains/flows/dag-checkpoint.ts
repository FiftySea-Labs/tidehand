/**
 * Durable SQLite checkpoint persistence and strict step-reuse hydration helpers
 * for the host-driven Flow DAG execution engine.
 *
 * Checkpoints are written onto `run.result.dagCheckpoint` after each completed
 * step wave (always after live `stepResults` flushes) so mid-flight crashes or
 * step failures preserve already-succeeded waves without bloating SQLite rows.
 */

import type { FlowStepExecutionState } from '../../../shared/flow-graph';
import type { Data, Execution, Run, Runs, RunUsage, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { digest, terminal } from '../common';

export const MAX_CHECKPOINT_STEP_OUTPUT_CHARS = 16_000;
export const MAX_CHECKPOINT_VALUE_STRING_CHARS = 4_000;
export const MAX_CHECKPOINT_VALUES_CHARS = 16_000;
export const MAX_CHECKPOINT_TOTAL_CHARS = 128_000;

const TRUNCATION_SUFFIX = '\n... [truncated]';
const MAX_PRIOR_RUN_SCAN = 15;

export interface FlowDagCheckpointEntry {
  state: FlowStepExecutionState;
  seq: number;
  iterations: number;
}

/**
 * Serializable DAG execution checkpoint snapshot persisted incrementally on the
 * SQLite run record (`run.result.dagCheckpoint`) for crash and failure resume.
 */
export interface FlowDagCheckpoint {
  version: 1;
  runId: string;
  flowId: string;
  definitionVersion: number;
  inputDigest: string;
  seq: number;
  stepResults: Record<string, FlowStepExecutionState>;
  values: Record<string, unknown>;
  entries?: Record<string, FlowDagCheckpointEntry>;
  accumulatedUsage?: RunUsage;
  suspendedAtStepId?: string;
  attentionRequestId?: string;
  updatedAt: number;
  savedAt?: number;
}

/**
 * Optional checkpoint hook contract for durable DAG resume across crashes,
 * failures, and host restarts.
 */
export interface FlowDagCheckpointHooks {
  initialCheckpoint?: FlowDagCheckpoint;
  saveCheckpoint?: (checkpoint: FlowDagCheckpoint) => void;
  clearCheckpoint?: (runId: string) => void;
}

export interface PriorStepCandidate {
  state: FlowStepExecutionState;
  definitionVersion?: number;
  inputDigest: string;
  runId: string;
  iterations?: number;
}

export function computeFlowInputDigest(flowInput: Data | undefined): string {
  return digest(flowInput ?? {});
}

function truncateString(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw;
  if (maxChars <= TRUNCATION_SUFFIX.length) return raw.slice(0, Math.max(0, maxChars));
  return `${raw.slice(0, maxChars - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
}

function sanitizeJsonValue(value: unknown, maxStringChars: number, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return truncateString(value, maxStringChars);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (depth >= 4) return '[nested]';
  if (Array.isArray(value)) {
    const limit = Math.min(value.length, 50);
    const out: unknown[] = [];
    for (let i = 0; i < limit; i++) {
      out.push(sanitizeJsonValue(value[i], maxStringChars, depth + 1));
    }
    if (value.length > limit) out.push(`... [+${value.length - limit} items]`);
    return out;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).slice(0, 50);
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      if (v === undefined) continue;
      out[k] = sanitizeJsonValue(v, maxStringChars, depth + 1);
    }
    return out;
  }
  return String(value);
}

/**
 * Computes the current accumulated Flow values snapshot (`flowInput` overlaid
 * with `typedAnswer` from currently succeeded/cached steps in completion order).
 */
export function buildCheckpointValues(
  flowInput: Data,
  entries: ReadonlyMap<string, { state: FlowStepExecutionState; seq: number }>,
): Record<string, unknown> {
  const values: Record<string, unknown> = { ...flowInput };
  const completed = [...entries.values()]
    .filter(
      (entry) => (entry.state.status === 'succeeded' || entry.state.status === 'cached') && entry.state.typedAnswer,
    )
    .sort((a, b) => a.seq - b.seq);
  for (const entry of completed) {
    if (entry.state.typedAnswer) {
      Object.assign(values, entry.state.typedAnswer);
    }
  }
  return values;
}

/**
 * Bounds a values dictionary so individual strings and total JSON payload stay
 * well within the SQLite checkpoint budget.
 */
export function boundCheckpointValues(
  values: Record<string, unknown>,
  maxChars = MAX_CHECKPOINT_VALUES_CHARS,
): Record<string, unknown> {
  const keys = Object.keys(values).sort();
  if (keys.length === 0) return {};

  const out: Record<string, unknown> = {};
  let approxChars = 2; // `{}`
  let truncatedAny = false;

  for (const key of keys) {
    const rawVal = values[key];
    if (rawVal === undefined) continue;
    const sanitized = sanitizeJsonValue(rawVal, MAX_CHECKPOINT_VALUE_STRING_CHARS);
    const serialized = JSON.stringify(sanitized);
    if (serialized === undefined) continue;
    const entryCost = key.length + 4 + serialized.length;
    if (approxChars + entryCost > maxChars) {
      truncatedAny = true;
      continue;
    }
    out[key] = sanitized;
    approxChars += entryCost;
  }

  if (truncatedAny) {
    out._truncated = true;
  }
  return out;
}

function boundStepState(state: FlowStepExecutionState, maxOutputChars: number): FlowStepExecutionState {
  const boundedOutput =
    typeof state.output === 'string' && state.output.length > maxOutputChars
      ? truncateString(state.output, maxOutputChars)
      : state.output;
  return {
    ...state,
    ...(boundedOutput !== undefined ? { output: boundedOutput } : {}),
  };
}

/**
 * Returns a size-bounded clone of a `FlowDagCheckpoint` so incremental SQLite
 * writes never cause row bloat even for large multi-step DAGs.
 */
export function boundDagCheckpoint(checkpoint: FlowDagCheckpoint): FlowDagCheckpoint {
  const boundedStepResults: Record<string, FlowStepExecutionState> = {};
  for (const [stepId, state] of Object.entries(checkpoint.stepResults)) {
    boundedStepResults[stepId] = boundStepState(state, MAX_CHECKPOINT_STEP_OUTPUT_CHARS);
  }

  let boundedEntries: Record<string, FlowDagCheckpointEntry> | undefined;
  if (checkpoint.entries) {
    boundedEntries = {};
    for (const [stepId, entry] of Object.entries(checkpoint.entries)) {
      boundedEntries[stepId] = {
        state: boundedStepResults[stepId] ?? boundStepState(entry.state, MAX_CHECKPOINT_STEP_OUTPUT_CHARS),
        seq: entry.seq,
        iterations: entry.iterations,
      };
    }
  }

  let result: FlowDagCheckpoint = {
    ...checkpoint,
    stepResults: boundedStepResults,
    values: boundCheckpointValues(checkpoint.values ?? {}),
    ...(boundedEntries ? { entries: boundedEntries } : {}),
  };

  if (JSON.stringify(result).length <= MAX_CHECKPOINT_TOTAL_CHARS) {
    return result;
  }

  // First trim `entries` (redundant with `stepResults`) and shrink `values` to stay within budget.
  const { entries: _droppedEntries, ...withoutEntries } = result;
  result = {
    ...withoutEntries,
    values: boundCheckpointValues(checkpoint.values ?? {}, 4_000),
  };
  if (JSON.stringify(result).length <= MAX_CHECKPOINT_TOTAL_CHARS) {
    return result;
  }

  // Final safeguard: drop `values` and cap step outputs aggressively.
  const stepIds = Object.keys(result.stepResults);
  const perStepBudget = Math.max(512, Math.floor((MAX_CHECKPOINT_TOTAL_CHARS - 4_096) / Math.max(1, stepIds.length)));
  const compactSteps: Record<string, FlowStepExecutionState> = {};
  for (const stepId of stepIds) {
    compactSteps[stepId] = boundStepState(result.stepResults[stepId]!, perStepBudget);
  }
  return {
    ...result,
    stepResults: compactSteps,
    values: {},
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isValidStepState(value: unknown): value is FlowStepExecutionState {
  if (!isPlainRecord(value)) return false;
  return typeof value.status === 'string' && typeof value.required === 'boolean';
}

function parseStepResultsRecord(raw: unknown): Record<string, FlowStepExecutionState> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: Record<string, FlowStepExecutionState> = {};
  for (const [stepId, val] of Object.entries(raw)) {
    if (isValidStepState(val)) {
      out[stepId] = val;
    }
  }
  return out;
}

/**
 * Safely parses and validates `run.result.dagCheckpoint`, returning `undefined`
 * if absent or malformed.
 */
export function readRunDagCheckpoint(run: Run | undefined): FlowDagCheckpoint | undefined {
  const raw = run?.result?.dagCheckpoint;
  if (!isPlainRecord(raw)) return undefined;
  if (raw.version !== 1) return undefined;
  if (typeof raw.runId !== 'string' || !raw.runId) return undefined;
  if (typeof raw.flowId !== 'string' || !raw.flowId) return undefined;
  if (typeof raw.definitionVersion !== 'number' || !Number.isInteger(raw.definitionVersion)) return undefined;
  if (typeof raw.inputDigest !== 'string' || !raw.inputDigest) return undefined;
  const stepResults = parseStepResultsRecord(raw.stepResults);
  if (!stepResults) return undefined;
  const updatedAt =
    typeof raw.updatedAt === 'number'
      ? raw.updatedAt
      : typeof raw.savedAt === 'number'
        ? raw.savedAt
        : (run?.endedAt ?? run?.createdAt ?? 0);
  const seq = typeof raw.seq === 'number' && Number.isFinite(raw.seq) ? raw.seq : 0;
  const values = isPlainRecord(raw.values) ? raw.values : {};

  let entries: Record<string, FlowDagCheckpointEntry> | undefined;
  if (isPlainRecord(raw.entries)) {
    entries = {};
    for (const [stepId, entryRaw] of Object.entries(raw.entries)) {
      if (
        isPlainRecord(entryRaw) &&
        isValidStepState(entryRaw.state) &&
        typeof entryRaw.seq === 'number' &&
        typeof entryRaw.iterations === 'number'
      ) {
        entries[stepId] = {
          state: entryRaw.state,
          seq: entryRaw.seq,
          iterations: entryRaw.iterations,
        };
      }
    }
  }

  return {
    version: 1,
    runId: raw.runId,
    flowId: raw.flowId,
    definitionVersion: raw.definitionVersion,
    inputDigest: raw.inputDigest,
    seq,
    stepResults,
    values,
    ...(entries ? { entries } : {}),
    ...(isPlainRecord(raw.accumulatedUsage) ? { accumulatedUsage: raw.accumulatedUsage as RunUsage } : {}),
    ...(typeof raw.suspendedAtStepId === 'string' ? { suspendedAtStepId: raw.suspendedAtStepId } : {}),
    ...(typeof raw.attentionRequestId === 'string' ? { attentionRequestId: raw.attentionRequestId } : {}),
    updatedAt,
    ...(typeof raw.savedAt === 'number' ? { savedAt: raw.savedAt } : {}),
  };
}

/**
 * Merges checkpoint step results with the run's full `result.stepResults`,
 * preferring untruncated output when both records refer to the exact same
 * succeeded step execution (`fingerprint` matches).
 */
function mergeRunStepResults(
  checkpointSteps: Record<string, FlowStepExecutionState> | undefined,
  liveSteps: Record<string, FlowStepExecutionState> | undefined,
): Record<string, FlowStepExecutionState> {
  const merged: Record<string, FlowStepExecutionState> = { ...(liveSteps ?? {}) };
  if (!checkpointSteps) return merged;
  for (const [stepId, cpState] of Object.entries(checkpointSteps)) {
    const live = merged[stepId];
    if (
      live &&
      cpState.status === 'succeeded' &&
      live.status === 'succeeded' &&
      cpState.fingerprint &&
      live.fingerprint === cpState.fingerprint &&
      typeof live.output === 'string' &&
      typeof cpState.output === 'string' &&
      live.output.length > cpState.output.length
    ) {
      merged[stepId] = { ...cpState, output: live.output };
    } else {
      merged[stepId] = cpState;
    }
  }
  return merged;
}

/**
 * Extracts a resumable `FlowDagCheckpoint` from a prior run record (either from
 * its persisted `run.result.dagCheckpoint` or, as a fallback for settled runs,
 * from `run.result.stepResults` when `definitionVersion` was recorded).
 */
export function extractResumableCheckpointFromRun(
  run: Run | undefined,
  expectedFlowId: string,
): FlowDagCheckpoint | undefined {
  if (run?.request.executor.kind !== 'flow' || run.request.executor.id !== expectedFlowId) {
    return undefined;
  }
  const liveSteps = parseStepResultsRecord(run.result?.stepResults);
  const checkpoint = readRunDagCheckpoint(run);
  if (checkpoint) {
    if (checkpoint.flowId !== expectedFlowId) return undefined;
    return {
      ...checkpoint,
      stepResults: mergeRunStepResults(checkpoint.stepResults, liveSteps),
    };
  }
  if (!liveSteps || typeof run.result?.definitionVersion !== 'number') {
    return undefined;
  }
  const inputDigest =
    typeof run.result?.inputDigest === 'string' && run.result.inputDigest
      ? run.result.inputDigest
      : computeFlowInputDigest(run.request.input ?? {});
  return {
    version: 1,
    runId: run.id,
    flowId: expectedFlowId,
    definitionVersion: run.result.definitionVersion,
    inputDigest,
    seq: 0,
    stepResults: liveSteps,
    values: { ...(run.request.input ?? {}) },
    updatedAt: run.endedAt ?? run.createdAt,
  };
}

/**
 * Loads the newest succeeded prior step candidates for `fromStepId` and
 * `onlyStepId` runs, including durable checkpoints from runs that crashed
 * mid-flight before `flows.settle()` ran.
 *
 * - `strict`: only includes candidates whose `definitionVersion` and
 *   `inputDigest` match the current run and whose step `status === 'succeeded'`.
 * - `anyVersion`: includes the newest `status === 'succeeded'` candidate across
 *   any version/input for solo debugging (`onlyStepId`) with `staleAncestors`.
 */
export function loadPriorStepCandidates(params: {
  store: Store;
  flowId: string;
  currentRunId: string;
  definitionVersion: number;
  inputDigest: string;
}): {
  strict: Record<string, PriorStepCandidate>;
  anyVersion: Record<string, PriorStepCandidate>;
} {
  const { store, flowId, currentRunId, definitionVersion, inputDigest } = params;
  const candidates = store
    .list<Run>(STORE_TABLES.runs)
    .map((run) => {
      if (run.id === currentRunId) return null;
      if (run.request.executor.kind !== 'flow' || run.request.executor.id !== flowId) return null;
      const checkpoint = readRunDagCheckpoint(run);
      const liveSteps = parseStepResultsRecord(run.result?.stepResults);
      // Accept terminal runs with stepResults OR any run (including mid-flight crashed runs) with a durable dagCheckpoint.
      const hasCheckpoint = Boolean(checkpoint && checkpoint.flowId === flowId);
      const hasTerminalSteps = terminal.has(run.status) && Boolean(liveSteps && Object.keys(liveSteps).length > 0);
      if (!hasCheckpoint && !hasTerminalSteps) return null;
      const sortAt = checkpoint?.updatedAt ?? run.endedAt ?? run.createdAt;
      return { run, checkpoint, liveSteps, sortAt };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .sort((a, b) => b.sortAt - a.sortAt);

  const strict: Record<string, PriorStepCandidate> = {};
  const anyVersion: Record<string, PriorStepCandidate> = {};

  for (const { run, checkpoint, liveSteps } of candidates.slice(0, MAX_PRIOR_RUN_SCAN)) {
    const mergedSteps = mergeRunStepResults(checkpoint?.stepResults, liveSteps);
    const runDefVersion =
      checkpoint?.definitionVersion ??
      (typeof run.result?.definitionVersion === 'number' ? run.result.definitionVersion : undefined);
    const runInputDigest =
      checkpoint?.inputDigest ??
      (typeof run.result?.inputDigest === 'string' && run.result.inputDigest
        ? run.result.inputDigest
        : computeFlowInputDigest(run.request.input ?? {}));
    const versionMatches = definitionVersion === 0 ? (runDefVersion ?? 0) === 0 : runDefVersion === definitionVersion;
    const inputMatches = runInputDigest === inputDigest;

    for (const [stepId, state] of Object.entries(mergedSteps)) {
      if (state?.status !== 'succeeded') continue;
      const iterations = checkpoint?.entries?.[stepId]?.iterations ?? state.iteration;
      const candidate: PriorStepCandidate = {
        state,
        definitionVersion: runDefVersion,
        inputDigest: runInputDigest,
        runId: run.id,
        ...(typeof iterations === 'number' ? { iterations } : {}),
      };
      if (!anyVersion[stepId]) {
        anyVersion[stepId] = candidate;
      }
      if (versionMatches && inputMatches && !strict[stepId]) {
        strict[stepId] = candidate;
      }
    }
  }

  return { strict, anyVersion };
}

/**
 * Creates default SQLite-backed `FlowDagCheckpointHooks` that persist bounded
 * incremental checkpoints onto `run.result.dagCheckpoint` (and `prepared.metadata`).
 *
 * Callers must flush live step updates (`persistLiveStepResults`) BEFORE invoking
 * `saveCheckpoint` so `runs.ts`'s `liveRuns` delta buffer is already drained.
 */
export function createRunDagCheckpointHooks(params: {
  store: Store;
  runs: Runs;
  execution: Execution;
}): FlowDagCheckpointHooks {
  const { store, runs, execution } = params;
  return {
    saveCheckpoint(checkpoint: FlowDagCheckpoint) {
      const bounded = boundDagCheckpoint(checkpoint);
      execution.prepared.metadata = {
        ...execution.prepared.metadata,
        dagCheckpoint: bounded,
      };
      const liveRun = store.get<Run>(STORE_TABLES.runs, execution.run.id) ?? runs.get(execution.run.id);
      if (liveRun && !terminal.has(liveRun.status)) {
        store.put<Run>(STORE_TABLES.runs, {
          ...liveRun,
          result: {
            ...liveRun.result,
            dagCheckpoint: bounded,
          },
        });
      }
    },
    clearCheckpoint(runId: string) {
      if (execution.prepared.metadata && Object.hasOwn(execution.prepared.metadata, 'dagCheckpoint')) {
        const nextMeta = { ...execution.prepared.metadata };
        delete nextMeta.dagCheckpoint;
        execution.prepared.metadata = nextMeta;
      }
      const liveRun = store.get<Run>(STORE_TABLES.runs, runId) ?? runs.get(runId);
      if (
        liveRun &&
        !terminal.has(liveRun.status) &&
        liveRun.result &&
        Object.hasOwn(liveRun.result, 'dagCheckpoint')
      ) {
        const nextResult = { ...liveRun.result };
        delete nextResult.dagCheckpoint;
        store.put<Run>(STORE_TABLES.runs, {
          ...liveRun,
          result: nextResult,
        });
      }
    },
  };
}
