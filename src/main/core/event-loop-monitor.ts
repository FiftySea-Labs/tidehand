import { createHistogram, performance } from 'node:perf_hooks';

export interface EventLoopDelayMonitor {
  enable(): void;
  disable(): void;
  reset(): void;
  percentile(percentile: number): number;
  readonly max: number;
  /** Runs one sampling tick immediately (exposed for deterministic clock tests). */
  sampleNow(): void;
}

export interface EventLoopDelayMonitorOptions {
  /** Sampling interval in milliseconds (default: 20). */
  resolution?: number;
  /** Optional clock returning milliseconds (defaults to `performance.now`). */
  now?: () => number;
}

/**
 * Clock-rollback-safe event loop delay monitor backed by `perf_hooks.createHistogram()`.
 *
 * Unlike `perf_hooks.monitorEventLoopDelay()`, which invokes Node's native `CHECK_GE`
 * assertion and aborts the process with `SIGABRT` on VM/NTP/sleep-wake monotonic clock
 * rollbacks, this JS-timer monitor skips backward or negative delta samples gracefully
 * while preserving the exact nanosecond `percentile()` and `max` contract.
 */
export function createEventLoopDelayMonitor(options: EventLoopDelayMonitorOptions = {}): EventLoopDelayMonitor {
  const resolutionMs = Math.max(1, Math.round(options.resolution ?? 20));
  const now = options.now ?? (() => performance.now());
  const histogram = createHistogram();

  let timer: ReturnType<typeof setInterval> | undefined;
  let prevTickAt = 0;
  let expectedAt = 0;
  let enabled = false;

  const sampleNow = () => {
    const current = now();
    if (!enabled) {
      prevTickAt = current;
      expectedAt = current + resolutionMs;
      return;
    }
    if (current < prevTickAt) {
      // Clock stepped backwards; resync baseline without recording or aborting.
      prevTickAt = current;
      expectedAt = current + resolutionMs;
      return;
    }
    const delayMs = current - expectedAt;
    prevTickAt = current;
    expectedAt = current + resolutionMs;
    if (delayMs < 0) return;
    const delayNs = Math.max(1, Math.round(delayMs * 1e6));
    histogram.record(delayNs);
  };

  return {
    enable() {
      if (enabled) return;
      enabled = true;
      prevTickAt = now();
      expectedAt = prevTickAt + resolutionMs;
      timer = setInterval(sampleNow, resolutionMs);
      timer.unref?.();
    },
    disable() {
      enabled = false;
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
    },
    reset() {
      histogram.reset();
      if (enabled) {
        prevTickAt = now();
        expectedAt = prevTickAt + resolutionMs;
      }
    },
    percentile(p: number): number {
      return histogram.count > 0 ? histogram.percentile(p) : 0;
    },
    get max(): number {
      return histogram.count > 0 ? histogram.max : 0;
    },
    sampleNow,
  };
}
