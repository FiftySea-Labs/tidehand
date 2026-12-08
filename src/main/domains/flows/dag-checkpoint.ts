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
export const MAX_CHECKPOINT_TYPED_ANSWER_CHARS = 16_000;
export const MAX_CHECKPOINT_VALUE_STRING_CHARS = 4_000;
export const MAX_CHECKPOINT_VALUES_CHARS = 16_000;
export const MAX_CHECKPOINT_TOTAL_CHARS = 128_000;

const TRUNCATION_SUFFIX = '\n... [truncated]';
const MAX_PRIOR_RUN_SCAN = 15;
const BARE_NO_UPDATE_RE = /^(?:\s*\[\[no-update\]\]\s*)+$/i;

export interface FlowDagCheckpointStepMeta {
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
  /** Compact per-step runtime metadata (`seq`, `iterations`) without duplicating `stepResults`. */
  stepMeta?: Record<string, FlowDagCheckpointStepMeta>;
  /** Step IDs whose persisted `output` or `typedAnswer` was truncated/stripped to stay within budget. */
  truncatedStepIds?: string[];
  /** Step IDs whose `typedAnswer` was stripped to stay within checkpoint budget (tracked independently from output truncation). */
  typedAnswerStrippedStepIds?: string[];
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

/**
 * Slices a JS string without splitting a UTF-16 surrogate pair at the boundary.
 */
export function safeSliceUtf16(str: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (str.length <= maxLen) return str;
  const code = str.charCodeAt(maxLen - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    return str.slice(0, maxLen - 1);
  }
  return str.slice(0, maxLen);
}

/**
 * Returns true when `raw` consists exclusively of one or more `[[no-update]]`
 * sentinel tokens (case-insensitive, surrounding whitespace ignored).
 */
export function isBareNoUpdateText(raw: string | undefined): boolean {
  return typeof raw === 'string' && BARE_NO_UPDATE_RE.test(raw);
}

/**
 * Strips host-internal `dagCheckpoint` data from `run.result` before rendering
 * user-facing exports, handoffs, or remote projections.
 */
export function stripInternalRunResult(result: Data | undefined): Data | undefined {
  if (!result || !Object.hasOwn(result, 'dagCheckpoint')) return result;
  const { dagCheckpoint: _internalCheckpoint, ...visible } = result;
  return Object.keys(visible).length > 0 ? visible : undefined;
}

export function computeFlowInputDigest(flowInput: Data | undefined): string {
  return digest(flowInput ?? {});
}

function isStepDoneStatus(status: FlowStepExecutionState['status'] | undefined): boolean {
  return status === 'succeeded' || status === 'cached';
}

function truncateString(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw;
  if (maxChars <= TRUNCATION_SUFFIX.length) return safeSliceUtf16(raw, Math.max(0, maxChars));
  return `${safeSliceUtf16(raw, maxChars - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
}

function sanitizeJsonValue(value: unknown, maxStringChars: number, ancestors: Set<object>, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return truncateString(value, maxStringChars);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (typeof value !== 'object') return String(value);

  const obj = value as object;
  if (ancestors.has(obj)) return '[Circular]';
  if (depth >= 4) return '[nested]';

  ancestors.add(obj);
  try {
    const maybeToJson = (obj as { toJSON?: unknown }).toJSON;
    if (typeof maybeToJson === 'function') {
      try {
        const converted = (maybeToJson as () => unknown).call(obj);
        if (converted !== obj) {
          return sanitizeJsonValue(converted, maxStringChars, ancestors, depth + 1);
        }
      } catch {
        return '[Unserializable]';
      }
    }

    if (Array.isArray(obj)) {
      const limit = Math.min(obj.length, 50);
      const out: unknown[] = [];
      for (let i = 0; i < limit; i++) {
        let item: unknown;
        try {
          item = obj[i];
        } catch {
          item = '[Unreadable]';
        }
        const sanitized = sanitizeJsonValue(item, maxStringChars, ancestors, depth + 1);
        out.push(sanitized === undefined ? null : sanitized);
      }
      if (obj.length > limit) out.push(`... [+${obj.length - limit} items]`);
      return out;
    }

    let keys: string[];
    try {
      keys = Object.keys(obj).slice(0, 50);
    } catch {
      return '[Unreadable]';
    }
    const out: Record<string, unknown> = {};
    for (const k of keys) {
      let propVal: unknown;
      try {
        propVal = (obj as Record<string, unknown>)[k];
      } catch {
        propVal = '[Unreadable]';
      }
      const sanitized = sanitizeJsonValue(propVal, maxStringChars, ancestors, depth + 1);
      if (sanitized !== undefined) {
        out[k] = sanitized;
      }
    }
    return out;
  } finally {
    ancestors.delete(obj);
  }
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
    .filter((entry) => isStepDoneStatus(entry.state.status) && entry.state.typedAnswer)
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
    let rawVal: unknown;
    try {
      rawVal = values[key];
    } catch {
      rawVal = '[Unreadable]';
    }
    if (rawVal === undefined) continue;
    const sanitized = sanitizeJsonValue(rawVal, MAX_CHECKPOINT_VALUE_STRING_CHARS, new Set<object>());
    if (sanitized === undefined) continue;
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

function boundStepState(
  state: FlowStepExecutionState,
  maxOutputChars: number,
  maxTypedAnswerChars: number,
): { state: FlowStepExecutionState; truncated: boolean; outputTruncated: boolean; typedAnswerStripped: boolean } {
  let outputTruncated = false;
  let typedAnswerStripped = false;
  let boundedOutput = state.output;
  if (typeof state.output === 'string' && state.output.length > maxOutputChars) {
    boundedOutput = truncateString(state.output, maxOutputChars);
    outputTruncated = true;
  }

  let keepTypedAnswer = state.typedAnswer !== undefined;
  if (state.typedAnswer !== undefined) {
    const serializedTyped = JSON.stringify(state.typedAnswer);
    if (maxTypedAnswerChars <= 0 || serializedTyped.length > maxTypedAnswerChars) {
      keepTypedAnswer = false;
      typedAnswerStripped = true;
    }
  }

  const { typedAnswer: _omitTyped, output: _omitOutput, ...rest } = state;
  const next: FlowStepExecutionState = {
    ...rest,
    ...(boundedOutput !== undefined ? { output: boundedOutput } : {}),
    ...(keepTypedAnswer && state.typedAnswer !== undefined ? { typedAnswer: state.typedAnswer } : {}),
  };
  return { state: next, truncated: outputTruncated || typedAnswerStripped, outputTruncated, typedAnswerStripped };
}

function finalizeCheckpointWithTruncated(
  base: FlowDagCheckpoint,
  truncatedSet: ReadonlySet<string>,
  typedAnswerStrippedSet?: ReadonlySet<string>,
): FlowDagCheckpoint {
  const { truncatedStepIds: _prev, typedAnswerStrippedStepIds: _prevTyped, ...rest } = base;
  return {
    ...rest,
    ...(truncatedSet.size > 0 ? { truncatedStepIds: [...truncatedSet].sort() } : {}),
    ...(typedAnswerStrippedSet && typedAnswerStrippedSet.size > 0
      ? { typedAnswerStrippedStepIds: [...typedAnswerStrippedSet].sort() }
      : {}),
  };
}

/**
 * Returns a size-bounded clone of a `FlowDagCheckpoint` so incremental SQLite
 * writes never cause row bloat even for large multi-step DAGs or huge typed
 * answers. Every step whose `output` or `typedAnswer` is truncated/stripped is
 * recorded in `truncatedStepIds` (with `typedAnswerStrippedStepIds` tracked
 * independently) so hydration fails closed unless untruncated state is
 * recovered from `run.result.stepResults`.
 */
export function boundDagCheckpoint(checkpoint: FlowDagCheckpoint): FlowDagCheckpoint {
  const truncatedSet = new Set<string>(checkpoint.truncatedStepIds ?? []);
  const typedAnswerStrippedSet = new Set<string>(checkpoint.typedAnswerStrippedStepIds ?? []);
  const boundedStepResults: Record<string, FlowStepExecutionState> = {};
  for (const [stepId, state] of Object.entries(checkpoint.stepResults)) {
    const res = boundStepState(state, MAX_CHECKPOINT_STEP_OUTPUT_CHARS, MAX_CHECKPOINT_TYPED_ANSWER_CHARS);
    boundedStepResults[stepId] = res.state;
    if (res.truncated) truncatedSet.add(stepId);
    if (res.typedAnswerStripped) typedAnswerStrippedSet.add(stepId);
  }

  let result: FlowDagCheckpoint = finalizeCheckpointWithTruncated(
    {
      ...checkpoint,
      stepResults: boundedStepResults,
      values: boundCheckpointValues(checkpoint.values ?? {}),
    },
    truncatedSet,
    typedAnswerStrippedSet,
  );
  if (JSON.stringify(result).length <= MAX_CHECKPOINT_TOTAL_CHARS) {
    return result;
  }

  // Pass 2: shrink `values` first before touching step outputs or typed answers.
  result = finalizeCheckpointWithTruncated(
    {
      ...result,
      values: boundCheckpointValues(checkpoint.values ?? {}, 4_000),
    },
    truncatedSet,
    typedAnswerStrippedSet,
  );
  if (JSON.stringify(result).length <= MAX_CHECKPOINT_TOTAL_CHARS) {
    return result;
  }

  // Pass 3: drop `values` & `stepMeta` and enforce per-step output/typedAnswer budgets.
  const stepIds = Object.keys(result.stepResults);
  const perStepBudget = Math.max(256, Math.floor((MAX_CHECKPOINT_TOTAL_CHARS - 8_192) / Math.max(1, stepIds.length)));
  const compactSteps: Record<string, FlowStepExecutionState> = {};
  for (const stepId of stepIds) {
    const res = boundStepState(
      result.stepResults[stepId]!,
      Math.max(128, Math.floor(perStepBudget * 0.7)),
      Math.max(0, Math.floor(perStepBudget * 0.3)),
    );
    compactSteps[stepId] = res.state;
    if (res.truncated) truncatedSet.add(stepId);
    if (res.typedAnswerStripped) typedAnswerStrippedSet.add(stepId);
  }
  const { stepMeta: _droppedMeta, ...withoutMeta } = result;
  result = finalizeCheckpointWithTruncated(
    {
      ...withoutMeta,
      stepResults: compactSteps,
      values: {},
    },
    truncatedSet,
    typedAnswerStrippedSet,
  );
  if (JSON.stringify(result).length <= MAX_CHECKPOINT_TOTAL_CHARS) {
    return result;
  }

  // Final hard safeguard: strip typedAnswer and cap outputs aggressively to guarantee <= MAX_CHECKPOINT_TOTAL_CHARS.
  const minimalSteps: Record<string, FlowStepExecutionState> = {};
  const minimalOutputBudget = Math.max(
    64,
    Math.floor((MAX_CHECKPOINT_TOTAL_CHARS - 8_192) / Math.max(1, stepIds.length)),
  );
  for (const stepId of stepIds) {
    const res = boundStepState(result.stepResults[stepId]!, minimalOutputBudget, 0);
    minimalSteps[stepId] = res.state;
    if (res.truncated) truncatedSet.add(stepId);
    if (res.typedAnswerStripped) typedAnswerStrippedSet.add(stepId);
  }
  return finalizeCheckpointWithTruncated(
    {
      ...withoutMeta,
      stepResults: minimalSteps,
      values: {},
    },
    truncatedSet,
    typedAnswerStrippedSet,
  );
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

  let stepMeta: Record<string, FlowDagCheckpointStepMeta> | undefined;
  const rawMetaSource = isPlainRecord(raw.stepMeta)
    ? raw.stepMeta
    : isPlainRecord(raw.entries)
      ? raw.entries
      : undefined;
  if (rawMetaSource) {
    stepMeta = {};
    for (const [stepId, entryRaw] of Object.entries(rawMetaSource)) {
      if (isPlainRecord(entryRaw) && typeof entryRaw.seq === 'number' && typeof entryRaw.iterations === 'number') {
        stepMeta[stepId] = {
          seq: entryRaw.seq,
          iterations: entryRaw.iterations,
        };
      }
    }
  }

  const truncatedStepIds = Array.isArray(raw.truncatedStepIds)
    ? raw.truncatedStepIds.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : undefined;
  const typedAnswerStrippedStepIds = Array.isArray(raw.typedAnswerStrippedStepIds)
    ? raw.typedAnswerStrippedStepIds.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : undefined;

  return {
    version: 1,
    runId: raw.runId,
    flowId: raw.flowId,
    definitionVersion: raw.definitionVersion,
    inputDigest: raw.inputDigest,
    seq,
    stepResults,
    values,
    ...(stepMeta && Object.keys(stepMeta).length > 0 ? { stepMeta } : {}),
    ...(truncatedStepIds && truncatedStepIds.length > 0 ? { truncatedStepIds } : {}),
    ...(typedAnswerStrippedStepIds && typedAnswerStrippedStepIds.length > 0 ? { typedAnswerStrippedStepIds } : {}),
    ...(isPlainRecord(raw.accumulatedUsage) ? { accumulatedUsage: raw.accumulatedUsage as RunUsage } : {}),
    ...(typeof raw.suspendedAtStepId === 'string' ? { suspendedAtStepId: raw.suspendedAtStepId } : {}),
    ...(typeof raw.attentionRequestId === 'string' ? { attentionRequestId: raw.attentionRequestId } : {}),
    updatedAt,
    ...(typeof raw.savedAt === 'number' ? { savedAt: raw.savedAt } : {}),
  };
}

/**
 * Merges checkpoint step results with the run's full `result.stepResults`,
 * accepting both `'succeeded'` and `'cached'` done states (for multi-hop retry
 * preservation) and restoring untruncated `output` / `typedAnswer` when
 * `fingerprint` matches. Any `stepId` still truncated after merge remains in
 * `truncatedStepIds` so hydration fails closed.
 */
function mergeRunStepResults(
  checkpointSteps: Record<string, FlowStepExecutionState> | undefined,
  liveSteps: Record<string, FlowStepExecutionState> | undefined,
  initialTruncatedStepIds?: readonly string[],
  initialTypedAnswerStrippedStepIds?: readonly string[],
): {
  stepResults: Record<string, FlowStepExecutionState>;
  truncatedStepIds: Set<string>;
  typedAnswerStrippedStepIds: Set<string>;
} {
  const merged: Record<string, FlowStepExecutionState> = { ...(liveSteps ?? {}) };
  const remainingTruncated = new Set<string>(initialTruncatedStepIds ?? []);
  const remainingTypedStripped = new Set<string>(initialTypedAnswerStrippedStepIds ?? []);
  if (!checkpointSteps) {
    return {
      stepResults: merged,
      truncatedStepIds: remainingTruncated,
      typedAnswerStrippedStepIds: remainingTypedStripped,
    };
  }
  for (const [stepId, cpState] of Object.entries(checkpointSteps)) {
    const live = merged[stepId];
    const sameDoneExecution = Boolean(
      live &&
        isStepDoneStatus(cpState.status) &&
        isStepDoneStatus(live.status) &&
        cpState.fingerprint &&
        live.fingerprint === cpState.fingerprint,
    );
    if (sameDoneExecution && live) {
      const outputWasTruncated = typeof cpState.output === 'string' && cpState.output.endsWith(TRUNCATION_SUFFIX);
      const outputRecovered =
        !outputWasTruncated ||
        (typeof live.output === 'string' &&
          !live.output.endsWith(TRUNCATION_SUFFIX) &&
          live.output.length > (cpState.output?.length ?? 0));
      const typedWasStripped =
        remainingTypedStripped.has(stepId) ||
        (remainingTruncated.has(stepId) && !outputWasTruncated && cpState.typedAnswer === undefined);
      const typedRecovered = !typedWasStripped || live.typedAnswer !== undefined;
      const recoveredOutput =
        typeof live.output === 'string' &&
        (cpState.output === undefined || live.output.length > cpState.output.length || !outputWasTruncated)
          ? live.output
          : cpState.output;
      const recoveredTypedAnswer = live.typedAnswer !== undefined ? live.typedAnswer : cpState.typedAnswer;
      const recoveredFromLive = outputRecovered && typedRecovered;

      merged[stepId] = {
        ...cpState,
        ...(recoveredOutput !== undefined ? { output: recoveredOutput } : {}),
        ...(recoveredTypedAnswer !== undefined ? { typedAnswer: recoveredTypedAnswer } : {}),
      };
      if (typedRecovered) {
        remainingTypedStripped.delete(stepId);
      }
      if (remainingTruncated.has(stepId) && recoveredFromLive) {
        remainingTruncated.delete(stepId);
      }
    } else {
      merged[stepId] = cpState;
    }
  }
  return {
    stepResults: merged,
    truncatedStepIds: remainingTruncated,
    typedAnswerStrippedStepIds: remainingTypedStripped,
  };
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
    const { stepResults, truncatedStepIds, typedAnswerStrippedStepIds } = mergeRunStepResults(
      checkpoint.stepResults,
      liveSteps,
      checkpoint.truncatedStepIds,
      checkpoint.typedAnswerStrippedStepIds,
    );
    return finalizeCheckpointWithTruncated(
      {
        ...checkpoint,
        stepResults,
      },
      truncatedStepIds,
      typedAnswerStrippedStepIds,
    );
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
 * - `strict`: only includes non-truncated candidates whose `definitionVersion`
 *   and `inputDigest` match the current run and whose step `status === 'succeeded'`.
 * - `anyVersion`: includes the newest non-truncated `status === 'succeeded'`
 *   candidate across any version/input for solo debugging (`onlyStepId`).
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
    const { stepResults: mergedSteps, truncatedStepIds } = mergeRunStepResults(
      checkpoint?.stepResults,
      liveSteps,
      checkpoint?.truncatedStepIds,
      checkpoint?.typedAnswerStrippedStepIds,
    );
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
      // Fail closed on truncated checkpoint entries whose untruncated live state was not recovered.
      if (truncatedStepIds.has(stepId)) continue;
      const iterations = checkpoint?.stepMeta?.[stepId]?.iterations ?? state.iteration;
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
