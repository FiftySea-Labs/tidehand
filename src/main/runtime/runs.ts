import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import {
  HostError,
  type Data,
  type Domains,
  type Execution,
  type Handlers,
  type Item,
  type Models,
  type PreparedRun,
  type ModelSelection,
  type Run,
  type RunRequest,
  type Runs,
  type RunStatus,
  type AttemptPhase,
} from '../../shared/host';
import type { WorkspaceStore } from '../storage/sqlite';
import { queryQueuedRuns } from '../storage/indexed-queries';
import { buildErrorRef, extractErrorDiagnostic } from '../diagnostics/error-ref';
import { createLogger, withLogContext } from '../diagnostics/logger';
import { redactText } from '../diagnostics/redact';
import { formatToolStepErrorDetail } from '../../shared/tool-errors';
import { createAttention } from './attention';
import { PlanContinuationTracker } from './plan-continuation';
import { createRunSteerAndQueueHandlers } from './run-steer-handlers';

const runLog = createLogger('runtime:runs');

const TERMINAL_RUN_STATUSES = new Set<RunStatus>(['succeeded', 'partial', 'failed', 'cancelled', 'interrupted']);
export const terminal = (status: RunStatus) => TERMINAL_RUN_STATUSES.has(status);

type Attempt = Item & {
  runId: string;
  phase: AttemptPhase;
  sent: boolean;
  accepted: boolean;
  unknown: boolean;
  stopped: boolean;
  rejected: boolean;
};
type Lease = NonNullable<PreparedRun['resourceKeys']>[number];
type RunPriority = 0 | 1 | 2;
type Active = {
  controller: AbortController;
  /** Active park reasons (e.g. 'ask:<seq>', 'wait:<childId>:<seq>', 'lease:acquire'); parked iff size > 0 && activeWorkBranches === 0. */
  parkReasons: Set<string>;
  /** Count of actively executing non-waiting parallel DAG sub-branches; suppresses slot release while > 0. */
  activeWorkBranches: number;
  /** True while waiting in unpark() to reclaim a concurrency slot; given priority over new queued starts in pump(). */
  awaitingUnpark: boolean;
  key: string;
  priority: RunPriority;
  leases: Lease[];
  done?: Promise<void>;
};

const isEffectivelyParked = (item: Active): boolean => item.parkReasons.size > 0 && item.activeWorkBranches === 0;

type WorkBranchToken = {
  runId: string;
  suspendedAsks: number;
};

const stable = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  return `{${Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stable(entry)}`)
    .join(',')}}`;
};

function targetKey(request: RunRequest) {
  return request.executor.kind === 'flow'
    ? `flow:${request.executor.id}`
    : `bot:${request.executor.id}:${request.target.sessionId ?? request.target.reviewId ?? 'default'}`;
}

function canonical(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}
function overlaps(left: Lease, right: Lease) {
  if (!left.write && !right.write) return false;
  const a = left.path.normalize('NFC').toLowerCase();
  const b = right.path.normalize('NFC').toLowerCase();
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep) || b.startsWith(a.endsWith(sep) ? a : a + sep);
}

export function createRuntime(store: WorkspaceStore, now = Date.now, parallelism = 4) {
  const active = new Map<string, Active>();
  const liveRuns = new Map<
    string,
    {
      run: Run;
      pendingEvents: Array<{ runId: string; seq: number; type: string; payload: Data }>;
      lastPersistedAt: number;
    }
  >();
  const STREAM_DELTA_FLUSH_MS = 50;
  const STREAM_DB_CHECKPOINT_MS = 500;
  const change = new EventEmitter();
  change.setMaxListeners(0);
  let domains: Domains;
  let models: Models;
  let paused = true;
  let ending = false;
  let scheduled = false;
  let waitParkSeq = 0;
  let editLockWakeTimer: ReturnType<typeof setTimeout> | undefined;
  let editLockWakeAt: number | undefined;
  const workBranchStorage = new AsyncLocalStorage<WorkBranchToken>();
  const get = (id: string) => liveRuns.get(id)?.run ?? store.get<Run>('runs', id);
  const attention = createAttention(store, get, now);
  const settledListeners = new Set<(run: Run) => void>();
  const eventListeners = new Set<
    (event: { runId: string; seq: number; type: string; payload: Data }, run: Run) => void
  >();
  const exemptScheduleRuns = new Map<string, string>();
  const promotingRuns = new Map<string, { token: string; activeRunId: string }>();
  const attempts = (id: string) => store.list<Attempt>('run_attempts').filter((attempt) => attempt.runId === id);
  const thisRunInDoubt = (id: string) =>
    attempts(id).some((a) => a.unknown || (a.sent && !a.rejected && !a.stopped && a.phase !== 'terminal'));

  /** Flushes any buffered in-memory streaming deltas for `id` into SQLite before durable writes or reads. */
  function flushLiveRunToStore(id: string): void {
    const entry = liveRuns.get(id);
    if (!entry || entry.pendingEvents.length === 0) return;
    const eventsToPersist = entry.pendingEvents;
    store.transaction(() => {
      store.put('runs', entry.run);
      for (const ev of eventsToPersist) {
        store.append(ev);
      }
    });
    // Clear only after the transaction commits so a storage failure never drops buffered events.
    if (entry.pendingEvents === eventsToPersist) {
      entry.pendingEvents = [];
    } else {
      entry.pendingEvents = entry.pendingEvents.slice(eventsToPersist.length);
    }
    entry.lastPersistedAt = now();
  }

  /**
   * Applies high-frequency streaming deltas in memory and notifies live listeners immediately,
   * checkpointing to SQLite at most once per `STREAM_DB_CHECKPOINT_MS` to avoid 28Hz 2MB writes.
   */
  function updateStreamingDelta(
    id: string,
    type: 'delta' | 'reasoning_delta',
    patch: Partial<Run>,
    payload: Data = {},
  ): Run {
    const previous = get(id);
    if (!previous) throw new HostError('NOT_FOUND');
    if (terminal(previous.status)) return previous;
    const next: Run = { ...previous, ...patch, id, lastSeq: previous.lastSeq + 1 };
    const event = { runId: id, seq: next.lastSeq, type, payload };
    const existing = liveRuns.get(id);
    if (existing) {
      existing.run = next;
      existing.pendingEvents.push(event);
    } else {
      liveRuns.set(id, {
        run: next,
        pendingEvents: [event],
        lastPersistedAt: now(),
      });
    }
    const entry = liveRuns.get(id)!;
    if (now() - entry.lastPersistedAt >= STREAM_DB_CHECKPOINT_MS) {
      try {
        flushLiveRunToStore(id);
      } catch {
        // Keep buffered events intact for the next checkpoint or terminal flush.
        store.emitScopeChange?.('runs:delta', false);
      }
    } else {
      store.emitScopeChange?.('runs:delta', false);
    }
    for (const listener of eventListeners) {
      try {
        listener(event, next);
      } catch (err) {
        runLog.warn('Run delta event listener failed', {
          runId: id,
          eventType: event.type,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return next;
  }

  function update(id: string, type: string, patch: Partial<Run>, payload: Data = {}): Run {
    flushLiveRunToStore(id);
    const previous = get(id);
    if (!previous) throw new HostError('NOT_FOUND');
    if (terminal(previous.status)) return previous;
    const next: Run = { ...previous, ...patch, id, lastSeq: previous.lastSeq + 1 };
    const event = { runId: id, seq: next.lastSeq, type, payload };
    store.transaction(() => {
      store.put('runs', next);
      store.append(event);
    });
    // `flushLiveRunToStore` has already drained pending deltas, so dropping the live cache entry
    // keeps `get(id)` aligned with SQLite transaction visibility (including rollback recovery).
    liveRuns.delete(id);
    const dispatchEvents = () => {
      for (const listener of eventListeners) {
        try {
          listener(event, next);
        } catch (err) {
          runLog.warn('Run update event listener failed', {
            runId: id,
            eventType: type,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    };
    if (typeof store.afterCommit === 'function') {
      store.afterCommit(dispatchEvents);
    } else {
      dispatchEvents();
    }
    return next;
  }

  function publish() {
    change.emit('changed');
    pump();
  }

  function finalizePendingUiBlocks(current: Run, status: RunStatus, patch: Partial<Run>): Partial<Run> {
    const blocks = patch.uiBlocks ?? current.uiBlocks;
    if (!blocks?.some((block) => block.kind === 'image_generation' && block.status === 'generating')) {
      return patch;
    }
    const interrupted = status === 'cancelled' || status === 'interrupted';
    const nextStatus = interrupted ? ('interrupted' as const) : ('failed' as const);
    const fallbackError = interrupted
      ? 'Image generation was interrupted.'
      : 'Image generation did not return an image.';
    const endedAt = patch.endedAt ?? now();
    return {
      ...patch,
      uiBlocks: blocks.map((block) =>
        block.kind === 'image_generation' && block.status === 'generating'
          ? { ...block, status: nextStatus, error: block.error ?? fallbackError, completedAt: endedAt }
          : block,
      ),
    };
  }

  function finish(id: string, prepared: PreparedRun | undefined, status: RunStatus, patch: Partial<Run> = {}) {
    // Flush already-broadcast streaming deltas in their own transaction before entering the
    // terminal settlement transaction so a `domains.settle()` rollback never drops buffered
    // reasoning/text or regresses `lastSeq` below what live clients have already received.
    try {
      flushLiveRunToStore(id);
    } catch {
      // Best-effort pre-flush; `update()` below will retry inside the settlement path.
    }
    try {
      store.transaction(() => {
        const previous = get(id);
        const finalizedPatch = previous ? finalizePendingUiBlocks(previous, status, patch) : patch;
        const next = update(
          id,
          'settled',
          { status, endedAt: now(), ...finalizedPatch },
          {
            status,
            ...(finalizedPatch.error ? { error: finalizedPatch.error } : {}),
            ...(finalizedPatch.errorDetail ? { errorDetail: finalizedPatch.errorDetail } : {}),
          },
        );
        if (next.status === status) domains.settle(next, prepared);
      });
    } catch {
      update(
        id,
        'settled',
        {
          status: 'interrupted',
          endedAt: now(),
          error: 'RESULT_PERSIST_FAILED',
          needsVerification: thisRunInDoubt(id),
          ...('text' in patch ? { text: patch.text } : {}),
        },
        { status: 'interrupted', error: 'RESULT_PERSIST_FAILED' },
      );
    }
    attention.invalidateRun(id);
    exemptScheduleRuns.delete(id);
    const settled = get(id);
    if (settled && terminal(settled.status)) {
      const ctx = {
        runId: settled.id,
        executorId: settled.request.executor.id,
        sessionId: settled.request.target.sessionId,
        ...(settled.error ? { errRef: settled.errorDetail?.errRef ?? buildErrorRef(settled.error) } : {}),
      };
      const meta = {
        status: settled.status,
        trigger: settled.request.trigger,
        error: settled.error,
        durationMs: settled.timing?.durationMs,
        ttftMs: settled.timing?.ttftMs,
        harness: settled.actualModel?.harness,
        modelId: settled.actualModel?.modelId,
        decision: settled.actualModel?.decision,
        fallbackReason: settled.actualModel?.fallbackReason,
      };
      if (settled.status === 'failed' || settled.status === 'interrupted') {
        runLog.warn(
          `Run ${settled.status}: ${settled.error ?? 'unknown'}`,
          { ...meta, errorDetail: settled.errorDetail },
          ctx,
        );
      } else {
        runLog.info(`Run ${settled.status}`, meta, ctx);
      }
      for (const listener of settledListeners) {
        try {
          listener(settled);
        } catch (err) {
          runLog.warn('Run settled listener failed', {
            runId: settled.id,
            status: settled.status,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    publish();
  }

  function slots() {
    return Array.from(active.values()).filter((value) => !isEffectivelyParked(value)).length;
  }

  function hasAwaitingUnpark(priority: RunPriority): boolean {
    for (const item of active.values()) {
      if (item.awaitingUnpark && item.priority <= priority) return true;
    }
    return false;
  }

  function clearEditLockWake(): void {
    if (editLockWakeTimer !== undefined) {
      clearTimeout(editLockWakeTimer);
      editLockWakeTimer = undefined;
    }
    editLockWakeAt = undefined;
  }

  function scheduleEditLockWake(expiryAt: number): void {
    if (ending) return;
    if (editLockWakeTimer !== undefined && editLockWakeAt !== undefined && editLockWakeAt <= expiryAt) {
      return;
    }
    clearEditLockWake();
    editLockWakeAt = expiryAt;
    const delayMs = Math.max(50, expiryAt - now());
    editLockWakeTimer = setTimeout(() => {
      editLockWakeTimer = undefined;
      editLockWakeAt = undefined;
      pump();
    }, delayMs);
    editLockWakeTimer.unref?.();
  }

  function sleepUntilChanged(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new HostError('EXECUTION_CANCELLED'));
    return new Promise((accept, reject) => {
      const clear = () => {
        change.off('changed', proceed);
        signal?.removeEventListener('abort', abort);
      };
      const proceed = () => {
        clear();
        accept();
      };
      const abort = () => {
        clear();
        reject(new HostError('EXECUTION_CANCELLED'));
      };
      change.once('changed', proceed);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  const backgroundSlotCap = parallelism >= 3 ? parallelism - 1 : parallelism;

  function canAcquireSlot(priority: RunPriority): boolean {
    const used = slots();
    if (used >= parallelism) return false;
    if (priority === 2 && used >= backgroundSlotCap) return false;
    return true;
  }

  async function unpark(item: Active, reason: string) {
    if (!item.parkReasons.has(reason)) return;
    if (item.parkReasons.size > 1 || item.activeWorkBranches > 0) {
      item.parkReasons.delete(reason);
      return;
    }
    item.awaitingUnpark = true;
    try {
      while (!ending && !item.controller.signal.aborted && (paused || !canAcquireSlot(item.priority)))
        await sleepUntilChanged(item.controller.signal);
      if (ending || item.controller.signal.aborted) {
        item.parkReasons.delete(reason);
        throw new HostError('EXECUTION_CANCELLED');
      }
      item.parkReasons.delete(reason);
    } finally {
      item.awaitingUnpark = false;
      // Release any remaining concurrency slots to queued runs that yielded while awaitingUnpark was set.
      pump();
    }
  }

  function ancestors(run: Run): Set<string> {
    const ids = new Set<string>();
    let parent = run.request.parentRunId;
    while (parent && !ids.has(parent)) {
      ids.add(parent);
      parent = get(parent)?.request.parentRunId;
    }
    return ids;
  }

  /**
   * Async background child runs (`start_bot_task`) retain `parentRunId` for lineage and cycle
   * protection, but are decoupled from parent-turn exit/cancellation lifecycle.
   */
  function isDetachedFromParent(run: Run): boolean {
    return run.request.detachFromParent === true || run.request.origin?.asyncTask === true;
  }

  /**
   * Three-tier run priority:
   * - 0: Interactive user turns (`bot_message`, `group_message`, `flow_manual`).
   * - 1: Delegation wakeups and synchronous `object_call` delegations.
   * - 2: Background workloads (detached async tasks, schedules, follow-ups, memory reviews).
   */
  function runPriority(run: Run): RunPriority {
    const { trigger, origin } = run.request;
    if (trigger === 'group_message' || trigger === 'flow_manual') return 0;
    if (trigger === 'bot_message') {
      if (origin?.kind === 'webhook') return 2;
      return origin?.delegationWakeup === true || origin?.kind === 'wait_wake' ? 1 : 0;
    }
    if (trigger === 'object_call') {
      return isDetachedFromParent(run) ? 2 : 1;
    }
    return 2;
  }

  const EDIT_LOCK_TTL_MS = 60_000;
  function isEditLocked(run: Run): boolean {
    return typeof run.editLockedAt === 'number' && now() - run.editLockedAt < EDIT_LOCK_TTL_MS;
  }
  function queueOrderOf(run: Run): number {
    return typeof run.queueOrder === 'number' ? run.queueOrder : run.createdAt;
  }

  function pump() {
    if (scheduled || paused || ending) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (paused || ending) return;
      const queued = queryQueuedRuns(store).sort(
        (a, b) => runPriority(a) - runPriority(b) || queueOrderOf(a) - queueOrderOf(b) || a.createdAt - b.createdAt,
      );
      const lockedTargets = new Set<string>();
      let earliestEditLockExpiry: number | undefined;
      let hitSlotCap = false;
      for (const run of queued) {
        if (slots() >= parallelism) {
          hitSlotCap = true;
          break;
        }
        if (active.has(run.id)) continue;
        const priority = runPriority(run);
        const key = targetKey(run.request);
        const editLocked = isEditLocked(run);
        if (editLocked || promotingRuns.has(run.id)) {
          if (editLocked && typeof run.editLockedAt === 'number') {
            const expiry = run.editLockedAt + EDIT_LOCK_TTL_MS;
            if (earliestEditLockExpiry === undefined || expiry < earliestEditLockExpiry) {
              earliestEditLockExpiry = expiry;
            }
          }
          // Hold this target's FIFO queue while the head item is being edited or promoted so it cannot race out.
          lockedTargets.add(key);
          continue;
        }
        if (lockedTargets.has(key)) continue;
        if (!canAcquireSlot(priority) || hasAwaitingUnpark(priority)) continue;
        const blocker = Array.from(active).find(([, row]) => row.key === key);
        if (blocker) {
          if (ancestors(run).has(blocker[0])) finish(run.id, undefined, 'failed', { error: 'RESOURCE_CONFLICT' });
          continue;
        }
        if (run.request.parentRunId && !isDetachedFromParent(run) && !active.has(run.request.parentRunId)) {
          const parent = get(run.request.parentRunId);
          if (!parent || terminal(parent.status)) {
            finish(run.id, undefined, 'cancelled');
            continue;
          }
        }
        const item: Active = {
          controller: new AbortController(),
          parkReasons: new Set(),
          activeWorkBranches: 0,
          awaitingUnpark: false,
          key,
          priority,
          leases: [],
        };
        active.set(run.id, item);
        item.done = withLogContext(
          {
            runId: run.id,
            executorId: run.request.executor.id,
            sessionId: run.request.target.sessionId,
          },
          () => execute(run, item),
        ).finally(() => {
          active.delete(run.id);
          publish();
        });
      }
      if (earliestEditLockExpiry !== undefined) {
        scheduleEditLockWake(earliestEditLockExpiry);
      } else if (!hitSlotCap) {
        clearEditLockWake();
      }
    });
  }

  async function execute(run: Run, item: Active) {
    const signal = item.controller.signal;
    let prepared: PreparedRun | undefined;
    let buffer = '';
    let reasoningBuffer = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sendIntentAt: number | undefined;
    let firstTokenAt: number | undefined;
    function buildTiming(runNow: Run, endedAt: number, usage?: Run['usage']): Run['timing'] {
      const started = runNow.startedAt ?? sendIntentAt ?? runNow.createdAt;
      const queuedMs = runNow.startedAt !== undefined ? Math.max(0, runNow.startedAt - runNow.createdAt) : undefined;
      const durationMs = Math.max(0, endedAt - started);
      const ttftMs =
        firstTokenAt !== undefined && sendIntentAt !== undefined && firstTokenAt >= sendIntentAt
          ? firstTokenAt - sendIntentAt
          : undefined;
      const generationMs = firstTokenAt !== undefined && endedAt >= firstTokenAt ? endedAt - firstTokenAt : undefined;
      const outTokens = (usage?.outputTokens ?? 0) + (usage?.reasoningTokens ?? 0);
      const tokensPerSec =
        generationMs !== undefined && generationMs >= 100 && outTokens > 0
          ? Math.round((outTokens / (generationMs / 1000)) * 10) / 10
          : undefined;
      return {
        ...(queuedMs !== undefined ? { queuedMs } : {}),
        ...(ttftMs !== undefined ? { ttftMs } : {}),
        durationMs,
        ...(generationMs !== undefined ? { generationMs } : {}),
        ...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
      };
    }
    function flush() {
      if (timer) clearTimeout(timer);
      timer = undefined;
      if (!buffer && !reasoningBuffer) return;
      const current = get(run.id);
      if (!current || terminal(current.status)) {
        buffer = '';
        reasoningBuffer = '';
        return;
      }
      const text = buffer.slice(0, Math.max(0, 2_000_000 - current.text.length));
      const reasoningChunk = reasoningBuffer.slice(0, Math.max(0, 512_000 - (current.reasoning?.length ?? 0)));
      buffer = '';
      reasoningBuffer = '';
      if (reasoningChunk) {
        updateStreamingDelta(
          run.id,
          'reasoning_delta',
          { reasoning: (current.reasoning ?? '') + reasoningChunk },
          run.request.trigger === 'follow_up' ? {} : { text: reasoningChunk },
        );
      }
      if (text) {
        const refreshed = get(run.id);
        if (refreshed && !terminal(refreshed.status)) {
          updateStreamingDelta(
            run.id,
            'delta',
            { text: refreshed.text + text },
            run.request.trigger === 'follow_up' ? {} : { text },
          );
        }
      }
      // Deltas never change concurrency slots or queued state, so skip `pump()`.
      change.emit('changed');
    }

    // Reference-count concurrent `ask()` calls (e.g. parallel tool approvals in one turn)
    // so settling one card never prematurely unparks the run or clobbers `run.status`
    // while sibling attention cards are still pending.
    let activeAskCount = 0;
    let activeApprovalCount = 0;
    let activeInputCount = 0;
    let askParkSeq = 0;
    let preAskStage: 'preparing' | 'running' = 'running';

    async function ask(kind: 'input' | 'approval', details: Data): Promise<Data> {
      if (activeAskCount === 0) {
        const currentStatus = get(run.id)?.status;
        preAskStage = currentStatus === 'running' || currentStatus === 'dispatching' ? 'running' : 'preparing';
      }
      activeAskCount += 1;
      if (kind === 'approval') activeApprovalCount += 1;
      else activeInputCount += 1;

      const parkReason = `ask:${++askParkSeq}`;
      const branch = workBranchStorage.getStore();
      const suspendBranch = branch !== undefined && branch.runId === run.id;
      if (suspendBranch) {
        branch.suspendedAsks += 1;
        if (branch.suspendedAsks === 1) {
          item.activeWorkBranches = Math.max(0, item.activeWorkBranches - 1);
        }
      }

      const waitingStatus = activeApprovalCount > 0 ? 'waiting_approval' : 'waiting_input';
      if (get(run.id)?.status !== waitingStatus) {
        update(run.id, 'waiting', { status: waitingStatus }, { kind, status: waitingStatus, runStatus: waitingStatus });
      }
      item.parkReasons.add(parkReason);
      publish();

      try {
        return await attention.ask(run, kind, details, signal);
      } finally {
        activeAskCount = Math.max(0, activeAskCount - 1);
        if (kind === 'approval') activeApprovalCount = Math.max(0, activeApprovalCount - 1);
        else activeInputCount = Math.max(0, activeInputCount - 1);

        try {
          const latest = get(run.id);
          if (signal.aborted || !latest || terminal(latest.status)) {
            // Run was cancelled or settled; release park reason without unpark/resume transitions.
            item.parkReasons.delete(parkReason);
          } else if (activeAskCount > 0) {
            item.parkReasons.delete(parkReason);
            const remainingStatus = activeApprovalCount > 0 ? 'waiting_approval' : 'waiting_input';
            if (latest.status !== remainingStatus) {
              update(
                run.id,
                'waiting',
                { status: remainingStatus },
                {
                  kind: activeApprovalCount > 0 ? 'approval' : 'input',
                  status: remainingStatus,
                  runStatus: remainingStatus,
                },
              );
            }
            publish();
          } else {
            await unpark(item, parkReason);
            const afterUnpark = get(run.id);
            if (
              !signal.aborted &&
              afterUnpark &&
              (afterUnpark.status === 'waiting_approval' || afterUnpark.status === 'waiting_input')
            ) {
              const resumeStage = afterUnpark.startedAt !== undefined ? 'running' : preAskStage;
              update(run.id, 'resumed', { status: resumeStage }, { status: resumeStage, runStatus: resumeStage });
            }
          }
        } finally {
          if (suspendBranch) {
            branch.suspendedAsks = Math.max(0, branch.suspendedAsks - 1);
            if (branch.suspendedAsks === 0) {
              item.activeWorkBranches += 1;
            }
          }
        }
      }
    }

    try {
      update(run.id, 'preparing', { status: 'preparing' }, { status: 'preparing', runStatus: 'preparing' });
      prepared = await domains.prepare(get(run.id)!);
      if (prepared.metadata?.preRunSkip) {
        const startedAt = now();
        finish(run.id, prepared, 'succeeded', {
          startedAt,
          text: '',
          timing: { queuedMs: Math.max(0, startedAt - run.createdAt), durationMs: 0 },
        });
        return;
      }
      const catchUp = run.request.origin?.readOnlyCatchUp === true;
      if (catchUp) {
        if (!permitsReadOnlyCatchUp(run.request)) throw new HostError('READ_ONLY_UNVERIFIED');
        prepared.tools = prepared.tools?.filter((tool) => tool.name === 'read_file');
        prepared.requiresTools = (prepared.tools?.length ?? 0) > 0;
        if (prepared.resourceKeys?.some((resource) => resource.write)) throw new HostError('READ_ONLY_TOOL_REQUIRED');
      }
      if (signal.aborted) throw new HostError('EXECUTION_CANCELLED');
      const requested = (prepared.resourceKeys ?? []).map((lease) => ({
        path: canonical(lease.path),
        write: lease.write,
      }));
      const findBlocker = () =>
        Array.from(active).find(
          ([id, other]) => id !== run.id && other.leases.some((a) => requested.some((b) => overlaps(a, b))),
        );
      const leaseParkReason = 'lease:acquire';
      while (true) {
        if (signal.aborted) throw new HostError('EXECUTION_CANCELLED');
        const blocker = findBlocker();
        if (blocker) {
          if (run.request.trigger === 'schedule') throw new HostError('RESOURCE_BUSY');
          if (ancestors(run).has(blocker[0])) throw new HostError('RESOURCE_CONFLICT');
          item.parkReasons.add(leaseParkReason);
          publish();
          await sleepUntilChanged(signal);
          continue;
        }
        if (paused) {
          item.parkReasons.add(leaseParkReason);
          publish();
          await unpark(item, leaseParkReason);
          continue;
        }
        if (item.parkReasons.has(leaseParkReason)) {
          await unpark(item, leaseParkReason);
          continue;
        }
        break;
      }
      if (signal.aborted) throw new HostError('EXECUTION_CANCELLED');
      validateRule(run.request);
      item.leases = requested;
      const execution: Execution = {
        run: get(run.id)!,
        prepared,
        signal,
        attempt(source) {
          const id = randomUUID();
          store.transaction(() => {
            store.put<Attempt>('run_attempts', {
              id,
              runId: run.id,
              phase: 'prepared',
              source,
              sent: false,
              accepted: false,
              unknown: false,
              stopped: false,
              rejected: false,
              createdAt: now(),
            });
            update(run.id, 'attempt', { actualModel: source }, { attemptId: id });
          });
          return id;
        },
        phase(id, phase, evidence = {}) {
          const previous = store.get<Attempt>('run_attempts', id);
          if (!previous || previous.runId !== run.id || terminal(get(run.id)!.status)) return;
          if (phase === 'send_intent') {
            if (signal.aborted || paused || ending) throw new HostError('EXECUTION_CANCELLED');
            validateRule(run.request, run.id);
            domains.validatePrepared?.(get(run.id)!, execution.prepared);
            if (catchUp && !permitsReadOnlyCatchUp(run.request)) throw new HostError('READ_ONLY_UNVERIFIED');
            sendIntentAt ??= now();
          }
          const next: Attempt = {
            ...previous,
            phase,
            evidence,
            updatedAt: now(),
            sent: previous.sent || phase === 'send_intent',
            accepted: previous.accepted || phase === 'accepted',
            unknown: previous.unknown || phase === 'unknown',
            stopped: previous.stopped || evidence.cancelled === true,
            rejected: previous.rejected || (phase === 'rejected_unexecuted' && !previous.accepted),
          };
          store.transaction(() => {
            store.put('run_attempts', next);
            const currentRun = get(run.id)!;
            const status = currentRun.status;
            const wasUnstarted = currentRun.startedAt === undefined;
            const startedAt = wasUnstarted && phase === 'accepted' ? now() : currentRun.startedAt;
            const isWaitingStatus = status === 'waiting_approval' || status === 'waiting_input';
            const preserveStatus = status === 'cancelling' || isWaitingStatus || activeAskCount > 0;
            const transition = preserveStatus
              ? wasUnstarted && phase === 'accepted'
                ? { startedAt }
                : {}
              : phase === 'send_intent'
                ? { status: 'dispatching' as const }
                : phase === 'accepted'
                  ? { status: 'running' as const, startedAt }
                  : {};
            update(run.id, 'attempt_phase', transition, {
              attemptId: id,
              phase,
              ...(transition.status ? { runStatus: transition.status } : {}),
            });
            if (!preserveStatus && phase === 'accepted' && wasUnstarted) {
              update(run.id, 'started', {}, { status: 'running', runStatus: 'running', startedAt });
            }
          });
          publish();
        },
        delta(text) {
          if (signal.aborted) return;
          if (text && firstTokenAt === undefined) firstTokenAt = now();
          buffer = (buffer + text).slice(0, 256_000);
          timer ??= setTimeout(flush, STREAM_DELTA_FLUSH_MS);
        },
        reasoningDelta(text) {
          if (signal.aborted || !text) return;
          if (firstTokenAt === undefined) firstTokenAt = now();
          reasoningBuffer = (reasoningBuffer + text).slice(0, 128_000);
          timer ??= setTimeout(flush, STREAM_DELTA_FLUSH_MS);
        },
        recordStep(step) {
          const current = get(run.id);
          if (!current || terminal(current.status)) return;
          const existing = current.steps ?? [];
          const index = existing.findIndex((item) => item.id === step.id);
          const steps =
            index >= 0 ? existing.map((item, i) => (i === index ? step : item)) : [...existing.slice(-79), step];
          update(
            run.id,
            step.status === 'running' ? 'tool_start' : 'tool_end',
            { steps },
            {
              stepId: step.id,
              id: step.id,
              kind: step.kind,
              name: step.name,
              label: step.label,
              title: step.label,
              status: step.status,
              startedAt: step.startedAt,
              ...(step.endedAt !== undefined ? { endedAt: step.endedAt } : {}),
              ...(step.error ? { error: step.error, summary: step.error } : {}),
              ...(step.errorDetail ? { errorDetail: step.errorDetail } : {}),
            },
          );
          if (step.status === 'failed' || step.status === 'unknown') {
            runLog.warn(
              `Tool step ${step.status}: ${step.name}`,
              { stepId: step.id, label: step.label, error: step.error },
              {
                runId: run.id,
                toolCallId: step.id,
                errRef: step.error ? buildErrorRef(step.error, 'tool') : undefined,
              },
            );
          } else if (step.status === 'running') {
            runLog.debug(
              `Tool step started: ${step.name}`,
              { stepId: step.id, label: step.label },
              { runId: run.id, toolCallId: step.id },
            );
          }
          publish();
        },
        recordDagSteps(stepResults) {
          const current = get(run.id);
          if (!current || terminal(current.status)) return;
          update(run.id, 'dag_steps', { result: { ...current.result, stepResults } }, { stepResults });
          publish();
        },
        recordUiBlock(block) {
          const current = get(run.id);
          if (!current || terminal(current.status)) return;
          const existing = current.uiBlocks ?? [];
          const index = existing.findIndex((item) => item.id === block.id);
          const uiBlocks =
            index >= 0 ? existing.map((item, i) => (i === index ? block : item)) : [...existing.slice(-11), block];
          update(
            run.id,
            'ui_block',
            { uiBlocks },
            {
              blockId: block.id,
              kind: block.kind,
              ...(block.kind === 'image_generation' || block.kind === 'mobile_actions' ? { block } : {}),
            },
          );
          publish();
        },
        stageGeneratedImage: domains.stageRunAttachment
          ? (p) => domains.stageRunAttachment!(get(run.id) ?? run, p)
          : undefined,
        ask,
        approveNativeTool: domains.approveNativeTool ? (d) => domains.approveNativeTool!(execution, d) : undefined,
        async trackWorkBranch<T>(fn: () => Promise<T>): Promise<T> {
          const token: WorkBranchToken = { runId: run.id, suspendedAsks: 0 };
          item.activeWorkBranches += 1;
          try {
            return await workBranchStorage.run(token, fn);
          } finally {
            if (token.suspendedAsks === 0) {
              item.activeWorkBranches = Math.max(0, item.activeWorkBranches - 1);
            }
            if (isEffectivelyParked(item)) {
              publish();
            }
          }
        },
        callTool(attemptId, callId, name, input) {
          if (signal.aborted || paused || ending) throw new HostError('EXECUTION_CANCELLED');
          validateRule(run.request, run.id);
          try {
            domains.validatePrepared?.(get(run.id)!, execution.prepared, { toolName: name, input });
          } catch (cause) {
            const error = cause instanceof HostError ? cause : new HostError('TOOL_EXECUTION_FAILED');
            if (error.code !== 'EXECUTION_CANCELLED' && error.code !== 'RUN_CANCELLED') {
              const detailToolName =
                typeof error.details?.toolName === 'string' && error.details.toolName.trim()
                  ? error.details.toolName.trim()
                  : undefined;
              const effectiveName =
                detailToolName ??
                (name === 'tool_call' && typeof input?.name === 'string' && input.name.trim()
                  ? input.name.trim()
                  : name === 'invoke_flow_tool' && typeof input?.toolName === 'string' && input.toolName.trim()
                    ? input.toolName.trim()
                    : name);
              const errorDetail = formatToolStepErrorDetail(error);
              const ts = now();
              execution.recordStep?.({
                id: `precheck:${attemptId}:${callId}`,
                kind: 'tool',
                name: effectiveName,
                label: effectiveName,
                startedAt: ts,
                endedAt: ts,
                status: 'failed',
                error: error.code,
                ...(errorDetail ? { errorDetail } : {}),
              });
            }
            throw cause;
          }
          if (catchUp && name !== 'read_file') throw new HostError('READ_ONLY_TOOL_REQUIRED');
          return domains.callTool(execution, attemptId, callId, name, input);
        },
      };
      const allowAutoContinue =
        !catchUp &&
        (run.request.origin?.continueUntilDone === true ||
          (run.request.executor.kind === 'flow' &&
            run.request.origin?.disableAutoContinue !== true &&
            prepared.metadata?.allowAutoContinue === true));
      const continuationTracker = allowAutoContinue ? new PlanContinuationTracker() : undefined;
      let turnToolCalls = 0;
      const origCallTool = execution.callTool;
      execution.callTool = (attemptId, callId, name, input) => {
        turnToolCalls += 1;
        return origCallTool(attemptId, callId, name, input);
      };

      const useDagRunner =
        run.request.executor.kind === 'flow' &&
        prepared.metadata?.executionMode === 'dag' &&
        typeof domains.executeDagFlow === 'function';
      if (useDagRunner) {
        const currentBeforeDag = get(run.id);
        if (currentBeforeDag && !terminal(currentBeforeDag.status) && currentBeforeDag.startedAt === undefined) {
          const startedAt = now();
          update(
            run.id,
            'started',
            { status: 'running', startedAt },
            { status: 'running', runStatus: 'running', startedAt },
          );
          publish();
        }
      }
      let result = useDagRunner
        ? await domains.executeDagFlow!(execution, (subExecution) => models.execute(subExecution))
        : await models.execute(execution);
      let continuationLimitReached = false;
      while (
        !useDagRunner &&
        continuationTracker &&
        !signal.aborted &&
        !thisRunInDoubt(run.id) &&
        (result.status ?? 'succeeded') === 'succeeded'
      ) {
        const answerText = (result.text ?? get(run.id)?.text ?? '').trim();
        const decision = continuationTracker.evaluate({
          answerText,
          worked: turnToolCalls > 0,
        });
        if (decision.action !== 'continue') {
          if (decision.reason === 'continuation_limit') continuationLimitReached = true;
          break;
        }
        turnToolCalls = 0;
        // Mutate messages in place so `execution.prepared` keeps its object identity for tool-index lookups.
        execution.prepared.messages = [
          ...execution.prepared.messages,
          { role: 'assistant', content: answerText },
          { role: 'user', content: decision.prompt },
        ];
        result = await models.execute(execution);
      }
      if (continuationLimitReached) {
        result = {
          ...result,
          data: {
            ...(result.data ?? {}),
            continuationLimitReached: true,
            continuationCount: continuationTracker?.count,
          },
        };
      }
      flush();
      if (thisRunInDoubt(run.id)) {
        finish(run.id, execution.prepared, 'interrupted', { error: 'EXECUTION_UNKNOWN', needsVerification: true });
      } else {
        const outcome = execution.prepared.metadata?.stepOutcome as Data | undefined;
        const outcomeStatus = outcome?.status;
        const finalStatus = signal.aborted
          ? 'cancelled'
          : outcomeStatus === 'failed' || outcomeStatus === 'partial'
            ? outcomeStatus
            : (result.status ?? 'succeeded');
        const usageRaw = result.data?.usage;
        const usage =
          usageRaw && typeof usageRaw === 'object' && !Array.isArray(usageRaw) ? (usageRaw as Run['usage']) : undefined;
        const currentRun = get(run.id)!;
        const endedAt = now();
        finish(run.id, execution.prepared, finalStatus, {
          text: result.text ?? currentRun.text,
          result: result.data,
          endedAt,
          timing: buildTiming(currentRun, endedAt, usage),
          ...(usage ? { usage } : {}),
          error: typeof outcome?.error === 'string' ? outcome.error : undefined,
        });
      }
    } catch (error) {
      flush();
      const code = error instanceof HostError ? error.code : 'EXECUTION_FAILED';
      const explicitlyStopped =
        code === 'EXECUTION_CANCELLED' &&
        attempts(run.id).every((a) => !a.sent || a.stopped || a.rejected || a.phase === 'terminal');
      const unknown = code === 'EXECUTION_UNKNOWN' || (!explicitlyStopped && thisRunInDoubt(run.id));
      const status = unknown ? 'interrupted' : signal.aborted ? 'cancelled' : 'failed';
      const retryAt =
        error instanceof HostError && code === 'MODEL_QUOTA_EXHAUSTED' && typeof error.details?.retryAt === 'number'
          ? error.details.retryAt
          : undefined;
      // Preserve anti-duplicate boundary: never attach switchOffer when outcome is unknown / needsVerification.
      const switchOffer =
        !unknown &&
        error instanceof HostError &&
        error.details?.switchOffer &&
        typeof error.details.switchOffer === 'object'
          ? (error.details.switchOffer as Run['switchOffer'])
          : undefined;
      let errorDetail: Run['errorDetail'];
      const diag = extractErrorDiagnostic(error, 'runtime');
      if (error instanceof HostError && error.details) {
        const rawReason =
          typeof error.details.reason === 'string' && error.details.reason.trim()
            ? redactText(error.details.reason.trim(), { maxLength: 256 })
            : undefined;
        const underlyingCode =
          typeof error.details.code === 'string' && error.details.code !== code ? error.details.code : undefined;
        const timeoutKind = typeof error.details.timeoutKind === 'string' ? error.details.timeoutKind : undefined;
        const timeoutMs = typeof error.details.timeoutMs === 'number' ? error.details.timeoutMs : undefined;
        const actualBytes = typeof error.details.actualBytes === 'number' ? error.details.actualBytes : undefined;
        const maxBytes = typeof error.details.maxBytes === 'number' ? error.details.maxBytes : undefined;
        const reason =
          rawReason ??
          (underlyingCode
            ? timeoutKind && timeoutMs
              ? `${underlyingCode} (${timeoutKind} ${Math.round(timeoutMs / 1000)}s)`
              : actualBytes !== undefined && maxBytes !== undefined
                ? `${underlyingCode} (${(actualBytes / (1024 * 1024)).toFixed(1)} MB > ${(maxBytes / (1024 * 1024)).toFixed(1)} MB)`
                : underlyingCode
            : undefined);
        const protocolCode = typeof error.details.protocolCode === 'number' ? error.details.protocolCode : undefined;
        const protocolMessage =
          typeof error.details.protocolMessage === 'string'
            ? redactText(error.details.protocolMessage, { maxLength: 512 })
            : undefined;
        const field = typeof error.details.field === 'string' ? error.details.field : undefined;
        const stderrTail = Array.isArray(error.details.stderrTail)
          ? error.details.stderrTail.filter((line): line is string => typeof line === 'string').slice(-5)
          : undefined;
        const rawCandidates = Array.isArray(error.details.candidates) ? error.details.candidates : undefined;
        const candidates = rawCandidates?.slice(0, 6).flatMap((item) => {
          if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
          const row = item as Record<string, unknown>;
          const candidateReason = typeof row.reason === 'string' ? row.reason : undefined;
          const connectionName = typeof row.connectionName === 'string' ? row.connectionName : undefined;
          const modelId = typeof row.modelId === 'string' ? row.modelId : undefined;
          return candidateReason || connectionName || modelId
            ? [
                {
                  ...(connectionName ? { connectionName } : {}),
                  ...(modelId ? { modelId } : {}),
                  ...(candidateReason ? { reason: candidateReason } : {}),
                },
              ]
            : [];
        });
        errorDetail = {
          errRef: diag.errRef,
          ...(reason ? { reason } : {}),
          ...(protocolCode !== undefined ? { protocolCode } : {}),
          ...(protocolMessage ? { protocolMessage } : {}),
          ...(field ? { field } : {}),
          ...(stderrTail?.length ? { stderrTail } : {}),
          ...(candidates?.length ? { candidates } : {}),
        };
      } else {
        errorDetail = { errRef: diag.errRef, reason: diag.message };
      }
      runLog.error(
        `Run execution error: ${code}`,
        { errRef: diag.errRef, error },
        {
          runId: run.id,
          executorId: run.request.executor.id,
          sessionId: run.request.target.sessionId,
          errRef: diag.errRef,
        },
      );
      const currentRun = get(run.id);
      const endedAt = now();
      finish(run.id, prepared, status, {
        error: code,
        ...(errorDetail ? { errorDetail } : {}),
        endedAt,
        ...(currentRun ? { timing: buildTiming(currentRun, endedAt) } : {}),
        needsVerification: unknown || undefined,
        modelRetryAt: retryAt,
        switchOffer,
      });
    }
  }

  function permitsReadOnlyCatchUp(request: RunRequest) {
    const target = store.get(request.executor.kind === 'bot' ? 'bots' : 'flows', request.executor.id);
    if (!target || target.archived === true) return false;
    if (
      Array.isArray(target.steps) &&
      target.steps.some(
        (step) => step && (step.kind === 'tool' || step.kind === 'object_call') && step.required !== false,
      )
    )
      return false;
    return (
      models.supportsReadOnly?.(
        request.modelOverride ?? (target.selection as ModelSelection | undefined),
        request.executor.kind,
      ) === true
    );
  }

  function validateRule(request: RunRequest, currentRunId?: string) {
    const id = request.origin?.scheduleId;
    if (typeof id !== 'string') return;
    if (currentRunId && exemptScheduleRuns.get(currentRunId) === id) return;
    const rule = store.get('schedules', id);
    if (
      !rule ||
      rule.deleted === true ||
      rule.version !== request.origin?.scheduleVersion ||
      (request.trigger === 'schedule' && rule.enabled !== true)
    )
      throw new HostError('SCHEDULE_CHANGED');
  }

  const runs: Runs = {
    get,
    events: (id, afterSeq, limit = 200) => {
      flushLiveRunToStore(id);
      return store.events(id, afterSeq, Math.min(limit, 500));
    },
    start(request) {
      if (ending) throw new HostError('SHUTTING_DOWN');
      if (!request.requestId || !request.executor.id) throw new HostError('INVALID_INPUT');
      const fingerprint = createHash('sha256').update(stable(request)).digest('hex');
      const previous = store.get('run_requests', request.requestId);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new HostError('REQUEST_CONFLICT');
        return get(String(previous.runId))!;
      }
      if (request.parentRunId && !get(request.parentRunId)) throw new HostError('NOT_FOUND');
      const run: Run = { id: randomUUID(), request, status: 'queued', lastSeq: 1, createdAt: now(), text: '' };
      const queuedEvent = { runId: run.id, seq: 1, type: 'queued', payload: { trigger: request.trigger } };
      store.transaction(() => {
        store.put('runs', run);
        store.put('run_requests', { id: request.requestId, fingerprint, runId: run.id });
        store.append(queuedEvent);
      });
      const dispatchQueued = () => {
        for (const listener of eventListeners) {
          try {
            listener(queuedEvent, run);
          } catch (err) {
            runLog.warn('Run queued event listener failed', {
              runId: run.id,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      };
      if (typeof store.afterCommit === 'function') {
        store.afterCommit(dispatchQueued);
      } else {
        dispatchQueued();
      }
      pump();
      return run;
    },
    async wait(id, signal) {
      const first = get(id);
      if (!first) throw new HostError('NOT_FOUND');
      const parent = first.request.parentRunId ? active.get(first.request.parentRunId) : undefined;
      const shouldPark = Boolean(parent && !terminal(first.status));
      const parkReason = shouldPark ? `wait:${id}:${++waitParkSeq}` : undefined;
      const branch = workBranchStorage.getStore();
      const suspendBranch = shouldPark && branch !== undefined && branch.runId === first.request.parentRunId;
      if (shouldPark && parent && parkReason) {
        if (suspendBranch) {
          branch.suspendedAsks += 1;
          if (branch.suspendedAsks === 1) {
            parent.activeWorkBranches = Math.max(0, parent.activeWorkBranches - 1);
          }
        }
        parent.parkReasons.add(parkReason);
        publish();
      }
      try {
        for (;;) {
          const current = get(id)!;
          if (terminal(current.status)) return current;
          await sleepUntilChanged(signal);
        }
      } finally {
        if (shouldPark && parent && parkReason) {
          try {
            if (!parent.controller.signal.aborted && !ending) {
              await unpark(parent, parkReason);
            } else {
              parent.parkReasons.delete(parkReason);
            }
          } finally {
            if (suspendBranch) {
              branch.suspendedAsks = Math.max(0, branch.suspendedAsks - 1);
              if (branch.suspendedAsks === 0) {
                parent.activeWorkBranches += 1;
              }
            }
          }
        }
      }
    },
    cancel(runId) {
      const run = get(runId);
      if (!run) throw new HostError('NOT_FOUND');
      if (terminal(run.status)) return run;
      if (run.status === 'queued' && promotingRuns.has(runId)) {
        throw new HostError('QUEUED_RUN_EDIT_LOCKED', { runId });
      }
      const current = active.get(runId);
      const children = store
        .list<Run>('runs')
        .filter((row) => row.request.parentRunId === runId && !isDetachedFromParent(row) && !terminal(row.status));
      if (current) {
        update(runId, 'cancelling', { status: 'cancelling' }, { status: 'cancelling', runStatus: 'cancelling' });
        current.controller.abort();
      } else {
        finish(runId, undefined, 'cancelled');
      }
      attention.invalidateRun(runId);
      for (const child of children) runs.cancel(child.id);
      publish();
      return get(runId)!;
    },
    settleBotApprovalsOnTrustedUpgrade(botId) {
      const settled = attention.settleBotApprovalsOnTrustedUpgrade(botId);
      if (settled > 0) publish();
      return settled;
    },
  };

  function runId(input: Data) {
    const raw = typeof input.runId === 'string' ? input.runId : typeof input.id === 'string' ? input.id : '';
    if (!raw || !get(raw)) throw new HostError('NOT_FOUND');
    return raw;
  }

  function publicRun(run: Run) {
    if (run.request.trigger === 'follow_up' && (!terminal(run.status) || run.result?.followUpPublished === false)) {
      return { ...run, text: '' };
    }
    return run;
  }

  const handlers: Handlers = {
    ...attention.handlers,
    'runs.list': (input) => {
      const botId = typeof input?.botId === 'string' && input.botId.trim() ? input.botId.trim() : undefined;
      const flowId = typeof input?.flowId === 'string' && input.flowId.trim() ? input.flowId.trim() : undefined;
      const sessionId =
        typeof input?.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : undefined;
      const groupChatId =
        typeof input?.groupChatId === 'string' && input.groupChatId.trim() ? input.groupChatId.trim() : undefined;
      const groupSessionId =
        typeof input?.groupSessionId === 'string' && input.groupSessionId.trim()
          ? input.groupSessionId.trim()
          : undefined;
      const status = typeof input?.status === 'string' && input.status.trim() ? input.status.trim() : undefined;
      const requestedLimit =
        typeof input?.limit === 'number' && Number.isFinite(input.limit)
          ? Math.max(1, Math.min(300, Math.floor(input.limit)))
          : 300;
      const db = (store as WorkspaceStore & { db?: import('node:sqlite').DatabaseSync }).db;
      if (db) {
        const conds = ["scope = 'runs'"];
        const params: Array<string | number> = [];
        if (botId) {
          conds.push("json_extract(body, '$.request.executor.kind') = 'bot'");
          conds.push("json_extract(body, '$.request.executor.id') = ?");
          params.push(botId);
        }
        if (flowId) {
          conds.push("json_extract(body, '$.request.executor.kind') = 'flow'");
          conds.push("json_extract(body, '$.request.executor.id') = ?");
          params.push(flowId);
        }
        if (sessionId) {
          conds.push("json_extract(body, '$.request.target.sessionId') = ?");
          params.push(sessionId);
        }
        if (groupChatId) {
          conds.push("json_extract(body, '$.request.trigger') = 'group_message'");
          conds.push("json_extract(body, '$.request.target.groupChatId') = ?");
          params.push(groupChatId);
        }
        if (groupSessionId) {
          conds.push("json_extract(body, '$.request.target.groupSessionId') = ?");
          params.push(groupSessionId);
        }
        if (status) {
          conds.push("json_extract(body, '$.status') = ?");
          params.push(status);
        }
        params.push(requestedLimit);
        const rows = db
          .prepare(
            `SELECT body FROM records WHERE ${conds.join(' AND ')} ORDER BY json_extract(body, '$.createdAt') DESC LIMIT ?`,
          )
          .all(...params) as Array<{ body: string }>;
        return rows.map((row) => {
          const parsed = JSON.parse(row.body) as Run;
          return publicRun(liveRuns.get(parsed.id)?.run ?? parsed);
        });
      }
      return store
        .list<Run>('runs')
        .map((run) => liveRuns.get(run.id)?.run ?? run)
        .filter((run) => {
          if (botId && (run.request.executor.kind !== 'bot' || run.request.executor.id !== botId)) return false;
          if (flowId && (run.request.executor.kind !== 'flow' || run.request.executor.id !== flowId)) return false;
          if (sessionId && run.request.target.sessionId !== sessionId) return false;
          if (
            groupChatId &&
            (run.request.trigger !== 'group_message' || run.request.target.groupChatId !== groupChatId)
          )
            return false;
          if (groupSessionId && run.request.target.groupSessionId !== groupSessionId) return false;
          if (status && run.status !== status) return false;
          return true;
        })
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, requestedLimit)
        .map(publicRun);
    },
    'runs.get': (input) => publicRun(get(runId(input))!),
    'runs.events': (input) => {
      const after = input.afterSeq ?? 0;
      if (typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0) throw new HostError('INVALID_INPUT');
      const rawLimit = input.limit;
      const limit =
        typeof rawLimit === 'number' && Number.isSafeInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : 200;
      return runs.events(runId(input), after, limit);
    },
    'runs.cancel': (input) => runs.cancel(runId(input)),
    ...createRunSteerAndQueueHandlers({
      store,
      now,
      active,
      promotingRuns,
      get,
      runId,
      targetKey,
      terminal,
      isEditLocked,
      queueOrderOf,
      update,
      publish,
      getDomains: () => domains,
      getModels: () => models,
    }),
  };

  return {
    runs,
    handlers,
    permitsReadOnlyCatchUp,
    getAttention: attention.get,
    onAttention: attention.subscribe,
    onSettled(listener: (run: Run) => void) {
      settledListeners.add(listener);
      return () => {
        settledListeners.delete(listener);
      };
    },
    onEvent(listener: (event: { runId: string; seq: number; type: string; payload: Data }, run: Run) => void) {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },
    configure(nextDomains: Domains, nextModels: Models) {
      domains = nextDomains;
      models = nextModels;
    },
    isBusy(request: RunRequest) {
      return (
        Array.from(active.values()).some((item) => item.key === targetKey(request)) ||
        queryQueuedRuns(store).some((r) => targetKey(r.request) === targetKey(request))
      );
    },
    invalidateSchedule(id: string, exemptRunId?: string) {
      if (exemptRunId) exemptScheduleRuns.set(exemptRunId, id);
      attention.invalidateSchedule(id, exemptRunId);
    },
    recover() {
      attention.recover();
      const queuedLocked: Run[] = [];
      for (const run of store.list<Run>('runs')) {
        if (terminal(run.status)) continue;
        if (run.status === 'queued') {
          if (run.editLockedAt !== undefined) queuedLocked.push(run);
          continue;
        }
        if (run.status === 'preparing' && !attempts(run.id).some((a) => a.sent))
          update(run.id, 'requeued', { status: 'queued' });
        else
          finish(run.id, undefined, 'interrupted', {
            error: 'APP_INTERRUPTED',
            needsVerification: thisRunInDoubt(run.id) || undefined,
          });
      }
      if (queuedLocked.length > 0) {
        store.transaction(() => {
          for (const run of queuedLocked) {
            const latest = get(run.id);
            if (latest && latest.status === 'queued' && latest.editLockedAt !== undefined) {
              store.put<Run>('runs', { ...latest, editLockedAt: undefined });
            }
          }
        });
      }
    },
    expire() {
      attention.expire();
    },
    pause() {
      paused = true;
    },
    resume() {
      if (!ending) {
        paused = false;
        publish();
      }
    },
    async shutdown() {
      ending = true;
      paused = true;
      clearEditLockWake();
      for (const id of active.keys()) runs.cancel(id);
      const draining = Promise.allSettled(Array.from(active.values(), (item) => item.done));
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          draining,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 3500);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        for (const id of [...liveRuns.keys()]) {
          try {
            flushLiveRunToStore(id);
          } catch (err) {
            runLog.warn('Failed to flush live run during runtime shutdown', {
              runId: id,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        liveRuns.clear();
      }
    },
  };
}

export type Runtime = ReturnType<typeof createRuntime>;
