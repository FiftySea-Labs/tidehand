import { HostError } from '../../shared/host';
import type { BrowserTakeoverState } from './types';

const DEFAULT_QUEUE_WAIT_MS = 30_000;

export interface BrowserLaneRunOptions {
  /** Maximum time to wait behind prior tasks in the same lane (default 30s). */
  queueWaitMs?: number;
  /** Maximum time the active task `fn()` may run before timing out and releasing the lane. */
  executionTimeoutMs?: number;
  /** Invoked when `fn()` exceeds `executionTimeoutMs` (for session/CDP recovery). */
  onExecutionTimeout?: () => void;
  /** Invoked when `signal` aborts while `fn()` is running. */
  onAbort?: () => void;
}

/**
 * Per-profile FIFO serial lane coordinator and human-takeover lock manager.
 * Guarantees concurrent Bot chats and scheduled Flows sharing a profile never
 * interleave CDP operations or collide on snapshot revisions.
 */
export class BrowserLaneManager {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly takeovers = new Map<string, BrowserTakeoverState>();
  private globalTakeover: BrowserTakeoverState = { active: false };
  private readonly onTakeoverChanged?: (profileKey: string, state: BrowserTakeoverState) => void;

  constructor(options?: {
    onTakeoverChanged?: (profileKey: string, state: BrowserTakeoverState) => void;
  }) {
    this.onTakeoverChanged = options?.onTakeoverChanged;
  }

  getTakeover(profileKey?: string): BrowserTakeoverState {
    if (this.globalTakeover.active) return this.globalTakeover;
    if (profileKey) {
      const scoped = this.takeovers.get(profileKey);
      if (scoped?.active) return scoped;
    }
    return { active: false };
  }

  isAnyTakeoverActive(): boolean {
    if (this.globalTakeover.active) return true;
    for (const state of this.takeovers.values()) {
      if (state.active) return true;
    }
    return false;
  }

  setTakeover(
    profileKey: string | undefined,
    active: boolean,
    meta?: { by?: 'user' | 'bot'; reason?: BrowserTakeoverState['reason']; note?: string },
  ): BrowserTakeoverState {
    const next: BrowserTakeoverState = active
      ? {
          active: true,
          by: meta?.by ?? 'user',
          ...(meta?.reason ? { reason: meta.reason } : {}),
          ...(meta?.note ? { note: meta.note } : {}),
          since: Date.now(),
        }
      : { active: false };

    if (!profileKey) {
      this.globalTakeover = next;
      if (!active) {
        for (const key of [...this.takeovers.keys()]) {
          this.takeovers.delete(key);
          this.onTakeoverChanged?.(key, { active: false });
        }
      }
      this.onTakeoverChanged?.('*', next);
      return next;
    }

    if (active) {
      this.takeovers.set(profileKey, next);
    } else {
      this.takeovers.delete(profileKey);
    }
    this.onTakeoverChanged?.(profileKey, next);
    return next;
  }

  assertNotHeld(profileKey: string): void {
    const state = this.getTakeover(profileKey);
    if (state.active) {
      throw new HostError('BROWSER_HUMAN_TAKEOVER_ACTIVE', {
        profileKey,
        by: state.by,
        ...(state.reason ? { reason: state.reason } : {}),
        ...(state.note ? { note: state.note } : {}),
      });
    }
  }

  isBusy(laneKey: string): boolean {
    return this.tails.has(laneKey);
  }

  async runInLane<T>(
    laneKey: string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
    queueWaitOrOptions?: number | BrowserLaneRunOptions,
  ): Promise<T> {
    if (signal?.aborted) throw new HostError('RUN_CANCELLED');

    const opts: BrowserLaneRunOptions =
      typeof queueWaitOrOptions === 'number' ? { queueWaitMs: queueWaitOrOptions } : (queueWaitOrOptions ?? {});
    const queueWaitMs = opts.queueWaitMs ?? DEFAULT_QUEUE_WAIT_MS;
    const executionTimeoutMs = opts.executionTimeoutMs;

    const previous = this.tails.get(laneKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextTail = previous.then(
      () => current,
      () => current,
    );
    this.tails.set(laneKey, nextTail);

    try {
      await waitForPrior(previous, queueWaitMs, signal);
      if (signal?.aborted) throw new HostError('RUN_CANCELLED');
      return await runBoundedTask(fn, {
        signal,
        executionTimeoutMs,
        onExecutionTimeout: opts.onExecutionTimeout,
        onAbort: opts.onAbort,
      });
    } finally {
      release();
      if (this.tails.get(laneKey) === nextTail) {
        this.tails.delete(laneKey);
      }
    }
  }
}

function runBoundedTask<T>(
  fn: () => Promise<T>,
  options: {
    signal?: AbortSignal;
    executionTimeoutMs?: number;
    onExecutionTimeout?: () => void;
    onAbort?: () => void;
  },
): Promise<T> {
  const { signal, executionTimeoutMs, onExecutionTimeout, onAbort } = options;
  const hasTimeout =
    typeof executionTimeoutMs === 'number' && Number.isFinite(executionTimeoutMs) && executionTimeoutMs > 0;
  if (!signal && !hasTimeout) {
    return fn();
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener('abort', handleAbort);
    };

    const finishResolve = (value: T) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const handleAbort = () => {
      if (settled) return;
      try {
        onAbort?.();
      } catch {
        // Ignore recovery hook failures on cancellation.
      }
      finishReject(new HostError('RUN_CANCELLED'));
    };

    if (signal) {
      if (signal.aborted) {
        handleAbort();
        return;
      }
      signal.addEventListener('abort', handleAbort, { once: true });
    }

    if (hasTimeout) {
      timer = setTimeout(() => {
        if (settled) return;
        try {
          onExecutionTimeout?.();
        } catch {
          // Ignore recovery hook failures on execution timeout.
        }
        finishReject(
          new HostError('BROWSER_ACTION_FAILED', {
            reason: `Browser tool execution timed out after ${executionTimeoutMs}ms`,
            timeoutMs: executionTimeoutMs,
            timedOut: true,
          }),
        );
      }, executionTimeoutMs);
      timer.unref?.();
    }

    let taskPromise: Promise<T>;
    try {
      taskPromise = Promise.resolve(fn());
    } catch (err) {
      finishReject(err);
      return;
    }

    taskPromise.then(finishResolve, (err) => {
      if (settled) {
        // Task was already abandoned via abort/timeout; swallow late rejection.
        return;
      }
      finishReject(err);
    });
  });
}

function waitForPrior(prior: Promise<void>, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      cb();
    };
    const onAbort = () => finish(() => reject(new HostError('RUN_CANCELLED')));
    const timer = setTimeout(() => {
      finish(() => reject(new HostError('BROWSER_LANE_BUSY', { timeoutMs })));
    }, timeoutMs);
    timer.unref();
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    void prior.then(
      () => finish(resolve),
      () => finish(resolve),
    );
  });
}
