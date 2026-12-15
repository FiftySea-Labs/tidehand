import type { Data, Run, RunRequest, RunStep } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { redactText } from '../diagnostics/redact';
import type { WorkspaceStore } from '../storage/sqlite';

export const STALE_RESTORE_QUEUE_MS = 60 * 60_000;

function collectUnknownSteps(run: Run | undefined, store?: WorkspaceStore): RunStep[] {
  const inlineUnknown = (run?.steps ?? []).filter((step) => step.status === 'unknown');
  if (inlineUnknown.length > 0 || !run || !store?.db) {
    return inlineUnknown;
  }
  const rows = store.db
    .prepare(
      `SELECT payload FROM run_events
       WHERE run_id = ? AND type = 'tool_end'
       ORDER BY seq ASC`,
    )
    .all(run.id) as Array<{ payload: unknown }>;
  if (rows.length === 0) return [];
  const latestById = new Map<string, RunStep>();
  const orderedIds: string[] = [];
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
    if (!latestById.has(id)) orderedIds.push(id);
    const status =
      payload.status === 'confirmed' || payload.status === 'failed' || payload.status === 'unknown'
        ? payload.status
        : 'running';
    const name = typeof payload.name === 'string' && payload.name ? payload.name : 'tool';
    const label =
      typeof payload.label === 'string' && payload.label
        ? payload.label
        : typeof payload.title === 'string' && payload.title
          ? payload.title
          : name;
    latestById.set(id, {
      id,
      kind: payload.kind === 'child_run' || payload.kind === 'memory' ? payload.kind : 'tool',
      name,
      label,
      status,
      startedAt:
        typeof payload.startedAt === 'number' && Number.isFinite(payload.startedAt)
          ? payload.startedAt
          : (run.startedAt ?? run.createdAt),
      ...(typeof payload.endedAt === 'number' && Number.isFinite(payload.endedAt) ? { endedAt: payload.endedAt } : {}),
      ...(typeof payload.error === 'string' && payload.error ? { error: payload.error } : {}),
    });
  }
  const out: RunStep[] = [];
  for (const id of orderedIds) {
    const step = latestById.get(id);
    if (step?.status === 'unknown') out.push(step);
  }
  return out;
}

export function buildInDoubtSettlementPatch(
  run: Run | undefined,
  endedAt: number,
  buildTiming: (runNow: Run, endedAt: number) => Run['timing'],
  options?: { store?: WorkspaceStore },
): Partial<Run> {
  const unknownSteps = collectUnknownSteps(run, options?.store);
  const rawReason =
    unknownSteps.length > 0
      ? `Unverified tool step(s): ${unknownSteps
          .slice(0, 4)
          .map((step) => {
            const safeLabel = redactText(String(step.label || step.name || 'tool'), { maxLength: 96 });
            const safeId = redactText(String(step.id || ''), { maxLength: 48 });
            const safeErr = step.error ? redactText(String(step.error), { maxLength: 64 }) : undefined;
            return `${safeLabel} [${safeId}]${safeErr ? `: ${safeErr}` : ''}`;
          })
          .join(', ')}${unknownSteps.length > 4 ? ` (+${unknownSteps.length - 4} more)` : ''}`
      : 'Execution attempt ended in an unverified state; verify external side effects before retrying.';
  const reason = redactText(rawReason, { maxLength: 512 });
  return {
    error: 'EXECUTION_UNKNOWN',
    errorDetail: { errRef: 'runtime/EXECUTION_UNKNOWN', reason },
    endedAt,
    ...(run ? { timing: buildTiming(run, endedAt) } : {}),
    needsVerification: true,
  };
}

export function isUserOriginatedQueuedRun(run: Run): boolean {
  const { trigger, origin } = run.request;
  // Exclude `group_message`: Group Chat has no queued-message collar UI for manual Resume.
  if (trigger === 'flow_manual') return true;
  if (trigger === 'bot_message') {
    return origin?.kind !== 'webhook' && origin?.delegationWakeup !== true && origin?.kind !== 'wait_wake';
  }
  return false;
}

/**
 * Recovers non-terminal runs on boot:
 * - Requeues unsent `preparing` runs and marks in-flight runs `interrupted`.
 * - Pauses user-originated queued runs that are older than `STALE_RESTORE_QUEUE_MS`
 *   or queued behind an interrupted run on the same target so `pump()` waits for
 *   explicit user Resume or Cancel.
 * - Releases stale edit locks on fresh unaffected queued runs.
 */
export function recoverRunsOnBoot(deps: {
  store: WorkspaceStore;
  now: () => number;
  get: (id: string) => Run | undefined;
  terminal: (status: Run['status']) => boolean;
  targetKey: (request: RunRequest) => string;
  hasSentAttempt: (id: string) => boolean;
  isInDoubt: (id: string) => boolean;
  update: (id: string, type: string, patch: Partial<Run>, payload?: Data) => Run;
  finishInterrupted: (id: string, needsVerification: boolean | undefined) => void;
}): void {
  const { store, now, get, terminal, targetKey, hasSentAttempt, isInDoubt, update, finishInterrupted } = deps;
  const queuedIds: string[] = [];
  const interruptedTargets = new Set<string>();
  for (const run of store.list<Run>(STORE_TABLES.runs)) {
    if (terminal(run.status)) continue;
    if (run.status === 'queued') {
      queuedIds.push(run.id);
      continue;
    }
    if (run.status === 'preparing' && !hasSentAttempt(run.id)) {
      update(run.id, 'requeued', { status: 'queued' });
      queuedIds.push(run.id);
    } else {
      interruptedTargets.add(targetKey(run.request));
      finishInterrupted(run.id, isInDoubt(run.id) || undefined);
    }
  }
  const nowMs = now();
  const unlockEditIds: string[] = [];
  for (const id of queuedIds) {
    const latest = get(id);
    if (!latest || latest.status !== 'queued') continue;
    if (isUserOriginatedQueuedRun(latest)) {
      const hadInterruptedPredecessor = interruptedTargets.has(targetKey(latest.request));
      const isStale = nowMs - latest.createdAt > STALE_RESTORE_QUEUE_MS;
      if (hadInterruptedPredecessor || isStale) {
        const reason = hadInterruptedPredecessor ? 'interrupted_predecessor' : 'stale';
        if (
          latest.restorePaused !== true ||
          latest.restorePauseReason !== reason ||
          latest.editLockedAt !== undefined
        ) {
          update(
            latest.id,
            'restore_paused',
            {
              restorePaused: true,
              restorePauseReason: reason,
              editLockedAt: undefined,
            },
            { reason },
          );
        }
        continue;
      }
    }
    if (latest.editLockedAt !== undefined) {
      unlockEditIds.push(latest.id);
    }
  }
  if (unlockEditIds.length > 0) {
    store.transaction(() => {
      for (const id of unlockEditIds) {
        const latest = get(id);
        if (latest && latest.status === 'queued' && latest.editLockedAt !== undefined) {
          store.put<Run>(STORE_TABLES.runs, { ...latest, editLockedAt: undefined });
        }
      }
    });
  }
}
