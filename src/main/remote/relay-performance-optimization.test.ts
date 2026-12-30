import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import {
  APP_BACKGROUND_FAST_PROBE_MS,
  APP_BACKGROUND_KEEP_MS,
  ConnectionRecoveryController,
  createClientHandshake,
  createHostHandshake,
  encodeBase64Url,
  FOREGROUND_SOFT_PROBE_TIMEOUT_MS,
  RemoteProtocolError,
  RemoteRpcClient,
  signDeviceCert,
  type EncryptedFrame,
  type RelayEnvelope,
  type RemoteLane,
  type RemoteMessage,
  type TransportLink,
  type WirePacket,
} from '@tidehand/remote-protocol';
import { portableCompressionProvider } from '@tidehand/remote-protocol/noble';
import { nodeCompressionProvider, nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import { createRelayTransportLink } from '@tidehand/remote-client';
import type { Item, Run, Store } from '../../shared/host';
import { mapRemoteTopicEventToRendererDispatch } from '../desktop/remote-event-router';
import { downloadArtifactFromRemoteHost } from '../remote-client/transfers';
import { inferWatchedScopes, shouldRefreshForScopes } from '../../renderer/app/query-stabilizer';
import { createRemoteDeviceStore } from './devices';
import { createRemoteEventBus } from './event-bus';
import { createRemoteGateway } from './gateway';
import { projectRemoteResult } from './projector';
import {
  createRelayProxyAgent,
  parsePacProxyDirective,
  parseScutilProxyOutput,
  resolveSystemProxyForUrl,
} from './proxy-agent';
import { createRelayProxyDiagnostics } from './proxy-diagnostics';
import { createHostRelayClient } from './relay-client';
import { attachHostSessionRunner } from './session-runner';
import { createRemoteService } from './service';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const tableFor = (scope: string) => {
    let t = tables.get(scope);
    if (!t) {
      t = new Map();
      tables.set(scope, t);
    }
    return t;
  };
  return {
    get: <T extends Item>(scope: string, id: string) => tableFor(scope).get(id) as T | undefined,
    list: <T extends Item>(scope: string) => [...tableFor(scope).values()] as T[],
    put: <T extends Item>(scope: string, item: T) => {
      tableFor(scope).set(item.id, item);
      return item;
    },
    remove: (scope: string, id: string) => tableFor(scope).delete(id),
    transaction: <T>(fn: () => T) => fn(),
  };
}

function createMemoryPairLink(): {
  clientLink: TransportLink;
  hostLink: TransportLink;
  sentByClient: Array<{ lane: RemoteLane; raw: string }>;
  sentByHost: Array<{ lane: RemoteLane; raw: string }>;
} {
  const clientFrameListeners = new Set<(data: string) => void>();
  const hostFrameListeners = new Set<(data: string) => void>();
  const clientCloseListeners = new Set<(code: number, reason: string) => void>();
  const hostCloseListeners = new Set<(code: number, reason: string) => void>();
  const sentByClient: Array<{ lane: RemoteLane; raw: string }> = [];
  const sentByHost: Array<{ lane: RemoteLane; raw: string }> = [];
  let closed = false;

  const clientLink: TransportLink = {
    mode: 'relay',
    send(lane, data) {
      if (closed) return;
      sentByClient.push({ lane, raw: data });
      queueMicrotask(() => {
        if (!closed) {
          for (const fn of hostFrameListeners) fn(data);
        }
      });
    },
    bufferedAmount: () => 0,
    close(code = 1000, reason = '') {
      if (closed) return;
      closed = true;
      for (const fn of clientCloseListeners) fn(code, reason);
      for (const fn of hostCloseListeners) fn(code, reason);
    },
    onOpen: () => () => {},
    onFrame(fn) {
      clientFrameListeners.add(fn);
      return () => clientFrameListeners.delete(fn);
    },
    onDrain: () => () => {},
    onClose(fn) {
      clientCloseListeners.add(fn);
      return () => clientCloseListeners.delete(fn);
    },
  };

  const hostLink: TransportLink = {
    mode: 'relay',
    send(lane, data) {
      if (closed) return;
      sentByHost.push({ lane, raw: data });
      queueMicrotask(() => {
        if (!closed) {
          for (const fn of clientFrameListeners) fn(data);
        }
      });
    },
    bufferedAmount: () => 0,
    close(code = 1000, reason = '') {
      clientLink.close(code, reason);
    },
    onOpen: () => () => {},
    onFrame(fn) {
      hostFrameListeners.add(fn);
      return () => hostFrameListeners.delete(fn);
    },
    onDrain: () => () => {},
    onClose(fn) {
      hostCloseListeners.add(fn);
      return () => hostCloseListeners.delete(fn);
    },
  };

  return { clientLink, hostLink, sentByClient, sentByHost };
}

function makeHandshakeSessions() {
  const hostSeed = nodeCryptoProvider.randomBytes(32);
  const hostPub = nodeCryptoProvider.ed25519PublicKey(hostSeed);
  const devSeed = nodeCryptoProvider.randomBytes(32);
  const devPub = nodeCryptoProvider.ed25519PublicKey(devSeed);
  const cert = signDeviceCert(nodeCryptoProvider, hostSeed, {
    hostId: 'host-rp',
    deviceId: 'dev-rp',
    devicePubKey: encodeBase64Url(devPub),
    authEpoch: 1,
    issuedAt: Date.now(),
  });
  const clientHs = createClientHandshake({
    crypto: nodeCryptoProvider,
    hostId: 'host-rp',
    hostPubKey: hostPub,
    deviceId: 'dev-rp',
    deviceSeed: devSeed,
    cert,
  });
  const hostHs = createHostHandshake({
    crypto: nodeCryptoProvider,
    hostId: 'host-rp',
    hostSeed,
    hostPubKey: hostPub,
    lookupDevice: () => ({ status: 'active', authEpoch: 1 }),
  });
  const accepted = hostHs.accept(clientHs.initMessage);
  const completed = clientHs.complete(accepted.acceptMessage);
  const hostSession = accepted.verifyConfirm(completed.confirmMessage);
  return { clientSession: completed.session, hostSession, hostSeed, hostPub, devSeed, devPub, cert };
}

test('AC-RP-1: compress-v1 shrinks compressible payloads >75% across Node <-> fflate, skips small/random data, binds AAD, and blocks >2 MiB decompression bombs', () => {
  const { clientSession, hostSession } = makeHandshakeSessions();
  clientSession.enableCompression(portableCompressionProvider);
  hostSession.enableCompression(nodeCompressionProvider);

  // 1. Large repetitive JSON payload compresses dramatically across fflate -> node:zlib and node:zlib -> fflate.
  const largeText = 'TideHand relay performance optimization payload block.\n'.repeat(1800);
  const largeMsg: RemoteMessage = {
    kind: 'rpc.result',
    id: 'rpc-large',
    ok: true,
    value: { text: largeText, items: Array.from({ length: 40 }, (_, i) => ({ id: `r-${i}`, status: 'completed' })) },
  };
  const plainBytes = Buffer.byteLength(JSON.stringify(largeMsg), 'utf8');
  const frameH2C = hostSession.encrypt('control', largeMsg);
  assert.equal(frameH2C.z, 1);
  const wireCtBytes = Buffer.byteLength(frameH2C.ct, 'utf8');
  assert.ok(wireCtBytes < plainBytes * 0.25, `expected >75% shrinkage (plain=${plainBytes}, ct=${wireCtBytes})`);
  const decodedOnClient = clientSession.decrypt(frameH2C);
  assert.deepEqual(decodedOnClient.message, largeMsg);

  // Reverse direction: fflate -> node:zlib.
  const frameC2H = clientSession.encrypt('control', largeMsg);
  assert.equal(frameC2H.z, 1);
  assert.deepEqual(hostSession.decrypt(frameC2H).message, largeMsg);

  // 2. Small payloads (<1024B) skip compression (`z` omitted).
  const smallMsg: RemoteMessage = { kind: 'rpc.invoke', id: 'rpc-small', action: 'remote.hostSummary', input: {} };
  const smallFrame = clientSession.encrypt('control', smallMsg);
  assert.equal(smallFrame.z, undefined);
  assert.deepEqual(hostSession.decrypt(smallFrame).message, smallMsg);

  // 3. Tampering with `z` flag fails AEAD AAD authentication.
  const tampered: EncryptedFrame = { ...hostSession.encrypt('control', largeMsg), z: undefined };
  assert.throws(
    () => clientSession.decrypt(tampered),
    (err: unknown) => {
      return err instanceof RemoteProtocolError && err.code === 'E2EE_DECRYPT_FAILED';
    },
  );

  // 4. Zip bomb (>2 MiB decompressed) is rejected by BOTH Node and fflate providers.
  const bombPlain = new Uint8Array(3 * 1024 * 1024); // 3 MiB zeros compresses to ~3 KB
  const bombDeflated = nodeCompressionProvider.deflateRaw(bombPlain);
  assert.ok(bombDeflated.byteLength < 10_000);
  assert.throws(() => nodeCompressionProvider.inflateRaw(bombDeflated, 2 * 1024 * 1024));
  assert.throws(() => portableCompressionProvider.inflateRaw(bombDeflated, 2 * 1024 * 1024));

  clientSession.close();
  hostSession.close();
});

test('AC-RP-2 & AC-RP-3: no-redundant-ack-v1 eliminates wire ACKs, runs.list trims settled runs, touchDevice avoids SQLite reads, and transferPullChunk routes to bulk lane', async () => {
  const store = createMemoryStore();
  let getCallsOnDevices = 0;
  const instrumentedStore: Store = {
    ...store,
    get<T extends Item = Item>(scope: string, id: string): T | undefined {
      if (scope === 'remote_devices') getCallsOnDevices++;
      return store.get<T>(scope, id);
    },
  };

  const clock = 1_760_000_000_000;
  const devices = createRemoteDeviceStore(instrumentedStore, () => clock);
  const hostSeed = nodeCryptoProvider.randomBytes(32);
  const hostPub = nodeCryptoProvider.ed25519PublicKey(hostSeed);
  const devSeed = nodeCryptoProvider.randomBytes(32);
  const devPub = nodeCryptoProvider.ed25519PublicKey(devSeed);
  devices.admitDevice({
    deviceId: 'dev-ack',
    name: 'Test Mac',
    platform: 'macos',
    clientKind: 'desktop',
    publicKey: Buffer.from(devPub).toString('base64url'),
  });
  const cert = signDeviceCert(nodeCryptoProvider, hostSeed, {
    hostId: 'host-ack',
    deviceId: 'dev-ack',
    devicePubKey: encodeBase64Url(devPub),
    authEpoch: 1,
    issuedAt: clock,
  });

  // Seed 80 runs: 1 active + 79 settled with bulky text/reasoning/steps.
  const allRuns = Array.from({ length: 80 }, (_, idx) => ({
    id: `run-${idx}`,
    version: 1,
    status: idx === 0 ? 'running' : 'completed',
    lastSeq: 12,
    createdAt: clock - idx * 1000,
    startedAt: clock - idx * 1000,
    endedAt: idx === 0 ? undefined : clock - idx * 500,
    request: {
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      prompt: 'Prompt '.repeat(200),
    },
    text: idx === 0 ? 'Streaming live output...' : 'Bulky settled run output. '.repeat(400),
    reasoning: 'Internal chain of thought. '.repeat(250),
    steps: [{ id: 's1', name: 'tool', status: 'completed', output: 'X'.repeat(4000) }],
  }));

  let lastRunsListLimit: number | undefined;
  const gateway = createRemoteGateway({
    store: instrumentedStore,
    hostVersion: '0.2.0',
    getHostIdentity: async () => ({ hostId: 'host-ack', hostName: 'Host Ack' }),
    isEnabled: () => true,
    readArtifactBytes: () => ({
      name: 'bundle.bin',
      mimeType: 'application/octet-stream',
      bytes: Buffer.alloc(1024 * 600, 0xab), // 3 chunks at 256 KiB
    }),
    invokeHostAction: async (action, input = {}) => {
      if (action === 'runs.list') {
        lastRunsListLimit = typeof input.limit === 'number' ? input.limit : undefined;
        const lim = lastRunsListLimit ?? 300;
        return { ok: true, value: allRuns.slice(0, lim) };
      }
      return { ok: true, value: [] };
    },
    now: () => clock,
  });

  const { clientLink, hostLink, sentByClient, sentByHost } = createMemoryPairLink();
  const runner = attachHostSessionRunner({
    getIdentity: async () => ({
      hostId: 'host-ack',
      hostName: 'Host Ack',
      hostPubKey: hostPub,
      hostPubKeyB64u: Buffer.from(hostPub).toString('base64url'),
      fingerprint: 'fp',
      getSeed: async () => new Uint8Array(hostSeed),
      signCertificate: async (deviceId, devicePubKey, authEpoch, issuedAt = clock) =>
        signDeviceCert(nodeCryptoProvider, hostSeed, {
          hostId: 'host-ack',
          deviceId,
          devicePubKey,
          authEpoch,
          issuedAt,
        }),
    }),
    devices,
    gateway,
    link: hostLink,
    now: () => clock,
  });

  // Run handshake.
  const hs = createClientHandshake({
    crypto: nodeCryptoProvider,
    hostId: 'host-ack',
    hostPubKey: hostPub,
    deviceId: 'dev-ack',
    deviceSeed: devSeed,
    cert,
    now: () => clock,
  });
  const clientSession = await new Promise<ReturnType<typeof hs.complete>['session']>((resolve, reject) => {
    const off = clientLink.onFrame((raw) => {
      const pkt = JSON.parse(raw) as WirePacket;
      if (pkt.kind === 'handshake' && pkt.message.kind === 'e2ee.host.accept') {
        off();
        const done = hs.complete(pkt.message);
        clientLink.send('control', JSON.stringify({ kind: 'handshake', message: done.confirmMessage }));
        resolve(done.session);
      }
    });
    clientLink.send('control', JSON.stringify({ kind: 'handshake', message: hs.initMessage }));
    setTimeout(() => reject(new Error('HS_TIMEOUT')), 2000).unref?.();
  });

  const rpc = new RemoteRpcClient({
    session: clientSession,
    link: clientLink,
    compression: portableCompressionProvider,
    capabilities: ['compress-v1', 'no-redundant-ack-v1', 'delta-sync-v1', 'sync-v1'],
  });

  const ready = await rpc.hello();
  assert.ok(ready.capabilities.includes('compress-v1'));
  assert.ok(ready.capabilities.includes('no-redundant-ack-v1'));
  assert.equal(clientSession.isCompressionEnabled(), true);

  // Verify touchDevice memory write-throttle executes <=1 SQLite read across 50 rapid frames.
  getCallsOnDevices = 0;
  for (let i = 0; i < 50; i++) {
    devices.touchDevice('dev-ack');
  }
  assert.ok(getCallsOnDevices <= 1, `touchDevice should avoid per-frame SQLite reads (got ${getCallsOnDevices})`);

  sentByClient.length = 0;
  sentByHost.length = 0;

  // Send 20 RPCs and assert ZERO `kind: 'ack'` packets in either direction.
  for (let i = 0; i < 20; i++) {
    await rpc.invoke('remote.hostSummary', {});
  }
  const clientAcks = sentByClient.filter((p) => (JSON.parse(p.raw) as WirePacket).kind === 'ack');
  const hostAcks = sentByHost.filter((p) => (JSON.parse(p.raw) as WirePacket).kind === 'ack');
  assert.equal(clientAcks.length, 0, 'Client should emit 0 redundant ACKs with no-redundant-ack-v1');
  assert.equal(hostAcks.length, 0, 'Host should emit 0 redundant ACKs with no-redundant-ack-v1');

  // Verify runs.list defaults to limit=60 and projects settled runs compactly.
  const projectedRuns = await rpc.invoke<Array<Record<string, unknown>>>('runs.list', {});
  assert.equal(lastRunsListLimit, 60);
  assert.equal(projectedRuns.length, 60);
  const activeRun = projectedRuns[0]!;
  const settledRun = projectedRuns[1]!;
  assert.equal(activeRun.status, 'running');
  assert.equal(activeRun.text, 'Streaming live output...');
  assert.ok(Array.isArray(activeRun.steps));
  assert.equal(settledRun.status, 'completed');
  assert.ok(String(settledRun.text).length <= 401);
  assert.equal(settledRun.reasoning, undefined);
  assert.equal(settledRun.steps, undefined);
  const rawRunsBytes = Buffer.byteLength(JSON.stringify(allRuns.slice(0, 60)), 'utf8');
  const projectedBytes = Buffer.byteLength(JSON.stringify(projectedRuns), 'utf8');
  assert.ok(
    projectedBytes < rawRunsBytes * 0.1,
    `Expected >90% runs.list reduction (raw=${rawRunsBytes}, proj=${projectedBytes})`,
  );

  // Verify transferPullChunk responses travel on the `bulk` lane and download concurrently.
  sentByHost.length = 0;
  const downloaded = await downloadArtifactFromRemoteHost(rpc, { runId: 'run-1', artifactId: 'art-1' });
  assert.equal(downloaded.bytes.byteLength, 1024 * 600);
  const bulkHostFrames = sentByHost.filter((f) => f.lane === 'bulk');
  assert.equal(bulkHostFrames.length, 3, 'All 3 transferPullChunk replies should be routed to the bulk lane');

  rpc.close();
  runner.close();
  gateway.close();
});

test('AC-RP-4: desktop remote topic router routes streaming events to runtime channel with zero query refetches and keeps remoteClients scoped', () => {
  const deltaDispatch = mapRemoteTopicEventToRendererDispatch('host-1', {
    topic: 'run:r1',
    seq: 5,
    type: 'run.delta',
    payload: { runId: 'r1', text: 'hello' },
  });
  assert.equal(deltaDispatch.scopes, undefined);
  assert.equal(deltaDispatch.runtime?.kind, 'remote_run_event');
  assert.equal(shouldRefreshForScopes(inferWatchedScopes('runs.list'), { runtime: deltaDispatch.runtime }), false);
  assert.equal(shouldRefreshForScopes(inferWatchedScopes('bots.list'), { runtime: deltaDispatch.runtime }), false);

  // `remoteClients.getState` change scopes only refresh `remoteClients.*`, never `runs.list` or `bots.list`.
  const clientScope = { scopes: ['remote_clients'] };
  assert.equal(shouldRefreshForScopes(inferWatchedScopes('remoteClients.getState'), clientScope), true);
  assert.equal(shouldRefreshForScopes(inferWatchedScopes('runs.list'), clientScope), false);
  assert.equal(shouldRefreshForScopes(inferWatchedScopes('bots.list'), clientScope), false);
  assert.equal(shouldRefreshForScopes(inferWatchedScopes('conversations.page'), clientScope), false);

  // `run.settled` only refreshes conversation/run scopes, not `flows.list` or `models.list`.
  const settledDispatch = mapRemoteTopicEventToRendererDispatch('host-1', {
    topic: 'run:r1',
    seq: 9,
    type: 'run.settled',
    payload: { runId: 'r1' },
  });
  assert.equal(shouldRefreshForScopes(inferWatchedScopes('runs.list'), { scopes: settledDispatch.scopes }), true);
  assert.equal(
    shouldRefreshForScopes(inferWatchedScopes('conversations.page'), { scopes: settledDispatch.scopes }),
    true,
  );
  assert.equal(shouldRefreshForScopes(inferWatchedScopes('flows.list'), { scopes: settledDispatch.scopes }), false);
  assert.equal(shouldRefreshForScopes(inferWatchedScopes('models.list'), { scopes: settledDispatch.scopes }), false);
});

test('AC-RP-5: conversations.openBot composite RPC, conversations.page ETag 304, and implicit run:<runId> subscription on write', async () => {
  const store = createMemoryStore();
  let pageMessages = [{ id: 'm1', seq: 1, role: 'user', text: 'hello', createdAt: 100 }];
  const emittedEvents: RemoteMessage[] = [];
  const eventBus = createRemoteEventBus({ store });

  const gateway = createRemoteGateway({
    store,
    eventBus,
    hostVersion: '0.2.0',
    getHostIdentity: async () => ({ hostId: 'host-delta', hostName: 'Host Delta' }),
    isEnabled: () => true,
    invokeHostAction: async (action, input = {}) => {
      if (action === 'conversations.list') {
        return { ok: true, value: [{ id: 's1', botId: input.botId, title: 'Main Chat', updatedAt: 100 }] };
      }
      if (action === 'conversations.page') {
        return { ok: true, value: { items: pageMessages, hasMore: false } };
      }
      if (action === 'runs.list') {
        return { ok: true, value: [] };
      }
      if (action === 'turnChanges.list' || action === 'controlActions.list') {
        return { ok: true, value: [] };
      }
      if (action === 'conversations.send') {
        return { ok: true, value: { runId: 'run-auto-1', messageId: 'm2' } };
      }
      return { ok: true, value: {} };
    },
  });

  const device = {
    deviceId: 'dev-delta',
    deviceName: 'Phone',
    platform: 'ios',
    clientKind: 'mobile' as const,
    principalId: 'owner',
    transportMode: 'relay' as const,
    capabilities: new Set(['delta-sync-v1', 'sync-v1']),
  };
  eventBus.registerSink(device.deviceId, (ev) => emittedEvents.push(ev), 'relay');

  // 1. Single composite openBot RPC returns sessions + page + etag and auto-subscribes bot:<id>:sessions.
  const opened = await gateway.dispatchInvoke(device, 'conversations.openBot', { botId: 'bot-1' });
  assert.equal(opened.ok, true);
  const val = opened.value as {
    sessions: unknown[];
    activeSessionId: string;
    etag: string;
    page: { items: unknown[] };
  };
  assert.equal(val.sessions.length, 1);
  assert.equal(val.activeSessionId, 's1');
  assert.equal(val.page.items.length, 1);
  assert.ok(typeof val.etag === 'string' && val.etag.length >= 8);
  assert.equal(eventBus.subscriberCount('bot:bot-1:sessions'), 1);

  // 2. conversations.page with matching ifNoneMatch returns unchanged:true (304).
  const notModified = await gateway.dispatchInvoke(device, 'conversations.page', {
    botId: 'bot-1',
    sessionId: 's1',
    ifNoneMatch: val.etag,
  });
  assert.equal(notModified.ok, true);
  assert.deepEqual(notModified.value, { unchanged: true, etag: val.etag });

  // After a new message arrives, ETag changes and full page returns.
  pageMessages = [...pageMessages, { id: 'm2', seq: 2, role: 'assistant', text: 'world', createdAt: 200 }];
  const modified = await gateway.dispatchInvoke(device, 'conversations.page', {
    botId: 'bot-1',
    sessionId: 's1',
    ifNoneMatch: val.etag,
  });
  assert.equal(modified.ok, true);
  const modVal = modified.value as { items: unknown[]; etag: string };
  assert.equal(modVal.items.length, 2);
  assert.notEqual(modVal.etag, val.etag);

  // 3. conversations.send implicitly subscribes `run:run-auto-1` without an extra subscribe RTT.
  const sent = await gateway.dispatchInvoke(device, 'conversations.send', {
    botId: 'bot-1',
    sessionId: 's1',
    text: 'ping',
    requestId: 'req-1',
  });
  assert.equal(sent.ok, true);
  assert.equal(eventBus.subscriberCount('run:run-auto-1'), 1);

  eventBus.emitRunEvent('run-auto-1', 1, 'delta', { text: 'streamed' });
  await new Promise((r) => setTimeout(r, 140));
  assert.ok(emittedEvents.some((ev) => ev.kind === 'topic.event' && ev.topic === 'run:run-auto-1'));

  gateway.close();
});

test('AC-RP-6: client relay-link preserves link across PEER_OFFLINE grace window and host relay-client tears down stale peer on PEER_OFFLINE', async () => {
  // Part A: Client relay-link receives PEER_OFFLINE before presence offline -> stays open during grace and recovers on presence online.
  let serverSocket: import('ws').WebSocket | undefined;
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const addr = wss.address() as { port: number };
  wss.on('connection', (ws) => {
    serverSocket = ws;
    ws.send(JSON.stringify({ v: 1, kind: 'registered', payload: { hostOnline: true } } satisfies RelayEnvelope));
  });

  try {
    let closed = false;
    let recoveredCount = 0;
    const link = await createRelayTransportLink({
      relayUrl: `http://127.0.0.1:${addr.port}`,
      relayToken: 'tok-1',
      hostId: 'host-1',
      hostOfflineGraceMs: 400,
      onHostRecovered: () => {
        recoveredCount++;
      },
    });
    link.onClose(() => {
      closed = true;
    });

    serverSocket!.send(
      JSON.stringify({ v: 1, kind: 'error', payload: { code: 'PEER_OFFLINE' } } satisfies RelayEnvelope),
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(closed, false, 'Client relay link should stay alive during PEER_OFFLINE grace window');

    serverSocket!.send(
      JSON.stringify({
        v: 1,
        kind: 'presence',
        payload: { peerId: 'host-1', online: true },
      } satisfies RelayEnvelope),
    );
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(closed, false);
    assert.equal(recoveredCount, 1);

    link.close();
  } finally {
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }

  // Part B: Host relay-client immediately closes stale peer runner upon PEER_OFFLINE error envelope.
  let hostServerSocket: import('ws').WebSocket | undefined;
  const wssHost = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wssHost.once('listening', () => resolve()));
  const hostAddr = wssHost.address() as { port: number };
  wssHost.on('connection', (ws) => {
    hostServerSocket = ws;
  });

  const store = createMemoryStore();
  const devices = createRemoteDeviceStore(store);
  const hostSeed = nodeCryptoProvider.randomBytes(32);
  const hostPub = nodeCryptoProvider.ed25519PublicKey(hostSeed);
  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.2.0',
    getHostIdentity: async () => ({ hostId: 'host-storm', hostName: 'Host Storm' }),
    isEnabled: () => true,
    invokeHostAction: async () => ({ ok: true, value: [] }),
  });

  let connChanges = 0;
  const hostRelay = createHostRelayClient({
    relayHttpUrl: `http://127.0.0.1:${hostAddr.port}`,
    relayWsUrl: `ws://127.0.0.1:${hostAddr.port}/v1/ws`,
    hostToken: 'htok',
    getIdentity: async () => ({
      hostId: 'host-storm',
      hostName: 'Host Storm',
      hostPubKey: hostPub,
      hostPubKeyB64u: Buffer.from(hostPub).toString('base64url'),
      fingerprint: 'fp',
      getSeed: async () => new Uint8Array(hostSeed),
      signCertificate: async (deviceId, devicePubKey, authEpoch, issuedAt = Date.now()) =>
        signDeviceCert(nodeCryptoProvider, hostSeed, {
          hostId: 'host-storm',
          deviceId,
          devicePubKey,
          authEpoch,
          issuedAt,
        }),
    }),
    devices,
    gateway,
    onConnectionChange: () => {
      connChanges++;
    },
  });
  hostRelay.start();
  await hostRelay.waitOnline(2_000);

  // Inject an inbound frame to create a peerRunner, then simulate PEER_OFFLINE error from Relay.
  hostServerSocket!.send(
    JSON.stringify({
      v: 1,
      kind: 'forward',
      from: 'stale-peer-1',
      ciphertext: JSON.stringify({ kind: 'ack', ackSeq: 1, lane: 'control' }),
    } satisfies RelayEnvelope),
  );
  await new Promise((r) => setTimeout(r, 40));
  hostServerSocket!.send(
    JSON.stringify({
      v: 1,
      kind: 'error',
      to: 'stale-peer-1',
      payload: { code: 'PEER_OFFLINE' },
    } satisfies RelayEnvelope),
  );
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(connChanges >= 1, 'PEER_OFFLINE should close stale peer runner and notify connection change');

  hostRelay.close();
  gateway.close();
  await new Promise<void>((resolve) => wssHost.close(() => resolve()));
});

test('AC-RP-7: system proxy parsing, HTTP CONNECT tunnel agent, diagnostics, relayProxyMode setting, and mobile 25s-120s soft background probe', async () => {
  // 1. Parse macOS scutil --proxy and PAC directives.
  const scutilSample = `
<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : *.local
    2 : intranet.corp
  }
  HTTPEnable : 1
  HTTPPort : 7897
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7897
  HTTPSProxy : 127.0.0.1
}`;
  const parsed = parseScutilProxyOutput(scutilSample);
  assert.equal(parsed.httpsProxy, 'http://127.0.0.1:7897/');
  assert.equal(parsed.httpProxy, 'http://127.0.0.1:7897/');
  assert.deepEqual(parsed.exceptions, ['127.0.0.1', '*.local', 'intranet.corp']);

  assert.equal(parsePacProxyDirective('PROXY 127.0.0.1:7897; DIRECT'), 'http://127.0.0.1:7897/');
  assert.equal(parsePacProxyDirective('DIRECT'), undefined);

  // Public relay resolves system proxy; private LAN and exception hosts always bypass proxy.
  assert.equal(
    await resolveSystemProxyForUrl('wss://relay.tidehand.app/v1/ws', { env: {}, scutilOutput: scutilSample }),
    'http://127.0.0.1:7897/',
  );
  assert.equal(
    await resolveSystemProxyForUrl('ws://192.168.1.50:49218/ws', { env: {}, scutilOutput: scutilSample }),
    undefined,
  );
  assert.equal(
    await resolveSystemProxyForUrl('wss://intranet.corp/v1/ws', { env: {}, scutilOutput: scutilSample }),
    undefined,
  );

  // 2. Real WebSocket connection over HttpConnectTunnelAgent through a local HTTP CONNECT proxy.
  const targetWss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => targetWss.once('listening', () => resolve()));
  const targetPort = (targetWss.address() as { port: number }).port;
  targetWss.on('connection', (ws) => {
    ws.send('hello-via-connect-proxy');
  });

  let connectRequests = 0;
  const proxyServer = http.createServer();
  proxyServer.on('connect', (req, clientSocket, head) => {
    connectRequests++;
    const [host, portStr] = (req.url ?? '').split(':');
    const upstream = net.connect(Number(portStr), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', () => resolve()));
  const proxyPort = (proxyServer.address() as { port: number }).port;

  const { default: WebSocket } = await import('ws');
  const agent = createRelayProxyAgent(`http://127.0.0.1:${proxyPort}`, `ws://127.0.0.1:${targetPort}/v1/ws`);
  try {
    const receivedMsg = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${targetPort}/v1/ws`, { agent });
      ws.on('message', (data) => {
        ws.close();
        resolve(data.toString('utf8'));
      });
      ws.on('error', reject);
    });
    assert.equal(receivedMsg, 'hello-via-connect-proxy');
    assert.equal(connectRequests, 1);
  } finally {
    await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    await new Promise<void>((resolve) => targetWss.close(() => resolve()));
  }

  // 3. Proxy diagnostics surfaces system proxy detection.
  const diag = createRelayProxyDiagnostics({
    detectProxy: () => false,
    detectSystemProxy: () => true,
  });
  const summary = diag.getSummary();
  assert.equal(summary.proxyTunDetected, true);
  assert.equal(summary.systemProxyDetected, true);

  // 4. `remote.setRelayProxyMode` persists in RemoteService and rejects invalid values.
  const store = createMemoryStore();
  const hostSeed = nodeCryptoProvider.randomBytes(32);
  const hostPub = nodeCryptoProvider.ed25519PublicKey(hostSeed);
  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.2.0',
    getHostIdentity: async () => ({ hostId: 'host-proxy', hostName: 'Host Proxy' }),
    isEnabled: () => false,
    invokeHostAction: async () => ({ ok: true, value: [] }),
  });
  const service = createRemoteService({
    store,
    gateway,
    advertiseMdns: false,
    getIdentity: async () => ({
      hostId: 'host-proxy',
      hostName: 'Host Proxy',
      hostPubKey: hostPub,
      hostPubKeyB64u: Buffer.from(hostPub).toString('base64url'),
      fingerprint: 'fp',
      getSeed: async () => new Uint8Array(hostSeed),
      signCertificate: async (deviceId, devicePubKey, authEpoch, issuedAt = Date.now()) =>
        signDeviceCert(nodeCryptoProvider, hostSeed, {
          hostId: 'host-proxy',
          deviceId,
          devicePubKey,
          authEpoch,
          issuedAt,
        }),
    }),
  });
  const initial = await service.getState();
  assert.equal(initial.relay.proxyMode, 'auto');
  const updated = (await service.handlers['remote.setRelayProxyMode']!({
    relayProxyMode: 'system',
  })) as { relay: { proxyMode: string }; settings: { relayProxyMode: string } };
  assert.equal(updated.relay.proxyMode, 'system');
  assert.equal(updated.settings.relayProxyMode, 'system');
  await service.close();
  gateway.close();

  // 5. Mobile ConnectionRecoveryController 25s..120s soft probe reuse vs dead rebuild.
  let mono = 10_000;
  let connectCount = 0;
  const probeTimeouts: number[] = [];
  let probeOk = true;
  const recovery = new ConnectionRecoveryController({
    connect: async () => {
      connectCount++;
      return { route: 'relay' };
    },
    disconnect: () => {},
    probeAlive: async (timeoutMs) => {
      probeTimeouts.push(timeoutMs);
      return probeOk;
    },
    monotonicNow: () => mono,
  });
  recovery.start();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(connectCount, 1);

  // Away 60s (between 25s and 120s) with healthy link -> soft probe (1500ms) succeeds, zero reconnect.
  await recovery.onAppStateChange('background');
  mono += APP_BACKGROUND_FAST_PROBE_MS + 35_000;
  assert.ok(APP_BACKGROUND_FAST_PROBE_MS + 35_000 < APP_BACKGROUND_KEEP_MS);
  await recovery.onAppStateChange('active');
  assert.equal(probeTimeouts.at(-1), FOREGROUND_SOFT_PROBE_TIMEOUT_MS);
  assert.equal(connectCount, 1);

  // Away 60s with dead socket -> soft probe fails, immediately rebuilds.
  probeOk = false;
  await recovery.onAppStateChange('background');
  mono += 60_000;
  await recovery.onAppStateChange('active');
  assert.equal(connectCount, 2);

  recovery.stop();
});

test('conversations.openBot exposes latestFailedRun when newest session run failed and clears once superseded', async () => {
  const store = createMemoryStore();
  let outsideWindow = false;
  let answered = false;
  const sessionLookups: unknown[] = [];
  let runs: unknown[] = [
    {
      id: 'run-failed-1',
      status: 'failed',
      createdAt: 200,
      endedAt: 205,
      error: 'MODEL_DUPLICATE_DISPATCH',
      errorDetail: { errRef: 'runtime/MODEL_DUPLICATE_DISPATCH' },
      reasoning: 'Attempting to delegate to peer BOT',
      request: { executor: { kind: 'bot', id: 'bot-1' }, target: { sessionId: 's1' }, input: { messageId: 'm1' } },
      actualModel: { connectionName: 'DeepSeek', modelId: 'deepseek-flash', harness: 'pi' },
      timing: { durationMs: 1572 },
    },
  ];
  const eventBus = createRemoteEventBus({ store });
  const gateway = createRemoteGateway({
    store,
    eventBus,
    hostVersion: '0.2.0',
    getHostIdentity: async () => ({ hostId: 'host-fail', hostName: 'Host Fail' }),
    isEnabled: () => true,
    invokeHostAction: async (action, input = {}) => {
      if (action === 'conversations.list') {
        return { ok: true, value: [{ id: 's1', botId: input.botId, title: 'Chat', updatedAt: 200 }] };
      }
      if (action === 'conversations.page') {
        return {
          ok: true,
          value: {
            items: [{ id: 'm1', seq: 1, role: answered ? 'assistant' : 'user', text: 'hi', createdAt: 200 }],
            hasMore: false,
          },
        };
      }
      if (action === 'runs.list') {
        if (input.sessionId) sessionLookups.push(input);
        else if (outsideWindow) return { ok: true, value: [] };
        return { ok: true, value: runs };
      }
      return { ok: true, value: [] };
    },
  });
  const device = {
    deviceId: 'dev-fail',
    deviceName: 'iPhone',
    platform: 'ios',
    clientKind: 'mobile' as const,
    principalId: 'owner',
    transportMode: 'relay' as const,
    capabilities: new Set(['delta-sync-v1', 'sync-v1']),
  };

  const first = await gateway.dispatchInvoke(device, 'conversations.openBot', { botId: 'bot-1' });
  assert.equal(first.ok, true);
  const v1 = first.value as { latestFailedRun: { id: string; error: string; reasoning?: string } | null };
  assert.ok(v1.latestFailedRun);
  assert.equal(v1.latestFailedRun.id, 'run-failed-1');
  assert.equal(v1.latestFailedRun.error, 'MODEL_DUPLICATE_DISPATCH');
  assert.equal(v1.latestFailedRun.reasoning, 'Attempting to delegate to peer BOT');

  // Newer cancelled steer placeholder runs (both current `steeredIntoRunId` and legacy `error: 'STEERED_INTO_ACTIVE'`)
  // must NEVER mask a real failed active run or surface as a false failure.
  runs = [
    ...runs,
    {
      id: 'run-steered-legacy',
      status: 'cancelled',
      createdAt: 250,
      endedAt: 251,
      error: 'STEERED_INTO_ACTIVE',
      text: '',
      request: { executor: { kind: 'bot', id: 'bot-1' }, target: { sessionId: 's1' } },
    },
    {
      id: 'run-steered-new',
      status: 'cancelled',
      createdAt: 260,
      endedAt: 261,
      steeredIntoRunId: 'run-failed-1',
      text: '',
      request: { executor: { kind: 'bot', id: 'bot-1' }, target: { sessionId: 's1' } },
    },
  ];
  const afterSteered = await gateway.dispatchInvoke(device, 'conversations.openBot', { botId: 'bot-1' });
  assert.equal(afterSteered.ok, true);
  const vSteered = afterSteered.value as { latestFailedRun: { id: string; error: string } | null };
  assert.equal(vSteered.latestFailedRun?.id, 'run-failed-1');

  const original = runs[0] as Run;
  const dismiss = (trigger: string, origin = {}) => {
    runs[0] = { ...original, errorDismissed: true, request: { ...original.request, trigger, origin } };
    return gateway.dispatchInvoke(device, 'conversations.openBot', { botId: 'bot-1' });
  };
  const compact = await dismiss('bot_message');
  assert.equal(compact.ok, true);
  const summary = compact.value as { latestFailedRun: unknown; dismissedFailedRun: unknown };
  assert.equal(summary.latestFailedRun, null, 'legacy clients must not reopen the full error card');
  assert.deepEqual(summary.dismissedFailedRun, {
    runId: 'run-failed-1',
    status: 'failed',
    error: 'MODEL_DUPLICATE_DISPATCH',
    triggerKind: 'bot_message',
    userMessageId: 'm1',
    errorDismissed: true,
  });
  for (const automated of [await dismiss('schedule'), await dismiss('bot_message', { delegationWakeup: true })]) {
    assert.equal(automated.ok, true);
    assert.equal((automated.value as Record<string, unknown>).dismissedFailedRun, undefined);
  }
  await dismiss('bot_message');
  assert.equal(sessionLookups.length, 0);
  outsideWindow = true;
  const older = await gateway.dispatchInvoke(device, 'conversations.openBot', {
    botId: 'bot-1',
    sessionId: 's1',
    ifNoneMatch: (compact.value as { etag: string }).etag,
    ifNoneMatchSessionId: 's1',
  });
  assert.equal(older.ok, true);
  assert.equal((older.value as { pageUnchanged: boolean }).pageUnchanged, true);
  assert.deepEqual((older.value as typeof summary).dismissedFailedRun, summary.dismissedFailedRun);
  assert.deepEqual(sessionLookups, [{ botId: 'bot-1', sessionId: 's1', limit: 30, origin: { principalId: 'owner' } }]);
  answered = true;
  const answeredPage = await gateway.dispatchInvoke(device, 'conversations.openBot', { botId: 'bot-1' });
  assert.equal(answeredPage.ok, true);
  assert.equal((answeredPage.value as typeof summary).dismissedFailedRun, undefined);
  assert.equal(sessionLookups.length, 1);
  answered = false;
  outsideWindow = false;

  // Once a newer succeeded run lands in the same session, latestFailedRun must be null even if a
  // newer steered placeholder run was created during that succeeded run.
  runs = [
    ...runs,
    {
      id: 'run-ok-2',
      status: 'succeeded',
      createdAt: 300,
      endedAt: 340,
      text: 'Recovered reply',
      request: { executor: { kind: 'bot', id: 'bot-1' }, target: { sessionId: 's1' } },
    },
    {
      id: 'run-steered-during-ok',
      status: 'cancelled',
      createdAt: 310,
      endedAt: 312,
      error: 'STEERED_INTO_ACTIVE',
      text: '',
      request: { executor: { kind: 'bot', id: 'bot-1' }, target: { sessionId: 's1' } },
    },
  ];
  const second = await gateway.dispatchInvoke(device, 'conversations.openBot', { botId: 'bot-1' });
  assert.equal(second.ok, true);
  const v2 = second.value as { latestFailedRun: unknown };
  assert.equal(v2.latestFailedRun, null);
  assert.equal((second.value as Record<string, unknown>).dismissedFailedRun, undefined);
});

test('runs.list omits reasoning and steps on historical failed runs to preserve 700 KiB relay frame budget', () => {
  const manyFailed = Array.from({ length: 50 }, (_, idx) => ({
    id: `failed-run-${idx}`,
    status: 'failed',
    createdAt: 1000 + idx,
    endedAt: 1005 + idx,
    error: 'MODEL_ENDPOINT_FAILED',
    reasoning: 'Long reasoning trace '.repeat(250),
    steps: Array.from({ length: 12 }, (__, sIdx) => ({
      id: `s-${sIdx}`,
      name: 'web_search',
      status: 'confirmed',
      summary: 'Large tool output '.repeat(120),
    })),
    request: { executor: { kind: 'bot', id: 'bot-1' }, target: { sessionId: 's1' } },
  }));
  const projected = projectRemoteResult('runs.list', manyFailed) as Array<Record<string, unknown>>;
  assert.equal(projected.length, 50);
  for (const row of projected) {
    assert.equal(row.reasoning, undefined);
    assert.equal(row.steps, undefined);
  }
  const bytes = Buffer.byteLength(JSON.stringify(projected), 'utf8');
  assert.ok(
    bytes < 200_000,
    `Expected runs.list of 50 failed runs to stay well under relay budget, got ${bytes} bytes`,
  );
});

test('flows.handoffToBot and groupChats.send implicitly subscribe run:<id> and target sessions topic under delta-sync-v1', async () => {
  const store = createMemoryStore();
  const emittedEvents: RemoteMessage[] = [];
  const eventBus = createRemoteEventBus({ store });

  const gateway = createRemoteGateway({
    store,
    eventBus,
    hostVersion: '0.2.0',
    getHostIdentity: async () => ({ hostId: 'host-handoff', hostName: 'Host Handoff' }),
    isEnabled: () => true,
    invokeHostAction: async (action, input = {}) => {
      if (action === 'flows.handoffToBot') {
        if (input.targetKind === 'group') {
          return {
            ok: true,
            value: {
              targetKind: 'group',
              groupChatId: 'grp-1',
              sessionId: 'gs-1',
              groupSessionId: 'gs-1',
              roundId: 'rnd-1',
              runIds: ['run-grp-1', 'run-grp-2'],
            },
          };
        }
        return {
          ok: true,
          value: {
            targetKind: 'bot',
            botId: 'bot-9',
            sessionId: 'sess-handoff-9',
            runId: 'run-handoff-9',
          },
        };
      }
      if (action === 'groupChats.send') {
        return {
          ok: true,
          value: {
            groupSessionId: 'gs-2',
            roundId: 'rnd-2',
            runIds: ['run-grp-3'],
          },
        };
      }
      return { ok: true, value: {} };
    },
  });

  const device = {
    deviceId: 'dev-mobile-handoff',
    deviceName: 'iPhone',
    platform: 'ios',
    clientKind: 'mobile' as const,
    principalId: 'owner',
    transportMode: 'relay' as const,
    capabilities: new Set(['delta-sync-v1', 'sync-v1', 'group-chat-v1']),
  };
  eventBus.registerSink(device.deviceId, (ev) => emittedEvents.push(ev), 'relay');

  // 1. Flow handoff to BOT auto-subscribes run:run-handoff-9 AND bot:bot-9:sessions
  const botHandoff = await gateway.dispatchInvoke(device, 'flows.handoffToBot', {
    runId: 'flow-run-1',
    targetKind: 'bot',
    botId: 'bot-9',
    requestId: 'req-h1',
  });
  assert.equal(botHandoff.ok, true);
  assert.equal(eventBus.subscriberCount('run:run-handoff-9'), 1);
  assert.equal(eventBus.subscriberCount('bot:bot-9:sessions'), 1);

  // 2. Flow handoff to Group auto-subscribes runIds AND group:grp-1:sessions
  const grpHandoff = await gateway.dispatchInvoke(device, 'flows.handoffToBot', {
    runId: 'flow-run-1',
    targetKind: 'group',
    groupChatId: 'grp-1',
    requestId: 'req-h2',
  });
  assert.equal(grpHandoff.ok, true);
  assert.equal(eventBus.subscriberCount('run:run-grp-1'), 1);
  assert.equal(eventBus.subscriberCount('run:run-grp-2'), 1);
  assert.equal(eventBus.subscriberCount('group:grp-1:sessions'), 1);

  // 3. groupChats.send auto-subscribes runIds as well
  const grpSend = await gateway.dispatchInvoke(device, 'groupChats.send', {
    groupChatId: 'grp-1',
    groupSessionId: 'gs-2',
    text: 'hello group',
    requestId: 'req-g1',
  });
  assert.equal(grpSend.ok, true);
  assert.equal(eventBus.subscriberCount('run:run-grp-3'), 1);

  // 4. Coalesced delta carries fromSeq, flushDeviceRunDeltas flushes before composite bot loader,
  //    preparing status runs are returned, and run.settled automatically reclaims run:<id> topic.
  eventBus.emitRunEvent('run-handoff-9', 2, 'delta', { text: 'Hello ' });
  eventBus.emitRunEvent('run-handoff-9', 3, 'delta', { text: 'world' });
  assert.equal(
    emittedEvents.some(
      (ev) => ev.kind === 'topic.event' && ev.topic === 'run:run-handoff-9' && ev.type === 'run.delta',
    ),
    false,
    'deltas should still be buffered within coalesce window before flush',
  );
  eventBus.flushDeviceRunDeltas(device.deviceId);
  const flushedDelta = emittedEvents.find(
    (ev): ev is Extract<RemoteMessage, { kind: 'topic.event' }> =>
      ev.kind === 'topic.event' && ev.topic === 'run:run-handoff-9' && ev.type === 'run.delta',
  );
  assert.ok(flushedDelta, 'flushDeviceRunDeltas must emit buffered coalesced delta');
  assert.equal(flushedDelta.seq, 3);
  assert.equal(flushedDelta.payload.fromSeq, 2);
  assert.equal(flushedDelta.payload.text, 'Hello world');

  // Settled event reclaims terminal run:<id> topic slot
  eventBus.emitRunEvent('run-handoff-9', 4, 'settled', { status: 'succeeded' });
  assert.equal(eventBus.subscriberCount('run:run-handoff-9'), 0);

  gateway.close();
});

test('CR hardening: composite bot loader flushes buffered deltas and includes preparing status runs', async () => {
  const store = createMemoryStore();
  const eventBus = createRemoteEventBus({ store });
  const emitted: RemoteMessage[] = [];
  const gateway = createRemoteGateway({
    store,
    eventBus,
    hostVersion: '0.2.0',
    getHostIdentity: async () => ({ hostId: 'host-prep-1', hostName: 'Test Mac' }),
    isEnabled: () => true,
    invokeHostAction: async (action) => {
      if (action === 'conversations.list') {
        return { ok: true, value: [{ id: 'sess-prep-1', botId: 'bot-prep', title: 'Prep', updatedAt: 1 }] };
      }
      if (action === 'conversations.page') {
        return { ok: true, value: { items: [], hasMore: false } };
      }
      if (action === 'runs.list') {
        return {
          ok: true,
          value: [
            {
              id: 'run-prep-1',
              status: 'preparing',
              lastSeq: 2,
              text: 'Starting',
              request: { executor: { kind: 'bot', id: 'bot-prep' }, target: { sessionId: 'sess-prep-1' } },
            },
          ],
        };
      }
      return { ok: true, value: [] };
    },
  });
  const device = {
    deviceId: 'dev-prep-1',
    deviceName: 'iPhone',
    platform: 'ios',
    clientKind: 'mobile' as const,
    principalId: 'owner',
    transportMode: 'relay' as const,
    capabilities: new Set(['delta-sync-v1', 'sync-v1']),
  };
  eventBus.registerSink(device.deviceId, (ev) => emitted.push(ev), 'relay');
  eventBus.subscribeIfRoom(device.deviceId, ['run:run-prep-1']);
  eventBus.emitRunEvent('run-prep-1', 2, 'delta', { text: 'Starting' });

  const res = await gateway.dispatchInvoke(device, 'conversations.openBot', {
    botId: 'bot-prep',
    sessionId: 'sess-prep-1',
  });
  assert.equal(res.ok, true);
  const val = res.value as { activeRuns?: Array<{ id: string; status: string }> };
  assert.equal(val.activeRuns?.length, 1);
  assert.equal(val.activeRuns?.[0]?.id, 'run-prep-1');
  assert.equal(val.activeRuns?.[0]?.status, 'preparing');
  assert.equal(
    emitted.some(
      (ev) =>
        ev.kind === 'topic.event' &&
        ev.topic === 'run:run-prep-1' &&
        ev.type === 'run.delta' &&
        ev.payload.fromSeq === 2,
    ),
    true,
    'composite bot loader must flush buffered deltas prior to returning activeRuns',
  );
  gateway.close();
});

test('flows.history projects compact summaries under 700 KiB budget while preserving definitionVersion and handoffs', () => {
  const heavyRuns = Array.from({ length: 20 }, (_, idx) => ({
    id: `flow-run-${idx}`,
    status: idx === 0 ? 'failed' : 'succeeded',
    createdAt: 2000 + idx,
    startedAt: 2001 + idx,
    endedAt: 2140 + idx,
    text: `Final summary ${idx} `.repeat(80),
    error: idx === 0 ? 'MODEL_DUPLICATE_DISPATCH' : undefined,
    reasoning: 'Extensive chain-of-thought reasoning '.repeat(1400),
    steps: Array.from({ length: 44 }, (__, sIdx) => ({
      id: `step-${sIdx}`,
      kind: 'tool',
      name: 'browser_evaluate',
      status: 'confirmed',
      inputPreview: 'x'.repeat(800),
      outputPreview: 'y'.repeat(2000),
    })),
    request: { trigger: 'flow_manual', executor: { kind: 'flow', id: 'flow-x' }, input: { list: 'A' } },
    result: {
      definitionVersion: 7,
      preRunSkipped: idx === 1 ? { reason: 'no_changes' } : undefined,
      handoffs: [
        {
          targetKind: 'bot',
          targetId: 'bot-1',
          targetName: 'Analyst',
          sessionId: 'sess-1',
          createdAt: 2200,
        },
      ],
      stepResults: {
        s4: { status: 'failed', durationMs: 3200, output: 'z'.repeat(8000), error: 'timeout' },
      },
    },
  }));

  const rawBytes = Buffer.byteLength(JSON.stringify(heavyRuns), 'utf8');
  assert.ok(rawBytes > 700 * 1024, `Fixture must exceed 700 KiB raw, got ${rawBytes}`);

  const projected = projectRemoteResult('flows.history', heavyRuns) as Array<Record<string, unknown>>;
  assert.equal(projected.length, 20);
  const projectedBytes = Buffer.byteLength(JSON.stringify(projected), 'utf8');
  assert.ok(projectedBytes < 60 * 1024, `Expected flows.history projection < 60 KiB, got ${projectedBytes} bytes`);
  assert.equal(projected[0]?.reasoning, undefined);
  assert.equal(projected[0]?.steps, undefined);
  const res0 = projected[0]?.result as Record<string, unknown>;
  assert.equal(res0?.definitionVersion, 7);
  assert.equal((res0?.handoffs as Array<Record<string, unknown>>)?.length, 1);
  assert.equal(((res0?.stepResults as Record<string, Record<string, unknown>>)?.s4?.durationMs as number) ?? 0, 3200);
  const res1 = projected[1]?.result as Record<string, unknown>;
  assert.deepEqual(res1?.preRunSkipped, { reason: 'no_changes' });
});

test('runs.get preserves normal runs intact and progressively trims oversized single runs below 700 KiB', () => {
  const giantRun = {
    id: 'giant-run-1',
    status: 'failed',
    createdAt: 1000,
    startedAt: 1001,
    endedAt: 1500,
    text: 'Partial output before failure.',
    error: 'MODEL_DUPLICATE_DISPATCH',
    errorDetail: { errRef: 'runtime/MODEL_DUPLICATE_DISPATCH', reason: 'no_new_tool_result' },
    reasoning: 'Detailed thought trace '.repeat(12_000),
    steps: Array.from({ length: 60 }, (_, idx) => ({
      id: `st-${idx}`,
      kind: 'tool',
      name: 'browser_evaluate',
      label: 'Evaluate script',
      status: 'confirmed',
      inputPreview: 'a'.repeat(4000),
      outputPreview: 'b'.repeat(8000),
    })),
    request: { trigger: 'flow_manual', executor: { kind: 'flow', id: 'flow-x' }, input: {} },
    result: { definitionVersion: 7 },
  };
  const rawBytes = Buffer.byteLength(JSON.stringify(giantRun), 'utf8');
  assert.ok(rawBytes > 700 * 1024);

  const projected = projectRemoteResult('runs.get', giantRun) as Record<string, unknown>;
  const projectedBytes = Buffer.byteLength(JSON.stringify(projected), 'utf8');
  assert.ok(projectedBytes <= 600 * 1024, `Expected runs.get trimmed <= 600 KiB, got ${projectedBytes}`);
  assert.equal(projected.text, 'Partial output before failure.');
  assert.equal(projected.error, 'MODEL_DUPLICATE_DISPATCH');
  assert.equal((projected.result as Record<string, unknown>)?.definitionVersion, 7);
  assert.ok(typeof projected.reasoning === 'string' && projected.reasoning.length > 0);
});

test('runs.get trims oversized html uiBlocks below 700 KiB relay ceiling', () => {
  const giantUiRun = {
    id: 'giant-ui-run-1',
    status: 'succeeded',
    createdAt: 1000,
    startedAt: 1001,
    endedAt: 1500,
    text: 'Completed visual report.',
    request: { trigger: 'flow_manual', executor: { kind: 'flow', id: 'flow-x' }, input: {} },
    result: { definitionVersion: 7 },
    uiBlocks: Array.from({ length: 12 }, (_, idx) => ({
      id: `ui-${idx}`,
      kind: 'html',
      title: `Card ${idx}`,
      html: `<div>${'x'.repeat(60_000)}</div>`,
    })),
  };
  const rawBytes = Buffer.byteLength(JSON.stringify(giantUiRun), 'utf8');
  assert.ok(rawBytes > 700 * 1024);

  const projected = projectRemoteResult('runs.get', giantUiRun) as Record<string, unknown>;
  const projectedBytes = Buffer.byteLength(JSON.stringify(projected), 'utf8');
  assert.ok(projectedBytes <= 550 * 1024, `Expected uiBlocks run trimmed <= 550 KiB, got ${projectedBytes}`);
  assert.equal(projected.uiBlocksTruncated, true);
  assert.equal(projected.text, 'Completed visual report.');
});

test('conversations.openBot supports includeArchived, non-archived default chat selection, and ifNoneMatch 304', async () => {
  const store = createMemoryStore();
  const eventBus = createRemoteEventBus({ store });
  let messagesBySession: Record<
    string,
    Array<{ id: string; seq: number; role: string; text: string; createdAt: number }>
  > = {
    's-active': [{ id: 'm1', seq: 1, role: 'user', text: 'active chat', createdAt: 200 }],
    's-archived': [{ id: 'm0', seq: 1, role: 'user', text: 'archived chat', createdAt: 100 }],
  };

  const gateway = createRemoteGateway({
    store,
    eventBus,
    hostVersion: '0.2.0',
    getHostIdentity: async () => ({ hostId: 'host-open-304', hostName: 'Host 304' }),
    isEnabled: () => true,
    invokeHostAction: async (action, input = {}) => {
      if (action === 'conversations.list') {
        const rows = [
          {
            id: 's-archived',
            botId: input.botId,
            title: 'Old Archived',
            purpose: 'chat',
            archived: true,
            updatedAt: 300,
          },
          {
            id: 's-active',
            botId: input.botId,
            title: 'Active Chat',
            purpose: 'chat',
            archived: false,
            updatedAt: 200,
          },
        ];
        return { ok: true, value: input.includeArchived ? rows : rows.filter((r) => !r.archived) };
      }
      if (action === 'conversations.page') {
        const sid = String(input.sessionId ?? '');
        return { ok: true, value: { items: messagesBySession[sid] ?? [], hasMore: false } };
      }
      if (action === 'runs.list' || action === 'turnChanges.list' || action === 'controlActions.list') {
        return { ok: true, value: [] };
      }
      return { ok: true, value: {} };
    },
  });

  const device = {
    deviceId: 'desk-open-304',
    deviceName: 'Desktop Client',
    platform: 'macos',
    clientKind: 'desktop' as const,
    principalId: 'owner',
    transportMode: 'relay' as const,
    capabilities: new Set(['delta-sync-v1', 'sync-v1']),
  };

  // 1. includeArchived:true returns both sessions while selecting the active non-archived chat as activeSessionId.
  const first = await gateway.dispatchInvoke(device, 'conversations.openBot', {
    botId: 'bot-1',
    includeArchived: true,
    limit: 50,
  });
  assert.equal(first.ok, true);
  const firstVal = first.value as {
    sessions: Array<{ id: string; archived?: boolean }>;
    activeSessionId: string;
    etag: string;
    pageUnchanged?: boolean;
    page: { items: unknown[] } | null;
  };
  assert.equal(firstVal.sessions.length, 2);
  assert.equal(firstVal.activeSessionId, 's-active');
  assert.equal(firstVal.page?.items.length, 1);
  assert.equal(firstVal.pageUnchanged, undefined);
  assert.ok(firstVal.etag);

  // 2. Reopening with matching ifNoneMatch + ifNoneMatchSessionId returns 304 (page:null, pageUnchanged:true).
  const unchanged = await gateway.dispatchInvoke(device, 'conversations.openBot', {
    botId: 'bot-1',
    includeArchived: true,
    limit: 50,
    ifNoneMatch: firstVal.etag,
    ifNoneMatchSessionId: 's-active',
  });
  assert.equal(unchanged.ok, true);
  const unchangedVal = unchanged.value as {
    sessions: unknown[];
    activeSessionId: string;
    page: unknown;
    pageUnchanged?: boolean;
    etag?: string;
  };
  assert.equal(unchangedVal.sessions.length, 2);
  assert.equal(unchangedVal.activeSessionId, 's-active');
  assert.equal(unchangedVal.page, null);
  assert.equal(unchangedVal.pageUnchanged, true);
  assert.equal(unchangedVal.etag, firstVal.etag);

  // 3. Mismatched ifNoneMatchSessionId forces full page return.
  const mismatchedSession = await gateway.dispatchInvoke(device, 'conversations.openBot', {
    botId: 'bot-1',
    includeArchived: true,
    limit: 50,
    ifNoneMatch: firstVal.etag,
    ifNoneMatchSessionId: 's-archived',
  });
  assert.equal(mismatchedSession.ok, true);
  assert.equal((mismatchedSession.value as { pageUnchanged?: boolean }).pageUnchanged, undefined);
  assert.equal((mismatchedSession.value as { page: { items: unknown[] } | null }).page?.items.length, 1);

  // 4. After messages mutate, ETag changes and full page returns.
  messagesBySession = {
    ...messagesBySession,
    's-active': [
      ...messagesBySession['s-active']!,
      { id: 'm2', seq: 2, role: 'assistant', text: 'new reply', createdAt: 250 },
    ],
  };
  const updated = await gateway.dispatchInvoke(device, 'conversations.openBot', {
    botId: 'bot-1',
    includeArchived: true,
    limit: 50,
    ifNoneMatch: firstVal.etag,
    ifNoneMatchSessionId: 's-active',
  });
  assert.equal(updated.ok, true);
  const updatedVal = updated.value as { page: { items: unknown[] } | null; pageUnchanged?: boolean; etag?: string };
  assert.equal(updatedVal.pageUnchanged, undefined);
  assert.equal(updatedVal.page?.items.length, 2);
  assert.notEqual(updatedVal.etag, firstVal.etag);

  gateway.close();
});
