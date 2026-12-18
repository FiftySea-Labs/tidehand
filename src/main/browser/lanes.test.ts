import assert from 'node:assert/strict';
import test from 'node:test';
import { HostError } from '../../shared/host';
import { BrowserLaneManager } from './lanes';

test('AC-1: queued waiter timeout (BROWSER_LANE_BUSY) preserves active holder lock and prevents concurrent execution', async () => {
  const lanes = new BrowserLaneManager();
  let releaseA!: () => void;
  let aStarted = false;
  let aFinished = false;
  let cRanWhileAActive = false;
  const order: string[] = [];

  const taskA = lanes.runInLane(
    'default',
    async () => {
      aStarted = true;
      order.push('A:start');
      await new Promise<void>((resolve) => {
        releaseA = resolve;
      });
      aFinished = true;
      order.push('A:end');
      return 'A';
    },
    undefined,
    { queueWaitMs: 500 },
  );

  // Wait one tick so taskA has acquired the lane.
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(aStarted, true);
  assert.equal(lanes.isBusy('default'), true);

  // taskB waits 25ms and times out with BROWSER_LANE_BUSY.
  await assert.rejects(
    () =>
      lanes.runInLane(
        'default',
        async () => {
          order.push('B:should-not-run');
          return 'B';
        },
        undefined,
        { queueWaitMs: 25 },
      ),
    (err: unknown) => err instanceof HostError && err.code === 'BROWSER_LANE_BUSY',
  );

  // Critical invariant: lane must STILL be busy while taskA is active.
  assert.equal(aFinished, false);
  assert.equal(lanes.isBusy('default'), true);

  // taskC arriving right after taskB's timeout must queue behind taskA, never run concurrently.
  const taskC = lanes.runInLane(
    'default',
    async () => {
      if (!aFinished) cRanWhileAActive = true;
      order.push('C:run');
      return 'C';
    },
    undefined,
    { queueWaitMs: 500 },
  );

  await new Promise((r) => setTimeout(r, 25));
  assert.equal(cRanWhileAActive, false);
  assert.deepEqual(order, ['A:start']);

  releaseA();
  assert.equal(await taskA, 'A');
  assert.equal(await taskC, 'C');
  assert.equal(cRanWhileAActive, false);
  assert.deepEqual(order, ['A:start', 'A:end', 'C:run']);
  assert.equal(lanes.isBusy('default'), false);
});

test('AC-2: aborting a queued waiter preserves active holder lock and strict FIFO order for remaining waiters', async () => {
  const lanes = new BrowserLaneManager();
  let releaseA!: () => void;
  const order: string[] = [];

  const taskA = lanes.runInLane('default', async () => {
    order.push('A:start');
    await new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    order.push('A:end');
    return 'A';
  });

  await new Promise((r) => setTimeout(r, 5));

  const acB = new AbortController();
  const taskB = lanes.runInLane(
    'default',
    async () => {
      order.push('B:should-not-run');
      return 'B';
    },
    acB.signal,
    { queueWaitMs: 500 },
  );

  const taskC = lanes.runInLane(
    'default',
    async () => {
      order.push('C:run');
      return 'C';
    },
    undefined,
    { queueWaitMs: 500 },
  );

  const taskD = lanes.runInLane(
    'default',
    async () => {
      order.push('D:run');
      return 'D';
    },
    undefined,
    { queueWaitMs: 500 },
  );

  acB.abort();
  await assert.rejects(
    () => taskB,
    (err: unknown) => err instanceof HostError && err.code === 'RUN_CANCELLED',
  );

  assert.equal(lanes.isBusy('default'), true);
  assert.deepEqual(order, ['A:start']);

  releaseA();
  assert.equal(await taskA, 'A');
  assert.equal(await taskC, 'C');
  assert.equal(await taskD, 'D');
  assert.deepEqual(order, ['A:start', 'A:end', 'C:run', 'D:run']);
  assert.equal(lanes.isBusy('default'), false);
});

test('AC-3: atomic handoff prevents newcomer barging and releases cleanly if granted waiter aborts before execution', async () => {
  const lanes = new BrowserLaneManager();
  let releaseA!: () => void;
  const order: string[] = [];

  const taskA = lanes.runInLane('default', async () => {
    order.push('A:start');
    await new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    order.push('A:end');
  });

  await new Promise((r) => setTimeout(r, 5));

  const acB = new AbortController();
  const taskB = lanes.runInLane(
    'default',
    async () => {
      order.push('B:run');
    },
    acB.signal,
    { queueWaitMs: 500 },
  );

  // Release A and synchronously enqueue C before B's microtask resumes; C must NOT overtake B.
  releaseA();
  const taskC = lanes.runInLane(
    'default',
    async () => {
      order.push('C:run');
    },
    undefined,
    { queueWaitMs: 500 },
  );

  await Promise.all([taskA, taskB, taskC]);
  assert.deepEqual(order, ['A:start', 'A:end', 'B:run', 'C:run']);
  assert.equal(lanes.isBusy('default'), false);

  // Second check: if granted waiter aborts strictly after grant() and before its task body runs,
  // post-grant abort check rejects with RUN_CANCELLED and hands off to C2 cleanly.
  const order2: string[] = [];
  let releaseA2!: () => void;
  const acB2 = new AbortController();
  let waiterListenerRemoved = false;
  const origRemove = acB2.signal.removeEventListener.bind(acB2.signal);
  acB2.signal.removeEventListener = ((...args: Parameters<AbortSignal['removeEventListener']>) => {
    waiterListenerRemoved = true;
    return origRemove(...args);
  }) as AbortSignal['removeEventListener'];

  const taskA2 = lanes.runInLane('default', async () => {
    order2.push('A2:start');
    await new Promise<void>((resolve) => {
      releaseA2 = resolve;
    });
    order2.push('A2:end');
    // Schedule two microtasks ahead: microtask 1 runs before runInLane(A2)'s finally { release() },
    // which schedules microtask 2 right after grant() and strictly before taskB2's continuation.
    queueMicrotask(() => {
      queueMicrotask(() => {
        assert.equal(waiterListenerRemoved, true, 'expected B2 to be granted before post-grant abort');
        acB2.abort();
      });
    });
  });
  await new Promise((r) => setTimeout(r, 5));

  const taskB2 = lanes.runInLane(
    'default',
    async () => {
      order2.push('B2:should-not-run');
    },
    acB2.signal,
    { queueWaitMs: 500 },
  );
  const taskC2 = lanes.runInLane(
    'default',
    async () => {
      order2.push('C2:run');
    },
    undefined,
    { queueWaitMs: 500 },
  );

  releaseA2();
  await taskA2;
  await assert.rejects(
    () => taskB2,
    (err: unknown) => err instanceof HostError && err.code === 'RUN_CANCELLED',
  );
  await taskC2;
  assert.equal(waiterListenerRemoved, true);
  assert.deepEqual(order2, ['A2:start', 'A2:end', 'C2:run']);
  assert.equal(lanes.isBusy('default'), false);
});
