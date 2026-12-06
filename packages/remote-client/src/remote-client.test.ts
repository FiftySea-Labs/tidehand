import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RemoteProtocolError,
  WorkspaceFrameCache,
  type KeyValueStorage,
  type RemoteRpcClient,
} from '@tidehand/remote-protocol';
import {
  createMultiHostPool,
  invokeRemoteMutationSafe,
  reconcileReconnectedHost,
  REMOTE_RESULT_UNKNOWN_CODE,
  RemoteRevisionGate,
  type HostPoolConnectionHandle,
  type HostPoolProfile,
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

test('createMultiHostPool switches active host between full and presence modes and cleans up cleanly', async () => {
  const promoted: string[] = [];
  const demoted: string[] = [];
  const closed: string[] = [];
  const connectedModes = new Map<string, string>();

  const pool = createMultiHostPool({
    workspaceCache: new WorkspaceFrameCache(createMemoryKv()),
    staggerMs: 0,
    connectHost: async (profile, mode) => {
      connectedModes.set(profile.hostId, mode);
      const handle: HostPoolConnectionHandle = {
        mode,
        route: 'lan',
        probeAlive: async () => true,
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
      return handle;
    },
  });

  try {
    pool.addHost(makeProfile('mac-a', 0));
    pool.addHost(makeProfile('mac-b', 1));
    pool.start();

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(connectedModes.get('mac-a'), 'full');
    assert.equal(connectedModes.get('mac-b'), 'presence');

    await pool.switchActiveHost('mac-b');
    assert.equal(demoted.includes('mac-a'), true);
    assert.equal(promoted.includes('mac-b'), true);
    assert.equal(pool.activeHostId, 'mac-b');
  } finally {
    pool.stopAll();
  }

  assert.equal(closed.includes('mac-a'), true);
  assert.equal(closed.includes('mac-b'), true);
});
