import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RemoteProtocolError,
  WorkspaceFrameCache,
  type KeyValueStorage,
  type RemoteRpcClient,
} from '@tidehand/remote-protocol';
import {
  classifyRelaySocketError,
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
