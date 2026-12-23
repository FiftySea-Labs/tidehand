import assert from 'node:assert/strict';
import test from 'node:test';
import { createDurableOutboxStore, type DurableOutboxFlushResult } from './durableOutbox';
import {
  createOutboxFlushScheduler,
  OUTBOX_ONLINE_RETRY_BACKOFF_MS,
  resolveManualOutboxRetryTarget,
  resolvePendingOutboxStatusPresentation,
} from './outboxFlushScheduler';

interface FakeTimerEntry {
  id: number;
  delayMs: number;
  fn: () => void;
  cleared: boolean;
}

function createFakeTimerHarness() {
  let nextId = 1;
  const timers: FakeTimerEntry[] = [];
  return {
    timers,
    setTimer(fn: () => void, ms: number) {
      const entry: FakeTimerEntry = { id: nextId++, delayMs: ms, fn, cleared: false };
      timers.push(entry);
      return entry.id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer(handle: ReturnType<typeof setTimeout>) {
      const id = handle as unknown as number;
      const found = timers.find((t) => t.id === id);
      if (found) found.cleared = true;
    },
    activeTimers() {
      return timers.filter((t) => !t.cleared);
    },
    async fireNext() {
      const next = timers.find((t) => !t.cleared);
      assert.ok(next, 'expected an active timer to fire');
      next.cleared = true;
      next.fn();
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

test('online fallback enqueue auto-retries with bounded exponential backoff and resets on progress or disconnect', async () => {
  const harness = createFakeTimerHarness();
  let queuedCount = 0;
  let flushCalls = 0;
  let nextResult: DurableOutboxFlushResult = { sent: 0, failed: 0, deferred: 1 };

  const scheduler = createOutboxFlushScheduler({
    hasQueuedEntries: () => queuedCount > 0,
    canFlush: (hostId) => hostId === 'host-1',
    flushHost: async () => {
      flushCalls += 1;
      return nextResult;
    },
    setTimer: harness.setTimer,
    clearTimer: harness.clearTimer,
  });

  // Host is already online (blue relay dot) before any message fails transiently.
  scheduler.notifyConnectionState('host-1', true);
  assert.equal(flushCalls, 0);
  assert.equal(harness.activeTimers().length, 0);

  // Message hits RPC_TIMEOUT while online and enters durableOutbox -> arms 2s backoff.
  queuedCount = 1;
  scheduler.notifyOutboxChanged('host-1');
  assert.equal(harness.activeTimers().length, 1);
  assert.equal(harness.activeTimers()[0]!.delayMs, OUTBOX_ONLINE_RETRY_BACKOFF_MS[0]);

  // Repeated transient deferrals escalate 2s -> 5s -> 10s -> 20s -> 20s (capped).
  for (const expectedNextDelay of [5_000, 10_000, 20_000, 20_000]) {
    await harness.fireNext();
    assert.equal(harness.activeTimers().length, 1);
    assert.equal(harness.activeTimers()[0]!.delayMs, expectedNextDelay);
  }
  assert.equal(flushCalls, 4);

  // Partial progress (sent > 0, another entry still deferred) resets backoff back to 2s.
  nextResult = { sent: 1, failed: 0, deferred: 1 };
  await harness.fireNext();
  assert.equal(flushCalls, 5);
  assert.equal(harness.activeTimers().length, 1);
  assert.equal(harness.activeTimers()[0]!.delayMs, 2_000);

  // Disconnect cancels the armed timer and resets backoff; reconnect flushes immediately.
  scheduler.notifyConnectionState('host-1', false);
  assert.equal(harness.activeTimers().length, 0);

  nextResult = { sent: 1, failed: 0, deferred: 0 };
  queuedCount = 1;
  scheduler.notifyConnectionState('host-1', true);
  await Promise.resolve();
  assert.equal(flushCalls, 6);

  // Once queue drains, no timer remains armed.
  queuedCount = 0;
  scheduler.notifyOutboxChanged('host-1');
  assert.equal(harness.activeTimers().length, 0);
  scheduler.dispose();
});

test('triggerImmediateFlush cancels armed backoff, works before React online effect commits, and dispose stops timers', async () => {
  const harness = createFakeTimerHarness();
  let queuedCount = 1;
  let flushCalls = 0;
  let nextResult: DurableOutboxFlushResult = { sent: 0, failed: 0, deferred: 1 };

  const scheduler = createOutboxFlushScheduler({
    hasQueuedEntries: () => queuedCount > 0,
    canFlush: (hostId) => hostId === 'host-1',
    flushHost: async () => {
      flushCalls += 1;
      return nextResult;
    },
    setTimer: harness.setTimer,
    clearTimer: harness.clearTimer,
  });

  // Immediate flush during hydrateActiveHostFull works even before notifyConnectionState(true) runs.
  await scheduler.triggerImmediateFlush('host-1');
  assert.equal(flushCalls, 1);
  assert.equal(harness.activeTimers().length, 0);

  // Transition to online with remaining queued entry flushes immediately and arms backoff if deferred.
  scheduler.notifyConnectionState('host-1', true);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(flushCalls, 2);
  assert.equal(harness.activeTimers().length, 1);
  assert.equal(harness.activeTimers()[0]!.delayMs, 5_000);

  // Manual Retry cancels the 5s timer and flushes immediately.
  nextResult = { sent: 1, failed: 0, deferred: 0 };
  queuedCount = 1;
  const manualPromise = scheduler.triggerImmediateFlush('host-1');
  assert.equal(harness.activeTimers().length, 0);
  queuedCount = 0;
  await manualPromise;
  assert.equal(flushCalls, 3);
  assert.equal(harness.activeTimers().length, 0);

  // Dispose cancels any armed timer and ignores subsequent triggers.
  queuedCount = 1;
  scheduler.notifyOutboxChanged('host-1');
  assert.equal(harness.activeTimers().length, 1);
  scheduler.dispose();
  assert.equal(harness.activeTimers().length, 0);
  await scheduler.triggerImmediateFlush('host-1');
  assert.equal(flushCalls, 3);
});

test('resolvePendingOutboxStatusPresentation distinguishes online retry vs offline waiting copy and actions', () => {
  assert.deepEqual(
    resolvePendingOutboxStatusPresentation({
      status: 'queued_offline',
      isOnline: true,
      hasEntryId: true,
      hasRetryHandler: true,
      hasCancelHandler: true,
    }),
    {
      labelKey: 'mobile.bots.outboxWaitingToRetry',
      showRetry: true,
      showRemove: true,
    },
  );

  assert.deepEqual(
    resolvePendingOutboxStatusPresentation({
      status: 'queued_offline',
      isOnline: false,
      hasEntryId: true,
      hasRetryHandler: true,
      hasCancelHandler: true,
    }),
    {
      labelKey: 'mobile.bots.outboxWaitingForConnection',
      showRetry: false,
      showRemove: true,
    },
  );

  assert.deepEqual(
    resolvePendingOutboxStatusPresentation({
      status: 'sending',
      isOnline: true,
      hasEntryId: true,
      hasRetryHandler: true,
      hasCancelHandler: true,
    }),
    {
      labelKey: 'mobile.bots.outboxSending',
      showRetry: false,
      showRemove: false,
    },
  );
});

test('resolveManualOutboxRetryTarget allows immediate retry for queued_offline and failed, and skips sending/accepted', async () => {
  const backing = new Map<string, string>();
  const outbox = createDurableOutboxStore({
    storage: {
      async getItem(k) {
        return backing.get(k) ?? null;
      },
      async setItem(k, v) {
        backing.set(k, v);
      },
      async removeItem(k) {
        backing.delete(k);
      },
    },
  });

  const queued = await outbox.enqueue({ hostId: 'h1', botId: 'b1', sessionId: 's1', text: 'Retry while online' });
  const queuedTarget = await resolveManualOutboxRetryTarget(outbox, queued.id);
  assert.equal(queuedTarget?.id, queued.id);
  assert.equal(queuedTarget?.clientRequestId, queued.clientRequestId);

  await outbox.markFailed(queued.id, 'Transient error');
  const failedTarget = await resolveManualOutboxRetryTarget(outbox, queued.id);
  assert.equal(failedTarget?.status, 'queued_offline');
  assert.equal(failedTarget?.clientRequestId, queued.clientRequestId);

  await outbox.markSending(queued.id);
  assert.equal(await resolveManualOutboxRetryTarget(outbox, queued.id), undefined);

  await outbox.markAccepted(queued.id, { messageId: 'm1' });
  assert.equal(await resolveManualOutboxRetryTarget(outbox, queued.id), undefined);
});

test('rapid host-A -> host-B -> host-A switch ignores stale flush completion without clearing active in-flight state or arming premature timers', async () => {
  const harness = createFakeTimerHarness();
  let releaseFlushA1!: (res: DurableOutboxFlushResult) => void;
  let releaseFlushA2!: (res: DurableOutboxFlushResult) => void;
  let flushACalls = 0;
  let flushBCalls = 0;

  const scheduler = createOutboxFlushScheduler({
    hasQueuedEntries: () => true,
    canFlush: () => true,
    flushHost: (hostId) => {
      if (hostId === 'host-A') {
        flushACalls += 1;
        return new Promise<DurableOutboxFlushResult>((resolve) => {
          if (flushACalls === 1) releaseFlushA1 = resolve;
          else releaseFlushA2 = resolve;
        });
      }
      flushBCalls += 1;
      return Promise.resolve({ sent: 1, failed: 0, deferred: 0 });
    },
    setTimer: harness.setTimer,
    clearTimer: harness.clearTimer,
  });

  // 1. Start slow flush #1 on host-A.
  scheduler.notifyConnectionState('host-A', true);
  assert.equal(flushACalls, 1);

  // 2. Switch to host-B (fast flush completes), then immediately back to host-A (starts flush #2).
  scheduler.notifyConnectionState('host-B', true);
  await Promise.resolve();
  assert.equal(flushBCalls, 1);

  scheduler.notifyConnectionState('host-A', true);
  assert.equal(flushACalls, 2);
  assert.equal(harness.activeTimers().length, 0);

  // 3. Stale flush #1 resolves with deferred=1 while flush #2 is still in flight.
  releaseFlushA1({ sent: 0, failed: 0, deferred: 1 });
  await Promise.resolve();
  await Promise.resolve();

  // Must NOT clear flush #2's in-flight state or arm any retry timer while flush #2 is still running.
  assert.equal(harness.activeTimers().length, 0);
  // Outbox change while flush #2 is in flight must still see flush #2 as active (no duplicate timer).
  scheduler.notifyOutboxChanged('host-A');
  assert.equal(harness.activeTimers().length, 0);

  // 4. When flush #2 itself finishes with deferred=1, it arms backoff step 1 (5s) cleanly.
  releaseFlushA2({ sent: 0, failed: 0, deferred: 1 });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(harness.activeTimers().length, 1);
  assert.equal(harness.activeTimers()[0]!.delayMs, 5_000);
  scheduler.dispose();
});
