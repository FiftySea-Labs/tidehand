import assert from 'node:assert/strict';
import test from 'node:test';
import { distanceToRect, PointerForwardingGate, type ScreenPoint, type ScreenRect } from './pointer-forwarding-gate';

interface FakeTimerScheduler {
  timers: Map<number, { fn: () => void; ms: number }>;
  cleared: number[];
  setTimeoutFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn: (timer: ReturnType<typeof setTimeout>) => void;
  runNext(): number | null;
}

function createFakeScheduler(): FakeTimerScheduler {
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const cleared: number[] = [];
  return {
    timers,
    cleared,
    setTimeoutFn(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutFn(timer) {
      const id = timer as unknown as number;
      if (timers.delete(id)) cleared.push(id);
    },
    runNext() {
      const first = timers.entries().next();
      if (first.done) return null;
      const [id, entry] = first.value;
      timers.delete(id);
      entry.fn();
      return entry.ms;
    },
  };
}

test('distanceToRect returns 0 inside rect and Euclidean distance outside', () => {
  const rect: ScreenRect = { x: 100, y: 10, width: 300, height: 40 };
  assert.equal(distanceToRect({ x: 150, y: 20 }, rect), 0);
  assert.equal(distanceToRect({ x: 100, y: 10 }, rect), 0);
  assert.equal(distanceToRect({ x: 403, y: 54 }, rect), 5);
});

test('PointerForwardingGate stays click-through without forward when idle and adapts polling interval', () => {
  const scheduler = createFakeScheduler();
  let cursor: ScreenPoint = { x: 900, y: 900 };
  const bounds: ScreenRect = { x: 500, y: 12, width: 340, height: 48 };
  const calls: Array<{ ignore: boolean; forward?: boolean }> = [];
  const focusCalls: boolean[] = [];

  const gate = new PointerForwardingGate({
    getCursorScreenPoint: () => cursor,
    getBounds: () => bounds,
    setIgnoreMouseEvents: (ignore, opts) => calls.push({ ignore, forward: opts?.forward }),
    setFocusable: (focusable) => focusCalls.push(focusable),
    nearIntervalMs: 50,
    farIntervalMs: 250,
    proximityMarginPx: 12,
    nearThresholdPx: 160,
    setTimeoutFn: scheduler.setTimeoutFn,
    clearTimeoutFn: scheduler.clearTimeoutFn,
  });

  gate.start();
  // Idle far away -> ignore without `{ forward: true }`, backed off to 250ms.
  assert.deepEqual(calls, [{ ignore: true, forward: undefined }]);
  assert.equal(gate.getState().forwarding, false);
  assert.equal(gate.getState().lastDelayMs, 250);

  // Move cursor near (within 160px but outside 12px proximity) -> still no forward, fast 50ms poll.
  cursor = { x: 650, y: 120 };
  scheduler.runNext();
  assert.equal(calls.length, 1);
  assert.equal(gate.getState().forwarding, false);
  assert.equal(gate.getState().lastDelayMs, 50);

  // Enter proximity margin -> enables `{ forward: true }` and keeps 50ms poll.
  cursor = { x: 650, y: 65 };
  scheduler.runNext();
  assert.deepEqual(calls[calls.length - 1], { ignore: true, forward: true });
  assert.equal(gate.getState().forwarding, true);
  assert.equal(gate.getState().lastDelayMs, 50);

  // Leave proximity margin -> returns to ignore without forward.
  cursor = { x: 100, y: 800 };
  scheduler.runNext();
  assert.deepEqual(calls[calls.length - 1], { ignore: true, forward: undefined });
  assert.equal(gate.getState().forwarding, false);
  assert.equal(gate.getState().lastDelayMs, 250);

  // Interactive mode disables click-through, sets focusable, and clears pending timer.
  gate.setInteractive(true, true);
  assert.deepEqual(calls[calls.length - 1], { ignore: false, forward: undefined });
  assert.equal(focusCalls[focusCalls.length - 1], true);
  assert.equal(scheduler.timers.size, 0);

  // Collapsing back restores click-through, unfocusable, and restarts polling.
  gate.setInteractive(false);
  assert.equal(focusCalls[focusCalls.length - 1], false);
  assert.deepEqual(calls[calls.length - 1], { ignore: true, forward: undefined });
  assert.equal(scheduler.timers.size, 1);

  // Dispose clears all timers cleanly.
  gate.dispose();
  assert.equal(scheduler.timers.size, 0);
  assert.equal(gate.getState().running, false);
});

test('PointerForwardingGate captureOnHover enables clicks inside collapsed pill without stealing focus and notifies on leave', () => {
  const scheduler = createFakeScheduler();
  let cursor: ScreenPoint = { x: 900, y: 900 };
  const bounds: ScreenRect = { x: 540, y: 8, width: 200, height: 34 };
  const calls: Array<{ ignore: boolean; forward?: boolean }> = [];
  const focusCalls: boolean[] = [];
  const hoverTransitions: boolean[] = [];

  const gate = new PointerForwardingGate({
    getCursorScreenPoint: () => cursor,
    getBounds: () => bounds,
    captureOnHover: true,
    onHoverInsideChange: (inside) => hoverTransitions.push(inside),
    setIgnoreMouseEvents: (ignore, opts) => calls.push({ ignore, forward: opts?.forward }),
    setFocusable: (focusable) => focusCalls.push(focusable),
    nearIntervalMs: 50,
    farIntervalMs: 250,
    proximityMarginPx: 12,
    nearThresholdPx: 160,
    setTimeoutFn: scheduler.setTimeoutFn,
    clearTimeoutFn: scheduler.clearTimeoutFn,
  });

  gate.start();
  assert.deepEqual(calls, [{ ignore: true, forward: undefined }]);

  // Move cursor inside collapsed pill rect (dist === 0): accepts clicks WITHOUT setFocusable(true).
  cursor = { x: 640, y: 24 };
  scheduler.runNext();
  assert.deepEqual(calls[calls.length - 1], { ignore: false, forward: undefined });
  assert.equal(gate.getState().hoverCapturing, true);
  assert.deepEqual(focusCalls, []);
  assert.deepEqual(hoverTransitions, [true]);

  // Move cursor into transparent margin outside pill (dist === 6 <= 12): restores click-through + notifies leave.
  cursor = { x: 640, y: 48 };
  scheduler.runNext();
  assert.deepEqual(calls[calls.length - 1], { ignore: true, forward: true });
  assert.equal(gate.getState().hoverCapturing, false);
  assert.deepEqual(hoverTransitions, [true, false]);

  gate.dispose();
});
