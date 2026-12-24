import { Worker } from 'node:worker_threads';

/** Number of top-level SQLite write commits between passive background WAL checkpoints. */
export const COMMITS_PER_CHECKPOINT = 64;

/**
 * High `PRAGMA wal_autocheckpoint` backstop configured on the main connection so the
 * main thread avoids frequent synchronous 1000-page checkpoints while still bounding WAL
 * growth if the background worker is unavailable or busy.
 */
export const WAL_AUTOCHECKPOINT_BACKSTOP = 8_000;

/**
 * Consecutive non-zero exits or errors without a healthy checkpoint before
 * permanently disabling background worker spawns for this checkpointer instance.
 */
export const MAX_CONSECUTIVE_WORKER_FAILURES = 3;

export interface WalCheckpointerStats {
  commitsObserved: number;
  checkpointsRequested: number;
  checkpointsCompleted: number;
  lastBusyFrames: number;
  lastCheckpointedFrames: number;
}

export interface WalCheckpointerHandle {
  /** Records a completed top-level SQLite write commit and wakes the worker every N commits. */
  notifyCommit(): void;
  /** Forces an immediate passive checkpoint wake (e.g. before idle sleep or in tests). */
  requestCheckpointNow(): void;
  /** Returns live atomic checkpoint statistics. */
  getStats(): WalCheckpointerStats;
  /** Synchronously signals stop, waits boundedly for worker DB close, and terminates the thread. */
  stopSync(timeoutMs?: number): void;
  /** Asynchronously stops the worker thread and resolves once closed. */
  stop(timeoutMs?: number): Promise<void>;
  readonly enabled: boolean;
  readonly workerActive: boolean;
}

export interface StartWalCheckpointerOptions {
  /** Number of commits before waking the passive checkpointer (default: 64). */
  commitsPerCheckpoint?: number;
  /** Spawn the worker thread immediately instead of lazily on the first checkpoint wake. */
  eager?: boolean;
  /** Idle poll fallback interval in milliseconds inside the worker (default: 30_000). */
  idleWaitMs?: number;
  /** Default synchronous stop wait ceiling in milliseconds (default: 2_500). */
  stopTimeoutMs?: number;
}

const DEFAULT_IDLE_WAIT_MS = 30_000;
const DEFAULT_STOP_TIMEOUT_MS = 2_500;

const WORKER_SCRIPT = `
'use strict';
const { workerData } = require('node:worker_threads');

const { dbPath, controlBuffer, ackBuffer, statsBuffer, idleWaitMs } = workerData;
const control = new Int32Array(controlBuffer);
const ack = new Int32Array(ackBuffer);
const stats = new Int32Array(statsBuffer);
const STATE_IDLE = 0;
const STATE_WAKE = 1;
const STATE_STOP = 2;

let db;
try {
  const { DatabaseSync } = require('node:sqlite');
  if (Atomics.load(control, 0) !== STATE_STOP) {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 2000;');
    const checkpointStmt = db.prepare('PRAGMA wal_checkpoint(PASSIVE)');

    while (Atomics.load(control, 0) !== STATE_STOP) {
      if (Atomics.compareExchange(control, 0, STATE_WAKE, STATE_IDLE) === STATE_WAKE) {
        try {
          const row = checkpointStmt.get();
          Atomics.add(stats, 0, 1);
          if (row && typeof row === 'object') {
            Atomics.store(stats, 1, Number(row.busy ?? 0) | 0);
            Atomics.store(stats, 2, Number(row.checkpointed ?? 0) | 0);
          }
        } catch {
          // Ignore transient SQLITE_BUSY / shutdown errors; main connection backstop bounds WAL.
        }
        if (Atomics.load(control, 0) === STATE_STOP) break;
        continue;
      }
      Atomics.wait(control, 0, STATE_IDLE, idleWaitMs);
    }
  }
} catch {
  // Mark non-zero exit so the parent circuit breaker counts startup/runtime failures.
  process.exitCode = 1;
} finally {
  if (db) {
    try {
      db.close();
    } catch {
      // Best-effort worker DB close on shutdown.
    }
  }
  Atomics.store(ack, 0, 1);
  Atomics.notify(ack, 0, 1);
}
`;

function createNoopWalCheckpointer(): WalCheckpointerHandle {
  let commitsObserved = 0;
  return {
    notifyCommit() {
      commitsObserved += 1;
    },
    requestCheckpointNow() {
      // No-op for in-memory or unsupported environments.
    },
    getStats() {
      return {
        commitsObserved,
        checkpointsRequested: 0,
        checkpointsCompleted: 0,
        lastBusyFrames: 0,
        lastCheckpointedFrames: 0,
      };
    },
    stopSync() {
      // No-op for in-memory or unsupported environments.
    },
    async stop() {
      // No-op for in-memory or unsupported environments.
    },
    enabled: false,
    workerActive: false,
  };
}

function isInMemoryDbPath(dbPath: string): boolean {
  const trimmed = dbPath.trim();
  return !trimmed || trimmed === ':memory:' || trimmed.startsWith('file::memory:');
}

/**
 * Coordinates a dedicated `node:worker_threads` SQLite connection that executes
 * `PRAGMA wal_checkpoint(PASSIVE)` off the main thread every `COMMITS_PER_CHECKPOINT`
 * top-level commits using `SharedArrayBuffer` + `Atomics`.
 */
export function startWalCheckpointer(dbPath: string, options: StartWalCheckpointerOptions = {}): WalCheckpointerHandle {
  if (
    isInMemoryDbPath(dbPath) ||
    typeof Worker !== 'function' ||
    typeof SharedArrayBuffer !== 'function' ||
    typeof Atomics !== 'object'
  ) {
    return createNoopWalCheckpointer();
  }

  const commitsPerCheckpoint = Math.max(1, Math.floor(options.commitsPerCheckpoint ?? COMMITS_PER_CHECKPOINT));
  const idleWaitMs = Math.max(50, Math.floor(options.idleWaitMs ?? DEFAULT_IDLE_WAIT_MS));
  const defaultStopTimeoutMs = Math.max(100, Math.floor(options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS));

  const controlBuffer = new SharedArrayBuffer(4);
  const ackBuffer = new SharedArrayBuffer(4);
  const statsBuffer = new SharedArrayBuffer(12);
  const control = new Int32Array(controlBuffer);
  const ack = new Int32Array(ackBuffer);
  const stats = new Int32Array(statsBuffer);

  let worker: Worker | null = null;
  let stopped = false;
  let workerDisabled = false;
  let consecutiveWorkerFailures = 0;
  let commitsObserved = 0;
  let commitsSinceWake = 0;
  let checkpointsRequested = 0;

  function ensureWorker(): Worker | null {
    if (stopped || workerDisabled) return null;
    if (worker) return worker;
    const checkpointsAtSpawn = Atomics.load(stats, 0);
    let failureRecorded = false;
    const recordWorkerFailure = (): void => {
      if (failureRecorded) return;
      failureRecorded = true;
      if (Atomics.load(stats, 0) > checkpointsAtSpawn) {
        consecutiveWorkerFailures = 1;
      } else {
        consecutiveWorkerFailures += 1;
      }
      if (consecutiveWorkerFailures >= MAX_CONSECUTIVE_WORKER_FAILURES) {
        workerDisabled = true;
      }
    };
    try {
      Atomics.store(ack, 0, 0);
      const created = new Worker(WORKER_SCRIPT, {
        eval: true,
        execArgv: [],
        workerData: {
          dbPath,
          controlBuffer,
          ackBuffer,
          statsBuffer,
          idleWaitMs,
        },
      });
      created.unref();
      created.on('error', () => {
        if (worker !== created) return;
        worker = null;
        Atomics.store(ack, 0, 1);
        Atomics.notify(ack, 0, 1);
        if (!stopped) recordWorkerFailure();
      });
      created.on('exit', (code) => {
        if (worker !== created) return;
        worker = null;
        Atomics.store(ack, 0, 1);
        Atomics.notify(ack, 0, 1);
        if (!stopped) {
          if (code !== 0) {
            recordWorkerFailure();
          } else if (Atomics.load(stats, 0) > checkpointsAtSpawn) {
            consecutiveWorkerFailures = 0;
          }
        }
      });
      worker = created;
      return created;
    } catch {
      Atomics.store(ack, 0, 1);
      Atomics.notify(ack, 0, 1);
      worker = null;
      recordWorkerFailure();
      return null;
    }
  }

  function wakeWorker(): void {
    if (stopped || workerDisabled) return;
    checkpointsRequested += 1;
    Atomics.compareExchange(control, 0, 0, 1);
    const activeWorker = ensureWorker();
    if (activeWorker) {
      Atomics.notify(control, 0, 1);
    }
  }

  if (options.eager) {
    ensureWorker();
  }

  return {
    get enabled() {
      return !stopped && !workerDisabled;
    },
    get workerActive() {
      return worker !== null && !stopped && !workerDisabled;
    },
    notifyCommit() {
      if (stopped) return;
      commitsObserved += 1;
      commitsSinceWake += 1;
      if (commitsSinceWake >= commitsPerCheckpoint) {
        commitsSinceWake = 0;
        wakeWorker();
      }
    },
    requestCheckpointNow() {
      if (stopped) return;
      commitsSinceWake = 0;
      wakeWorker();
    },
    getStats() {
      return {
        commitsObserved,
        checkpointsRequested,
        checkpointsCompleted: Atomics.load(stats, 0),
        lastBusyFrames: Atomics.load(stats, 1),
        lastCheckpointedFrames: Atomics.load(stats, 2),
      };
    },
    stopSync(timeoutMs = defaultStopTimeoutMs) {
      if (stopped) return;
      stopped = true;
      Atomics.store(control, 0, 2);
      Atomics.notify(control, 0, 1);
      const activeWorker = worker;
      worker = null;
      if (activeWorker) {
        if (Atomics.load(ack, 0) === 0) {
          Atomics.wait(ack, 0, 0, Math.max(50, timeoutMs));
        }
        void activeWorker.terminate().catch(() => {
          // Best-effort worker termination during synchronous store shutdown.
        });
      }
    },
    async stop(timeoutMs = defaultStopTimeoutMs) {
      if (stopped) return;
      stopped = true;
      Atomics.store(control, 0, 2);
      Atomics.notify(control, 0, 1);
      const activeWorker = worker;
      worker = null;
      if (!activeWorker) return;
      if (Atomics.load(ack, 0) === 1) return;
      activeWorker.ref();
      let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
      let onExit: (() => void) | undefined;
      await Promise.race([
        new Promise<void>((resolve) => {
          if (Atomics.load(ack, 0) === 1) {
            resolve();
            return;
          }
          onExit = () => resolve();
          activeWorker.once('exit', onExit);
        }),
        new Promise<void>((resolve) => {
          fallbackTimer = setTimeout(
            () => {
              void activeWorker.terminate().finally(resolve);
            },
            Math.max(50, timeoutMs),
          );
          fallbackTimer.unref?.();
        }),
      ]).finally(() => {
        if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
        if (onExit) activeWorker.off('exit', onExit);
        activeWorker.unref();
      });
    },
  };
}
