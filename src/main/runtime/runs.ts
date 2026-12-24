import { createHash, randomUUID } from 'node:crypto';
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
import { queryQueuedRuns, queryRunAttemptsByRunId } from '../storage/indexed-queries';
import { buildErrorRef, extractErrorDiagnostic } from '../diagnostics/error-ref';
import { createLogger, withLogContext } from '../diagnostics/logger';
import { isFailedRunDismissed } from '../../shared/inbox-triage-state';
import { OWNER_PRINCIPAL_ID } from '../remote/acl';
import { formatToolStepErrorDetail } from '../../shared/tool-errors';
import { consumeRunMcpAuthRequired } from '../policy/run-guardrails';
import type { ReplyMaskProvider } from '../policy/reply-mask';
import * as replyMaskBridge from './run-reply-mask-bridge';
import { buildRunErrorDetail, finalizePendingUiBlocks } from './run-error-detail';
import { buildRunStepEventPayload, listAllRunSteps, parseListAllRunStepsArgs } from './run-steps-history';
import { aggregateRunUsageReceipts, markRunUsageReceiptsSettled, recordRunUsageReceipt } from '../usage/receipts';
import { createAttention } from './attention';
import { createLiveRunUsageTracker } from './live-run-usage';
import { PlanContinuationTracker } from './plan-continuation';
import { createActiveRunSlot, createRunSlotCoordinator, type ActiveRunSlot, type RunPriority } from './run-parking';
import { createRunSteerAndQueueHandlers } from './run-steer-handlers';
import {
  buildToolPreparingPayload,
  canonicalLeasePath as canonical,
  createActiveToolPreparingStore,
  createQueuedRunRecord,
  leasesOverlap as overlaps,
  notifyRunListeners,
  projectPublicRun,
  runTargetKey as targetKey,
  shouldClearToolPreparingOnUpdate,
  stableStringify as stable,
} from './run-helpers';
import { buildInDoubtSettlementPatch, recoverRunsOnBoot, STALE_RESTORE_QUEUE_MS } from './run-recovery';
import * as stepNotes from './step-notes';

export { STALE_RESTORE_QUEUE_MS };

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

export type RuntimeRuns = Runs & {
  steer?(
    id: string,
    p: { text: string; requestId?: string },
  ): Promise<{ delivery: 'steered' | 'unsupported'; runId: string; messageId?: string; reason?: string }>;
  attentionControls?: ReturnType<typeof createAttention>;
  steerActive?: (input: Data) => unknown;
};

export function createRuntime(
  store: WorkspaceStore,
  now = Date.now,
  parallelism = 4,
  options?: { replyMask?: ReplyMaskProvider },
) {
  const replyMask = replyMaskBridge.resolveReplyMaskProvider(options?.replyMask);
  const active = new Map<string, ActiveRunSlot>();
  const liveRuns = new Map<
    string,
    {
      run: Run;
      pendingEvents: Array<{ runId: string; seq: number; type: string; payload: Data }>;
      lastPersistedAt: number;
    }
  >();
  const activeToolPreparing = createActiveToolPreparingStore();
  const STREAM_DELTA_FLUSH_MS = 32;
  const STREAM_DB_CHECKPOINT_MS = 500;
  let domains: Domains;
  let models: Models;
  let paused = true;
  let ending = false;
  let scheduled = false;
  let lastQueueOrder = 0;
  const coordinator = createRunSlotCoordinator({
    active,
    parallelism,
    now,
    isPaused: () => paused,
    isEnding: () => ending,
    onWakePump: () => pump(),
  });
  const get = (id: string) => liveRuns.get(id)?.run ?? store.get<Run>('runs', id);
  const notifyListeners = <Args extends unknown[]>(
    listeners: Set<(...args: Args) => void>,
    label: string,
    meta: Data,
    ...args: Args
  ) => notifyRunListeners((l, m) => runLog.warn(l, m), listeners, label, meta, ...args);
  const usageListeners = new Set<(runId: string) => void>();
  const liveUsage = createLiveRunUsageTracker({
    getRun: get,
    isTerminal: terminal,
    now,
    emitUsageChange: (runId) => {
      store.emitScopeChange?.('runs:usage', false);
      notifyListeners(usageListeners, 'Run usage listener failed', { runId }, runId);
    },
  });
  const attention = createAttention(store, get, now);
  const settledListeners = new Set<(run: Run) => void>();
  const eventListeners = new Set<
    (event: { runId: string; seq: number; type: string; payload: Data }, run: Run) => void
  >();
  const exemptScheduleRuns = new Map<string, string>();
  const promotingRuns = new Map<string, { token: string; activeRunId: string }>();
  const attempts = (id: string) => queryRunAttemptsByRunId<Attempt>(store, id);
  const thisRunInDoubt = (id: string) =>
    attempts(id).some((a) => a.unknown || (a.sent && !a.rejected && !a.stopped && a.phase !== 'terminal'));

  /** Flushes any buffered in-memory streaming deltas for `id` into SQLite before durable writes or reads. */
  function flushLiveRunToStore(id: string): void {
    const entry = liveRuns.get(id);
    if (!entry || entry.pendingEvents.length === 0) return;
    const eventsToPersist = entry.pendingEvents;
    store.transaction(() => {
      if (store.putWithScope) {
        store.putWithScope('runs', entry.run, 'runs:delta');
      } else {
        store.put('runs', entry.run);
      }
      for (const ev of eventsToPersist) {
        store.append(ev);
      }
    });
    // Clear only after the transaction commits so a storage failure never drops buffered events.
    entry.pendingEvents =
      entry.pendingEvents === eventsToPersist ? [] : entry.pendingEvents.slice(eventsToPersist.length);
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
    activeToolPreparing.delete(id);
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
    if (replyMaskBridge.shouldHoldSilentAutomatedRunDelta(next, type)) return next;
    const enteredReasoning =
      type === 'reasoning_delta' && !previous.reasoning?.trim() && Boolean(next.reasoning?.trim());
    const enteredResponding = type === 'delta' && !previous.text?.trim() && Boolean(next.text?.trim());
    const entry = liveRuns.get(id)!;
    if (enteredReasoning || enteredResponding || now() - entry.lastPersistedAt >= STREAM_DB_CHECKPOINT_MS) {
      try {
        flushLiveRunToStore(id);
        if (enteredReasoning || enteredResponding) {
          store.emitScopeChange?.('runs:step', false);
        }
      } catch {
        // Keep buffered events intact for the next checkpoint or terminal flush.
        store.emitScopeChange?.(enteredReasoning || enteredResponding ? 'runs:step' : 'runs:delta', false);
      }
    } else {
      store.emitScopeChange?.('runs:delta', false);
    }
    notifyListeners(
      eventListeners,
      'Run delta event listener failed',
      { runId: id, eventType: event.type },
      event,
      next,
    );
    return next;
  }

  function update(id: string, type: string, patch: Partial<Run>, payload: Data = {}): Run {
    if (shouldClearToolPreparingOnUpdate(type, patch)) activeToolPreparing.delete(id);
    flushLiveRunToStore(id);
    const previous = get(id);
    if (!previous) throw new HostError('NOT_FOUND');
    if (terminal(previous.status)) return previous;
    const next: Run = { ...previous, ...patch, id, lastSeq: previous.lastSeq + 1 };
    const event = { runId: id, seq: next.lastSeq, type, payload };
    const isStepOnlyEvent = type === 'tool_start' || type === 'tool_end' || type === 'step_note';
    store.transaction(() => {
      if (isStepOnlyEvent && store.putWithScope) {
        store.putWithScope('runs', next, 'runs:step');
      } else {
        store.put('runs', next);
      }
      store.append(event);
    });
    // `flushLiveRunToStore` has already drained pending deltas, so dropping the live cache entry
    // keeps `get(id)` aligned with SQLite transaction visibility (including rollback recovery).
    liveRuns.delete(id);
    const dispatchEvents = () =>
      notifyListeners(eventListeners, 'Run update event listener failed', { runId: id, eventType: type }, event, next);
    if (typeof store.afterCommit === 'function') store.afterCommit(dispatchEvents);
    else dispatchEvents();
    return next;
  }

  function publish() {
    coordinator.notifyChanged();
    pump();
  }

  function finish(id: string, prepared: PreparedRun | undefined, status: RunStatus, patch: Partial<Run> = {}) {
    activeToolPreparing.delete(id);
    // Pre-flush buffered streaming deltas before the settlement transaction so rollbacks never regress `lastSeq`.
    try {
      flushLiveRunToStore(id);
    } catch {
      // Best-effort pre-flush; `update()` retries inside the settlement path.
    }
    let settledOk = false;
    try {
      store.transaction(() => {
        const previous = get(id);
        if (!previous) throw new HostError('NOT_FOUND');
        if (terminal(previous.status)) return;
        const mcpAuthRequired = consumeRunMcpAuthRequired(store, id);
        const patchWithMcpAuth =
          mcpAuthRequired && !patch.result?.mcpAuthRequired
            ? { ...patch, result: { ...(previous.result ?? {}), ...(patch.result ?? {}), mcpAuthRequired } }
            : patch;
        const basePatch: Partial<Run> = {
          status,
          endedAt: now(),
          ...finalizePendingUiBlocks(previous, status, patchWithMcpAuth, now),
        };
        const candidateNext: Run = { ...previous, ...basePatch, id, lastSeq: previous.lastSeq + 1 };
        let committed: Run | undefined;
        const commitSettledRun = (settlementPatch?: Partial<Run>): Run => {
          if (committed) return committed;
          const merged = settlementPatch ? { ...basePatch, ...settlementPatch } : basePatch;
          committed = update(id, 'settled', merged, {
            status: merged.status ?? status,
            ...(merged.error ? { error: merged.error } : {}),
            ...(merged.errorDetail ? { errorDetail: merged.errorDetail } : {}),
          });
          return committed;
        };
        const settle = domains.settle as (
          run: Run,
          prep: PreparedRun | undefined,
          opts?: { commitSettledRun?: (p?: Partial<Run>) => Run },
        ) => Partial<Run> | undefined;
        const extra = settle(candidateNext, prepared, { commitSettledRun });
        if (!committed) commitSettledRun(extra);
      });
      settledOk = true;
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
          ...(patch.usage ? { usage: patch.usage } : {}),
        },
        { status: 'interrupted', error: 'RESULT_PERSIST_FAILED' },
      );
    }
    liveUsage.finishRun(id, Boolean(patch.usage || patch.result?.usage));
    if (settledOk) markRunUsageReceiptsSettled(store.db, id);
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
      notifyListeners(
        settledListeners,
        'Run settled listener failed',
        { runId: settled.id, status: settled.status },
        settled,
      );
    }
    publish();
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
        if (coordinator.slots() >= parallelism) {
          hitSlotCap = true;
          break;
        }
        if (active.has(run.id)) continue;
        if (run.restorePaused === true || run.userPaused === true) continue;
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
        if (!coordinator.canAcquireSlot(priority) || coordinator.hasAwaitingUnpark(priority)) continue;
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
        const item = createActiveRunSlot(key, priority);
        active.set(run.id, item);
        item.done = withLogContext(
          {
            runId: run.id,
            executorId: run.request.executor.id,
            sessionId: run.request.target.sessionId,
          },
          () => execute(run, item),
        ).finally(() => {
          activeToolPreparing.delete(run.id);
          active.delete(run.id);
          publish();
        });
      }
      if (earliestEditLockExpiry !== undefined) {
        coordinator.scheduleEditLockWake(earliestEditLockExpiry);
      } else if (!hitSlotCap) {
        coordinator.clearEditLockWake();
      }
    });
  }

  async function execute(run: Run, item: ActiveRunSlot) {
    const signal = item.controller.signal;
    let prepared: PreparedRun | undefined;
    let buffer = '';
    let reasoningBuffer = '';
    let lastArchivedNarration = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sendIntentAt: number | undefined;
    let firstTokenAt: number | undefined;
    const mask = replyMaskBridge.createRunReplyMaskController(replyMask);
    const buildTiming = (runNow: Run, endedAt: number, usage?: Run['usage']) =>
      stepNotes.buildRunTiming({ run: runNow, endedAt, sendIntentAt, firstTokenAt, usage });
    function flush(final = false) {
      if (timer) clearTimeout(timer);
      timer = undefined;
      if (!final && !buffer && !reasoningBuffer) return;
      const [rawText, rawReasoning] = [buffer, reasoningBuffer];
      buffer = '';
      reasoningBuffer = '';
      mask.flushToRun({
        runId: run.id,
        final,
        rawText,
        rawReasoning,
        isFollowUp: run.request.trigger === 'follow_up',
        getRun: get,
        isTerminal: terminal,
        emitDelta: updateStreamingDelta,
      });
      coordinator.notifyChanged();
    }

    function clearStreamText(archive: boolean, explicitText?: string, toolContext?: stepNotes.StepToolContext) {
      if (signal.aborted) return;
      if (archive && stepNotes.shouldSkipToolArchive(get(run.id)?.text, buffer, toolContext)) return;
      const pendingBuffer = buffer;
      buffer = '';
      const current = get(run.id);
      if (!current || terminal(current.status)) return;
      if (!archive) {
        mask.resetText();
        if (!current.text) return;
        update(run.id, 'step_note', { text: '' }, { resetText: true });
        return publish();
      }
      const next = mask.prepareMaskedArchiveUpdate({
        current,
        pendingBuffer,
        explicitText,
        createdAt: now(),
        isFollowUp: run.request.trigger === 'follow_up',
      });
      if (!next) return;
      if (next.shouldResetText) mask.resetText();
      if (next.shouldResetText || !lastArchivedNarration) lastArchivedNarration = next.combined;
      update(run.id, 'step_note', next.patch, next.payload);
      publish();
    }
    const archiveInterimText = (explicitText?: string) => clearStreamText(true, explicitText);

    // Reference-count concurrent `ask()` calls (e.g. parallel tool approvals in one turn)
    // so settling one card never prematurely unparks the run or clobbers `run.status`
    // while sibling attention cards are still pending.
    let activeAskCount = 0;
    let activeApprovalCount = 0;
    let activeInputCount = 0;
    let askParkSeq = 0;
    let preAskStage: 'preparing' | 'running' = 'running';

    async function ask(kind: 'input' | 'approval', details: Data, options?: { signal?: AbortSignal }): Promise<Data> {
      const callSignal = options?.signal;
      if (signal.aborted || callSignal?.aborted) {
        throw new HostError('EXECUTION_CANCELLED');
      }
      const effectiveSignal = callSignal && callSignal !== signal ? AbortSignal.any([signal, callSignal]) : signal;
      if (activeAskCount === 0) {
        const currentStatus = get(run.id)?.status;
        preAskStage = currentStatus === 'running' || currentStatus === 'dispatching' ? 'running' : 'preparing';
      }
      activeAskCount += 1;
      if (kind === 'approval') activeApprovalCount += 1;
      else activeInputCount += 1;

      const parkReason = `ask:${++askParkSeq}`;
      const restoreBranch = coordinator.suspendWorkBranch(run.id, item);

      const waitingStatus = activeApprovalCount > 0 ? 'waiting_approval' : 'waiting_input';
      if (get(run.id)?.status !== waitingStatus) {
        update(run.id, 'waiting', { status: waitingStatus }, { kind, status: waitingStatus, runStatus: waitingStatus });
      }
      item.parkReasons.add(parkReason);
      publish();

      try {
        return await attention.ask(run, kind, details, effectiveSignal);
      } finally {
        activeAskCount = Math.max(0, activeAskCount - 1);
        if (kind === 'approval') activeApprovalCount = Math.max(0, activeApprovalCount - 1);
        else activeInputCount = Math.max(0, activeInputCount - 1);

        let shouldRestoreBranch = true;
        try {
          const latest = get(run.id);
          if (signal.aborted || !latest || terminal(latest.status)) {
            // Run was cancelled or settled; release park reason without unpark/resume transitions.
            item.parkReasons.delete(parkReason);
            shouldRestoreBranch = false;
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
            await coordinator.unpark(item, parkReason);
            const afterUnpark = get(run.id);
            if (
              !signal.aborted &&
              activeAskCount === 0 &&
              afterUnpark &&
              (afterUnpark.status === 'waiting_approval' || afterUnpark.status === 'waiting_input')
            ) {
              const resumeStage = afterUnpark.startedAt !== undefined ? 'running' : preAskStage;
              update(run.id, 'resumed', { status: resumeStage }, { status: resumeStage, runStatus: resumeStage });
            }
          }
        } finally {
          if (shouldRestoreBranch) {
            await restoreBranch();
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
          await coordinator.sleepUntilChanged(signal);
          continue;
        }
        if (paused) {
          item.parkReasons.add(leaseParkReason);
          publish();
          await coordinator.unpark(item, leaseParkReason);
          continue;
        }
        if (item.parkReasons.has(leaseParkReason)) {
          await coordinator.unpark(item, leaseParkReason);
          continue;
        }
        break;
      }
      if (signal.aborted) throw new HostError('EXECUTION_CANCELLED');
      validateRule(run.request);
      item.leases = requested;
      const usageSettlementId = randomUUID();
      let usageReceiptSeq = 0;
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
          if (text) {
            activeToolPreparing.delete(run.id);
            firstTokenAt ??= now();
          }
          buffer = (buffer + text).slice(0, 256_000);
          timer ??= setTimeout(flush, STREAM_DELTA_FLUSH_MS);
        },
        reasoningDelta(text) {
          if (signal.aborted || !text) return;
          activeToolPreparing.delete(run.id);
          firstTokenAt ??= now();
          reasoningBuffer = (reasoningBuffer + text).slice(0, 128_000);
          timer ??= setTimeout(flush, STREAM_DELTA_FLUSH_MS);
        },
        reportUsage(usage, meta) {
          if (signal.aborted || !usage) return;
          const mode = meta?.mode ?? 'cumulative';
          const receiptId = meta?.receiptId ?? `usage:${++usageReceiptSeq}`;
          liveUsage.record(run.id, usage, mode, receiptId);
          const current = get(run.id);
          const actual = current?.actualModel;
          try {
            recordRunUsageReceipt(store.db, {
              runId: run.id,
              settlementId: usageSettlementId,
              receiptId,
              mode,
              connectionId: typeof actual?.connectionId === 'string' ? actual.connectionId : undefined,
              harness: typeof actual?.harness === 'string' ? actual.harness : undefined,
              modelId: typeof actual?.modelId === 'string' ? actual.modelId : undefined,
              usage,
              recordedAt: now(),
            });
          } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            runLog.warn('Failed to persist run usage receipt', { runId: run.id, error });
          }
        },
        reportRetryProgress(progress) {
          const current = get(run.id);
          if (!current || terminal(current.status)) return;
          update(
            run.id,
            'model_retry',
            {},
            {
              attempt: progress.attempt,
              active: progress.active,
              ...(progress.maxAttempts !== undefined ? { maxAttempts: progress.maxAttempts } : {}),
              ...(progress.delayMs !== undefined ? { delayMs: progress.delayMs } : {}),
            },
          );
          publish();
        },
        reportToolPreparing(progress) {
          const current = get(run.id);
          if (!current || terminal(current.status) || current.status === 'cancelling')
            return activeToolPreparing.delete(run.id);
          activeToolPreparing.set(run.id, progress);
          const ev = {
            runId: run.id,
            seq: current.lastSeq,
            type: 'tool_preparing',
            payload: buildToolPreparingPayload(progress),
          };
          notifyListeners(
            eventListeners,
            'Run tool_preparing event listener failed',
            { runId: run.id, eventType: 'tool_preparing' },
            ev,
            current,
          );
        },
        archiveInterimText,
        resetStreamText: () => clearStreamText(false),
        recordStep(step) {
          activeToolPreparing.delete(run.id);
          const current = get(run.id);
          if (!current || terminal(current.status)) return;
          const existing = current.steps ?? [];
          const index = existing.findIndex((item) => item.id === step.id);
          // Skip redundant stream text clearing for in-place progress ticks on an already-running step.
          if (step.status === 'running' && (index < 0 || existing[index]?.status !== 'running')) {
            clearStreamText(true, undefined, { toolName: step.name });
          }
          const prevTotal = current.totalStepCount ?? existing.length;
          const totalStepCount = index >= 0 ? prevTotal : prevTotal + 1;
          const steps =
            index >= 0 ? existing.map((item, i) => (i === index ? step : item)) : [...existing.slice(-119), step];
          update(
            run.id,
            step.status === 'running' ? 'tool_start' : 'tool_end',
            { steps, totalStepCount },
            buildRunStepEventPayload(step),
          );
          if (step.status === 'failed' || step.status === 'unknown') {
            const { id: stepId, label, error, errorDetail } = step;
            const errRef = error ? buildErrorRef(error, 'tool') : undefined;
            const data = errorDetail ? { stepId, label, error, errorDetail } : { stepId, label, error };
            runLog.warn(`Tool step ${step.status}: ${step.name}`, data, { runId: run.id, toolCallId: stepId, errRef });
          } else if (step.status === 'running') {
            const meta = { runId: run.id, toolCallId: step.id };
            runLog.debug(`Tool step started: ${step.name}`, { stepId: step.id, label: step.label }, meta);
          }
          publish();
        },
        recordDagSteps(stepResults) {
          const current = get(run.id);
          if (!current || terminal(current.status)) return;
          const safeSteps = mask.maskStructuredData(stepResults);
          update(
            run.id,
            'dag_steps',
            { result: { ...current.result, stepResults: safeSteps } },
            { stepResults: safeSteps },
          );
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
        spillToolOutput: domains.spillRunToolOutput
          ? (toolName, rawText) => domains.spillRunToolOutput!(run.id, toolName, rawText)
          : undefined,
        ask,
        approveNativeTool: domains.approveNativeTool
          ? (d, opts) => domains.approveNativeTool!(execution, d, opts)
          : undefined,
        trackWorkBranch: (fn) => coordinator.trackWorkBranch(run.id, item, fn, publish),
        callTool(attemptId, callId, name, input, options) {
          activeToolPreparing.delete(run.id);
          if (signal.aborted || options?.signal?.aborted || paused || ending)
            throw new HostError('EXECUTION_CANCELLED');
          clearStreamText(true, undefined, { toolName: name, input });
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
          return domains.callTool(execution, attemptId, callId, name, input, options);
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
      execution.callTool = (attemptId, callId, name, input, options) => {
        turnToolCalls += 1;
        return origCallTool(attemptId, callId, name, input, options);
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
        // Archive previous turn's interim answer into stepNotes before starting the continuation turn
        // so live streaming deltas never glue onto the prior turn and prior narration is preserved.
        archiveInterimText(answerText);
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
      flush(true);
      if (thisRunInDoubt(run.id)) {
        finish(
          run.id,
          execution.prepared,
          'interrupted',
          buildInDoubtSettlementPatch(get(run.id), now(), buildTiming, { store }),
        );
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
        const settled = mask.resolveMaskedSettled({
          resultText: result.text,
          runText: currentRun.text,
          lastArchivedNarration,
          stepNotes: currentRun.stepNotes,
          resolver: stepNotes.resolveSettledTextAndStepNotes,
        });
        finish(run.id, execution.prepared, finalStatus, {
          text: settled.text,
          ...(settled.stepNotes !== undefined ? { stepNotes: settled.stepNotes } : {}),
          result: mask.maskStructuredData(result.data),
          endedAt,
          timing: buildTiming(currentRun, endedAt, usage),
          ...(usage ? { usage } : {}),
          error: typeof outcome?.error === 'string' ? mask.maskText(outcome.error) : undefined,
        });
      }
    } catch (error) {
      flush(true);
      const code = error instanceof HostError ? error.code : 'EXECUTION_FAILED';
      const explicitlyStopped =
        code === 'EXECUTION_CANCELLED' &&
        attempts(run.id).every((a) => !a.sent || a.stopped || a.rejected || a.phase === 'terminal');
      const unknown = code === 'EXECUTION_UNKNOWN' || (!explicitlyStopped && thisRunInDoubt(run.id));
      const status = unknown ? 'interrupted' : signal.aborted ? 'cancelled' : 'failed';
      const isQuotaRetry = code === 'MODEL_QUOTA_EXHAUSTED' || code === 'MODEL_QUOTA_BELOW_RESERVE';
      const retryAt =
        error instanceof HostError && isQuotaRetry && typeof error.details?.retryAt === 'number'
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
      const currentRun = get(run.id);
      const diag = extractErrorDiagnostic(error, 'runtime');
      const errorDetail = buildRunErrorDetail(error, code, diag, { steps: currentRun?.steps });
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
      const endedAt = now();
      const partialUsage =
        aggregateRunUsageReceipts(store.db, run.id, { markIncomplete: true }) ??
        liveUsage.snapshot(run.id, { markIncomplete: true });
      finish(run.id, prepared, status, {
        error: code,
        ...(errorDetail ? { errorDetail } : {}),
        endedAt,
        ...(currentRun ? { timing: buildTiming(currentRun, endedAt, partialUsage) } : {}),
        ...(partialUsage ? { usage: partialUsage } : {}),
        needsVerification: unknown || undefined,
        modelRetryAt: retryAt,
        switchOffer,
      });
    }
  }

  function permitsReadOnlyCatchUp(request: RunRequest) {
    const target = store.get(request.executor.kind === 'bot' ? 'bots' : 'flows', request.executor.id);
    if (!target || target.archived === true) return false;
    const isBlockedStep = (s: { kind?: string; required?: boolean } | null | undefined) =>
      Boolean(s && (s.kind === 'map' || ((s.kind === 'tool' || s.kind === 'object_call') && s.required !== false)));
    if (Array.isArray(target.steps) && target.steps.some(isBlockedStep)) return false;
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

  const runs: RuntimeRuns = {
    get,
    liveSessionUsage: (botId: string, sessionId: string) => liveUsage.findForBotSession(botId, sessionId),
    getActiveToolPreparing: activeToolPreparing.get,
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
      const createdAt = now();
      lastQueueOrder = Math.max(lastQueueOrder + 1, createdAt);
      const run = createQueuedRunRecord(randomUUID(), request, createdAt, lastQueueOrder);
      const queuedEvent = { runId: run.id, seq: 1, type: 'queued', payload: { trigger: request.trigger } };
      store.transaction(() => {
        store.put('runs', run);
        store.put('run_requests', { id: request.requestId, fingerprint, runId: run.id });
        store.append(queuedEvent);
      });
      const dispatchQueued = () =>
        notifyListeners(eventListeners, 'Run queued event listener failed', { runId: run.id }, queuedEvent, run);
      if (typeof store.afterCommit === 'function') store.afterCommit(dispatchQueued);
      else dispatchQueued();
      pump();
      return run;
    },
    async wait(id, signal) {
      const first = get(id);
      if (!first) throw new HostError('NOT_FOUND');
      const parentRunId = first.request.parentRunId;
      const parent = parentRunId ? active.get(parentRunId) : undefined;
      const shouldPark = Boolean(parent && parentRunId && !terminal(first.status));
      const parkReason = shouldPark ? coordinator.nextWaitParkReason(id) : undefined;
      let restoreBranch: (() => Promise<void>) | undefined;
      if (shouldPark && parent && parentRunId && parkReason) {
        restoreBranch = coordinator.suspendWorkBranch(parentRunId, parent);
        parent.parkReasons.add(parkReason);
        publish();
      }
      try {
        for (;;) {
          const current = get(id)!;
          if (terminal(current.status)) return current;
          await coordinator.sleepUntilChanged(signal);
        }
      } finally {
        if (shouldPark && parent && parkReason) {
          let shouldRestoreBranch = false;
          try {
            if (!parent.controller.signal.aborted && !ending) {
              shouldRestoreBranch = true;
              await coordinator.unpark(parent, parkReason);
            } else {
              parent.parkReasons.delete(parkReason);
            }
          } finally {
            if (shouldRestoreBranch) {
              await restoreBranch?.();
            }
          }
        }
      }
    },
    cancel(runId) {
      activeToolPreparing.delete(runId);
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
    resumePausedQueue(id) {
      const current = get(id);
      if (!current) throw new HostError('NOT_FOUND');
      if (current.status !== 'queued' || active.has(id)) throw new HostError('RUN_NOT_QUEUED');
      if (promotingRuns.has(id)) throw new HostError('QUEUED_RUN_EDIT_LOCKED', { runId: id });
      if (!current.restorePaused && !current.userPaused) return current;
      const updated = update(id, current.userPaused ? 'queue_resumed' : 'restore_resumed', {
        restorePaused: undefined,
        restorePauseReason: undefined,
        userPaused: undefined,
        userPausedAt: undefined,
      });
      publish();
      return updated;
    },
    async steer(id, payload) {
      const steerText = typeof payload?.text === 'string' ? payload.text.trim() : '';
      if (!steerText) throw new HostError('INVALID_INPUT');
      const current = get(id);
      if (!current || !active.has(id) || (current.status !== 'running' && current.status !== 'dispatching')) {
        return { delivery: 'unsupported', runId: id, reason: 'NO_ACTIVE_TURN' };
      }
      const outcome = models?.steer ? await models.steer(id, { role: 'user', content: steerText }) : 'unsupported';
      if (outcome !== 'steered') {
        return {
          delivery: 'unsupported',
          runId: id,
          reason: outcome === 'no_active_turn' ? 'NO_ACTIVE_TURN' : 'STEER_UNSUPPORTED',
        };
      }
      let messageId: string | undefined;
      let committed = false;
      store.transaction(() => {
        const refreshed = get(id);
        if (!refreshed || terminal(refreshed.status)) return;
        const sid = refreshed.request.target.sessionId;
        if (refreshed.request.executor.kind === 'bot' && sid) {
          messageId = domains?.appendSteeredMessage?.(refreshed.request.executor.id, sid, id, steerText)?.id;
        }
        const entry = { id: messageId ?? randomUUID(), text: steerText, createdAt: now() };
        update(
          id,
          'steer_injected',
          { steeredInputs: [...(refreshed.steeredInputs ?? []), entry] },
          { messageId, text: steerText.slice(0, 400) },
        );
        committed = true;
      });
      if (!committed) return { delivery: 'unsupported', runId: id, reason: 'ACTIVE_TURN_SETTLED' };
      publish();
      return { delivery: 'steered', runId: id, ...(messageId ? { messageId } : {}) };
    },
    settleBotApprovalsOnTrustedUpgrade: (botId) => {
      const n = attention.settleBotApprovalsOnTrustedUpgrade(botId);
      if (n > 0) publish();
      return n;
    },
    settleFlowApprovalsOnTrustedUpgrade: (flowId) => {
      const n = attention.settleFlowApprovalsOnTrustedUpgrade(flowId);
      if (n > 0) publish();
      return n;
    },
    attentionControls: attention,
    steerActive: (input: Data) =>
      Array.from(active.values()).some((i) => i.key === `bot:${String(input.botId)}:${String(input.sessionId)}`)
        ? handlers['runs.steerActive']!(input)
        : undefined,
  };

  function runId(input: Data) {
    const raw = typeof input.runId === 'string' ? input.runId : typeof input.id === 'string' ? input.id : '';
    if (!raw || !get(raw)) throw new HostError('NOT_FOUND');
    return raw;
  }

  const publicRun = (run: Run) => projectPublicRun(run, terminal, activeToolPreparing);

  const handlers: Handlers = {
    ...attention.handlers,
    'runs.list': (input) => {
      const optStr = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
      const [botId, flowId, sessionId, groupChatId, groupSessionId, status] = [
        optStr(input?.botId),
        optStr(input?.flowId),
        optStr(input?.sessionId),
        optStr(input?.groupChatId),
        optStr(input?.groupSessionId),
        optStr(input?.status),
      ];
      const requestedLimit =
        typeof input?.limit === 'number' && Number.isFinite(input.limit)
          ? Math.max(1, Math.min(300, Math.floor(input.limit)))
          : 300;
      const origin =
        input?.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
          ? (input.origin as Data)
          : undefined;
      const principalId = optStr(origin?.principalId) ?? OWNER_PRINCIPAL_ID;
      const nowMs = now();
      const decorateRun = (run: Run): Run => {
        const clean = publicRun(run);
        return isFailedRunDismissed(store, principalId, clean, nowMs) ? { ...clean, errorDismissed: true } : clean;
      };
      const db = (store as WorkspaceStore & { db?: import('node:sqlite').DatabaseSync }).db;
      if (db) {
        const conds = ["scope = 'runs'"];
        const params: Array<string | number> = [];
        const addCond = (sql: string, value?: string) => {
          if (!value) return;
          conds.push(sql);
          params.push(value);
        };
        const addKindCond = (kind: 'bot' | 'flow', value?: string) => {
          if (!value) return;
          conds.push(`json_extract(body, '$.request.executor.kind') = '${kind}'`);
          addCond("json_extract(body, '$.request.executor.id') = ?", value);
        };
        addKindCond('bot', botId);
        addKindCond('flow', flowId);
        addCond("json_extract(body, '$.request.target.sessionId') = ?", sessionId);
        if (groupChatId) {
          conds.push("json_extract(body, '$.request.trigger') = 'group_message'");
          addCond("json_extract(body, '$.request.target.groupChatId') = ?", groupChatId);
        }
        addCond("json_extract(body, '$.request.target.groupSessionId') = ?", groupSessionId);
        addCond("json_extract(body, '$.status') = ?", status);
        params.push(requestedLimit);
        const rows = db
          .prepare(
            `SELECT body FROM records WHERE ${conds.join(' AND ')} ORDER BY json_extract(body, '$.createdAt') DESC LIMIT ?`,
          )
          .all(...params) as Array<{ body: string }>;
        return rows.map((row) => {
          const parsed = JSON.parse(row.body) as Run;
          return decorateRun(liveRuns.get(parsed.id)?.run ?? parsed);
        });
      }
      return store
        .list<Run>('runs')
        .map((run) => liveRuns.get(run.id)?.run ?? run)
        .filter(
          (run) =>
            (!botId || (run.request.executor.kind === 'bot' && run.request.executor.id === botId)) &&
            (!flowId || (run.request.executor.kind === 'flow' && run.request.executor.id === flowId)) &&
            (!sessionId || run.request.target.sessionId === sessionId) &&
            (!groupChatId ||
              (run.request.trigger === 'group_message' && run.request.target.groupChatId === groupChatId)) &&
            (!groupSessionId || run.request.target.groupSessionId === groupSessionId) &&
            (!status || run.status === status),
        )
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, requestedLimit)
        .map(decorateRun);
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
    'runs.listAllSteps': (input) => {
      const id = runId(input);
      flushLiveRunToStore(id);
      const run = get(id);
      if (!run) throw new HostError('NOT_FOUND');
      return listAllRunSteps(store, run, parseListAllRunStepsArgs(input));
    },
    'runs.cancel': (input) => runs.cancel(runId(input)),
    'attention.cancelRequest': (input) => attention.cancelRequest(input, (id) => runs.cancel(id)),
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
      resolveSteerContext: (run, text) => domains?.resolveSteerContext?.(run, text),
    }),
  };

  const subscribe = <T>(set: Set<T>, listener: T) => {
    set.add(listener);
    return () => void set.delete(listener);
  };

  return {
    runs,
    handlers,
    permitsReadOnlyCatchUp,
    getActiveToolPreparing: activeToolPreparing.get,
    getAttention: attention.get,
    onAttention: attention.subscribe,
    onSettled: (listener: (run: Run) => void) => subscribe(settledListeners, listener),
    onEvent: (listener: (event: { runId: string; seq: number; type: string; payload: Data }, run: Run) => void) =>
      subscribe(eventListeners, listener),
    onUsageChange: (listener: (runId: string) => void) => subscribe(usageListeners, listener),
    configure(nextDomains: Domains, nextModels: Models) {
      domains = nextDomains;
      models = nextModels;
    },
    isBusy(request: RunRequest) {
      return (
        Array.from(active.values()).some((item) => item.key === targetKey(request)) ||
        queryQueuedRuns(store).some(
          (r) => !r.restorePaused && !r.userPaused && targetKey(r.request) === targetKey(request),
        )
      );
    },
    attentionControls: attention,
    invalidateSchedule(id: string, exemptRunId?: string) {
      if (exemptRunId) exemptScheduleRuns.set(exemptRunId, id);
      attention.invalidateSchedule(id, exemptRunId);
    },
    recover() {
      attention.recover();
      recoverRunsOnBoot({
        store,
        now,
        get,
        terminal,
        targetKey,
        hasSentAttempt: (id) => attempts(id).some((a) => a.sent),
        isInDoubt: thisRunInDoubt,
        update,
        finishInterrupted: (id, needsVerification) => {
          const recoveredUsage = aggregateRunUsageReceipts(store.db, id, {
            onlyUnsettled: true,
            markIncomplete: true,
          });
          finish(id, undefined, 'interrupted', {
            error: 'APP_INTERRUPTED',
            needsVerification,
            ...(recoveredUsage ? { usage: recoveredUsage } : {}),
          });
        },
      });
    },
    expire: () => attention.expire(),
    pause: () => {
      paused = true;
    },
    resume: () => {
      if (!ending) {
        paused = false;
        publish();
      }
    },
    async shutdown() {
      ending = true;
      paused = true;
      coordinator.clearEditLockWake();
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
        activeToolPreparing.clear();
        liveRuns.clear();
        liveUsage.clear();
      }
    },
  };
}

export type Runtime = ReturnType<typeof createRuntime>;
