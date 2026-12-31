import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createHostHandshake,
  encodeBase64Url,
  RemoteProtocolError,
  signDeviceCert,
  WorkspaceFrameCache,
  type KeyValueStorage,
  type RemoteMessage,
  type RemoteRpcClient,
  type WirePacket,
} from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import {
  classifyRelaySocketError,
  connectPairedHost,
  createLanTransportLink,
  createMultiHostPool,
  createRelayTransportLink,
  invokeRemoteMutationSafe,
  reconcileReconnectedHost,
  REMOTE_RESULT_UNKNOWN_CODE,
  RemoteRevisionGate,
  type HostPoolConnectionHandle,
  type HostPoolProfile,
  type WebSocketLike,
} from './index';

function createMemoryKv(): KeyValueStorage {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function makeProfile(hostId: string, order: number): HostPoolProfile {
  return {
    hostId,
    alias: `Host ${hostId}`,
    hostPubKey: `pk-${hostId}`,
    relayUrl: 'wss://relay.example.test',
    order,
  };
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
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

test('RemoteRevisionGate enforces monotonic per-scope revision floors and ignores invalid values', () => {
  const gate = new RemoteRevisionGate();

  assert.equal(gate.shouldAccept('bot:1', 1), true);
  gate.noteMinRevision('bot:1', 5);
  assert.equal(gate.shouldAccept('bot:1', 4), false);
  assert.equal(gate.shouldAccept('bot:1', 5), true);
  assert.equal(gate.shouldAccept('bot:1', 6), true);

  // Lower or non-finite values never regress the floor.
  gate.noteMinRevision('bot:1', 2);
  gate.noteMinRevision('bot:1', Number.NaN);
  assert.equal(gate.shouldAccept('bot:1', 4), false);
  assert.equal(gate.shouldAccept('bot:2', 1), true);

  gate.clear('bot:1');
  assert.equal(gate.shouldAccept('bot:1', 1), true);
});

test('invokeRemoteMutationSafe records revision on success and wraps mid-flight transport errors as REMOTE_RESULT_UNKNOWN', async () => {
  const gate = new RemoteRevisionGate();
  const okRpc = {
    invoke: async () => ({ id: 'flow-1', version: 7 }),
  } as unknown as RemoteRpcClient;

  const res = await invokeRemoteMutationSafe<{ id: string; version: number }>(
    okRpc,
    'flows.save',
    { id: 'flow-1' },
    { revisionGate: gate, scopeKey: 'flow:flow-1', extractRevision: (r) => r.version },
  );
  assert.equal(res.version, 7);
  assert.equal(gate.shouldAccept('flow:flow-1', 6), false);
  assert.equal(gate.shouldAccept('flow:flow-1', 7), true);

  for (const transportCode of ['RPC_TIMEOUT', 'TRANSPORT_CLOSED', 'SESSION_CLOSED']) {
    const failingRpc = {
      invoke: async () => {
        throw new RemoteProtocolError(transportCode);
      },
    } as unknown as RemoteRpcClient;

    await assert.rejects(
      () => invokeRemoteMutationSafe(failingRpc, 'conversations.send', { text: 'hi' }),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === REMOTE_RESULT_UNKNOWN_CODE,
    );
  }

  // Application-level errors propagate unchanged (not masked as unknown).
  const domainErrRpc = {
    invoke: async () => {
      throw new RemoteProtocolError('REMOTE_ACTION_NOT_ALLOWED');
    },
  } as unknown as RemoteRpcClient;
  await assert.rejects(
    () => invokeRemoteMutationSafe(domainErrRpc, 'secrets.get', {}),
    (err: unknown) => err instanceof RemoteProtocolError && err.code === 'REMOTE_ACTION_NOT_ALLOWED',
  );
});

test('reconcileReconnectedHost fetches host summary, pending attentions, and catches up active run cursors', async () => {
  const replayed = new Map<string, number[]>();
  const rpc = {
    invoke: async (action: string, params: Record<string, unknown>) => {
      if (action === 'remote.hostSummary') return { hostId: 'h1', activeRuns: 1 };
      if (action === 'attention.list') return [{ id: 'att-1', status: 'pending' }];
      if (action === 'runs.events') {
        assert.equal(params.runId, 'run-1');
        assert.equal(params.afterSeq, 3);
        return [
          { seq: 4, type: 'delta', payload: { text: 'world' } },
          { seq: 5, type: 'settled', payload: { status: 'succeeded' } },
        ];
      }
      throw new Error(`Unexpected action: ${action}`);
    },
  } as unknown as RemoteRpcClient;

  const summary = await reconcileReconnectedHost({
    rpc,
    activeRunCursors: new Map([['run-1', 3]]),
    onRunEvents: (runId, events) => {
      replayed.set(
        runId,
        events.map((e) => e.seq),
      );
    },
  });

  assert.equal(summary.hostSummary?.hostId, 'h1');
  assert.equal(summary.pendingAttentions.length, 1);
  assert.deepEqual(replayed.get('run-1'), [4, 5]);
});

test('createMultiHostPool switches active host, detects half-open sockets on foreground probe, handles removeHost, and wipes cache on revocation', async () => {
  const promoted: string[] = [];
  const demoted: string[] = [];
  const closed: string[] = [];
  const connectCounts = new Map<string, number>();
  const connectedModes = new Map<string, string>();
  const bothInitialConnected = createDeferred();
  const reconnectedAfterProbe = createDeferred();
  let macAProbeAlive = true;

  const workspaceCache = new WorkspaceFrameCache(createMemoryKv());
  await workspaceCache.saveSkeleton('mac-a', {
    bots: [{ id: 'bot-cached-1', name: 'Cached Bot' }],
  });
  assert.equal((await workspaceCache.read('mac-a'))?.bots[0]?.id, 'bot-cached-1');

  let onPoolChange: (() => void) | null = null;
  const pool = createMultiHostPool({
    workspaceCache,
    staggerMs: 0,
    onChange: () => onPoolChange?.(),
    connectHost: async (profile, mode, reason) => {
      const nextCount = (connectCounts.get(profile.hostId) ?? 0) + 1;
      connectCounts.set(profile.hostId, nextCount);
      connectedModes.set(profile.hostId, mode);
      const handle: HostPoolConnectionHandle = {
        mode,
        route: 'lan',
        probeAlive: async () => (profile.hostId === 'mac-a' ? macAProbeAlive : true),
        promoteToFull: async () => {
          handle.mode = 'full';
          promoted.push(profile.hostId);
        },
        demoteToPresence: async () => {
          handle.mode = 'presence';
          demoted.push(profile.hostId);
        },
        close: () => {
          closed.push(profile.hostId);
        },
      };
      if (connectedModes.has('mac-a') && connectedModes.has('mac-b')) {
        bothInitialConnected.resolve();
      }
      if (profile.hostId === 'mac-a' && nextCount >= 2 && reason === 'foreground') {
        reconnectedAfterProbe.resolve();
      }
      return handle;
    },
  });

  try {
    pool.addHost(makeProfile('mac-a', 0));
    pool.addHost(makeProfile('mac-b', 1));
    pool.start();

    await bothInitialConnected.promise;
    assert.equal(connectedModes.get('mac-a'), 'full');
    assert.equal(connectedModes.get('mac-b'), 'presence');

    // Half-open socket on foreground resume must trigger an automatic reconnect.
    macAProbeAlive = false;
    await pool.onAppStateChange('background');
    // Reporting a closed transport while backgrounded must emit subscriptionMode: 'disconnected' once.
    let bgClosedEmitCount = 0;
    let bgClosedNotified = false;
    onPoolChange = () => {
      bgClosedEmitCount += 1;
      const entry = pool.getSnapshot().find((item) => item.profile.hostId === 'mac-a');
      if (entry?.subscriptionMode === 'disconnected') {
        bgClosedNotified = true;
      }
    };
    pool.reportHostClosed('mac-a', 1006, 'bg_socket_drop');
    onPoolChange = null;
    assert.equal(bgClosedNotified, true, 'Background reportHostClosed must notify subscribers of disconnected handle');
    assert.equal(bgClosedEmitCount, 1, 'Background reportHostClosed must emit exactly once');
    await pool.onAppStateChange('active');
    await reconnectedAfterProbe.promise;
    assert.ok((connectCounts.get('mac-a') ?? 0) >= 2, 'Half-open foreground probe must trigger reconnect');

    // Switching active host demotes mac-a and promotes mac-b without re-handshaking.
    await pool.switchActiveHost('mac-b');
    assert.equal(demoted.includes('mac-a'), true);
    assert.equal(promoted.includes('mac-b'), true);
    assert.equal(pool.activeHostId, 'mac-b');

    // Removing the active host closes it and falls back activeHostId cleanly.
    pool.removeHost('mac-b');
    assert.equal(closed.includes('mac-b'), true);
    assert.equal(pool.activeHostId, 'mac-a');
    assert.equal(
      pool.getSnapshot().some((entry) => entry.profile.hostId === 'mac-b'),
      false,
    );

    // Revocation wipe clears cached host frames completely.
    await workspaceCache.wipeHost('mac-a');
    assert.equal(await workspaceCache.read('mac-a'), null);
  } finally {
    pool.stopAll();
  }

  assert.equal(closed.includes('mac-a'), true);
});

test('AC-1: classifyRelaySocketError categorizes native WebSocket errors safely and enforces 429 retry-after', async () => {
  assert.deepEqual(classifyRelaySocketError({ message: 'Unexpected server response: 429 Too Many Requests' }), {
    category: 'rate_limited',
    httpStatus: 429,
    retryAfterMs: 15_000,
  });
  assert.deepEqual(classifyRelaySocketError({ message: 'Unexpected server response: 401 Unauthorized' }), {
    category: 'auth_rejected',
    httpStatus: 401,
  });
  assert.deepEqual(
    classifyRelaySocketError({ message: 'The operation couldn’t be completed. (NSURLErrorDomain error -1011.)' }),
    { category: 'http_upgrade_rejected' },
  );
  assert.deepEqual(classifyRelaySocketError({ message: 'Proxy CONNECT returned 502 Bad Gateway' }), {
    category: 'proxy_or_gateway',
    httpStatus: 502,
  });
  assert.deepEqual(classifyRelaySocketError({ message: 'An SSL error has occurred (code -1202)' }), {
    category: 'tls_failed',
  });
  assert.deepEqual(classifyRelaySocketError({ message: 'getaddrinfo ENOTFOUND relay.tidehand.app' }), {
    category: 'dns_failed',
  });
  assert.deepEqual(classifyRelaySocketError({ message: 'The request timed out (-1001)' }), {
    category: 'timeout',
  });
  assert.deepEqual(classifyRelaySocketError({ message: 'The Internet connection appears to be offline (-1009)' }), {
    category: 'network_unreachable',
  });
  // IPv6 literals containing 401/429 hex segments must NEVER false-positive as HTTP 401 or 429.
  assert.deepEqual(classifyRelaySocketError({ message: 'connect ECONNREFUSED [2606:4700:401::1]:443' }), {
    category: 'network_unreachable',
  });
  assert.deepEqual(classifyRelaySocketError({ message: 'connect ETIMEDOUT [2606:4700:429::1]:443' }), {
    category: 'timeout',
  });
  assert.deepEqual(
    classifyRelaySocketError({ message: 'TLS error connecting to wss://relay-429.example.com/v1/ws?code=401' }),
    { category: 'tls_failed' },
  );
  assert.deepEqual(classifyRelaySocketError(undefined), { category: 'transport_error' });

  // Live relay link: 429 must call onRetryAfter and reject RATE_LIMITED.
  let observedRetryAfter = 0;
  const makeFailingSocket = (errorMessage: string): WebSocketLike => {
    const ws: WebSocketLike = {
      readyState: 0,
      bufferedAmount: 0,
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send() {},
      close() {},
    };
    setTimeout(() => {
      ws.onerror?.({ message: errorMessage });
    }, 5);
    return ws;
  };

  await assert.rejects(
    createRelayTransportLink({
      relayUrl: 'https://relay.tidehand.app',
      relayToken: 'tok_secret_never_leak',
      hostId: 'host-1',
      createSocket: () => makeFailingSocket('Unexpected server response: 429'),
      onRetryAfter: (ms) => {
        observedRetryAfter = ms;
      },
    }),
    (err: unknown) => {
      assert.equal((err as { code?: string }).code, 'RATE_LIMITED');
      assert.equal((err as { details?: { reason?: string } }).details?.reason, 'http_429');
      assert.equal(JSON.stringify(err).includes('tok_secret_never_leak'), false);
      return true;
    },
  );
  assert.equal(observedRetryAfter, 15_000);

  // Live relay link: iOS -1011 must reject RELAY_CONNECT_ERROR (http_upgrade_rejected), never DEVICE_REVOKED.
  await assert.rejects(
    createRelayTransportLink({
      relayUrl: 'https://relay.tidehand.app',
      relayToken: 'tok_secret_never_leak',
      hostId: 'host-1',
      createSocket: () => makeFailingSocket('NSURLErrorBadServerResponse -1011'),
    }),
    (err: unknown) => {
      assert.equal((err as { code?: string }).code, 'RELAY_CONNECT_ERROR');
      assert.equal((err as { details?: { reason?: string } }).details?.reason, 'http_upgrade_rejected');
      return true;
    },
  );
});

test('AC-2: MultiHostPool.retryHost preserves slowNetworkFloor and 429 Retry-After cooldown across manual retries', async () => {
  const workspaceCache = new WorkspaceFrameCache(createMemoryKv());
  let wall = 1_700_000_000_000;
  let mono = 50_000;
  const seenRetryIndexes: number[] = [];
  let mode: 'timeout' | 'rate_limited' | 'ok' = 'timeout';

  const pool = createMultiHostPool({
    workspaceCache,
    now: () => wall,
    monotonicNow: () => mono,
    connectHost: async (_profile, _subMode, _reason, _signal, ctx) => {
      seenRetryIndexes.push(ctx?.retryIndex ?? -1);
      if (mode === 'timeout') {
        throw new RemoteProtocolError('RELAY_CONNECT_TIMEOUT');
      }
      if (mode === 'rate_limited') {
        throw new RemoteProtocolError('RATE_LIMITED', { reason: 'http_429', retryAfterMs: 15_000 });
      }
      return {
        mode: 'full',
        route: 'relay',
        promoteToFull: async () => {},
        demoteToPresence: async () => {},
        close: () => {},
      };
    },
  });

  try {
    pool.addHost({
      hostId: 'host-slow',
      alias: 'Mac',
      hostPubKey: 'pk',
      relayUrl: 'https://relay.tidehand.app',
      order: 0,
    });

    assert.equal(pool.retryHost('missing-host'), false);

    // Attempt 1 fails with timeout at retryIndex 0 -> raises slowNetworkFloor to 1.
    pool.start('host-slow');
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(seenRetryIndexes, [0]);

    // Manual retryHost() must keep relaxed retryIndex=1 instead of tearing down the pool back to 0.
    mode = 'rate_limited';
    assert.equal(pool.retryHost('host-slow'), true);
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(seenRetryIndexes, [0, 1]);

    // While 15s 429 cooldown is active, manual retryHost() must NOT bypass Retry-After.
    mode = 'ok';
    assert.equal(pool.retryHost('host-slow'), true);
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(seenRetryIndexes, [0, 1], 'retryHost during 429 cooldown must respect Retry-After');

    // Once cooldown expires, manual retryHost() connects cleanly using preserved slowNetworkFloor (1).
    wall += 15_001;
    mono += 15_001;
    assert.equal(pool.retryHost('host-slow'), true);
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(seenRetryIndexes, [0, 1, 1]);
    assert.equal(pool.getSnapshot()[0]?.connectionState.kind, 'online');
  } finally {
    pool.stopAll();
  }
});

test('MultiHostPool.onAppStateChange(active) awaits active host without head-of-line blocking on slow secondary hosts', async () => {
  const workspaceCache = new WorkspaceFrameCache(createMemoryKv());
  const bothReady = createDeferred();
  const secondaryProbeGate = createDeferred();
  let connected = 0;
  let secondaryProbeStarted = false;

  let onPoolChangeFg: (() => void) | null = null;
  const pool = createMultiHostPool({
    workspaceCache,
    staggerMs: 0,
    onChange: () => onPoolChangeFg?.(),
    connectHost: async (profile, mode) => {
      connected += 1;
      const handle: HostPoolConnectionHandle = {
        mode,
        route: 'lan',
        probeAlive: async () => {
          if (profile.hostId === 'mac-secondary') {
            secondaryProbeStarted = true;
            await secondaryProbeGate.promise;
          }
          return true;
        },
        promoteToFull: async () => {},
        demoteToPresence: async () => {},
        close: () => {},
      };
      if (connected === 2) bothReady.resolve();
      return handle;
    },
  });

  try {
    pool.addHost(makeProfile('mac-primary', 0));
    pool.addHost(makeProfile('mac-secondary', 1));
    pool.start('mac-primary');
    await bothReady.promise;

    await pool.onAppStateChange('background');
    // Primary resolves immediately while secondary probe is still pending.
    await pool.onAppStateChange('active');
    assert.equal(secondaryProbeStarted, true, 'Secondary host recovery must still start concurrently');
    secondaryProbeGate.resolve();

    // Foreground reportHostClosed emits exactly once via state transition (no duplicate emit).
    let fgClosedEmitCount = 0;
    onPoolChangeFg = () => {
      fgClosedEmitCount += 1;
    };
    pool.reportHostClosed('mac-primary', 1006, 'fg_socket_drop');
    onPoolChangeFg = null;
    assert.equal(fgClosedEmitCount, 1, 'Foreground reportHostClosed must emit only once via state transition');
  } finally {
    pool.stopAll();
  }
});

function createControlledSocket() {
  const sent: string[] = [];
  const closedEvents: Array<{ code?: number; reason?: string }> = [];
  let readyState = 0;
  const ws: WebSocketLike = {
    get readyState() {
      return readyState;
    },
    bufferedAmount: 0,
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(data: string) {
      sent.push(data);
    },
    close(code?: number, reason?: string) {
      closedEvents.push({ code, reason });
      readyState = 3;
      ws.onclose?.({ code: code ?? 1000, reason: reason ?? '' });
    },
  };
  return {
    ws,
    sent,
    closedEvents,
    open() {
      readyState = 1;
      ws.onopen?.();
    },
    receive(data: string) {
      ws.onmessage?.({ data });
    },
    drop(code = 1006, reason = 'frozen_wake_eof') {
      readyState = 3;
      ws.onclose?.({ code, reason });
    },
  };
}

test('setHeartbeatPaused stops keepalive pings and timeout disconnects on relay and LAN links, and propagates via MultiHostPool', async () => {
  // 1. Relay link pause/resume.
  const relaySock = createControlledSocket();
  const relayClosed: Array<{ code: number; reason: string }> = [];
  const relayLinkPromise = createRelayTransportLink({
    relayUrl: 'https://relay.tidehand.app',
    relayToken: 'tok-hb',
    hostId: 'host-hb',
    heartbeatIntervalMs: 20,
    pongMissLimit: 2,
    createSocket: () => relaySock.ws,
  });
  setTimeout(() => {
    relaySock.open();
    relaySock.receive(JSON.stringify({ v: 1, kind: 'registered', payload: { hostOnline: true } }));
  }, 5);
  const relayLink = await relayLinkPromise;
  const relayTimeoutClosed = createDeferred<{ code: number; reason: string }>();
  relayLink.onClose((code, reason) => {
    relayClosed.push({ code, reason });
    relayTimeoutClosed.resolve({ code, reason });
  });

  relayLink.setHeartbeatPaused?.(true);
  relaySock.sent.length = 0;
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(relaySock.sent.length, 0, 'paused relay heartbeat must not send pings');
  assert.equal(relayClosed.length, 0, 'paused relay heartbeat must not trigger heartbeat_timeout');

  relayLink.setHeartbeatPaused?.(false);
  const relayCloseEvent = await awaitWithDeadline(relayTimeoutClosed.promise);
  assert.ok(relaySock.sent.length >= 2, 'resumed relay heartbeat must resume pings');
  assert.equal(relayCloseEvent.code, 4000);
  assert.equal(relayCloseEvent.reason, 'heartbeat_timeout');

  // 2. LAN link pause/resume (after host advertises pong support).
  const lanSock = createControlledSocket();
  const lanClosed: Array<{ code: number; reason: string }> = [];
  const lanLinkPromise = createLanTransportLink({
    lanHint: '198.51.100.20:49218',
    heartbeatIntervalMs: 20,
    pongMissLimit: 2,
    createSocket: () => lanSock.ws,
  });
  setTimeout(() => lanSock.open(), 5);
  const lanLink = await lanLinkPromise;
  const lanTimeoutClosed = createDeferred<{ code: number; reason: string }>();
  lanLink.onClose((code, reason) => {
    lanClosed.push({ code, reason });
    lanTimeoutClosed.resolve({ code, reason });
  });
  lanSock.receive('{"kind":"pong"}');
  assert.equal(lanLink.supportsFastProbe, true);

  lanLink.setHeartbeatPaused(true);
  lanSock.sent.length = 0;
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(lanSock.sent.length, 0, 'paused LAN heartbeat must not send pings');
  assert.equal(lanClosed.length, 0, 'paused LAN heartbeat must not trigger lan_heartbeat_timeout');

  lanLink.setHeartbeatPaused(false);
  const lanCloseEvent = await awaitWithDeadline(lanTimeoutClosed.promise);
  assert.ok(lanSock.sent.includes('{"kind":"ping"}'), 'resumed LAN heartbeat must resume pings');
  assert.equal(lanCloseEvent.code, 4000);
  assert.equal(lanCloseEvent.reason, 'lan_heartbeat_timeout');

  // 3. MultiHostPool forwards setHeartbeatPaused to active and secondary handles.
  const pauseCalls: Array<{ hostId: string; paused: boolean }> = [];
  const bothReady = createDeferred();
  let readyCount = 0;
  const pool = createMultiHostPool({
    workspaceCache: new WorkspaceFrameCache(createMemoryKv()),
    staggerMs: 0,
    connectHost: async (profile, mode) => {
      const handle: HostPoolConnectionHandle = {
        mode,
        route: 'relay',
        setHeartbeatPaused(paused) {
          pauseCalls.push({ hostId: profile.hostId, paused });
        },
        promoteToFull: async () => {},
        demoteToPresence: async () => {},
        close: () => {},
      };
      readyCount++;
      if (readyCount === 2) bothReady.resolve();
      return handle;
    },
  });
  try {
    pool.addHost(makeProfile('host-a', 0));
    pool.addHost(makeProfile('host-b', 1));
    pool.start('host-a');
    await bothReady.promise;
    await new Promise((r) => setTimeout(r, 10));
    await pool.onAppStateChange('background');
    await pool.onAppStateChange('active');
    assert.deepEqual(
      pauseCalls
        .filter((c) => c.paused)
        .map((c) => c.hostId)
        .sort(),
      ['host-a', 'host-b'],
    );
    assert.deepEqual(
      pauseCalls
        .filter((c) => !c.paused)
        .map((c) => c.hostId)
        .sort(),
      ['host-a', 'host-b'],
    );
  } finally {
    pool.stopAll();
  }

  // 4. Late-connecting handle and replaceHostHandle while already backgrounded immediately pause heartbeats.
  const latePauseCalls: Array<{ hostId: string; paused: boolean }> = [];
  const releaseLateConnect = createDeferred<void>();
  const lateConnectDone = createDeferred<void>();
  const bgPool = createMultiHostPool({
    workspaceCache: new WorkspaceFrameCache(createMemoryKv()),
    staggerMs: 0,
    connectHost: async (profile, mode) => {
      await releaseLateConnect.promise;
      const handle: HostPoolConnectionHandle = {
        mode,
        route: 'relay',
        setHeartbeatPaused(paused) {
          latePauseCalls.push({ hostId: profile.hostId, paused });
        },
        promoteToFull: async () => {},
        demoteToPresence: async () => {},
        close: () => {},
      };
      lateConnectDone.resolve();
      return handle;
    },
  });
  try {
    bgPool.addHost(makeProfile('host-late', 0));
    bgPool.start('host-late');
    await bgPool.onAppStateChange('background');
    releaseLateConnect.resolve();
    await lateConnectDone.promise;
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(latePauseCalls, [{ hostId: 'host-late', paused: true }]);

    const upgradedPauseCalls: boolean[] = [];
    bgPool.replaceHostHandle('host-late', {
      mode: 'full',
      route: 'lan',
      setHeartbeatPaused(paused) {
        upgradedPauseCalls.push(paused);
      },
      promoteToFull: async () => {},
      demoteToPresence: async () => {},
      close: () => {},
    });
    assert.deepEqual(upgradedPauseCalls, [true]);
  } finally {
    bgPool.stopAll();
  }
});

test('probeAlive resolves false immediately on socket close for relay and LAN links, and LAN fast ping/pong stays hidden from onFrame', async () => {
  // Relay immediate close resolution.
  const relaySock = createControlledSocket();
  const relayPromise = createRelayTransportLink({
    relayUrl: 'https://relay.tidehand.app',
    relayToken: 'tok-probe',
    hostId: 'host-probe',
    heartbeatIntervalMs: 0,
    createSocket: () => relaySock.ws,
  });
  setTimeout(() => {
    relaySock.open();
    relaySock.receive(JSON.stringify({ v: 1, kind: 'registered', payload: { hostOnline: true } }));
  }, 5);
  const relayLink = await relayPromise;
  const relayStart = Date.now();
  setTimeout(() => relaySock.drop(1006, 'frozen_wake_eof'), 10);
  const relayAlive = await relayLink.probeAlive(5_000);
  assert.equal(relayAlive, false);
  assert.ok(Date.now() - relayStart < 500, 'relay probeAlive must resolve immediately when socket closes');

  // LAN fast ping/pong probe + hidden pong frame.
  const lanSock = createControlledSocket();
  const lanPromise = createLanTransportLink({
    lanHint: '198.51.100.21:49218',
    heartbeatIntervalMs: 0,
    createSocket: () => lanSock.ws,
  });
  setTimeout(() => lanSock.open(), 5);
  const lanLink = await lanPromise;
  const frames: string[] = [];
  lanLink.onFrame((f) => frames.push(f));
  assert.equal(lanLink.supportsFastProbe, false);
  const fastProbePromise = lanLink.probeAlive(1_000);
  assert.equal(lanSock.sent.at(-1), '{"kind":"ping"}');
  lanSock.receive('{"kind":"pong"}');
  assert.equal(await fastProbePromise, true);
  assert.equal(lanLink.supportsFastProbe, true);
  assert.deepEqual(frames, []);

  // LAN immediate close resolution.
  const lanStart = Date.now();
  setTimeout(() => lanSock.drop(1006, 'frozen_wake_eof'), 10);
  const lanAliveAfterDrop = await lanLink.probeAlive(5_000);
  assert.equal(lanAliveAfterDrop, false);
  assert.ok(Date.now() - lanStart < 500, 'LAN probeAlive must resolve immediately when socket closes');
});

test('connectPairedHost direct LAN probeAlive uses fast pong path when supported and falls back to RPC for legacy hosts', async () => {
  const hostId = 'host-lan-probe';
  const deviceId = 'dev-lan-probe';
  const hostSeed = nodeCryptoProvider.randomBytes(32);
  const hostPubKey = nodeCryptoProvider.ed25519PublicKey(hostSeed);
  const deviceSeed = nodeCryptoProvider.randomBytes(32);
  const devicePubKeyB64 = encodeBase64Url(nodeCryptoProvider.ed25519PublicKey(deviceSeed));
  const cert = signDeviceCert(nodeCryptoProvider, hostSeed, {
    hostId,
    deviceId,
    devicePubKey: devicePubKeyB64,
    authEpoch: 1,
    issuedAt: Date.now(),
  });

  async function openSimulatedLanSession(opts: { replyLanPong: boolean; closeOnPing?: boolean }) {
    let hostSummaryCalls = 0;
    const cred = {
      hostId,
      hostName: 'LanTestHost',
      hostPubKey: encodeBase64Url(hostPubKey),
      deviceId,
      deviceSeedB64u: encodeBase64Url(deviceSeed),
      cert,
      relayUrl: '',
      relayToken: '',
      lanHint: '198.51.100.30:49218',
      pairedAt: Date.now(),
    };

    const hostHs = createHostHandshake({
      crypto: nodeCryptoProvider,
      hostId,
      hostSeed,
      hostPubKey,
      lookupDevice: (id) => (id === deviceId ? { status: 'active', authEpoch: 1 } : { status: 'not_found' }),
    });
    let verifyConfirm:
      | ((
          msg: Extract<WirePacket, { kind: 'handshake' }>['message'],
        ) => ReturnType<ReturnType<typeof createHostHandshake>['accept']>['verifyConfirm'] extends (
          m: infer _M,
        ) => infer R
          ? R
          : never)
      | undefined;
    let hostSession: ReturnType<ReturnType<typeof createHostHandshake>['accept']>['verifyConfirm'] extends (
      m: infer _M,
    ) => infer R
      ? R
      : undefined;

    const sendPacket = (ws: WebSocketLike, pkt: WirePacket) => {
      queueMicrotask(() => ws.onmessage?.({ data: JSON.stringify(pkt) }));
    };

    const session = await connectPairedHost({
      crypto: nodeCryptoProvider,
      cred,
      networkKind: 'wifi',
      forceLanOnly: true,
      createSocket: () => {
        let readyState = 0;
        const ws: WebSocketLike = {
          get readyState() {
            return readyState;
          },
          bufferedAmount: 0,
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send(data: string) {
            if (data === '{"kind":"ping"}') {
              if (opts.closeOnPing) {
                queueMicrotask(() => {
                  readyState = 3;
                  ws.onclose?.({ code: 1006, reason: 'eof_on_ping' });
                });
              } else if (opts.replyLanPong) {
                queueMicrotask(() => ws.onmessage?.({ data: '{"kind":"pong"}' }));
              }
              return;
            }
            const packet = JSON.parse(data) as WirePacket;
            if (packet.kind === 'handshake') {
              if (packet.message.kind === 'e2ee.client.init') {
                const accepted = hostHs.accept(packet.message);
                verifyConfirm = accepted.verifyConfirm as typeof verifyConfirm;
                sendPacket(ws, { kind: 'handshake', message: accepted.acceptMessage });
              } else if (packet.message.kind === 'e2ee.client.confirm' && verifyConfirm) {
                hostSession = verifyConfirm(packet.message);
              }
              return;
            }
            if (packet.kind === 'frame' && hostSession) {
              const dec = hostSession.decrypt(packet.frame);
              if (dec.message.kind === 'session.hello') {
                const readyMsg: RemoteMessage = {
                  kind: 'session.ready',
                  protocolVersion: dec.message.protocolVersion,
                  hostId,
                  hostName: 'LanTestHost',
                  hostVersion: '0.1.44',
                  allowlistHash: dec.message.allowlistHash,
                  allowlistMatched: true,
                  capabilities: [...dec.message.capabilities, 'no-redundant-ack-v1'],
                  serverTime: Date.now(),
                };
                const frame = hostSession.encrypt('control', readyMsg);
                sendPacket(ws, { kind: 'frame', frame, msgId: `control:${frame.seq}` });
              } else if (dec.message.kind === 'rpc.invoke' && dec.message.action === 'remote.hostSummary') {
                hostSummaryCalls++;
                const resMsg: RemoteMessage = {
                  kind: 'rpc.result',
                  id: dec.message.id,
                  ok: true,
                  value: { hostId, activeRuns: 0 },
                };
                const frame = hostSession.encrypt('control', resMsg);
                sendPacket(ws, { kind: 'frame', frame, msgId: `control:${frame.seq}` });
              }
            }
          },
          close(code = 1000, reason = '') {
            readyState = 3;
            ws.onclose?.({ code, reason });
          },
        };
        setTimeout(() => {
          readyState = 1;
          ws.onopen?.();
        }, 5);
        return ws;
      },
    });
    return { session, getHostSummaryCalls: () => hostSummaryCalls };
  }

  // 1. Legacy host (ignores LAN ping, answers remote.hostSummary) falls back cleanly.
  const legacy = await openSimulatedLanSession({ replyLanPong: false });
  try {
    const start = Date.now();
    assert.equal(await awaitWithDeadline(legacy.session.probeAlive(1_000)), true);
    assert.equal(legacy.getHostSummaryCalls(), 1);
    assert.ok(Date.now() - start >= 250, 'legacy host should wait for the short fast-ping window before RPC fallback');
  } finally {
    legacy.session.close();
  }

  // 2. Socket closing during fast-ping window skips RPC fallback and returns false immediately.
  const closing = await openSimulatedLanSession({ replyLanPong: false, closeOnPing: true });
  const startClose = Date.now();
  assert.equal(await closing.session.probeAlive(1_000), false);
  assert.equal(closing.getHostSummaryCalls(), 0);
  assert.ok(Date.now() - startClose < 250);

  // 3. Modern host answering LAN pong resolves immediately without invoking remote.hostSummary.
  const modern = await openSimulatedLanSession({ replyLanPong: true });
  try {
    const startModern = Date.now();
    assert.equal(await modern.session.probeAlive(1_000), true);
    assert.equal(modern.getHostSummaryCalls(), 0);
    assert.ok(Date.now() - startModern < 200);
  } finally {
    modern.session.close();
  }
});
