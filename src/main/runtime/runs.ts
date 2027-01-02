import { createHash, randomUUID } from 'node:crypto';
import {
  HostError,
  type Data,
  type Domains,
  type Handlers,
  type Models,
  type ModelSelection,
  type Run,
  type RunRequest,
  type Runs,
  type RunStatus,
} from '../../shared/host';
import { isFailedRunDismissed } from '../../shared/inbox-triage-state';
import { STORE_TABLES } from '../../shared/store-tables';
import { createLogger, withLogContext } from '../diagnostics/logger';
import type { ReplyMaskProvider } from '../policy/reply-mask';
import { OWNER_PRINCIPAL_ID } from '../remote/acl';
import { queryQueuedRuns, queryRecordsByIds, queryRunAttemptsByRunId } from '../storage/indexed-queries';
import { queryActiveChildRuns, queryRecentRunsBounded } from '../storage/domain-indexed-queries';
import { queryRunMetaFiltered, queryRunMetaForSession } from '../storage/run-meta';
import { prepareCached } from '../storage/statement-cache';
import type { WorkspaceStore } from '../storage/sqlite';
import { aggregateRunUsageReceipts } from '../usage/receipts';
import { createAttention } from './attention';
import { createLiveRunUsageTracker } from './live-run-usage';
import { createRunCheckpointStore, type Attempt, type RunEventRecord } from './run-checkpoint';
import {
  createActiveToolPreparingStore,
  createQueuedRunRecord,
  notifyRunListeners,
  projectPublicRun,
  projectRunForList,
  runTargetKey as targetKey,
  stableStringify as stable,
  type RunListProjection,
} from './run-helpers';
import { createActiveRunSlot, createRunSlotCoordinator, type ActiveRunSlot, type RunPriority } from './run-parking';
import { recoverRunsOnBoot, STALE_RESTORE_QUEUE_MS } from './run-recovery';
import * as replyMaskBridge from './run-reply-mask-bridge';
import { createRunSettlement } from './run-settlement';
import { createRunSteerAndQueueHandlers } from './run-steer-handlers';
import { listAllRunSteps, parseListAllRunStepsArgs } from './run-steps-history';
import { executeRunPipeline } from './run-stream-pipeline';

export { STALE_RESTORE_QUEUE_MS };

const runLog = createLogger('runtime:runs');

const TERMINAL_RUN_STATUSES = new Set<RunStatus>(['succeeded', 'partial', 'failed', 'cancelled', 'interrupted']);
export const terminal = (status: RunStatus) => TERMINAL_RUN_STATUSES.has(status);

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
  const activeToolPreparing = createActiveToolPreparingStore();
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

  const notifyListeners = <Args extends unknown[]>(
    listeners: Set<(...args: Args) => void>,
    label: string,
    meta: Data,
    ...args: Args
  ) => notifyRunListeners((l, m) => runLog.warn(l, m), listeners, label, meta, ...args);

  const usageListeners = new Set<(runId: string) => void>();
  const settledListeners = new Set<(run: Run) => void>();
  const eventListeners = new Set<(event: RunEventRecord, run: Run) => void>();
  const exemptScheduleRuns = new Map<string, string>();
  const promotingRuns = new Map<string, { token: string; activeRunId: string }>();

  const emitEvent = (event: RunEventRecord, run: Run, label: string) =>
    notifyListeners(eventListeners, label, { runId: event.runId, eventType: event.type }, event, run);

  const checkpoints = createRunCheckpointStore({
    store,
    now,
    isTerminal: terminal,
    activeToolPreparing,
    emitEvent,
    onShutdownFlushError: (runId, err) => {
      runLog.warn('Failed to flush live run during runtime shutdown', {
        runId,
        error: err instanceof Error ? err.message : String(err),
      });
    },
  });
  const { get, flushLiveRunToStore, update } = checkpoints;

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
  const attempts = (id: string) => queryRunAttemptsByRunId<Attempt>(store, id);
  const thisRunInDoubt = (id: string) =>
    attempts(id).some((a) => a.unknown || (a.sent && !a.rejected && !a.stopped && a.phase !== 'terminal'));

  function publish() {
    coordinator.notifyChanged();
    pump();
  }

  const settlement = createRunSettlement({
    store,
    now,
    runLog,
    isTerminal: terminal,
    checkpoints,
    activeToolPreparing,
    liveUsage,
    attention,
    exemptScheduleRuns,
    getDomains: () => domains,
    attempts,
    isInDoubt: thisRunInDoubt,
    onSettled: (settled) =>
      notifyListeners(
        settledListeners,
        'Run settled listener failed',
        { runId: settled.id, status: settled.status },
        settled,
      ),
    publish,
  });
  const { finish } = settlement;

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

  function permitsReadOnlyCatchUp(request: RunRequest) {
    const target = store.get(
      request.executor.kind === 'bot' ? STORE_TABLES.bots : STORE_TABLES.flows,
      request.executor.id,
    );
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
    const rule = store.get(STORE_TABLES.schedules, id);
    if (
      !rule ||
      rule.deleted === true ||
      rule.version !== request.origin?.scheduleVersion ||
      (request.trigger === 'schedule' && rule.enabled !== true)
    )
      throw new HostError('SCHEDULE_CHANGED');
  }

  const pipelineCtx = {
    store,
    now,
    runLog,
    replyMask,
    active,
    activeToolPreparing,
    coordinator,
    checkpoints,
    settlement,
    liveUsage,
    attention,
    isTerminal: terminal,
    isPaused: () => paused,
    isEnding: () => ending,
    getDomains: () => domains,
    getModels: () => models,
    ancestors,
    isInDoubt: thisRunInDoubt,
    permitsReadOnlyCatchUp,
    validateRule,
    emitEvent,
    publish,
  };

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
          () => executeRunPipeline(pipelineCtx, run, item),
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
      const previous = store.get(STORE_TABLES.run_requests, request.requestId);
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
        store.put(STORE_TABLES.runs, run);
        store.put(STORE_TABLES.run_requests, { id: request.requestId, fingerprint, runId: run.id });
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
      const children = queryActiveChildRuns(store, runId).filter((row) => !isDetachedFromParent(row));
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
      const [botId, flowId, sessionId, activeSessionId, groupChatId, groupSessionId, status] = [
        optStr(input?.botId),
        optStr(input?.flowId),
        optStr(input?.sessionId),
        optStr(input?.activeSessionId),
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
      const requestedProjection: RunListProjection | undefined =
        input?.projection === 'summary' || input?.projection === 'chat' ? input.projection : undefined;
      const nowMs = now();
      const decorateRun = (run: Run): Run => {
        const clean = projectRunForList(publicRun(run), requestedProjection, terminal);
        return isFailedRunDismissed(store, principalId, clean, nowMs) ? { ...clean, errorDismissed: true } : clean;
      };
      const metaRows = queryRunMetaFiltered(store, {
        botId,
        flowId,
        sessionId,
        groupChatId,
        groupSessionId,
        status,
        limit: requestedLimit,
      });
      if (metaRows !== undefined) {
        let candidates = metaRows;
        if (requestedProjection === 'chat' && activeSessionId && !sessionId && botId) {
          const activeSessionMeta =
            queryRunMetaForSession(store, activeSessionId, { botId, status, limit: requestedLimit }) ?? [];
          if (activeSessionMeta.length > 0) {
            const seen = new Set(candidates.map((r) => r.id));
            const merged = [...candidates];
            for (const row of activeSessionMeta) {
              if (!seen.has(row.id)) {
                seen.add(row.id);
                merged.push(row);
              }
            }
            if (merged.length > candidates.length) {
              merged.sort((a, b) => b.createdAt - a.createdAt || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0));
              // Guarantee non-terminal runs and activeSessionId runs stay inside the window.
              const priority = merged.filter(
                (r) => !terminal(r.status) || r.request.target.sessionId === activeSessionId,
              );
              if (priority.length >= requestedLimit) {
                candidates = priority.slice(0, requestedLimit);
              } else {
                const keepIds = new Set(priority.map((r) => r.id));
                const rest = merged.filter((r) => !keepIds.has(r.id)).slice(0, requestedLimit - priority.length);
                candidates = [...priority, ...rest].sort(
                  (a, b) => b.createdAt - a.createdAt || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0),
                );
              }
            }
          }
        }

        const fullBodyIds: string[] = [];
        for (const metaRun of candidates) {
          if (checkpoints.getLiveRun(metaRun.id)) continue;
          const isTerm = terminal(metaRun.status);
          if (requestedProjection === 'summary') {
            if (!isTerm) fullBodyIds.push(metaRun.id);
          } else if (requestedProjection === 'chat' && activeSessionId && !sessionId) {
            if (!isTerm || metaRun.request.target.sessionId === activeSessionId) {
              fullBodyIds.push(metaRun.id);
            }
          } else {
            fullBodyIds.push(metaRun.id);
          }
        }
        const fullById =
          fullBodyIds.length > 0 ? queryRecordsByIds<Run>(store, STORE_TABLES.runs, fullBodyIds) : undefined;
        return candidates.map((metaRun) => {
          const live = checkpoints.getLiveRun(metaRun.id);
          const resolved = live ?? fullById?.get(metaRun.id) ?? metaRun;
          return decorateRun(resolved);
        });
      }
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
        // Match Migration 25's partial predicate on unfiltered chronological queries so SQLite
        // seeks directly into `idx_records_runs_created` with zero TEMP B-TREE sort.
        if (conds.length === 1) {
          conds.push("json_extract(body, '$.createdAt') IS NOT NULL");
        }
        params.push(requestedLimit);
        const rows = prepareCached(
          db,
          `SELECT body FROM records WHERE ${conds.join(' AND ')} ORDER BY json_extract(body, '$.createdAt') DESC LIMIT ?`,
        ).all(...params) as Array<{ body: string }>;
        return rows.map((row) => {
          const parsed = JSON.parse(row.body) as Run;
          return decorateRun(checkpoints.getLiveRun(parsed.id) ?? parsed);
        });
      }
      const filteredFallback = queryRecentRunsBounded(store, Number.MAX_SAFE_INTEGER)
        .map((run) => checkpoints.getLiveRun(run.id) ?? run)
        .filter(
          (run) =>
            (!botId || (run.request.executor.kind === 'bot' && run.request.executor.id === botId)) &&
            (!flowId || (run.request.executor.kind === 'flow' && run.request.executor.id === flowId)) &&
            (!sessionId || run.request.target.sessionId === sessionId) &&
            (!groupChatId ||
              (run.request.trigger === 'group_message' && run.request.target.groupChatId === groupChatId)) &&
            (!groupSessionId || run.request.target.groupSessionId === groupSessionId) &&
            (!status || run.status === status),
        );
      let windowedFallback = filteredFallback.slice(0, requestedLimit);
      if (requestedProjection === 'chat' && activeSessionId && !sessionId && botId) {
        const priority = filteredFallback.filter(
          (r) => !terminal(r.status) || r.request.target.sessionId === activeSessionId,
        );
        if (priority.length >= requestedLimit) {
          windowedFallback = priority.slice(0, requestedLimit);
        } else if (priority.length > 0) {
          const keepIds = new Set(priority.map((r) => r.id));
          const rest = filteredFallback.filter((r) => !keepIds.has(r.id)).slice(0, requestedLimit - priority.length);
          windowedFallback = [...priority, ...rest].sort(
            (a, b) => b.createdAt - a.createdAt || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0),
          );
        }
      }
      return windowedFallback.map(decorateRun);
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
    onEvent: (listener: (event: RunEventRecord, run: Run) => void) => subscribe(eventListeners, listener),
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
        checkpoints.flushAllOnShutdown();
        activeToolPreparing.clear();
        checkpoints.clear();
        liveUsage.clear();
      }
    },
  };
}

export type Runtime = ReturnType<typeof createRuntime>;
