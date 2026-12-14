import { equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import { createEventLoopDelayMonitor } from './event-loop-monitor';

test('createEventLoopDelayMonitor survives monotonic clock rollbacks without throwing and measures forward stalls', () => {
  let clockMs = 100;
  const monitor = createEventLoopDelayMonitor({
    resolution: 20,
    now: () => clockMs,
  });

  monitor.enable();
  try {
    // Normal tick at t=125 (5ms delay past expected 120)
    clockMs = 125;
    monitor.sampleNow();
    equal(Math.round(monitor.max / 1e6), 5);

    // Clock rollback: t=125 -> t=80 (must skip safely without throwing/aborting)
    clockMs = 80;
    monitor.sampleNow();
    equal(Math.round(monitor.max / 1e6), 5);

    // Forward stall after rollback: expected is now 100, clock jumps to t=150 -> 50ms delay
    clockMs = 150;
    monitor.sampleNow();
    equal(Math.round(monitor.max / 1e6), 50);
    ok(monitor.percentile(50) >= 5_000_000, 'Expected p50 >= 5ms');
    ok(monitor.percentile(95) >= 45_000_000, 'Expected p95 to reflect 50ms stall');

    monitor.reset();
    equal(monitor.max, 0);
    equal(monitor.percentile(95), 0);
  } finally {
    monitor.disable();
  }
});
