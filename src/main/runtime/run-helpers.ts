import { realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import type { Data, Run, RunRequest, ToolPreparingProgress } from '../../shared/host';
import type { Lease } from './run-parking';

export const stableStringify = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`)
    .join(',')}}`;
};

export function runTargetKey(request: RunRequest): string {
  if (request.trigger === 'flow_builder') return `flow_builder:${request.executor.id}`;
  return request.executor.kind === 'flow'
    ? `flow:${request.executor.id}`
    : `bot:${request.executor.id}:${request.target.sessionId ?? request.target.reviewId ?? 'default'}`;
}

export function canonicalLeasePath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

export function leasesOverlap(left: Lease, right: Lease): boolean {
  if (!left.write && !right.write) return false;
  const a = left.path.normalize('NFC').toLowerCase();
  const b = right.path.normalize('NFC').toLowerCase();
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep) || b.startsWith(a.endsWith(sep) ? a : a + sep);
}

export function buildToolPreparingPayload(progress: ToolPreparingProgress): Data {
  return {
    active: progress.active === true,
    ...(progress.active === true && progress.toolName ? { toolName: progress.toolName } : {}),
    ...(progress.active === true && progress.targetPath ? { targetPath: progress.targetPath } : {}),
  };
}

export type ActiveToolPreparingState = { active: true; toolName?: string; targetPath?: string };

const TOOL_PREPARING_CLEAR_EVENT_TYPES = new Set([
  'delta',
  'reasoning_delta',
  'tool_start',
  'tool_end',
  'step_note',
  'waiting',
  'cancelling',
  'settled',
  'model_retry',
]);

export function shouldClearToolPreparingOnUpdate(type: string, patch: Partial<Run>): boolean {
  return TOOL_PREPARING_CLEAR_EVENT_TYPES.has(type) || (patch.status !== undefined && patch.status !== 'running');
}

/**
 * Strictly in-memory store for active `tool_preparing` progress (NEVER written to SQLite).
 * Hydrates joining/reconnecting clients via `runs.list`/`runs.get` only while `run.status === 'running'`.
 */
export function createActiveToolPreparingStore() {
  const entries = new Map<string, ActiveToolPreparingState>();
  return {
    set(runId: string, progress: ToolPreparingProgress): void {
      if (progress.active !== true) {
        entries.delete(runId);
        return;
      }
      const toolName =
        typeof progress.toolName === 'string' && progress.toolName.trim() ? progress.toolName.trim() : undefined;
      const targetPath =
        typeof progress.targetPath === 'string' && progress.targetPath.trim() ? progress.targetPath.trim() : undefined;
      entries.set(runId, {
        active: true,
        ...(toolName ? { toolName } : {}),
        ...(targetPath ? { targetPath } : {}),
      });
    },
    get(runId: string): ActiveToolPreparingState | undefined {
      const state = entries.get(runId);
      return state ? { ...state } : undefined;
    },
    delete(runId: string): void {
      entries.delete(runId);
    },
    clear(): void {
      entries.clear();
    },
    attach(run: Run): Run {
      if (run.status !== 'running') {
        if (run.toolPreparing !== undefined) {
          const { toolPreparing: _omit, ...rest } = run;
          return rest;
        }
        return run;
      }
      const state = entries.get(run.id);
      return state ? { ...run, toolPreparing: { ...state } } : run;
    },
  };
}

export function attachActiveToolPreparingRuns(
  list: Run[],
  getActive?: (runId: string) => ToolPreparingProgress | undefined,
): Run[] {
  if (!getActive) return list;
  return list.map((run) => {
    if (run.status !== 'running') return run;
    const tp = getActive(run.id);
    return tp?.active ? { ...run, toolPreparing: tp } : run;
  });
}

export type RunListProjection = 'summary' | 'chat';

const SUMMARY_LIST_ACTIVE_TEXT_MAX_CHARS = 500;
const CHAT_LIST_SETTLED_REASONING_MAX_CHARS = 2_000;

/** Slices a UTF-16 string up to `maxChars` without splitting a trailing surrogate pair. */
function sliceSurrogateSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const end =
    maxChars > 0 && text.charCodeAt(maxChars - 1) >= 0xd800 && text.charCodeAt(maxChars - 1) <= 0xdbff
      ? maxChars - 1
      : maxChars;
  return text.slice(0, end);
}

function stripStepPreviews(step: Run['steps'] extends Array<infer S> | undefined ? S : never) {
  if (step.inputPreview === undefined && step.outputPreview === undefined) return step;
  const { inputPreview: _in, outputPreview: _out, ...rest } = step;
  return rest;
}

/**
 * Applies an optional lightweight list projection to `runs.list` records so high-frequency
 * desktop shell and conversation list IPCs avoid serializing hundreds of kilobytes of
 * `step.inputPreview` / `step.outputPreview` and settled `reasoning` blobs.
 * Full payloads remain available via `runs.get` / `runs.listAllSteps`.
 */
export function projectRunForList(
  run: Run,
  projection: RunListProjection | undefined,
  isTerminal: (status: Run['status']) => boolean,
): Run {
  if (!projection) return run;
  const active = !isTerminal(run.status);

  if (projection === 'summary') {
    const out: Run = {
      id: run.id,
      version: run.version,
      request: run.request,
      status: run.status,
      lastSeq: run.lastSeq,
      createdAt: run.createdAt,
      text: active ? sliceSurrogateSafe(run.text, SUMMARY_LIST_ACTIVE_TEXT_MAX_CHARS) : '',
      ...(run.updatedAt !== undefined ? { updatedAt: run.updatedAt } : {}),
      ...(run.queueOrder !== undefined ? { queueOrder: run.queueOrder } : {}),
      ...(run.editLockedAt !== undefined ? { editLockedAt: run.editLockedAt } : {}),
      ...(run.restorePaused ? { restorePaused: true } : {}),
      ...(run.restorePauseReason !== undefined ? { restorePauseReason: run.restorePauseReason } : {}),
      ...(run.userPaused ? { userPaused: true } : {}),
      ...(run.userPausedAt !== undefined ? { userPausedAt: run.userPausedAt } : {}),
      ...(run.startedAt !== undefined ? { startedAt: run.startedAt } : {}),
      ...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
      ...(run.totalStepCount !== undefined ? { totalStepCount: run.totalStepCount } : {}),
      ...(run.error !== undefined ? { error: run.error } : {}),
      ...(run.errorDetail !== undefined ? { errorDetail: run.errorDetail } : {}),
      ...(run.errorDismissed ? { errorDismissed: true } : {}),
      ...(run.steeredIntoRunId !== undefined ? { steeredIntoRunId: run.steeredIntoRunId } : {}),
      ...(run.modelRetryAt !== undefined ? { modelRetryAt: run.modelRetryAt } : {}),
      ...(run.needsVerification !== undefined ? { needsVerification: run.needsVerification } : {}),
      ...(run.actualModel !== undefined ? { actualModel: run.actualModel } : {}),
      ...(run.result !== undefined ? { result: run.result } : {}),
      ...(active && run.toolPreparing !== undefined ? { toolPreparing: run.toolPreparing } : {}),
      ...(active && run.steps?.length ? { steps: run.steps.map(stripStepPreviews) } : {}),
    };
    return out;
  }

  // `chat` projection: strip tool input/output previews from steps (never rendered in inline
  // MessageSteps rails) and cap settled reasoning blobs with lazy `runs.get` hydration on expand.
  const strippedSteps = run.steps?.length ? run.steps.map(stripStepPreviews) : run.steps;
  const truncateSettledReasoning =
    !active && typeof run.reasoning === 'string' && run.reasoning.length > CHAT_LIST_SETTLED_REASONING_MAX_CHARS;
  if (strippedSteps === run.steps && !truncateSettledReasoning) return run;
  return {
    ...run,
    ...(strippedSteps !== undefined ? { steps: strippedSteps } : {}),
    ...(truncateSettledReasoning
      ? {
          reasoning: sliceSurrogateSafe(run.reasoning!, CHAT_LIST_SETTLED_REASONING_MAX_CHARS),
          reasoningTruncated: true,
        }
      : {}),
  };
}

export function projectPublicRun(
  run: Run,
  isTerminal: (status: Run['status']) => boolean,
  preparingStore: ReturnType<typeof createActiveToolPreparingStore>,
): Run {
  const masked =
    run.request.trigger === 'follow_up' && (!isTerminal(run.status) || run.result?.followUpPublished === false)
      ? { ...run, text: '' }
      : run;
  return preparingStore.attach(masked);
}

export function createQueuedRunRecord(id: string, request: RunRequest, createdAt: number, queueOrder: number): Run {
  return { id, request, status: 'queued', lastSeq: 1, createdAt, queueOrder, text: '' };
}

export function notifyRunListeners<Args extends unknown[]>(
  warn: (label: string, meta: Data) => void,
  listeners: Set<(...args: Args) => void>,
  label: string,
  meta: Data,
  ...args: Args
): void {
  for (const listener of listeners) {
    try {
      listener(...args);
    } catch (err) {
      warn(label, { ...meta, error: err instanceof Error ? err.message : String(err) });
    }
  }
}
