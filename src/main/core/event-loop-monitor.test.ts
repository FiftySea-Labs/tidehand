import { equal, ok } from 'node:assert/strict';
import { test } from 'node:test';
import {
  createEventLoopDelayMonitor,
  DEFAULT_EVENT_LOOP_RESOLUTION_MS,
  MAX_EVENT_LOOP_SAMPLE_DELAY_MS,
} from './event-loop-monitor';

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

test('createEventLoopDelayMonitor defaults to 100ms resolution and ignores sleep-wake jumps or non-finite deltas', () => {
  equal(DEFAULT_EVENT_LOOP_RESOLUTION_MS, 100);
  equal(MAX_EVENT_LOOP_SAMPLE_DELAY_MS, 60_000);

  let clockMs = 1_000;
  const monitor = createEventLoopDelayMonitor({
    now: () => clockMs,
  });

  monitor.enable();
  try {
    // Expected next tick is 1_100 (100ms default resolution); 1_112 -> 12ms delay.
    clockMs = 1_112;
    monitor.sampleNow();
    equal(Math.round(monitor.max / 1e6), 12);

    // System sleep/suspend forward jump (> 60_000ms) must be skipped without polluting max/p95.
    clockMs = 1_112 + 100 + 90_000;
    monitor.sampleNow();
    equal(Math.round(monitor.max / 1e6), 12);

    // Extreme huge jump (would exceed histogram bounds / ERR_OUT_OF_RANGE) and NaN/Infinity must be ignored.
    clockMs = Number.NaN;
    monitor.sampleNow();
    clockMs = Number.POSITIVE_INFINITY;
    monitor.sampleNow();
    clockMs = 1e14;
    monitor.sampleNow();
    equal(Math.round(monitor.max / 1e6), 12);

    // Subsequent normal stall after resync records cleanly.
    clockMs = 1e14 + 135;
    monitor.sampleNow();
    equal(Math.round(monitor.max / 1e6), 35);
  } finally {
    monitor.disable();
  }
});
