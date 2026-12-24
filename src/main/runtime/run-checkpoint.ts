import { HostError, type AttemptPhase, type Data, type Item, type Run, type RunStatus } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import type { WorkspaceStore } from '../storage/sqlite';
import { shouldClearToolPreparingOnUpdate, type createActiveToolPreparingStore } from './run-helpers';
import * as replyMaskBridge from './run-reply-mask-bridge';

const STREAM_DB_CHECKPOINT_MS = 500;

export type Attempt = Item & {
  runId: string;
  phase: AttemptPhase;
  sent: boolean;
  accepted: boolean;
  unknown: boolean;
  stopped: boolean;
  rejected: boolean;
};

export type RunEventRecord = { runId: string; seq: number; type: string; payload: Data };

export interface RunCheckpointStoreDeps {
  store: WorkspaceStore;
  now: () => number;
  isTerminal: (status: RunStatus) => boolean;
  activeToolPreparing: ReturnType<typeof createActiveToolPreparingStore>;
  emitEvent: (event: RunEventRecord, run: Run, label: string) => void;
  onShutdownFlushError: (runId: string, error: unknown) => void;
}

/**
 * Manages high-frequency in-memory streaming run buffers and transactional SQLite checkpoints.
 * Buffers streaming deltas up to `STREAM_DB_CHECKPOINT_MS` while guaranteeing durable flushes
 * before state transitions, reads, settlements, and runtime shutdown.
 */
export function createRunCheckpointStore(deps: RunCheckpointStoreDeps) {
  const { store, now, isTerminal, activeToolPreparing, emitEvent, onShutdownFlushError } = deps;
  const liveRuns = new Map<
    string,
    {
      run: Run;
      pendingEvents: RunEventRecord[];
      lastPersistedAt: number;
    }
  >();

  const get = (id: string): Run | undefined => liveRuns.get(id)?.run ?? store.get<Run>(STORE_TABLES.runs, id);
  const getLiveRun = (id: string): Run | undefined => liveRuns.get(id)?.run;

  /** Flushes any buffered in-memory streaming deltas for `id` into SQLite before durable writes or reads. */
  function flushLiveRunToStore(id: string): void {
    const entry = liveRuns.get(id);
    if (!entry || entry.pendingEvents.length === 0) return;
    const eventsToPersist = entry.pendingEvents;
    store.transaction(() => {
      if (store.putWithScope) {
        store.putWithScope(STORE_TABLES.runs, entry.run, 'runs:delta');
      } else {
        store.put(STORE_TABLES.runs, entry.run);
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
    if (isTerminal(previous.status)) return previous;
    const next: Run = { ...previous, ...patch, id, lastSeq: previous.lastSeq + 1 };
    const event: RunEventRecord = { runId: id, seq: next.lastSeq, type, payload };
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
    }
    emitEvent(event, next, 'Run delta event listener failed');
    return next;
  }

  function update(id: string, type: string, patch: Partial<Run>, payload: Data = {}): Run {
    if (shouldClearToolPreparingOnUpdate(type, patch)) activeToolPreparing.delete(id);
    flushLiveRunToStore(id);
    const previous = get(id);
    if (!previous) throw new HostError('NOT_FOUND');
    if (isTerminal(previous.status)) return previous;
    const next: Run = { ...previous, ...patch, id, lastSeq: previous.lastSeq + 1 };
    const event: RunEventRecord = { runId: id, seq: next.lastSeq, type, payload };
    const isStepOnlyEvent = type === 'tool_start' || type === 'tool_end' || type === 'step_note';
    store.transaction(() => {
      if (isStepOnlyEvent && store.putWithScope) {
        store.putWithScope(STORE_TABLES.runs, next, 'runs:step');
      } else {
        store.put(STORE_TABLES.runs, next);
      }
      store.append(event);
    });
    // `flushLiveRunToStore` has already drained pending deltas, so dropping the live cache entry
    // keeps `get(id)` aligned with SQLite transaction visibility (including rollback recovery).
    liveRuns.delete(id);
    const dispatchEvents = () => emitEvent(event, next, 'Run update event listener failed');
    if (typeof store.afterCommit === 'function') store.afterCommit(dispatchEvents);
    else dispatchEvents();
    return next;
  }

  function flushAllOnShutdown(): void {
    for (const id of [...liveRuns.keys()]) {
      try {
        flushLiveRunToStore(id);
      } catch (err) {
        onShutdownFlushError(id, err);
      }
    }
  }

  function clear(): void {
    liveRuns.clear();
  }

  return {
    get,
    getLiveRun,
    flushLiveRunToStore,
    updateStreamingDelta,
    update,
    flushAllOnShutdown,
    clear,
  };
}

export type RunCheckpointStore = ReturnType<typeof createRunCheckpointStore>;
