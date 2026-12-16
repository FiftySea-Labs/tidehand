import { HostError, type Data, type Run, type RunStep } from '../../shared/host';
import type { WorkspaceStore } from '../storage/sqlite';

export interface RunStepsPage {
  readonly steps: RunStep[];
  readonly total: number;
  readonly offset: number;
  readonly hasMore: boolean;
}

const DEFAULT_STEPS_PAGE_LIMIT = 120;
const MAX_STEPS_PAGE_LIMIT = 500;

export function buildRunStepEventPayload(step: RunStep): Data {
  return {
    stepId: step.id,
    id: step.id,
    kind: step.kind,
    name: step.name,
    label: step.label,
    title: step.label,
    status: step.status,
    startedAt: step.startedAt,
    ...(step.endedAt !== undefined ? { endedAt: step.endedAt } : {}),
    ...(step.summary ? { summary: step.summary } : {}),
    ...(step.error ? { error: step.error, ...(!step.summary ? { summary: step.error } : {}) } : {}),
    ...(step.errorDetail ? { errorDetail: step.errorDetail } : {}),
    ...(step.outputBytes !== undefined ? { outputBytes: step.outputBytes } : {}),
    ...(step.outputTruncated ? { outputTruncated: true } : {}),
    ...(step.subagent ? { subagent: step.subagent } : {}),
  };
}

export function parseListAllRunStepsArgs(input: Data): { offset: number; limit: number } {
  const offset = input.offset ?? 0;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
    throw new HostError('INVALID_INPUT');
  }
  const rawLimit = input.limit;
  if (rawLimit !== undefined && (typeof rawLimit !== 'number' || !Number.isSafeInteger(rawLimit) || rawLimit <= 0)) {
    throw new HostError('INVALID_INPUT');
  }
  const limit = rawLimit !== undefined ? Math.min(rawLimit, MAX_STEPS_PAGE_LIMIT) : DEFAULT_STEPS_PAGE_LIMIT;
  return { offset, limit };
}

function readStepKind(value: unknown): RunStep['kind'] {
  return value === 'child_run' || value === 'memory' ? value : 'tool';
}

function readStepStatus(value: unknown): RunStep['status'] {
  return value === 'confirmed' || value === 'failed' || value === 'unknown' ? value : 'running';
}

/**
 * Reconstructs the complete chronological tool-step history for a run from persisted
 * `run_events` (`tool_start` / `tool_end`), overlaying richer inline previews from
 * `run.steps` where available.
 */
export function reconstructAllRunSteps(store: WorkspaceStore, run: Run): RunStep[] {
  const orderedIds: string[] = [];
  const reconstructed = new Map<string, RunStep>();

  if (store.db) {
    const rows = store.db
      .prepare(
        `SELECT payload FROM run_events
         WHERE run_id = ? AND type IN ('tool_start', 'tool_end')
         ORDER BY seq ASC`,
      )
      .all(run.id) as Array<{ payload: unknown }>;
    for (const row of rows) {
      if (typeof row.payload !== 'string') continue;
      let payload: Record<string, unknown>;
      try {
        const parsed = JSON.parse(row.payload);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        payload = parsed as Record<string, unknown>;
      } catch {
        continue;
      }
      const id =
        typeof payload.stepId === 'string' && payload.stepId
          ? payload.stepId
          : typeof payload.id === 'string' && payload.id
            ? payload.id
            : '';
      if (!id) continue;
      const prev = reconstructed.get(id);
      if (!prev) orderedIds.push(id);
      const name = typeof payload.name === 'string' && payload.name ? payload.name : (prev?.name ?? 'tool');
      const label =
        typeof payload.label === 'string' && payload.label
          ? payload.label
          : typeof payload.title === 'string' && payload.title
            ? payload.title
            : (prev?.label ?? name);
      const startedAt =
        typeof payload.startedAt === 'number' && Number.isFinite(payload.startedAt)
          ? payload.startedAt
          : (prev?.startedAt ?? run.startedAt ?? run.createdAt);
      const endedAt =
        typeof payload.endedAt === 'number' && Number.isFinite(payload.endedAt) ? payload.endedAt : prev?.endedAt;
      const error = typeof payload.error === 'string' && payload.error ? payload.error : prev?.error;
      const errorDetail =
        typeof payload.errorDetail === 'string' && payload.errorDetail ? payload.errorDetail : prev?.errorDetail;
      const summary = typeof payload.summary === 'string' && payload.summary ? payload.summary : prev?.summary;
      const outputBytes =
        typeof payload.outputBytes === 'number' && Number.isFinite(payload.outputBytes)
          ? payload.outputBytes
          : prev?.outputBytes;
      const outputTruncated = payload.outputTruncated === true ? true : prev?.outputTruncated;
      const extraRecord = prev as (RunStep & Record<string, unknown>) | undefined;
      const childRunId =
        typeof payload.childRunId === 'string' && payload.childRunId
          ? payload.childRunId
          : typeof extraRecord?.childRunId === 'string'
            ? extraRecord.childRunId
            : undefined;
      const targetBotId =
        typeof payload.targetBotId === 'string' && payload.targetBotId
          ? payload.targetBotId
          : typeof extraRecord?.targetBotId === 'string'
            ? extraRecord.targetBotId
            : undefined;
      const targetBotName =
        typeof payload.targetBotName === 'string' && payload.targetBotName
          ? payload.targetBotName
          : typeof extraRecord?.targetBotName === 'string'
            ? extraRecord.targetBotName
            : undefined;
      const subagent =
        payload.subagent && typeof payload.subagent === 'object' && !Array.isArray(payload.subagent)
          ? (payload.subagent as RunStep['subagent'])
          : prev?.subagent;
      reconstructed.set(id, {
        ...(prev ?? {}),
        id,
        kind: payload.kind !== undefined ? readStepKind(payload.kind) : (prev?.kind ?? 'tool'),
        name,
        label,
        status: payload.status !== undefined ? readStepStatus(payload.status) : (prev?.status ?? 'running'),
        startedAt,
        ...(endedAt !== undefined ? { endedAt } : {}),
        ...(summary ? { summary } : {}),
        ...(outputBytes !== undefined ? { outputBytes } : {}),
        ...(outputTruncated ? { outputTruncated: true } : {}),
        ...(error ? { error } : {}),
        ...(errorDetail ? { errorDetail } : {}),
        ...(childRunId ? { childRunId } : {}),
        ...(targetBotId ? { targetBotId } : {}),
        ...(targetBotName ? { targetBotName } : {}),
        ...(subagent ? { subagent } : {}),
      } as RunStep);
    }
  }

  // Merge inline steps (preserving input/output previews & catching any steps when DB is absent).
  for (const inlineStep of run.steps ?? []) {
    if (!reconstructed.has(inlineStep.id)) {
      orderedIds.push(inlineStep.id);
      reconstructed.set(inlineStep.id, inlineStep);
    } else {
      const base = reconstructed.get(inlineStep.id)!;
      reconstructed.set(inlineStep.id, { ...base, ...inlineStep });
    }
  }

  return orderedIds.map((id) => reconstructed.get(id)!);
}

/**
 * Returns a bounded chronological page `{ steps, total, offset, hasMore }` over
 * the reconstructed tool-step history for a run.
 */
export function listAllRunSteps(
  store: WorkspaceStore,
  run: Run,
  options: { offset?: number; limit?: number } = {},
): RunStepsPage {
  const offset =
    typeof options.offset === 'number' && Number.isFinite(options.offset) && options.offset >= 0
      ? Math.floor(options.offset)
      : 0;
  const limit =
    typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0
      ? Math.min(MAX_STEPS_PAGE_LIMIT, Math.floor(options.limit))
      : DEFAULT_STEPS_PAGE_LIMIT;

  const allSteps = reconstructAllRunSteps(store, run);
  const total = allSteps.length;
  const steps = allSteps.slice(offset, offset + limit);
  return {
    steps,
    total,
    offset,
    hasMore: offset + steps.length < total,
  };
}
