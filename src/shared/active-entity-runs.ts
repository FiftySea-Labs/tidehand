/**
 * Pure projection helpers shared between Host domain enrichment and Remote gateway
 * snapshots for computing Flow DAG step progress and compact active-run summaries.
 */

import { type ActiveEntityRunSummary, isActiveRunStatus } from '@tidehand/remote-protocol';
import type { Data, Run } from './host';

export type ActiveEntityRunInput = {
  id?: unknown;
  status?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  steps?: readonly { status?: unknown; name?: unknown }[];
  result?: unknown;
  request?: {
    trigger?: unknown;
    executor?: { kind?: unknown; id?: unknown };
    target?: Record<string, unknown>;
  };
};

export function resolveFlowStepCounts(
  run: Pick<Run, 'status' | 'result'>,
  declaredStepCount: number,
): { stepIndex: number; stepCount: number } | undefined {
  const rawStepResults =
    run.result && typeof run.result === 'object' && !Array.isArray(run.result)
      ? (run.result as Record<string, unknown>).stepResults
      : undefined;
  const stepEntries =
    rawStepResults && typeof rawStepResults === 'object' && !Array.isArray(rawStepResults)
      ? (Object.values(rawStepResults as Record<string, unknown>) as Array<{ status?: unknown }>)
      : [];

  const total = declaredStepCount > 0 ? declaredStepCount : stepEntries.length;
  if (total <= 0) return undefined;

  if (stepEntries.length > 0) {
    let completed = 0;
    let running = 0;
    for (const entry of stepEntries) {
      const status = typeof entry?.status === 'string' ? entry.status : '';
      if (status === 'succeeded' || status === 'skipped') completed += 1;
      else if (status === 'running') running += 1;
    }
    const current = Math.min(total, Math.max(1, completed + (running > 0 ? 1 : 0)));
    return { stepIndex: current, stepCount: total };
  }

  if (run.status === 'running') {
    return { stepIndex: 1, stepCount: total };
  }
  return undefined;
}

export function computeFlowStepProgress(run: Run, declaredStepCount: number): string | undefined {
  const counts = resolveFlowStepCounts(run, declaredStepCount);
  return counts ? `${counts.stepIndex}/${counts.stepCount}` : undefined;
}

/**
 * Projects a pre-filtered list of active runs into compact `ActiveEntityRunSummary` items.
 * Shared by both local store scans and ACL-filtered remote snapshots.
 */
export function collectActiveEntityRunsFromList(
  runs: readonly ActiveEntityRunInput[],
  flowStepCounts: ReadonlyMap<string, number>,
): ActiveEntityRunSummary[] {
  const out: ActiveEntityRunSummary[] = [];
  for (const run of runs) {
    if (typeof run.id !== 'string' || typeof run.status !== 'string' || !isActiveRunStatus(run.status)) continue;
    const steps = Array.isArray(run.steps) ? run.steps : [];
    const runningStep = steps.find((s) => s?.status === 'running');
    const hasActiveToolStep = Boolean(runningStep);
    const activeToolLabel = typeof runningStep?.name === 'string' ? runningStep.name.slice(0, 60) : undefined;
    const updatedAt =
      typeof run.updatedAt === 'number' ? run.updatedAt : typeof run.createdAt === 'number' ? run.createdAt : undefined;

    if (run.request?.trigger === 'group_message' && typeof run.request.target?.groupChatId === 'string') {
      out.push({
        entityKind: 'group',
        entityId: run.request.target.groupChatId,
        runId: run.id,
        status: run.status,
        hasActiveToolStep,
        ...(activeToolLabel ? { activeToolLabel } : {}),
        ...(typeof run.request.target.groupSessionId === 'string'
          ? { sessionId: run.request.target.groupSessionId }
          : {}),
        ...(updatedAt ? { updatedAt } : {}),
      });
      continue;
    }

    if (run.request?.executor?.kind === 'bot' && typeof run.request.executor.id === 'string') {
      out.push({
        entityKind: 'bot',
        entityId: run.request.executor.id,
        runId: run.id,
        status: run.status,
        hasActiveToolStep,
        ...(activeToolLabel ? { activeToolLabel } : {}),
        ...(typeof run.request.target?.sessionId === 'string' ? { sessionId: run.request.target.sessionId } : {}),
        ...(updatedAt ? { updatedAt } : {}),
      });
      continue;
    }

    if (run.request?.executor?.kind === 'flow' && typeof run.request.executor.id === 'string') {
      const declaredCount = flowStepCounts.get(run.request.executor.id) ?? 0;
      const progress = resolveFlowStepCounts(
        { status: run.status as Run['status'], result: run.result as Data | undefined },
        declaredCount,
      );
      out.push({
        entityKind: 'flow',
        entityId: run.request.executor.id,
        runId: run.id,
        status: run.status,
        hasActiveToolStep,
        ...(activeToolLabel ? { activeToolLabel } : {}),
        ...(progress ? { stepIndex: progress.stepIndex, stepCount: progress.stepCount } : {}),
        ...(updatedAt ? { updatedAt } : {}),
      });
    }
  }
  return out;
}
