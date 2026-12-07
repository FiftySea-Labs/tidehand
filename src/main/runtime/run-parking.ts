import { AsyncLocalStorage } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import { HostError, type PreparedRun } from '../../shared/host';

export type Lease = NonNullable<PreparedRun['resourceKeys']>[number];
export type RunPriority = 0 | 1 | 2;

export type ActiveRunSlot = {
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

type WorkBranchToken = {
  runId: string;
  suspendedAsks: number;
};

export const isEffectivelyParked = (item: ActiveRunSlot): boolean =>
  item.parkReasons.size > 0 && item.activeWorkBranches === 0;

export function createActiveRunSlot(key: string, priority: RunPriority): ActiveRunSlot {
  return {
    controller: new AbortController(),
    parkReasons: new Set(),
    activeWorkBranches: 0,
    awaitingUnpark: false,
    key,
    priority,
    leases: [],
  };
}

export interface RunSlotCoordinatorOptions {
  active: ReadonlyMap<string, ActiveRunSlot>;
  parallelism: number;
  now: () => number;
  isPaused: () => boolean;
  isEnding: () => boolean;
  onWakePump: () => void;
}

/**
 * Coordinates concurrency slot accounting, reason-keyed parking/unparking,
 * parallel DAG work-branch tracking, and debounced edit-lock TTL wakeups.
 */
export function createRunSlotCoordinator(options: RunSlotCoordinatorOptions) {
  const { active, parallelism, now, isPaused, isEnding, onWakePump } = options;
  const backgroundSlotCap = parallelism >= 3 ? parallelism - 1 : parallelism;
  const change = new EventEmitter();
  change.setMaxListeners(0);
  const workBranchStorage = new AsyncLocalStorage<WorkBranchToken>();
  let waitParkSeq = 0;
  let editLockWakeTimer: ReturnType<typeof setTimeout> | undefined;
  let editLockWakeAt: number | undefined;

  function slots(): number {
    let used = 0;
    for (const item of active.values()) {
      if (!isEffectivelyParked(item)) used += 1;
    }
    return used;
  }

  function canAcquireSlot(priority: RunPriority): boolean {
    const used = slots();
    if (used >= parallelism) return false;
    if (priority === 2 && used >= backgroundSlotCap) return false;
    return true;
  }

  function hasAwaitingUnpark(priority: RunPriority): boolean {
    for (const item of active.values()) {
      if (item.awaitingUnpark && item.priority <= priority) return true;
    }
    return false;
  }

  function notifyChanged(): void {
    change.emit('changed');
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

  async function unpark(item: ActiveRunSlot, reason: string): Promise<void> {
    if (!item.parkReasons.has(reason)) return;
    if (item.parkReasons.size > 1 || item.activeWorkBranches > 0) {
      item.parkReasons.delete(reason);
      return;
    }
    item.awaitingUnpark = true;
    try {
      while (!isEnding() && !item.controller.signal.aborted && (isPaused() || !canAcquireSlot(item.priority))) {
        await sleepUntilChanged(item.controller.signal);
      }
      if (isEnding() || item.controller.signal.aborted) {
        item.parkReasons.delete(reason);
        throw new HostError('EXECUTION_CANCELLED');
      }
      item.parkReasons.delete(reason);
    } finally {
      item.awaitingUnpark = false;
      // Release any remaining concurrency slots to queued runs that yielded while awaitingUnpark was set.
      onWakePump();
    }
  }

  async function trackWorkBranch<T>(
    runId: string,
    item: ActiveRunSlot,
    fn: () => Promise<T>,
    onEffectivelyParked: () => void,
  ): Promise<T> {
    const token: WorkBranchToken = { runId, suspendedAsks: 0 };
    item.activeWorkBranches += 1;
    try {
      return await workBranchStorage.run(token, fn);
    } finally {
      if (token.suspendedAsks === 0) {
        item.activeWorkBranches = Math.max(0, item.activeWorkBranches - 1);
      }
      if (isEffectivelyParked(item)) {
        onEffectivelyParked();
      }
    }
  }

  /**
   * Temporarily suspends active work-branch accounting when an `ask()` or `wait()` runs
   * inside a tracked DAG compute branch, returning an idempotent restore callback.
   */
  function suspendWorkBranch(runId: string, item: ActiveRunSlot): () => void {
    const branch = workBranchStorage.getStore();
    if (branch === undefined || branch.runId !== runId) {
      return () => {};
    }
    branch.suspendedAsks += 1;
    if (branch.suspendedAsks === 1) {
      item.activeWorkBranches = Math.max(0, item.activeWorkBranches - 1);
    }
    let restored = false;
    return () => {
      if (restored) return;
      restored = true;
      branch.suspendedAsks = Math.max(0, branch.suspendedAsks - 1);
      if (branch.suspendedAsks === 0) {
        item.activeWorkBranches += 1;
      }
    };
  }

  function clearEditLockWake(): void {
    if (editLockWakeTimer !== undefined) {
      clearTimeout(editLockWakeTimer);
      editLockWakeTimer = undefined;
    }
    editLockWakeAt = undefined;
  }

  function scheduleEditLockWake(expiryAt: number): void {
    if (isEnding()) return;
    if (editLockWakeTimer !== undefined && editLockWakeAt !== undefined && editLockWakeAt <= expiryAt) {
      return;
    }
    clearEditLockWake();
    editLockWakeAt = expiryAt;
    const delayMs = Math.max(50, expiryAt - now());
    editLockWakeTimer = setTimeout(() => {
      editLockWakeTimer = undefined;
      editLockWakeAt = undefined;
      onWakePump();
    }, delayMs);
    editLockWakeTimer.unref?.();
  }

  function nextWaitParkReason(childRunId: string): string {
    return `wait:${childRunId}:${++waitParkSeq}`;
  }

  return {
    slots,
    canAcquireSlot,
    hasAwaitingUnpark,
    notifyChanged,
    sleepUntilChanged,
    unpark,
    trackWorkBranch,
    suspendWorkBranch,
    clearEditLockWake,
    scheduleEditLockWake,
    nextWaitParkReason,
  };
}
