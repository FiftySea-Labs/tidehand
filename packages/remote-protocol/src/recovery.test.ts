import assert from 'node:assert/strict';
import test from 'node:test';
import {
  APP_BACKGROUND_KEEP_MS,
  computeAdaptiveRelayTimeouts,
  CONGESTED_MIN_BACKOFF_MS,
  ConnectionRecoveryController,
  DEFAULT_STABLE_ONLINE_RESET_MS,
  FOREGROUND_LONG_PROBE_TIMEOUT_MS,
  HOST_OFFLINE_BASE_BACKOFF_MS,
  HOST_OFFLINE_MAX_BACKOFF_MS,
  MAX_BACKOFF_MS,
  reconcileAfterReconnect,
  RELAY_CLOSE_CONGESTED,
  RELAY_CLOSE_DEVICE_REMOVED,
  RELAY_CLOSE_TOO_MANY_CONNECTIONS,
  RELAY_CLOSE_VERSION_MISMATCH,
  RemoteProtocolError,
  resolveClientConnectionIndicator,
  SLOW_NETWORK_FLOOR_TTL_MS,
  WORKSPACE_CACHE_TTL_MS,
  WorkspaceFrameCache,
  type ConnectionState,
  type RecoveryConnectContext,
} from './index';

function createMemoryKv() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

async function awaitWithDeadline<T>(promise: Promise<T>, deadlineMs = 1_500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('test_deadline_exceeded')), deadlineMs);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test('AC-M15-1 & AC-M15-2: Wi-Fi <-> 5G rapid switches, <25s and >=120s foreground probe reuse vs failed probe rebuild, and 3-beat reconciliation', async () => {
  const wall = 1_760_000_000_000;
  let mono = 10_000;
  const connectReasons: string[] = [];
  let probeCalls = 0;
  let probeAliveNext = true;
  const probeTimeouts: number[] = [];
  const states: ConnectionState[] = [];

  const controller = new ConnectionRecoveryController({
    connect: async (reason) => {
      connectReasons.push(reason);
      return { route: reason === 'network_moved' ? 'relay' : 'lan' };
    },
    disconnect: () => {},
    probeAlive: async (timeoutMs) => {
      probeCalls++;
      if (timeoutMs !== undefined) probeTimeouts.push(timeoutMs);
      return probeAliveNext;
    },
    onStateChange: (s) => states.push(s),
    now: () => wall,
    monotonicNow: () => mono,
    random: () => 0.5,
  });

  controller.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(controller.currentState.kind, 'online');
  assert.equal(connectReasons.length, 1);

  // iOS inactive does nothing.
  await controller.onAppStateChange('inactive');
  assert.equal(connectReasons.length, 1);

  // Away < 25s -> probes alive and reuses socket without reconnecting.
  await controller.onAppStateChange('background');
  mono += 10_000;
  await controller.onAppStateChange('active');
  assert.equal(probeCalls, 1);
  assert.equal(connectReasons.length, 1);

  // Away >= 120s -> probes first with FOREGROUND_LONG_PROBE_TIMEOUT_MS and reuses when alive.
  await controller.onAppStateChange('background');
  mono += APP_BACKGROUND_KEEP_MS + 5_000;
  await controller.onAppStateChange('active');
  assert.equal(probeCalls, 2);
  assert.equal(probeTimeouts.at(-1), FOREGROUND_LONG_PROBE_TIMEOUT_MS);
  assert.equal(connectReasons.length, 1);
  assert.equal(controller.currentState.kind, 'online');

  // Away >= 120s with failed probe -> rebuilds immediately via foreground.
  probeAliveNext = false;
  await controller.onAppStateChange('background');
  mono += APP_BACKGROUND_KEEP_MS + 5_000;
  await controller.onAppStateChange('active');
  assert.equal(probeCalls, 3);
  assert.equal(probeTimeouts.at(-1), FOREGROUND_LONG_PROBE_TIMEOUT_MS);
  assert.equal(connectReasons.at(-1), 'foreground');
  assert.equal(controller.currentState.kind, 'online');

  // 5 consecutive Wi-Fi <-> Cellular switches rebuild immediately without backoff stall.
  for (let i = 0; i < 5; i++) {
    await controller.onNetworkChange(i % 2 === 0 ? 'cellular' : 'wifi');
    assert.equal(controller.currentState.kind, 'online');
    assert.equal(connectReasons.at(-1), 'network_moved');
  }

  // Ordered 3-beat reconciliation runs sequentially.
  const order: string[] = [];
  await reconcileAfterReconnect({
    syncSummaryAndAttention: async () => {
      order.push('beat1:summary+attention');
    },
    catchUpActiveView: async () => {
      order.push('beat2:active-afterSeq');
    },
    refreshBackgroundLists: async () => {
      order.push('beat3:lists');
    },
  });
  assert.deepEqual(order, ['beat1:summary+attention', 'beat2:active-afterSeq', 'beat3:lists']);

  controller.stop();
});

test('AC-M15-3 & AC-M15-4: distinguishes all 5 failure states, resists wall-clock rollback on Retry-After, and atomically wipes cache on 4410', async () => {
  let wall = 1_760_000_000_000;
  let mono = 1_000;
  const kv = createMemoryKv();
  const cache = new WorkspaceFrameCache(kv, () => wall);

  await cache.saveSkeleton('host-1', {
    bots: [{ id: 'b1', name: 'Helper' }],
    flows: [{ id: 'f1', name: 'Daily Brief' }],
  });
  await cache.saveSessionSnapshot('host-1', {
    botId: 'b1',
    sessionId: 's1',
    lastSeq: 12,
    updatedAt: wall,
    messages: [{ id: 'm1', role: 'user', text: 'hi', createdAt: wall }],
  });
  assert.ok(await cache.read('host-1'));

  let revokedCalled = false;
  const controller = new ConnectionRecoveryController({
    connect: async () => ({ route: 'relay' }),
    disconnect: () => {},
    onRevoked: async () => {
      revokedCalled = true;
      await cache.wipeHost('host-1');
    },
    now: () => wall,
    monotonicNow: () => mono,
    random: () => 0.5,
  });

  controller.start();
  await new Promise((r) => setTimeout(r, 10));

  // 1. Network offline.
  await controller.onNetworkChange('none');
  assert.equal(controller.currentState.kind, 'network_offline');

  // 2. Host remote disabled.
  await controller.onNetworkChange('wifi');
  controller.onTransportClosed(1000, 'REMOTE_DISABLED');
  assert.deepEqual(controller.currentState, { kind: 'host_offline', reason: 'remote_disabled' });

  // 3. Host sleeping.
  controller.onTransportClosed(1000, 'host_sleeping');
  assert.deepEqual(controller.currentState, { kind: 'host_offline', reason: 'sleeping' });

  // 4. Retry-After respects monotonic clock even if wall clock rolls back 1 hour.
  controller.applyRetryAfter(60_000);
  wall -= 3_600_000; // simulate 1-hour wall-clock rollback
  mono += 65_000; // monotonic clock already passed 60s
  controller.onTransportClosed(1006, 'drop');
  const retryState = ((): ConnectionState => controller.currentState)();
  assert.equal(retryState.kind, 'reconnecting');
  if (retryState.kind === 'reconnecting') {
    // Wait must NOT be stretched by the 1-hour rollback!
    assert.ok(retryState.nextRetryAt - wall <= 35_000);
  }

  // 5. Revocation (4410) enters terminal revoked state and wipes offline cache atomically.
  controller.onTransportClosed(RELAY_CLOSE_DEVICE_REMOVED, 'revoked');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(controller.currentState.kind, 'revoked');
  assert.equal(revokedCalled, true);
  assert.equal(await cache.read('host-1'), null);
  assert.equal(kv.map.size, 0);

  // Protocol mismatch also enters terminal state.
  const c2 = new ConnectionRecoveryController({
    connect: async () => ({ route: 'relay' }),
    disconnect: () => {},
    now: () => wall,
    monotonicNow: () => mono,
  });
  c2.start();
  await new Promise((r) => setTimeout(r, 10));
  c2.onTransportClosed(RELAY_CLOSE_VERSION_MISMATCH, 'PROTOCOL_VERSION_MISMATCH');
  assert.equal(c2.currentState.kind, 'protocol_incompatible');

  // Cache 30-day expiry.
  await cache.saveSkeleton('host-old', { bots: [{ id: 'b2', name: 'Old' }] });
  wall += WORKSPACE_CACHE_TTL_MS + 1000;
  assert.equal(await cache.read('host-old'), null);
});

test('AC-CF-GOV-1 & AC-CF-GOV-2: host_offline standby avoids polling wakeups, wakes on notifyHostOnline, and uses 5m fallback backoff', async () => {
  const wall = 1_760_000_000_000;
  let mono = 10_000;
  let connectAttempts = 0;
  let hostIsOnline = false;
  const disconnectReasons: string[] = [];

  const controller = new ConnectionRecoveryController({
    connect: async () => {
      connectAttempts++;
      if (!hostIsOnline) {
        throw new RemoteProtocolError('HOST_OFFLINE', { standbyActive: true });
      }
      return { route: 'relay' };
    },
    disconnect: (reason) => disconnectReasons.push(reason),
    now: () => wall,
    monotonicNow: () => mono,
    random: () => 0.5,
  });

  // 1. Entering standby shows host_offline and schedules ZERO retry timers.
  controller.start();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(controller.currentState, { kind: 'host_offline', reason: 'offline' });
  assert.equal(connectAttempts, 1);

  // Backgrounding tears down standby cleanly; returning foreground rebuilds once.
  await controller.onAppStateChange('background');
  assert.equal(disconnectReasons.at(-1), 'background_standby');
  mono += 5_000;
  await controller.onAppStateChange('active');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(connectAttempts, 2);
  assert.deepEqual(controller.currentState, { kind: 'host_offline', reason: 'offline' });

  // 2. Host comes online -> notifyHostOnline immediately connects with zero timer delay.
  hostIsOnline = true;
  controller.notifyHostOnline();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(connectAttempts, 3);
  assert.equal(controller.currentState.kind, 'online');

  controller.stop();

  // 3. Fallback without standby uses gentle host-offline backoff (5s -> 5m cap).
  let scheduledDelayMs: number | undefined;
  const origSetTimeout = globalThis.setTimeout;
  const capturedDelays: number[] = [];
  (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
    fn: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (typeof delay === 'number' && delay >= HOST_OFFLINE_BASE_BACKOFF_MS * 0.5) {
      capturedDelays.push(delay);
      scheduledDelayMs = delay;
      return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
    }
    return origSetTimeout(fn, delay, ...args);
  }) as typeof setTimeout;

  try {
    const fallback = new ConnectionRecoveryController({
      connect: async () => {
        throw new RemoteProtocolError('HOST_OFFLINE');
      },
      disconnect: () => {},
      now: () => wall,
      monotonicNow: () => mono,
      random: () => 0.5,
    });
    fallback.start();
    await new Promise((r) => origSetTimeout(r, 10));
    assert.equal(scheduledDelayMs, HOST_OFFLINE_BASE_BACKOFF_MS);

    // Simulate repeated host_offline failures to verify the 5-minute cap.
    for (let i = 0; i < 8; i++) {
      (fallback as unknown as { attempt: number; scheduleRetry: (r: string) => void }).attempt = i + 1;
      (fallback as unknown as { scheduleRetry: (r: string) => void }).scheduleRetry('host_offline');
    }
    assert.equal(capturedDelays.at(-1), HOST_OFFLINE_MAX_BACKOFF_MS);
    fallback.stop();
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
});

test('AC-M15-5: same-kind Wi-Fi -> Wi-Fi switch probes liveness, rebuilds immediately if stale, and cuts backoff short when reconnecting', async () => {
  const wall = 1_760_000_000_000;
  const mono = 10_000;
  let probeAliveResult = true;
  let probeCalls = 0;
  let shouldFailConnect = false;
  const connectReasons: string[] = [];
  const disconnectReasons: string[] = [];

  const controller = new ConnectionRecoveryController({
    connect: async (reason) => {
      connectReasons.push(reason);
      if (shouldFailConnect) {
        throw new RemoteProtocolError('RELAY_CONNECT_TIMEOUT');
      }
      return { route: reason === 'network_moved' ? 'relay' : 'lan' };
    },
    disconnect: (reason) => disconnectReasons.push(reason),
    probeAlive: async () => {
      probeCalls++;
      return probeAliveResult;
    },
    now: () => wall,
    monotonicNow: () => mono,
    random: () => 0.5,
  });

  controller.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(controller.currentState.kind, 'online');
  assert.equal(connectReasons.length, 1);

  // 1. Same-kind 'wifi' event while link is still healthy -> probe succeeds, no reconnect.
  probeAliveResult = true;
  await controller.onNetworkChange('wifi');
  assert.equal(probeCalls, 1);
  assert.equal(connectReasons.length, 1);
  assert.equal(controller.currentState.kind, 'online');

  // 2. Same-kind 'wifi' event when switching to external Wi-Fi -> probe fails, immediate rebuild.
  probeAliveResult = false;
  await controller.onNetworkChange('wifi');
  assert.equal(probeCalls, 2);
  assert.equal(disconnectReasons.at(-1), 'network_moved');
  assert.equal(connectReasons.at(-1), 'network_moved');
  assert.equal(controller.currentState.kind, 'online');

  // 3. While waiting in backoff (`reconnecting`), a fresh network event immediately retries.
  shouldFailConnect = true;
  controller.onTransportClosed(1006, 'drop');
  assert.equal((controller.currentState as ConnectionState).kind, 'reconnecting');
  shouldFailConnect = false;
  await controller.onNetworkChange('wifi');
  assert.equal((controller.currentState as ConnectionState).kind, 'online');
  assert.equal(connectReasons.at(-1), 'network_moved');

  controller.stop();
});

test('AC-M15-6: synchronous onTransportClosed during local disconnect or connect replacement never triggers self-sustaining reconnect oscillation', async () => {
  const wall = 1_760_000_000_000;
  let mono = 10_000;
  let connectCount = 0;
  const scheduledRetryCallbacks: Array<() => void> = [];
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const activeTimers = new Set<object>();

  (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
    fn: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (typeof delay === 'number' && delay >= 500) {
      const token = { unref() {} };
      activeTimers.add(token);
      scheduledRetryCallbacks.push(() => {
        if (activeTimers.has(token)) {
          activeTimers.delete(token);
          fn(...args);
        }
      });
      return token as unknown as ReturnType<typeof setTimeout>;
    }
    return origSetTimeout(fn, delay, ...args);
  }) as typeof setTimeout;
  (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = ((id: unknown) => {
    if (id && typeof id === 'object' && activeTimers.has(id)) {
      activeTimers.delete(id);
      return;
    }
    origClearTimeout(id as ReturnType<typeof setTimeout>);
  }) as typeof clearTimeout;

  try {
    let controller!: ConnectionRecoveryController;
    controller = new ConnectionRecoveryController({
      connect: async () => {
        connectCount++;
        // Simulate a client pool closing a previous socket synchronously inside connect().
        if (connectCount > 1) {
          controller.onTransportClosed(1000, 'replacing');
        }
        return { route: 'lan' };
      },
      disconnect: (reason) => {
        // Simulate RemoteRpcClient.close() synchronously invoking onClosed -> onTransportClosed.
        controller.onTransportClosed(1000, reason);
      },
      probeAlive: async () => false,
      now: () => wall,
      monotonicNow: () => mono,
      random: () => 0.5,
    });

    controller.start();
    await new Promise((r) => origSetTimeout(r, 10));
    assert.equal(controller.currentState.kind, 'online');
    assert.equal(connectCount, 1);
    assert.equal(activeTimers.size, 0);

    // 1. Background -> foreground rebuild (calls disconnect('foreground_rebuild') then runConnect).
    await controller.onAppStateChange('background');
    mono += APP_BACKGROUND_KEEP_MS + 5_000;
    await controller.onAppStateChange('active');
    assert.equal(controller.currentState.kind, 'online');
    assert.equal(connectCount, 2);
    assert.equal(activeTimers.size, 0, 'foreground rebuild must leave zero active retry timers');

    // 2. Network transitions (calls disconnect('network_moved') then runConnect).
    await controller.onNetworkChange('cellular');
    assert.equal(controller.currentState.kind, 'online');
    assert.equal(connectCount, 3);
    assert.equal(activeTimers.size, 0, 'network switch must leave zero active retry timers');

    // 3. Same-kind Wi-Fi switch with stale probe (calls disconnect('network_moved') then runConnect).
    await controller.onNetworkChange('cellular');
    assert.equal(controller.currentState.kind, 'online');
    assert.equal(connectCount, 4);
    assert.equal(activeTimers.size, 0, 'same-kind stale probe rebuild must leave zero active retry timers');

    // Even if any stale callback were invoked while already online, retry must be a no-op.
    for (const cb of scheduledRetryCallbacks) cb();
    await new Promise((r) => origSetTimeout(r, 10));
    assert.equal(connectCount, 4);
    assert.equal(controller.currentState.kind, 'online');

    // 4. Genuine unexpected drop while online still schedules exactly one retry and recovers cleanly.
    controller.onTransportClosed(1006, 'eof');
    assert.equal((controller.currentState as ConnectionState).kind, 'reconnecting');
    assert.equal(activeTimers.size, 1);
    const pendingRetry = scheduledRetryCallbacks.at(-1);
    assert.ok(pendingRetry);
    pendingRetry();
    await new Promise((r) => origSetTimeout(r, 10));
    assert.equal(connectCount, 5);
    assert.equal(controller.currentState.kind, 'online');
    assert.equal(activeTimers.size, 0);

    controller.stop();
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});

test('AC-M15-6b: terminal revocation arriving mid-connect still aborts in-flight connect and enters revoked state', async () => {
  let aborted = false;
  let revokedCount = 0;
  let releaseConnect!: () => void;
  const controller = new ConnectionRecoveryController({
    connect: async (_reason, signal) => {
      signal?.addEventListener('abort', () => {
        aborted = true;
      });
      await new Promise<void>((resolve) => {
        releaseConnect = resolve;
      });
      return { route: 'lan' };
    },
    disconnect: () => {},
    onRevoked: () => {
      revokedCount++;
    },
  });

  controller.start();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(controller.currentState.kind, 'connecting');

  controller.onTransportClosed(RELAY_CLOSE_DEVICE_REMOVED, 'DEVICE_REVOKED');
  assert.equal(aborted, true);
  assert.equal((controller.currentState as ConnectionState).kind, 'revoked');
  assert.equal(revokedCount, 1);

  releaseConnect();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((controller.currentState as ConnectionState).kind, 'revoked');
});

test('AC-M15-6c: synchronous onTransportClosed inside online state listener is not swallowed and stale connect does not tear down a newer online session', async () => {
  // Part 1: onStateChange('online') synchronously observing a transport drop must transition to reconnecting.
  let droppedOnce = false;
  let ctrl1!: ConnectionRecoveryController;
  ctrl1 = new ConnectionRecoveryController({
    connect: async () => ({ route: 'lan' }),
    disconnect: () => {},
    onStateChange: (state) => {
      if (state.kind === 'online' && !droppedOnce) {
        droppedOnce = true;
        ctrl1.onTransportClosed(1006, 'immediate_drop');
      }
    },
  });
  ctrl1.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl1.currentState.kind, 'reconnecting');
  ctrl1.stop();

  // Part 2: A slow superseded connect resolving after a newer connect is online must not call disconnect('stale_connect').
  let releaseFirstConnect!: () => void;
  let connectCall = 0;
  const disconnectReasons: string[] = [];
  const ctrl2 = new ConnectionRecoveryController({
    connect: async () => {
      connectCall++;
      if (connectCall === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstConnect = resolve;
        });
      }
      return { route: 'lan' };
    },
    disconnect: (reason) => {
      disconnectReasons.push(reason);
    },
  });
  ctrl2.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(connectCall, 1);

  await ctrl2.onNetworkChange('cellular');
  assert.equal(connectCall, 2);
  assert.equal(ctrl2.currentState.kind, 'online');
  const disconnectsBeforeLateResolve = disconnectReasons.length;

  releaseFirstConnect();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl2.currentState.kind, 'online');
  assert.equal(disconnectReasons.length, disconnectsBeforeLateResolve);
  ctrl2.stop();
});

test('AC-M15-6d: concurrent foreground and same-kind network probes do not double-rebuild after first rebuild succeeds', async () => {
  let mono = 10_000;
  let connectCalls = 0;
  const probeResolvers: Array<(alive: boolean) => void> = [];
  const controller = new ConnectionRecoveryController({
    connect: async () => {
      connectCalls++;
      return { route: 'lan' };
    },
    disconnect: () => {},
    probeAlive: () =>
      new Promise<boolean>((resolve) => {
        probeResolvers.push(resolve);
      }),
    monotonicNow: () => mono,
  });

  controller.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(connectCalls, 1);
  assert.equal(controller.currentState.kind, 'online');

  await controller.onAppStateChange('background');
  mono += 5_000;
  const fgPromise = controller.onAppStateChange('active');
  const netPromise = controller.onNetworkChange('wifi');
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(probeResolvers.length, 2);

  // First probe fails and rebuilds a fresh connection.
  probeResolvers[0]!(false);
  await fgPromise;
  assert.equal(connectCalls, 2);
  assert.equal(controller.currentState.kind, 'online');

  // Second stale probe times out later and must ignore the stale failure instead of killing the new connection.
  probeResolvers[1]!(false);
  await netPromise;
  assert.equal(connectCalls, 2);
  assert.equal(controller.currentState.kind, 'online');
  controller.stop();
});

test('AC-M15-9: iOS background -> inactive -> active resume still runs foreground recovery and preserves backgroundedAt across cancelled peeks', async () => {
  let mono = 20_000;
  let connectCalls = 0;
  let probeAliveResult = true;
  let probeCalls = 0;
  let lastProbeTimeoutMs: number | undefined;
  const connectReasons: string[] = [];

  const controller = new ConnectionRecoveryController({
    connect: async (reason) => {
      connectCalls++;
      connectReasons.push(reason);
      return { route: 'relay' };
    },
    disconnect: () => {},
    probeAlive: async (timeoutMs) => {
      probeCalls++;
      lastProbeTimeoutMs = timeoutMs;
      return probeAliveResult;
    },
    monotonicNow: () => mono,
  });

  controller.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(connectCalls, 1);
  assert.equal(controller.currentState.kind, 'online');

  // 1. active -> inactive -> active leaves healthy link untouched.
  await controller.onAppStateChange('inactive');
  await controller.onAppStateChange('active');
  assert.equal(connectCalls, 1);
  assert.equal(probeCalls, 0);

  // 2. background -> transport drop -> inactive -> active must rebuild immediately via foreground.
  await controller.onAppStateChange('background');
  controller.onTransportClosed(1006, 'eof');
  await controller.onAppStateChange('inactive');
  await controller.onAppStateChange('active');
  assert.equal(connectCalls, 2);
  assert.equal(connectReasons.at(-1), 'foreground');
  assert.equal(controller.currentState.kind, 'online');

  // 3. background -> short away + failed probe -> inactive -> active must probe and rebuild.
  probeAliveResult = false;
  await controller.onAppStateChange('background');
  mono += 5_000;
  await controller.onAppStateChange('inactive');
  await controller.onAppStateChange('active');
  assert.equal(probeCalls, 1);
  assert.equal(connectCalls, 3);
  assert.equal(connectReasons.at(-1), 'foreground');
  assert.equal(controller.currentState.kind, 'online');

  // 4. background -> inactive -> background (cancelled App Switcher peek) -> active preserves original backgroundedAt.
  probeAliveResult = true;
  await controller.onAppStateChange('background');
  mono += APP_BACKGROUND_KEEP_MS - 10_000;
  await controller.onAppStateChange('inactive');
  await controller.onAppStateChange('background');
  mono += 15_000; // Cumulative away time exceeds APP_BACKGROUND_KEEP_MS.
  await controller.onAppStateChange('inactive');
  await controller.onAppStateChange('active');
  assert.equal(probeCalls, 2, 'cumulative long away time must still probe first with short long-away timeout');
  assert.equal(lastProbeTimeoutMs, FOREGROUND_LONG_PROBE_TIMEOUT_MS);
  assert.equal(connectCalls, 3, 'alive link after cumulative long away time must be reused');
  assert.equal(controller.currentState.kind, 'online');

  // Repeat with failed probe after long away -> rebuilds immediately via foreground.
  probeAliveResult = false;
  await controller.onAppStateChange('background');
  mono += APP_BACKGROUND_KEEP_MS + 1_000;
  await controller.onAppStateChange('inactive');
  await controller.onAppStateChange('active');
  assert.equal(probeCalls, 3);
  assert.equal(lastProbeTimeoutMs, FOREGROUND_LONG_PROBE_TIMEOUT_MS);
  assert.equal(connectCalls, 4);
  assert.equal(connectReasons.at(-1), 'foreground');
  assert.equal(controller.currentState.kind, 'online');

  // 5. background -> network switch -> inactive -> active rebuilds immediately on resume.
  await controller.onAppStateChange('background');
  await controller.onNetworkChange('cellular');
  await controller.onAppStateChange('inactive');
  await controller.onAppStateChange('active');
  assert.equal(connectCalls, 5);
  assert.equal(connectReasons.at(-1), 'foreground');
  assert.equal(controller.currentState.kind, 'online');

  // 6. stop() in background clears backgroundedAt & backgroundDisconnectPending so next restart does not inherit stale background state.
  await controller.onAppStateChange('background');
  controller.onTransportClosed(1006, 'eof');
  controller.stop();
  await controller.onAppStateChange('active');
  mono += APP_BACKGROUND_KEEP_MS + 60_000;
  controller.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(connectCalls, 6);
  assert.equal(controller.currentState.kind, 'online');

  probeAliveResult = true;
  const probesBeforeShortBg = probeCalls;
  await controller.onAppStateChange('background');
  mono += 5_000;
  await controller.onAppStateChange('inactive');
  await controller.onAppStateChange('active');
  assert.equal(
    probeCalls,
    probesBeforeShortBg + 1,
    'short background after stop/restart must probe instead of inheriting stale backgroundedAt',
  );
  assert.equal(connectCalls, 6, 'healthy connection must be reused after short background');
  assert.equal(controller.currentState.kind, 'online');

  // 7. inHostOfflineStandby torn down on background recovers across inactive -> active.
  let failAsStandby = true;
  let standbyConnectCalls = 0;
  const standbyCtrl = new ConnectionRecoveryController({
    connect: async () => {
      standbyConnectCalls++;
      if (failAsStandby) {
        const err = new Error('HOST_OFFLINE') as Error & { code: string; details: Record<string, unknown> };
        err.code = 'HOST_OFFLINE';
        err.details = { standbyActive: true };
        throw err;
      }
      return { route: 'relay' };
    },
    disconnect: () => {},
    monotonicNow: () => mono,
  });
  standbyCtrl.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(standbyCtrl.currentState.kind, 'host_offline');
  await standbyCtrl.onAppStateChange('background');
  failAsStandby = false;
  await standbyCtrl.onAppStateChange('inactive');
  await standbyCtrl.onAppStateChange('active');
  assert.equal(standbyConnectCalls, 2);
  assert.equal(standbyCtrl.currentState.kind, 'online');
  standbyCtrl.stop();

  controller.stop();
});

test('AC-M15-11: short-lived online drops and relay congestion closes (1013/4429) escalate backoff instead of spinning at 1s', async () => {
  const wall = 1_760_000_000_000;
  let mono = 50_000;
  const readState = (c: ConnectionRecoveryController): ConnectionState => c.currentState;

  // 1. Short-lived connections (< stableResetMs) keep escalating backoff (1s -> 2s -> 4s),
  //    while a genuinely stable session (>= stableResetMs) resets back to 1s fast recovery.
  const ctrl = new ConnectionRecoveryController({
    connect: async () => ({ route: 'relay' }),
    disconnect: () => {},
    now: () => wall,
    monotonicNow: () => mono,
    random: () => 0.5, // neutral jitter (1.0x)
    stableResetMs: DEFAULT_STABLE_ONLINE_RESET_MS,
  });

  ctrl.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(readState(ctrl).kind, 'online');

  // Drop #1 after only 100ms online -> 1s backoff (attempt 1).
  mono += 100;
  ctrl.onTransportClosed(1006, 'transient_drop');
  let state = readState(ctrl);
  assert.equal(state.kind, 'reconnecting');
  if (state.kind === 'reconnecting') {
    assert.equal(state.nextRetryAt - wall, 1_000);
  }

  // Trigger retry #2 directly without waiting real wall time.
  await (ctrl as unknown as { runConnect: (r: 'retry') => Promise<void> }).runConnect('retry');
  assert.equal(readState(ctrl).kind, 'online');

  // Drop #2 after only 100ms online -> must NOT have reset attempt; escalates to 2s!
  mono += 100;
  ctrl.onTransportClosed(1006, 'transient_drop');
  state = readState(ctrl);
  assert.equal(state.kind, 'reconnecting');
  if (state.kind === 'reconnecting') {
    assert.equal(state.nextRetryAt - wall, 2_000);
  }

  // Retry #3 -> drop after 100ms -> escalates to 4s!
  await (ctrl as unknown as { runConnect: (r: 'retry') => Promise<void> }).runConnect('retry');
  mono += 100;
  ctrl.onTransportClosed(1006, 'transient_drop');
  state = readState(ctrl);
  assert.equal(state.kind, 'reconnecting');
  if (state.kind === 'reconnecting') {
    assert.equal(state.nextRetryAt - wall, 4_000);
  }

  // Retry #4 stays stably online for >= stableResetMs -> subsequent 1006 resets back to fast 1s recovery.
  await (ctrl as unknown as { runConnect: (r: 'retry') => Promise<void> }).runConnect('retry');
  mono += DEFAULT_STABLE_ONLINE_RESET_MS + 500;
  ctrl.onTransportClosed(1006, 'idle_drop');
  state = readState(ctrl);
  assert.equal(state.kind, 'reconnecting');
  if (state.kind === 'reconnecting') {
    assert.equal(state.nextRetryAt - wall, 1_000);
  }
  ctrl.stop();

  // 2. Relay congestion closes (1013 RELAY_CLOSE_CONGESTED / 4429 RELAY_CLOSE_TOO_MANY_CONNECTIONS)
  //    start at CONGESTED_MIN_BACKOFF_MS (5s) and escalate 5s -> 10s -> 20s -> 30s —
  //    even if the session stayed online >= stableResetMs before each congested kick.
  const congestedCtrl = new ConnectionRecoveryController({
    connect: async () => ({ route: 'relay' }),
    disconnect: () => {},
    now: () => wall,
    monotonicNow: () => mono,
    random: () => 0.5,
  });

  congestedCtrl.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(readState(congestedCtrl).kind, 'online');

  const expectedCongestedDelays = [CONGESTED_MIN_BACKOFF_MS, 10_000, 20_000, MAX_BACKOFF_MS];
  for (let i = 0; i < expectedCongestedDelays.length; i++) {
    if (i > 0) {
      await (congestedCtrl as unknown as { runConnect: (r: 'retry') => Promise<void> }).runConnect('retry');
      assert.equal(readState(congestedCtrl).kind, 'online');
    }
    // Alternate short-lived (< stableResetMs) and long-lived (>= stableResetMs) intervals:
    // congestion closes must NEVER reset attempt back to 1.
    mono += i % 2 === 0 ? 50 : DEFAULT_STABLE_ONLINE_RESET_MS + 500;
    const closeCode = i % 2 === 0 ? RELAY_CLOSE_CONGESTED : RELAY_CLOSE_TOO_MANY_CONNECTIONS;
    congestedCtrl.onTransportClosed(closeCode, 'relay congested');
    const cState = readState(congestedCtrl);
    assert.equal(cState.kind, 'reconnecting');
    if (cState.kind === 'reconnecting') {
      assert.equal(cState.nextRetryAt - wall, expectedCongestedDelays[i]);
    }
  }
  congestedCtrl.stop();

  // 3. Handshake-phase congestion errors (`RELAY_CLOSED` 1013/4429 and `E2EE_HANDSHAKE_FAILED` 1013)
  //    all honor the 5s minimum congested backoff.
  const handshakeErrors: Array<[string, number]> = [
    ['RELAY_CLOSED', RELAY_CLOSE_CONGESTED],
    ['RELAY_CLOSED', RELAY_CLOSE_TOO_MANY_CONNECTIONS],
    ['E2EE_HANDSHAKE_FAILED', RELAY_CLOSE_CONGESTED],
  ];
  for (const [errCode, closeCode] of handshakeErrors) {
    const connectFailCtrl = new ConnectionRecoveryController({
      connect: async () => {
        throw new RemoteProtocolError(errCode, { code: closeCode, reason: 'relay congested' });
      },
      disconnect: () => {},
      now: () => wall,
      monotonicNow: () => mono,
      random: () => 0.5,
    });
    connectFailCtrl.start();
    await new Promise((r) => setTimeout(r, 10));
    const failState = readState(connectFailCtrl);
    assert.equal(failState.kind, 'reconnecting');
    if (failState.kind === 'reconnecting') {
      assert.equal(failState.nextRetryAt - wall, CONGESTED_MIN_BACKOFF_MS);
    }
    connectFailCtrl.stop();
  }
});

test('AC-P1-5: computeAdaptiveRelayTimeouts and RecoveryConnectContext pass tiered deadlines per retry', async () => {
  assert.deepEqual(computeAdaptiveRelayTimeouts(0), {
    relayConnectTimeoutMs: 8_000,
    handshakeTimeoutMs: 8_000,
    overallTimeoutMs: 18_000,
  });
  assert.deepEqual(computeAdaptiveRelayTimeouts(1), {
    relayConnectTimeoutMs: 12_000,
    handshakeTimeoutMs: 10_000,
    overallTimeoutMs: 26_000,
  });
  assert.deepEqual(computeAdaptiveRelayTimeouts(2), {
    relayConnectTimeoutMs: 16_000,
    handshakeTimeoutMs: 12_000,
    overallTimeoutMs: 34_000,
  });
  assert.deepEqual(computeAdaptiveRelayTimeouts(9), {
    relayConnectTimeoutMs: 16_000,
    handshakeTimeoutMs: 12_000,
    overallTimeoutMs: 34_000,
  });
  assert.deepEqual(computeAdaptiveRelayTimeouts(-1), {
    relayConnectTimeoutMs: 8_000,
    handshakeTimeoutMs: 8_000,
    overallTimeoutMs: 18_000,
  });

  const seenContexts: RecoveryConnectContext[] = [];
  let abortFired = false;
  let resolveSecondInFlight: (() => void) | undefined;
  const secondInFlightReady = new Promise<void>((resolve) => {
    resolveSecondInFlight = resolve;
  });

  const ctrl = new ConnectionRecoveryController({
    connect: async (_reason, signal, ctx) => {
      if (ctx) seenContexts.push(ctx);
      if (seenContexts.length === 1) {
        throw new RemoteProtocolError('RELAY_CONNECT_TIMEOUT');
      }
      resolveSecondInFlight?.();
      return await new Promise((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => {
            abortFired = true;
            reject(new RemoteProtocolError('TRANSPORT_ABORTED'));
          },
          { once: true },
        );
      });
    },
    disconnect: () => {},
    // Minimum jitter (0.8x of 1000ms = 800ms) so the scheduled retry advances cleanly to attempt 2 (`retryIndex: 1`).
    random: () => 0,
  });
  ctrl.start();
  await awaitWithDeadline(secondInFlightReady, 2_500);
  assert.equal(seenContexts.length, 2);
  assert.deepEqual(seenContexts[0], { attempt: 1, retryIndex: 0 });
  assert.deepEqual(seenContexts[1], { attempt: 2, retryIndex: 1 });
  ctrl.cancelInFlightConnect('user_cancelled');
  assert.equal(abortFired, true);
  ctrl.stop();
});

test('AC-2: slow-network timeout floor persists across manual retry, expires after TTL, and clears on interface change or stable session', async () => {
  let wall = 1_700_000_000_000;
  let mono = 10_000;
  const seenRetryIndexes: number[] = [];
  let shouldFail = true;

  const ctrl = new ConnectionRecoveryController({
    now: () => wall,
    monotonicNow: () => mono,
    random: () => 0,
    connect: async (_reason, _signal, ctx) => {
      seenRetryIndexes.push(ctx?.retryIndex ?? -1);
      if (shouldFail) {
        throw new RemoteProtocolError('RELAY_CONNECT_TIMEOUT');
      }
      return { route: 'relay' };
    },
    disconnect: () => {},
  });

  // First connect fails at retryIndex 0 -> raises slowNetworkFloor to 1.
  ctrl.start();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(seenRetryIndexes[0], 0);

  // Manual retry via start() resets attempt to 1, but preserves relaxed retryIndex=1 within TTL.
  ctrl.start();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(seenRetryIndexes[1], 1);

  // Second timeout escalates floor to cap 2; manual retry stays at retryIndex=2.
  ctrl.start();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(seenRetryIndexes[2], 2);

  // Switching to a different network interface clears the slow-network floor back to 0.
  shouldFail = false;
  await ctrl.onNetworkChange('cellular');
  assert.equal(seenRetryIndexes[3], 0);

  // Trigger another timeout on cellular -> floor rises to 1, then advance past TTL -> back to 0.
  shouldFail = true;
  ctrl.onTransportClosed(1006, 'drop');
  ctrl.start();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(seenRetryIndexes[4], 0);
  mono += SLOW_NETWORK_FLOOR_TTL_MS + 1;
  wall += SLOW_NETWORK_FLOOR_TTL_MS + 1;
  shouldFail = false;
  ctrl.start();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(seenRetryIndexes[5], 0);

  // Stable online session (>= stableResetMs) must clear slowNetworkFloor on BOTH onTransportClosed
  // AND foreground/same-network probeAlive-failure rebuilds within the 2-minute TTL.
  ctrl.stop();
  const fgSeenIndexes: number[] = [];
  let fgFailCount = 2;
  let fgProbeAlive = true;
  const fgCtrl = new ConnectionRecoveryController({
    now: () => wall,
    monotonicNow: () => mono,
    random: () => 0,
    stableResetMs: 10_000,
    connect: async (_reason, _signal, ctx) => {
      fgSeenIndexes.push(ctx?.retryIndex ?? -1);
      if (fgFailCount > 0) {
        fgFailCount--;
        throw new RemoteProtocolError('RELAY_CONNECT_TIMEOUT');
      }
      return { route: 'relay' };
    },
    disconnect: () => {},
    probeAlive: async () => fgProbeAlive,
  });
  // Fail twice (retryIndex 0, then 1) -> slowNetworkFloor = 2; 3rd attempt succeeds at retryIndex 2.
  fgCtrl.start();
  await new Promise((r) => setTimeout(r, 15));
  fgCtrl.start();
  await new Promise((r) => setTimeout(r, 15));
  fgCtrl.start();
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(fgSeenIndexes.slice(0, 3), [0, 1, 2]);
  assert.equal(fgCtrl.currentState.kind, 'online');

  // Stay online 15s (>= 10s stableResetMs, still << 120s TTL), then background + foreground with failed probe.
  mono += 15_000;
  wall += 15_000;
  fgProbeAlive = false;
  await fgCtrl.onAppStateChange('background');
  mono += 3_000;
  wall += 3_000;
  await fgCtrl.onAppStateChange('active');
  assert.equal(fgSeenIndexes[3], 0, 'foreground rebuild after stable session must clear slowNetworkFloor back to 0');

  // Raise floor again, connect, stay online >= 10s, then drop via onTransportClosed -> clears floor back to 0.
  fgFailCount = 1;
  fgCtrl.onTransportClosed(1006, 'short_drop');
  fgCtrl.start();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(fgSeenIndexes[4], 0);
  fgCtrl.start();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(fgSeenIndexes[5], 1);
  assert.equal(fgCtrl.currentState.kind, 'online');
  mono += 15_000;
  wall += 15_000;
  fgCtrl.onTransportClosed(1006, 'after_stable');
  fgCtrl.start();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(fgSeenIndexes[6], 0, 'onTransportClosed after stable session must clear slowNetworkFloor back to 0');
  fgCtrl.stop();

  // Also ensure details.retryAfterMs on RemoteProtocolError enforces Retry-After backoff.
  const rateLimitedCtrl = new ConnectionRecoveryController({
    now: () => wall,
    monotonicNow: () => mono,
    random: () => 0,
    connect: async () => {
      throw new RemoteProtocolError('RATE_LIMITED', { reason: 'http_429', retryAfterMs: 15_000 });
    },
    disconnect: () => {},
  });
  rateLimitedCtrl.start();
  await new Promise((r) => setTimeout(r, 15));
  const rlState = rateLimitedCtrl.currentState;
  assert.equal(rlState.kind, 'reconnecting');
  if (rlState.kind === 'reconnecting') {
    assert.ok(rlState.nextRetryAt - wall >= 15_000, 'RATE_LIMITED details.retryAfterMs must enforce >=15s backoff');
  }
  rateLimitedCtrl.stop();
});

test('foreground probe-active guards handle mid-probe frozen socket closes and preserve terminal/host_offline transitions', async () => {
  const mono = 100_000;
  const wall = 1_760_000_000_000;
  const connectReasons: string[] = [];
  const connectAttempts: number[] = [];
  const states: ConnectionState[] = [];
  let probeAction: (() => Promise<boolean>) | undefined;

  const ctrl = new ConnectionRecoveryController({
    connect: async (reason, _signal, ctx) => {
      connectReasons.push(reason);
      if (ctx) connectAttempts.push(ctx.attempt);
      return { route: 'relay' };
    },
    disconnect: () => {},
    probeAlive: async () => (probeAction ? probeAction() : true),
    onStateChange: (s) => states.push(s),
    now: () => wall,
    monotonicNow: () => mono,
    random: () => 0.5,
  });

  ctrl.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.currentState.kind, 'online');

  // 1. Socket closes mid-probe before probe resolves false -> immediate attempt 1 foreground rebuild, no reconnecting backoff.
  states.length = 0;
  await ctrl.onAppStateChange('background');
  probeAction = async () => {
    ctrl.onTransportClosed(1006, 'eof');
    return false;
  };
  await ctrl.onAppStateChange('active');
  assert.equal(
    states.some((s) => s.kind === 'reconnecting'),
    false,
    'mid-probe transport close must not enter 1s reconnecting backoff',
  );
  assert.equal(connectReasons.at(-1), 'foreground');
  assert.equal(connectAttempts.at(-1), 1);
  assert.equal(ctrl.currentState.kind, 'online');

  // 2. Socket closes mid-probe even if probe subsequently resolves true -> droppedDuringProbe forces immediate foreground rebuild.
  states.length = 0;
  const countBeforeDroppedTrue = connectReasons.length;
  await ctrl.onAppStateChange('background');
  probeAction = async () => {
    ctrl.onTransportClosed(1006, 'eof');
    return true;
  };
  await ctrl.onAppStateChange('active');
  assert.equal(connectReasons.length, countBeforeDroppedTrue + 1);
  assert.equal(connectReasons.at(-1), 'foreground');
  assert.equal(connectAttempts.at(-1), 1);
  assert.equal(ctrl.currentState.kind, 'online');

  // 3. host_sleeping mid-probe applies immediately and must not be overwritten by a foreground rebuild.
  const countBeforeSleep = connectReasons.length;
  await ctrl.onAppStateChange('background');
  probeAction = async () => {
    ctrl.onTransportClosed(1001, 'host_sleeping');
    return false;
  };
  await ctrl.onAppStateChange('active');
  assert.deepEqual(ctrl.currentState, { kind: 'host_offline', reason: 'sleeping' });
  assert.equal(connectReasons.length, countBeforeSleep);

  ctrl.stop();

  // 4. DEVICE_REVOKED mid-probe terminates recovery immediately without rebuilding.
  const revokedReasons: string[] = [];
  const revokedCtrl = new ConnectionRecoveryController({
    connect: async (reason) => {
      revokedReasons.push(reason);
      return { route: 'relay' };
    },
    disconnect: () => {},
    probeAlive: async () => {
      revokedCtrl.onTransportClosed(RELAY_CLOSE_DEVICE_REMOVED, 'DEVICE_REVOKED');
      return false;
    },
    now: () => wall,
    monotonicNow: () => mono,
  });
  revokedCtrl.start();
  await new Promise((r) => setTimeout(r, 10));
  await revokedCtrl.onAppStateChange('background');
  await revokedCtrl.onAppStateChange('active');
  assert.equal(revokedCtrl.currentState.kind, 'revoked');
  assert.equal(revokedReasons.length, 1);
  revokedCtrl.stop();
});

test('background onNetworkChange(none) preserves online socket, probes on same-network return, and rebuilds on interface switch or foreground offline', async () => {
  const disconnectReasons: string[] = [];
  const connectReasons: string[] = [];
  let probeCalls = 0;

  const ctrl = new ConnectionRecoveryController({
    connect: async (reason) => {
      connectReasons.push(reason);
      return { route: 'lan' };
    },
    disconnect: (reason) => {
      disconnectReasons.push(reason);
    },
    probeAlive: async () => {
      probeCalls++;
      return true;
    },
  });

  const readState = (c: ConnectionRecoveryController): ConnectionState => c.currentState;
  ctrl.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(readState(ctrl).kind, 'online');

  // Transient OS 'none' while backgrounded keeps the socket alive.
  await ctrl.onAppStateChange('background');
  await ctrl.onNetworkChange('none');
  assert.equal(disconnectReasons.length, 0);
  assert.equal(readState(ctrl).kind, 'online');

  // Same network ('wifi') returns while still backgrounded -> still no disconnect; active probes and reuses.
  await ctrl.onNetworkChange('wifi');
  assert.equal(disconnectReasons.length, 0);
  assert.equal(readState(ctrl).kind, 'online');
  await ctrl.onAppStateChange('active');
  assert.equal(probeCalls, 1);
  assert.equal(connectReasons.length, 1);
  assert.equal(readState(ctrl).kind, 'online');

  // Waking up while network is still 'none' disconnects the preserved socket and transitions cleanly to network_offline.
  const disconnectsBeforeWakeOffline = disconnectReasons.length;
  await ctrl.onAppStateChange('background');
  await ctrl.onNetworkChange('none');
  await ctrl.onAppStateChange('active');
  assert.equal(readState(ctrl).kind, 'network_offline');
  assert.equal(disconnectReasons.length, disconnectsBeforeWakeOffline + 1);
  assert.equal(disconnectReasons.at(-1), 'network_offline');

  // Recover online on wifi, then background wifi -> none -> cellular tears down with network_moved and reconnects on active.
  await ctrl.onNetworkChange('wifi');
  assert.equal(readState(ctrl).kind, 'online');
  const disconnectsBeforeMove = disconnectReasons.length;
  const connectsBeforeMove = connectReasons.length;
  await ctrl.onAppStateChange('background');
  await ctrl.onNetworkChange('none');
  assert.equal(disconnectReasons.length, disconnectsBeforeMove);
  await ctrl.onNetworkChange('cellular');
  assert.equal(disconnectReasons.at(-1), 'network_moved');
  await ctrl.onAppStateChange('active');
  assert.equal(connectReasons.length, connectsBeforeMove + 1);
  assert.equal(connectReasons.at(-1), 'foreground');
  assert.equal(readState(ctrl).kind, 'online');

  ctrl.stop();

  // Mid-probe close during same-kind onNetworkChange('wifi') skips intermediate reconnecting flash and rebuilds via network_moved.
  const netStates: ConnectionState[] = [];
  const netReasons: string[] = [];
  const netCtrl = new ConnectionRecoveryController({
    connect: async (reason) => {
      netReasons.push(reason);
      return { route: 'relay' };
    },
    disconnect: () => {},
    probeAlive: async () => {
      netCtrl.onTransportClosed(1006, 'eof');
      return true;
    },
    onStateChange: (s) => netStates.push(s),
  });
  netCtrl.start();
  await new Promise((r) => setTimeout(r, 10));
  netStates.length = 0;
  await netCtrl.onNetworkChange('wifi');
  assert.equal(
    netStates.some((s) => s.kind === 'reconnecting'),
    false,
    'mid-probe close during same-kind onNetworkChange must not flash reconnecting',
  );
  assert.equal(netReasons.at(-1), 'network_moved');
  assert.equal(readState(netCtrl).kind, 'online');
  netCtrl.stop();
});

test('resolveClientConnectionIndicator honors quietFallbackRoute only on attempt <= 1 connecting/reconnecting states', () => {
  assert.deepEqual(
    resolveClientConnectionIndicator({ kind: 'connecting', attempt: 1 }, { quietFallbackRoute: 'lan' }),
    {
      status: 'lan',
      tone: 'success',
      pulse: false,
    },
  );
  assert.deepEqual(
    resolveClientConnectionIndicator({ kind: 'connecting', attempt: 1 }, { quietFallbackRoute: 'overlay' }),
    { status: 'lan', tone: 'success', pulse: false },
  );
  assert.deepEqual(
    resolveClientConnectionIndicator(
      { kind: 'reconnecting', attempt: 1, nextRetryAt: 1000 },
      { quietFallbackRoute: 'relay' },
    ),
    { status: 'relay', tone: 'info', pulse: false },
  );
  assert.deepEqual(
    resolveClientConnectionIndicator(
      { kind: 'reconnecting', attempt: 2, nextRetryAt: 2000 },
      { quietFallbackRoute: 'relay' },
    ),
    { status: 'connecting', tone: 'warning', pulse: true },
  );
  assert.deepEqual(
    resolveClientConnectionIndicator({ kind: 'host_offline', reason: 'offline' }, { quietFallbackRoute: 'relay' }),
    { status: 'disconnected', tone: 'neutral', pulse: false },
  );
  assert.deepEqual(resolveClientConnectionIndicator({ kind: 'network_offline' }, { quietFallbackRoute: 'lan' }), {
    status: 'disconnected',
    tone: 'neutral',
    pulse: false,
  });
  assert.deepEqual(
    resolveClientConnectionIndicator({ kind: 'online', route: 'lan', connectedAt: 1 }, { quietFallbackRoute: 'relay' }),
    { status: 'lan', tone: 'success', pulse: false },
  );
});
