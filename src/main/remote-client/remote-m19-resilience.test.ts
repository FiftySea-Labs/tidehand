import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ConnectionRecoveryController, selectBestTransport, type TransportLink } from '@tidehand/remote-protocol';
import { startRelayServer } from '@tidehand/remote-relay';
import type { WebSocketFactory, WebSocketLike } from '@tidehand/remote-client';
import { HostError, type Data, type HostResponse } from '../../shared/host';
import { createHostRouter } from '../desktop/host-router';
import { createDomains } from '../domains';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import {
  createHostIdentityService,
  createRemoteAclStore,
  createRemoteEventBus,
  createRemoteGateway,
  createRemoteService,
  type SecretVault,
} from '../remote';
import {
  createDesktopRemoteClientPool,
  createDesktopRemoteClientStorage,
  createMemoryRemoteClientSecretVault,
  createNodeWebSocketFactory,
} from './index';

function makeHostVault(): SecretVault {
  const map = new Map<string, string>();
  return {
    async get(id) {
      return map.get(id);
    },
    async set(id, val) {
      map.set(id, val);
    },
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 6_000, intervalMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  assert.ok(await predicate(), `waitFor timed out after ${timeoutMs}ms`);
}

async function createRelayBackedHost(relayHttpUrl: string) {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-m19-res-host-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
  const secrets = makeHostVault();
  const aclStore = createRemoteAclStore(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root, aclStore });

  const allHandlers: Record<string, (input: Data) => unknown> = {
    ...runtime.handlers,
    ...domains.handlers,
  };

  async function invokeHostAction(action: string, input: Data = {}): Promise<HostResponse> {
    const fn = allHandlers[action];
    if (!fn) return { ok: false, error: { code: 'ACTION_UNSUPPORTED' } };
    try {
      const value = await fn(input);
      return { ok: true, value };
    } catch (error) {
      if (error instanceof HostError) {
        return { ok: false, error: { code: error.code, ...(error.details ? { details: error.details } : {}) } };
      }
      return { ok: false, error: { code: 'APPLICATION_ERROR' } };
    }
  }

  const identity = createHostIdentityService(store, secrets);
  const ensured = await identity.ensure();
  const eventBus = createRemoteEventBus({ store, aclStore });
  const gateway = createRemoteGateway({
    store,
    aclStore,
    eventBus,
    hostVersion: '0.2.0',
    stagingRoot: root,
    getHostIdentity: async () => ({ hostId: ensured.hostId, hostName: ensured.hostName }),
    isEnabled: () => true,
    invokeHostAction,
  });

  const service = createRemoteService({
    store,
    secrets,
    aclStore,
    getIdentity: () => identity.ensure(),
    gateway,
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseMdns: false,
  });

  const bot = domains.handlers['bots.save']!({
    name: 'Relay Test Bot',
    role: 'Verify relay bots.list',
    permissionPolicy: 'ask',
  }) as { id: string; name: string };

  const flow = domains.handlers['flows.save']!({
    name: 'Relay Test Flow',
    goal: 'Verify relay flows.list',
    steps: [{ id: 's1', instruction: 'Summarize status', required: true, kind: 'instruction' }],
    inputFields: [],
    output: 'Markdown summary',
    completion: 'Summary returned',
    permissionPolicy: 'ask',
  }) as { id: string; name: string };

  await service.handlers['remote.setRelayMode']!({
    relayMode: 'custom',
    customRelayUrl: relayHttpUrl,
  });
  await service.handlers['remote.setEnabled']!({ enabled: true });
  await waitFor(async () => (await service.getState()).relay.status === 'online', 5_000);

  return {
    root,
    store,
    identity: ensured,
    service,
    bot,
    flow,
    async close() {
      await service.close();
      gateway.close();
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/**
 * Wraps the real Node WebSocket factory so tests can selectively blackhole
 * outbound `forward` frames on the active relay socket (simulating a half-open
 * relay/host session where keepalive pings still succeed).
 */
function createControllableRelaySocketFactory() {
  const baseFactory = createNodeWebSocketFactory();
  let dropForwards = false;

  const factory: WebSocketFactory = (url: string): WebSocketLike => {
    const inner = baseFactory(url);
    return {
      get readyState() {
        return inner.readyState;
      },
      get bufferedAmount() {
        return inner.bufferedAmount;
      },
      get onopen() {
        return inner.onopen;
      },
      set onopen(fn) {
        inner.onopen = fn;
      },
      get onmessage() {
        return inner.onmessage;
      },
      set onmessage(fn) {
        inner.onmessage = fn;
      },
      get onerror() {
        return inner.onerror;
      },
      set onerror(fn) {
        inner.onerror = fn;
      },
      get onclose() {
        return inner.onclose;
      },
      set onclose(fn) {
        inner.onclose = fn;
      },
      send(data: string) {
        if (dropForwards && data.includes('"kind":"forward"')) {
          return;
        }
        inner.send(data);
      },
      close(code?: number, reason?: string) {
        inner.close(code, reason);
      },
    };
  };

  return {
    factory,
    setDropForwards(next: boolean) {
      dropForwards = next;
    },
  };
}

test('AC-M19-8: First pair after clientPool.start() auto-connects over Relay, fires onActiveHostOnline, and loads Bots & Flows', async () => {
  const relay = await startRelayServer({ host: '127.0.0.1', port: 0 });
  const host = await createRelayBackedHost(relay.httpUrl);
  const clientUserData = mkdtempSync(join(tmpdir(), 'tidehand-m19-firstpair-'));
  const clientVault = createMemoryRemoteClientSecretVault();
  const clientStorage = createDesktopRemoteClientStorage({ userDataDir: clientUserData, secrets: clientVault });
  const onlineNotified: string[] = [];

  const clientPool = createDesktopRemoteClientPool({
    storage: clientStorage,
    mdnsEnabled: false,
    lanTimeoutMs: 150,
    deviceName: 'Operator MacBook',
    platform: 'macos',
    onActiveHostOnline: (hostId) => onlineNotified.push(hostId),
  });
  const router = createHostRouter({
    localInvoke: async () => ({ ok: true, value: { local: true } }),
    remoteClients: clientPool,
  });

  // Match real Electron startup (`src/main/index.ts`), which calls `remoteClients.start()` with 0 paired hosts.
  clientPool.start();

  try {
    const started = (await host.service.handlers['remote.startPairing']!({})) as { pairUri: string };
    const relayOnlyUri = new URL(started.pairUri);
    relayOnlyUri.searchParams.set('l', '127.0.0.1:1');

    const pairPromise = router.invoke('remoteClients.pairWithUri', {
      pairUri: relayOnlyUri.toString(),
      alias: 'Home Mac',
    });

    await waitFor(async () => (await host.service.getState()).pendingPairings.length === 1);
    const req = (await host.service.getState()).pendingPairings[0]!;
    await host.service.handlers['remote.decidePairing']!({ requestId: req.requestId, approve: true });

    const pairRes = await pairPromise;
    assert.equal(pairRes.ok, true);

    await waitFor(() => {
      const h = clientPool.getPublicState().hosts[0];
      return Boolean(h && h.connectionState.kind === 'online' && h.route === 'relay');
    }, 6_000);

    assert.ok(onlineNotified.includes(host.identity.hostId), 'onActiveHostOnline should trigger renderer refresh');

    const [botsRes, flowsRes] = await Promise.all([
      router.invoke('bots.list', { includeArchived: true }),
      router.invoke('flows.list', { includeArchived: true }),
    ]);
    assert.equal(botsRes.ok, true);
    assert.equal(flowsRes.ok, true);
    assert.equal(
      (botsRes.value as Array<{ id: string }>).some((b) => b.id === host.bot.id),
      true,
    );
    assert.equal(
      (flowsRes.value as Array<{ id: string }>).some((f) => f.id === host.flow.id),
      true,
    );
  } finally {
    clientPool.stop();
    await host.close();
    await relay.close();
    rmSync(clientUserData, { recursive: true, force: true });
  }
});

test('AC-M19-7: Host Relay session teardown emits session.reset and Client auto-recovers bots.list & flows.list without RPC_TIMEOUT', async () => {
  const relay = await startRelayServer({ host: '127.0.0.1', port: 0 });
  const host = await createRelayBackedHost(relay.httpUrl);
  const clientUserData = mkdtempSync(join(tmpdir(), 'tidehand-m19-reset-'));
  const clientVault = createMemoryRemoteClientSecretVault();
  const clientStorage = createDesktopRemoteClientStorage({ userDataDir: clientUserData, secrets: clientVault });

  const clientPool = createDesktopRemoteClientPool({
    storage: clientStorage,
    mdnsEnabled: false,
    lanTimeoutMs: 150,
    deviceName: 'Operator Mac',
    platform: 'macos',
  });
  const router = createHostRouter({
    localInvoke: async () => ({ ok: true, value: {} }),
    remoteClients: clientPool,
  });
  clientPool.start();

  try {
    const started = (await host.service.handlers['remote.startPairing']!({})) as { pairUri: string };
    const relayOnlyUri = new URL(started.pairUri);
    relayOnlyUri.searchParams.set('l', '127.0.0.1:1');

    const pairPromise = router.invoke('remoteClients.pairWithUri', {
      pairUri: relayOnlyUri.toString(),
      alias: 'Host Mac',
    });
    await waitFor(async () => (await host.service.getState()).pendingPairings.length === 1);
    const req = (await host.service.getState()).pendingPairings[0]!;
    await host.service.handlers['remote.decidePairing']!({ requestId: req.requestId, approve: true });
    assert.equal((await pairPromise).ok, true);

    await waitFor(() => clientPool.getPublicState().hosts[0]?.connectionState.kind === 'online');
    const firstSession = clientPool.getSession(host.identity.hostId);
    assert.ok(firstSession);

    // Simulate host dropping its in-memory relay peer runner while keeping the relay WebSocket alive.
    const deviceId = (await host.service.getState()).devices[0]!.id;
    host.service.relayClient!.disconnectDevice(deviceId, 1001, 'simulated_desync');

    // Client receives `session.reset`, tears down the stale session immediately, and re-handshakes cleanly.
    await waitFor(() => {
      const current = clientPool.getSession(host.identity.hostId);
      const st = clientPool.getPublicState().hosts[0]?.connectionState.kind;
      return Boolean(current && current !== firstSession && st === 'online');
    }, 6_000);

    const [botsRes, flowsRes] = await Promise.all([
      router.invoke('bots.list', { includeArchived: true }),
      router.invoke('flows.list', { includeArchived: true }),
    ]);
    assert.equal(botsRes.ok, true);
    assert.equal(flowsRes.ok, true);
    assert.equal((botsRes.value as Array<{ id: string }>).length, 1);
    assert.equal((flowsRes.value as Array<{ id: string }>).length, 1);
  } finally {
    clientPool.stop();
    await host.close();
    await relay.close();
    rmSync(clientUserData, { recursive: true, force: true });
  }
});

test('AC-M19-9a: Startup auto-connect hanging in connecting state is immediately aborted by Switch to This Mac (<100ms)', async () => {
  const clientUserData = mkdtempSync(join(tmpdir(), 'tidehand-m19-startup-hang-'));
  const clientVault = createMemoryRemoteClientSecretVault();
  const clientStorage = createDesktopRemoteClientStorage({ userDataDir: clientUserData, secrets: clientVault });

  const hostId = 'host-hung-startup';
  const hostPubKey = Buffer.alloc(32, 0x11).toString('base64url');
  const deviceSeedB64u = Buffer.alloc(32, 0x22).toString('base64url');
  const devicePubKey = Buffer.alloc(32, 0x33).toString('base64url');
  const sig = Buffer.alloc(64, 0x44).toString('base64url');
  await clientStorage.saveCredential({
    hostId,
    hostName: 'Remote Studio Mac',
    hostPubKey,
    relayUrl: 'https://relay.tidehand.app',
    lanHint: '198.51.100.10:49218',
    deviceId: 'desk-test1234',
    deviceSeedB64u,
    cert: {
      v: 1,
      hostId,
      deviceId: 'desk-test1234',
      devicePubKey,
      authEpoch: 1,
      issuedAt: Date.now(),
      sig,
    },
    relayToken: 'th_d1.aG9zdC1odW5nLXN0YXJ0dXA.secretTokenForUnitTest12345',
    pairedAt: Date.now(),
  });
  clientStorage.saveState({
    version: 1,
    startupTarget: { mode: 'host', hostId },
    lastActiveHostId: hostId,
    hosts: [
      {
        hostId,
        alias: 'Remote Studio Mac',
        hostName: 'Remote Studio Mac',
        hostPubKey,
        relayUrl: 'https://relay.tidehand.app',
        lanHint: '198.51.100.10:49218',
        deviceId: 'desk-test1234',
        pairedAt: Date.now(),
        order: 0,
      },
    ],
  });

  let openedHangingSockets = 0;
  let closedHangingSockets = 0;
  const hangingSocketFactory: WebSocketFactory = () => {
    openedHangingSockets++;
    return {
      readyState: 0,
      bufferedAmount: 0,
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send() {},
      close() {
        closedHangingSockets++;
      },
    };
  };

  const clientPool = createDesktopRemoteClientPool({
    storage: clientStorage,
    mdnsEnabled: false,
    lanTimeoutMs: 10_000,
    connectTimeoutMs: 15_000,
    createSocket: hangingSocketFactory,
  });
  const router = createHostRouter({
    localInvoke: async (action) => ({ ok: true, value: { localHandled: action } }),
    remoteClients: clientPool,
  });

  try {
    assert.equal(clientPool.activeHostId, hostId);
    clientPool.start();

    // Confirm startup auto-connect enters `connecting` and opens the hanging transport socket.
    await waitFor(
      () => clientPool.getPublicState().hosts[0]?.connectionState.kind === 'connecting' && openedHangingSockets > 0,
      2_000,
    );

    // Offline read fallbacks during `connecting` MUST return valid object/array schemas so renderer never crashes.
    const [offlineSchedules, offlineModels, offlineBots, offlineFlows] = await Promise.all([
      router.invoke('schedules.list'),
      router.invoke('models.list'),
      router.invoke('bots.list'),
      router.invoke('flows.list'),
    ]);
    assert.equal(offlineSchedules.ok, true);
    assert.deepEqual(offlineSchedules.value, { rules: [], occurrences: [] });
    assert.equal(offlineModels.ok, true);
    assert.ok(Array.isArray((offlineModels.value as { connections?: unknown[] }).connections));
    assert.ok(Array.isArray((offlineModels.value as { models?: unknown[] }).models));
    assert.ok(Array.isArray((offlineModels.value as { routes?: unknown[] }).routes));
    assert.equal(offlineBots.ok, true);
    assert.ok(Array.isArray(offlineBots.value));
    assert.equal(offlineFlows.ok, true);
    assert.ok(Array.isArray(offlineFlows.value));

    const t0 = Date.now();
    const escaped = await router.invoke('remoteClients.selectHost', { hostId: 'local' });
    const elapsedMs = Date.now() - t0;

    assert.equal(escaped.ok, true);
    assert.ok(elapsedMs < 150, `Switch to This Mac must be instantaneous, took ${elapsedMs}ms`);
    assert.equal(clientPool.activeHostId, 'local');
    assert.equal(
      closedHangingSockets,
      openedHangingSockets,
      'Every in-flight hanging socket must be aborted on local escape',
    );

    // Local operations work immediately with zero residual remote blocking.
    const localBots = await router.invoke('bots.list');
    assert.equal(localBots.ok, true);
    assert.deepEqual(localBots.value, { localHandled: 'bots.list' });
  } finally {
    clientPool.stop();
    rmSync(clientUserData, { recursive: true, force: true });
  }
});

test('AC-M19-9b: Half-open Relay session with hanging RPCs never blocks Switch to This Mac and immediately cancels pending RPCs', async () => {
  const relay = await startRelayServer({ host: '127.0.0.1', port: 0 });
  const host = await createRelayBackedHost(relay.httpUrl);
  const clientUserData = mkdtempSync(join(tmpdir(), 'tidehand-m19-halfopen-'));
  const clientVault = createMemoryRemoteClientSecretVault();
  const clientStorage = createDesktopRemoteClientStorage({ userDataDir: clientUserData, secrets: clientVault });
  const controllable = createControllableRelaySocketFactory();

  const clientPool = createDesktopRemoteClientPool({
    storage: clientStorage,
    mdnsEnabled: false,
    lanTimeoutMs: 150,
    createSocket: controllable.factory,
  });
  const router = createHostRouter({
    localInvoke: async (action) => ({ ok: true, value: { localFallback: action } }),
    remoteClients: clientPool,
  });
  clientPool.start();

  try {
    const started = (await host.service.handlers['remote.startPairing']!({})) as { pairUri: string };
    const relayOnlyUri = new URL(started.pairUri);
    relayOnlyUri.searchParams.set('l', '127.0.0.1:1');

    const pairPromise = router.invoke('remoteClients.pairWithUri', {
      pairUri: relayOnlyUri.toString(),
      alias: 'Half-Open Mac',
    });
    await waitFor(async () => (await host.service.getState()).pendingPairings.length === 1);
    const req = (await host.service.getState()).pendingPairings[0]!;
    await host.service.handlers['remote.decidePairing']!({ requestId: req.requestId, approve: true });
    assert.equal((await pairPromise).ok, true);

    await waitFor(() => clientPool.getPublicState().hosts[0]?.connectionState.kind === 'online');

    // Blackhole outbound `forward` frames: session looks online, but every RPC (bots.list, flows.list, unsubscribe) hangs.
    controllable.setDropForwards(true);

    const pendingBots = router.invoke('bots.list');
    const pendingFlows = router.invoke('flows.list');

    // Escape back to local MUST NOT block 20s awaiting demoteToPresence's unsubscribe/subscribe RPCs.
    const t0 = Date.now();
    const switchRes = await router.invoke('remoteClients.selectHost', { hostId: 'local' });
    const elapsedMs = Date.now() - t0;

    assert.equal(switchRes.ok, true);
    assert.ok(elapsedMs < 150, `selectHost('local') blocked for ${elapsedMs}ms on half-open session`);
    assert.equal(clientPool.activeHostId, 'local');

    // In-flight remote RPCs settle promptly with RPC_CANCELLED instead of waiting 12s for RPC_TIMEOUT.
    const [botsCancelled, flowsCancelled] = await Promise.all([pendingBots, pendingFlows]);
    assert.equal(botsCancelled.ok, false);
    assert.equal(botsCancelled.error.code, 'RPC_CANCELLED');
    assert.equal(flowsCancelled.ok, false);
    assert.equal(flowsCancelled.error.code, 'RPC_CANCELLED');

    const localCheck = await router.invoke('bots.list');
    assert.equal(localCheck.ok, true);
    assert.deepEqual(localCheck.value, { localFallback: 'bots.list' });
  } finally {
    clientPool.stop();
    await host.close();
    await relay.close();
    rmSync(clientUserData, { recursive: true, force: true });
  }
});

test('AC-M19-7b: RPC_TIMEOUT on half-open Relay triggers responsiveness probe, tears down stale session, and auto-recovers', async () => {
  const relay = await startRelayServer({ host: '127.0.0.1', port: 0 });
  const host = await createRelayBackedHost(relay.httpUrl);
  const clientUserData = mkdtempSync(join(tmpdir(), 'tidehand-m19-probe-'));
  const clientVault = createMemoryRemoteClientSecretVault();
  const clientStorage = createDesktopRemoteClientStorage({ userDataDir: clientUserData, secrets: clientVault });
  const controllable = createControllableRelaySocketFactory();

  const clientPool = createDesktopRemoteClientPool({
    storage: clientStorage,
    mdnsEnabled: false,
    lanTimeoutMs: 150,
    responsivenessProbeTimeoutMs: 200,
    createSocket: controllable.factory,
  });
  const router = createHostRouter({
    localInvoke: async () => ({ ok: true, value: {} }),
    remoteClients: clientPool,
  });
  clientPool.start();

  try {
    const started = (await host.service.handlers['remote.startPairing']!({})) as { pairUri: string };
    const relayOnlyUri = new URL(started.pairUri);
    relayOnlyUri.searchParams.set('l', '127.0.0.1:1');

    const pairPromise = router.invoke('remoteClients.pairWithUri', {
      pairUri: relayOnlyUri.toString(),
      alias: 'Probe Recovery Mac',
    });
    await waitFor(async () => (await host.service.getState()).pendingPairings.length === 1);
    const req = (await host.service.getState()).pendingPairings[0]!;
    await host.service.handlers['remote.decidePairing']!({ requestId: req.requestId, approve: true });
    assert.equal((await pairPromise).ok, true);

    await waitFor(() => clientPool.getPublicState().hosts[0]?.connectionState.kind === 'online');
    const firstSession = clientPool.getSession(host.identity.hostId);
    assert.ok(firstSession);

    // Blackhole outbound `forward` frames on the current relay socket, then trigger an RPC_TIMEOUT.
    controllable.setDropForwards(true);
    await assert.rejects(() => firstSession.rpc.invoke('bots.list', {}, 150), /RPC_TIMEOUT/);

    // The single-flight responsiveness probe (`remote.hostSummary`) times out after 200ms and tears down `firstSession`.
    await waitFor(() => clientPool.getSession(host.identity.hostId) !== firstSession, 2_000);

    // Lift the network blackhole: recovery controller automatically re-handshakes a fresh Relay session.
    controllable.setDropForwards(false);
    await waitFor(() => {
      const current = clientPool.getSession(host.identity.hostId);
      const st = clientPool.getPublicState().hosts[0]?.connectionState.kind;
      return Boolean(current && current !== firstSession && st === 'online');
    }, 6_000);

    const [botsRes, flowsRes] = await Promise.all([
      router.invoke('bots.list', { includeArchived: true }),
      router.invoke('flows.list', { includeArchived: true }),
    ]);
    assert.equal(botsRes.ok, true);
    assert.equal(flowsRes.ok, true);
    assert.equal((botsRes.value as Array<{ id: string }>).length, 1);
    assert.equal((flowsRes.value as Array<{ id: string }>).length, 1);
  } finally {
    clientPool.stop();
    await host.close();
    await relay.close();
    rmSync(clientUserData, { recursive: true, force: true });
  }
});

test('AC-M19-7b & recovery abort: ConnectionRecoveryController.stop() and selectBestTransport abort in-flight attempts immediately', async () => {
  // 1. selectBestTransport outer AbortSignal cancels all in-flight attempts immediately.
  const outer = new AbortController();
  let lanAborted = false;
  let relayAborted = false;
  const racePromise = selectBestTransport({
    preferLan: true,
    lanTimeoutMs: 5_000,
    lanHeadStartMs: 10,
    signal: outer.signal,
    connectLan: (sig) =>
      new Promise<TransportLink>((_resolve, reject) => {
        sig.addEventListener('abort', () => {
          lanAborted = true;
          reject(new Error('aborted'));
        });
      }),
    connectRelay: (sig) =>
      new Promise<TransportLink>((_resolve, reject) => {
        sig.addEventListener('abort', () => {
          relayAborted = true;
          reject(new Error('aborted'));
        });
      }),
  });
  await new Promise((r) => setTimeout(r, 30));
  outer.abort();
  await assert.rejects(() => racePromise, /TRANSPORT_ABORTED/);
  assert.equal(lanAborted, true);
  assert.equal(relayAborted, true);

  // 2. ConnectionRecoveryController.stop() aborts in-flight connect and allows immediate restart.
  let firstAborted = false;
  let attempts = 0;
  const ctrl = new ConnectionRecoveryController({
    connect: (_reason, signal) => {
      attempts++;
      if (attempts === 1) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            firstAborted = true;
            reject(new Error('TRANSPORT_ABORTED'));
          });
        });
      }
      return Promise.resolve({ route: 'relay' });
    },
    disconnect: () => {},
  });

  ctrl.start();
  assert.equal(ctrl.currentState.kind, 'connecting');
  ctrl.stop();
  assert.equal(firstAborted, true);
  assert.equal(ctrl.currentState.kind, 'unpaired');

  ctrl.start();
  await waitFor(() => ctrl.currentState.kind === 'online', 1_000);
  assert.equal(attempts, 2);
});
