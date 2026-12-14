import { createHistogram, performance } from 'node:perf_hooks';

export const DEFAULT_EVENT_LOOP_RESOLUTION_MS = 100;
export const MAX_EVENT_LOOP_SAMPLE_DELAY_MS = 60_000;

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
  /** Sampling interval in milliseconds (default: 100). */
  resolution?: number;
  /** Optional clock returning milliseconds (defaults to `performance.now`). */
  now?: () => number;
}

/**
 * Clock-rollback-safe event loop delay monitor backed by `perf_hooks.createHistogram()`.
 *
 * Unlike `perf_hooks.monitorEventLoopDelay()`, which invokes Node's native `CHECK_GE`
 * assertion and aborts the process with `SIGABRT` on VM/NTP/sleep-wake monotonic clock
 * rollbacks, this JS-timer monitor skips backward, non-finite, or sleep-jump delta
 * samples gracefully while preserving the exact nanosecond `percentile()` and `max` contract.
 */
export function createEventLoopDelayMonitor(options: EventLoopDelayMonitorOptions = {}): EventLoopDelayMonitor {
  const rawResolution =
    typeof options.resolution === 'number' && Number.isFinite(options.resolution)
      ? options.resolution
      : DEFAULT_EVENT_LOOP_RESOLUTION_MS;
  const resolutionMs = Math.max(1, Math.round(rawResolution));
  const now = options.now ?? (() => performance.now());
  const histogram = createHistogram();

  let timer: ReturnType<typeof setInterval> | undefined;
  let prevTickAt = 0;
  let expectedAt = 0;
  let enabled = false;

  const sampleNow = () => {
    const current = now();
    if (!Number.isFinite(current)) return;
    if (!enabled) {
      prevTickAt = current;
      expectedAt = current + resolutionMs;
      return;
    }
    if (!Number.isFinite(prevTickAt) || !Number.isFinite(expectedAt) || current < prevTickAt) {
      // Clock stepped backwards or baseline was uninitialized; resync without recording or aborting.
      prevTickAt = current;
      expectedAt = current + resolutionMs;
      return;
    }
    const delayMs = current - expectedAt;
    prevTickAt = current;
    expectedAt = current + resolutionMs;
    if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > MAX_EVENT_LOOP_SAMPLE_DELAY_MS) {
      // Skip early ticks and system sleep/suspend forward jumps (>60s) so suspend wakeups
      // never pollute max/p95 or exceed perf_hooks histogram bounds.
      return;
    }
    const delayNs = Math.min(MAX_EVENT_LOOP_SAMPLE_DELAY_MS * 1e6, Math.max(1, Math.round(delayMs * 1e6)));
    histogram.record(delayNs);
  };

  return {
    enable() {
      if (enabled) return;
      enabled = true;
      const initial = now();
      prevTickAt = Number.isFinite(initial) ? initial : 0;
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
        const initial = now();
        prevTickAt = Number.isFinite(initial) ? initial : 0;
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
