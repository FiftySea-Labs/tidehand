import type { Data, Run, RunRequest, RunStep } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { queryActiveRuns } from '../storage/indexed-queries';
import { redactText } from '../diagnostics/redact';
import type { WorkspaceStore } from '../storage/sqlite';
import { reconstructAllRunSteps } from './run-steps-history';

export const STALE_RESTORE_QUEUE_MS = 60 * 60_000;

function collectUnknownSteps(run: Run | undefined, store?: WorkspaceStore): RunStep[] {
  const inlineUnknown = (run?.steps ?? []).filter((step) => step.status === 'unknown');
  if (!run || !store?.db) {
    return inlineUnknown;
  }
  const mayHaveEvictedSteps = (run.totalStepCount ?? 0) > (run.steps?.length ?? 0);
  if (inlineUnknown.length > 0 && !mayHaveEvictedSteps) {
    return inlineUnknown;
  }
  return reconstructAllRunSteps(store, run).filter((step) => step.status === 'unknown');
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
  for (const run of queryActiveRuns(store)) {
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
