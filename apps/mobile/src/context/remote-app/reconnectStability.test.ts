import assert from 'node:assert/strict';
import test from 'node:test';
import { APP_BACKGROUND_KEEP_MS, WorkspaceFrameCache } from '@tidehand/remote-protocol';
import { resolveSessionContextSyncPlan } from '../../features/bots/bot-chat-helpers';
import { createMultiHostPool, type HostPoolProfile } from '../../features/hosts/hostPool';
import { createHostAccessRevisionTracker, detachActiveHostConnection, tryLoadFirstBotSnapshot } from './helpers';

function createMemoryCache(): WorkspaceFrameCache {
  const kv = new Map<string, string>();
  return new WorkspaceFrameCache({
    getItem: (k) => kv.get(k) ?? null,
    setItem: (k, v) => {
      kv.set(k, v);
    },
    removeItem: (k) => {
      kv.delete(k);
    },
  });
}

test('createMultiHostPool does not enter reconnect oscillation when handle.close synchronously reports host closed during foreground/network rebuilds', async () => {
  const wall = 1_760_000_000_000;
  let mono = 10_000;
  let connectCount = 0;
  const activeTimers = new Set<object>();
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;

  (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
    fn: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (typeof delay === 'number' && delay >= 500) {
      const token = { unref() {} };
      activeTimers.add(token);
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
    let pool!: ReturnType<typeof createMultiHostPool>;
    pool = createMultiHostPool({
      workspaceCache: createMemoryCache(),
      now: () => wall,
      monotonicNow: () => mono,
      staggerMs: 50,
      connectHost: async (profile, mode) => {
        connectCount++;
        return {
          mode,
          route: 'lan',
          endpoint: '198.51.100.10:49218',
          probeAlive: async () => false,
          promoteToFull: async () => {},
          demoteToPresence: async () => {},
          close: (reason) => {
            // Reproduces RemoteRpcClient.close() synchronously invoking onClosed -> reportHostClosed.
            pool.reportHostClosed(profile.hostId, 1000, reason ?? 'pool_close');
          },
        };
      },
    });

    const profile: HostPoolProfile = {
      hostId: 'host-lan-1',
      alias: 'TideHome',
      hostPubKey: 'pk-lan-1',
      relayUrl: 'https://relay.tidehand.app',
      lanHint: '198.51.100.10:49218',
      order: 0,
    };
    pool.addHost(profile);
    pool.start(profile.hostId);
    await new Promise((r) => origSetTimeout(r, 15));
    assert.equal(connectCount, 1);
    assert.equal(pool.getSnapshot()[0]?.connectionState.kind, 'online');
    assert.equal(activeTimers.size, 0);

    // 1. Background -> long away -> foreground rebuild.
    await pool.onAppStateChange('background');
    mono += APP_BACKGROUND_KEEP_MS + 5_000;
    await pool.onAppStateChange('active');
    await new Promise((r) => origSetTimeout(r, 15));
    assert.equal(connectCount, 2);
    assert.equal(pool.getSnapshot()[0]?.connectionState.kind, 'online');
    assert.equal(activeTimers.size, 0, 'foreground rebuild must not leave an orphan retry timer');

    // 2. Wi-Fi -> Cellular -> Wi-Fi transitions.
    await pool.onNetworkChange('cellular');
    await pool.onNetworkChange('wifi');
    await new Promise((r) => origSetTimeout(r, 15));
    assert.equal(connectCount, 4);
    assert.equal(pool.getSnapshot()[0]?.connectionState.kind, 'online');
    assert.equal(activeTimers.size, 0, 'network switch rebuild must not leave an orphan retry timer');

    // 3. Genuine unexpected transport close still transitions to reconnecting and schedules retry.
    pool.reportHostClosed(profile.hostId, 1006, 'eof');
    assert.equal(pool.getSnapshot()[0]?.connectionState.kind, 'reconnecting');
    assert.equal(activeTimers.size, 1);

    pool.stopAll();
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
});

test('AC-M15-7: detachActiveHostConnection suppresses synchronous onClosed reporting on intentional teardown while invalidating caches', () => {
  const revisions = createHostAccessRevisionTracker();
  const catalogCache = revisions.createCatalogCache<{ ok: boolean }>();
  const revBefore = revisions.markActive('host-1');
  assert.equal(catalogCache.set('host-1', { ok: true }, revBefore), true);
  assert.deepEqual(catalogCache.get('host-1'), { ok: true });

  const connectionsByHost = new Map<string, { close(code?: number, reason?: string): void }>();
  const reportedCloses: Array<{ code: number; reason: string }> = [];
  const rawCloses: Array<{ code?: number; reason?: string }> = [];

  const conn = {
    close(code?: number, reason?: string) {
      rawCloses.push({ code, reason });
      // Mirrors useMultiHostPool onClosed guard: only reports if `conn` is still the active entry.
      if (connectionsByHost.get('host-1') === conn) {
        connectionsByHost.delete('host-1');
        reportedCloses.push({ code: code ?? 1000, reason: reason ?? '' });
      }
    },
  };
  connectionsByHost.set('host-1', conn);

  // Detaching with mismatched expectedConn is a safe no-op.
  const otherConn = { close() {} };
  assert.equal(
    detachActiveHostConnection({
      hostId: 'host-1',
      connectionsByHost,
      expectedConn: otherConn,
      hostAccessRevisions: revisions,
      modelCatalogCache: catalogCache,
      reason: 'stale_close',
    }),
    false,
  );
  assert.equal(connectionsByHost.get('host-1'), conn);

  // Detaching the active connection removes it BEFORE close(), preventing spurious reportHostClosed.
  assert.equal(
    detachActiveHostConnection({
      hostId: 'host-1',
      connectionsByHost,
      expectedConn: conn,
      hostAccessRevisions: revisions,
      modelCatalogCache: catalogCache,
      reason: 'foreground_rebuild',
    }),
    true,
  );
  assert.equal(connectionsByHost.has('host-1'), false);
  assert.deepEqual(rawCloses, [{ code: 1000, reason: 'foreground_rebuild' }]);
  assert.equal(reportedCloses.length, 0);
  assert.equal(catalogCache.get('host-1'), undefined);
  assert.notEqual(revisions.getRevision('host-1'), revBefore);

  // By contrast, a genuine unexpected close while still tracked still reports to the pool.
  const conn2 = {
    close(code?: number, reason?: string) {
      if (connectionsByHost.get('host-1') === conn2) {
        connectionsByHost.delete('host-1');
        reportedCloses.push({ code: code ?? 1006, reason: reason ?? '' });
      }
    },
  };
  connectionsByHost.set('host-1', conn2);
  conn2.close(1006, 'eof');
  assert.deepEqual(reportedCloses, [{ code: 1006, reason: 'eof' }]);
});

test('AC-M15-8: transient first-bot hydration failure returns null sentinel and context meter retains snapshot across brief reconnects', async () => {
  // 1. Failing first-bot hydration returns null instead of `{ sessions: [] }`, preserving existing session lists.
  const failed = await tryLoadFirstBotSnapshot(async () => {
    throw new Error('TRANSPORT_CLOSED');
  }, 'bot-1');
  assert.equal(failed, null);

  // Successful hydration preserves legitimate empty or populated session lists.
  const succeeded = await tryLoadFirstBotSnapshot(async (id) => ({ botId: id, sessions: [] as string[] }), 'bot-1');
  assert.deepEqual(succeeded, { botId: 'bot-1', sessions: [] });

  // 2. Context meter retains last known snapshot on brief reconnect on same scope,
  //    resets on scope change or revocation/unpair, and refreshes once online.
  assert.deepEqual(
    resolveSessionContextSyncPlan({ scopeChanged: false, hasTarget: true, connectionKind: 'reconnecting' }),
    { reset: false, fetch: false },
  );
  assert.deepEqual(
    resolveSessionContextSyncPlan({ scopeChanged: false, hasTarget: true, connectionKind: 'connecting' }),
    { reset: false, fetch: false },
  );
  assert.deepEqual(resolveSessionContextSyncPlan({ scopeChanged: false, hasTarget: true, connectionKind: 'online' }), {
    reset: false,
    fetch: true,
  });
  assert.deepEqual(resolveSessionContextSyncPlan({ scopeChanged: true, hasTarget: true, connectionKind: 'online' }), {
    reset: true,
    fetch: true,
  });
  assert.deepEqual(
    resolveSessionContextSyncPlan({ scopeChanged: true, hasTarget: true, connectionKind: 'reconnecting' }),
    { reset: true, fetch: false },
  );
  assert.deepEqual(resolveSessionContextSyncPlan({ scopeChanged: false, hasTarget: true, connectionKind: 'revoked' }), {
    reset: true,
    fetch: false,
  });
  assert.deepEqual(
    resolveSessionContextSyncPlan({ scopeChanged: false, hasTarget: true, connectionKind: 'unpaired' }),
    { reset: true, fetch: false },
  );
  assert.deepEqual(resolveSessionContextSyncPlan({ scopeChanged: false, hasTarget: false, connectionKind: 'online' }), {
    reset: true,
    fetch: false,
  });
});

test('AC-M15-9: createMultiHostPool recovers cleanly after background disconnect followed by iOS inactive -> active transition', async () => {
  const wall = 1_760_000_000_000;
  let mono = 30_000;
  let connectCount = 0;
  const connectReasons: string[] = [];

  const pool = createMultiHostPool({
    workspaceCache: createMemoryCache(),
    now: () => wall,
    monotonicNow: () => mono,
    staggerMs: 50,
    connectHost: async (_profile, mode, reason) => {
      connectCount++;
      connectReasons.push(reason);
      return {
        mode,
        route: 'relay',
        endpoint: 'https://relay.tidehand.app',
        probeAlive: async () => true,
        promoteToFull: async () => {},
        demoteToPresence: async () => {},
        close: () => {},
      };
    },
  });

  const profile: HostPoolProfile = {
    hostId: 'host-ios-inactive-1',
    alias: 'TideHome',
    hostPubKey: 'pk-ios-inactive-1',
    relayUrl: 'https://relay.tidehand.app',
    order: 0,
  };
  pool.addHost(profile);
  pool.start(profile.hostId);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(connectCount, 1);
  assert.equal(pool.getSnapshot()[0]?.connectionState.kind, 'online');

  await pool.onAppStateChange('background');
  pool.reportHostClosed(profile.hostId, 1006, 'eof');
  mono += 5_000;
  await pool.onAppStateChange('inactive');
  await pool.onAppStateChange('active');
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(connectCount, 2);
  assert.equal(connectReasons.at(-1), 'foreground');
  assert.equal(pool.getSnapshot()[0]?.connectionState.kind, 'online');

  pool.stopAll();
});
