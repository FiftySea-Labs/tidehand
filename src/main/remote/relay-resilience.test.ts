import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import test from 'node:test';
import {
  createRelayTransportLink,
  createLanTransportLink,
  connectPairedHost,
  type WebSocketLike,
} from '@tidehand/remote-client';
import {
  encodeBase64Url,
  RELAY_PING_FRAME,
  RELAY_PONG_FRAME,
  signDeviceCert,
  signHostRegistration,
} from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import { startRelayServer } from '@tidehand/remote-relay';
import WebSocket, { WebSocketServer } from 'ws';
import type { Item, Store } from '../../shared/host';
import { DiagnosticsLogger, getGlobalDiagnosticsLogger, setGlobalDiagnosticsLogger } from '../diagnostics/logger';
import { createRemoteDeviceStore } from './devices';
import { createRemoteGateway } from './gateway';
import { createHostIdentityService } from './identity';
import { LAN_PING_FRAME, LAN_PONG_FRAME, startHostLanServer } from './lan-server';
import { createRemotePairingBackend } from './pairing-backend';
import { performRelayHttpRequest } from './proxy-agent';
import { createHostRelayClient } from './relay-client';
import { createRemoteService } from './service';
import { attachHostSessionRunner, sanitizeLogReason } from './session-runner';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const table = (name: string) => {
    let map = tables.get(name);
    if (!map) {
      map = new Map();
      tables.set(name, map);
    }
    return map;
  };
  return {
    get<T extends Item = Item>(name: string, id: string) {
      return table(name).get(id) as T | undefined;
    },
    list<T extends Item = Item>(name: string) {
      return [...table(name).values()] as T[];
    },
    put<T extends Item>(name: string, item: T) {
      table(name).set(item.id, item);
      return item;
    },
    remove(name: string, id: string) {
      table(name).delete(id);
    },
    transaction<T>(write: () => T) {
      return write();
    },
  };
}

function createMemorySecretVault() {
  const data = new Map<string, string>();
  return {
    async get(id: string) {
      return data.get(id);
    },
    async set(id: string, value: string) {
      data.set(id, value);
    },
  };
}

function createNodeWsAdapter(url: string): WebSocketLike {
  const ws = new WebSocket(url);
  const adapter: WebSocketLike = {
    get readyState() {
      return ws.readyState;
    },
    get bufferedAmount() {
      return ws.bufferedAmount;
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data: string) {
      ws.send(data);
    },
    close(code?: number, reason?: string) {
      ws.close(code, reason);
    },
  };
  ws.on('open', () => adapter.onopen?.());
  ws.on('message', (raw) => adapter.onmessage?.({ data: raw.toString('utf8') }));
  ws.on('close', (code, reason) => adapter.onclose?.({ code, reason: reason.toString('utf8') }));
  ws.on('error', () => adapter.onerror?.());
  return adapter;
}

async function setupPairedHostFixture() {
  const store = createMemoryStore();
  const secrets = createMemorySecretVault();
  const identitySvc = createHostIdentityService(store, secrets);
  const identity = await identitySvc.ensure();
  const devices = createRemoteDeviceStore(store);
  devices.updateSettings({ enabled: true });

  const devSeed = nodeCryptoProvider.randomBytes(32);
  const devPub = nodeCryptoProvider.ed25519PublicKey(devSeed);
  const deviceId = 'mob-resilience-1';
  const relayToken = 'th_d1_resilience_token_secret_value';
  const seed = await identity.getSeed();
  const cert = signDeviceCert(nodeCryptoProvider, seed, {
    hostId: identity.hostId,
    deviceId,
    devicePubKey: encodeBase64Url(devPub),
    authEpoch: 1,
    issuedAt: Date.now(),
  });
  seed.fill(0);

  devices.admitDevice({
    deviceId,
    name: 'Test Phone',
    platform: 'ios',
    publicKey: encodeBase64Url(devPub),
    relayToken,
  });

  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.0',
    getHostIdentity: async () => ({ hostId: identity.hostId, hostName: 'MacTest' }),
    isEnabled: () => true,
    invokeHostAction: async (action) => {
      if (action === 'bots.list') return { ok: true, value: [] };
      return { ok: true, value: {} };
    },
  });

  return {
    identity,
    identitySvc,
    devices,
    gateway,
    cred: {
      hostId: identity.hostId,
      hostName: 'MacTest',
      hostPubKey: identity.hostPubKeyB64u,
      deviceId,
      deviceSeedB64u: encodeBase64Url(devSeed),
      cert,
      relayToken,
      pairedAt: Date.now(),
    },
  };
}

test('AC-M02-5: transient host relay drop (<5s) preserves E2EE session without kicking mobile offline', async () => {
  const relay = await startRelayServer({ port: 0 });
  const fixture = await setupPairedHostFixture();
  const reg = relay.registerHost(fixture.identity.hostId);

  const hostClient = createHostRelayClient({
    relayHttpUrl: relay.httpUrl,
    relayWsUrl: relay.wsUrl,
    hostToken: reg.hostToken,
    getIdentity: () => fixture.identitySvc.ensure(),
    devices: fixture.devices,
    gateway: fixture.gateway,
    peerGraceMs: 4_000,
    stableResetMs: 500,
  });

  let mobileClosedCount = 0;
  let session: Awaited<ReturnType<typeof connectPairedHost>> | undefined;
  try {
    hostClient.start();
    await hostClient.waitOnline(3_000);
    // Allow admit-batch to complete.
    await new Promise((r) => setTimeout(r, 80));

    session = await connectPairedHost({
      crypto: nodeCryptoProvider,
      cred: { ...fixture.cred, relayUrl: relay.httpUrl },
      networkKind: 'cellular',
      createSocket: createNodeWsAdapter,
      onClosed: () => {
        mobileClosedCount++;
      },
    });
    assert.equal(session.route, 'relay');

    const before = await session.rpc.invoke<{ hostVersion?: string }>('remote.hostSummary', {});
    assert.equal(before.hostVersion, '0.1.0');

    // Simulate a 300s proxy/NAT drop cutting ONLY the host's outbound WebSocket.
    relay.hub.disconnectPeer(fixture.identity.hostId, 1001, 'proxy_300s_cut');

    // Host should reconnect quickly (~300ms) while preserving peerRunners and mobile stays online.
    await new Promise((r) => setTimeout(r, 900));
    await hostClient.waitOnline(3_000);
    assert.equal(mobileClosedCount, 0, 'mobile session must survive transient host reconnect within grace window');

    // Existing E2EE session continues answering RPCs with zero re-handshake.
    const after = await session.rpc.invoke<{ hostVersion?: string }>('remote.hostSummary', {});
    assert.equal(after.hostVersion, '0.1.0');
  } finally {
    session?.close();
    hostClient.close();
    await relay.close();
  }
});

test('AC-M02-5b: sustained host disconnect beyond grace window closes mobile with host_offline, while host_sleeping closes immediately', async () => {
  const closedReasons: string[] = [];
  const server = createServer();
  const wss = new WebSocketServer({ server });
  let serverSocket: WebSocket | undefined;

  wss.on('connection', (ws) => {
    serverSocket = ws;
    ws.send(
      JSON.stringify({
        v: 1,
        kind: 'registered',
        payload: { peerId: 'dev-1', hostId: 'host-1', role: 'device', protocolVersion: 1, hostOnline: true },
      }),
    );
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    // 1. Sustained `host_offline` waits for grace window then closes.
    const link1 = await createRelayTransportLink({
      relayUrl: `http://127.0.0.1:${port}`,
      relayToken: 'tok-1',
      hostId: 'host-1',
      hostOfflineGraceMs: 120,
      heartbeatIntervalMs: 0,
      createSocket: createNodeWsAdapter,
    });
    link1.onClose((_code, reason) => closedReasons.push(`grace:${reason}`));
    serverSocket!.send(
      JSON.stringify({ v: 1, kind: 'presence', payload: { peerId: 'host-1', online: false, reason: 'host_offline' } }),
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(closedReasons.length, 0, 'must stay open during grace window');
    await new Promise((r) => setTimeout(r, 140));
    assert.deepEqual(closedReasons, ['grace:host_offline']);

    // 2. Explicit `host_sleeping` closes immediately without waiting for grace.
    const link2 = await createRelayTransportLink({
      relayUrl: `http://127.0.0.1:${port}`,
      relayToken: 'tok-1',
      hostId: 'host-1',
      hostOfflineGraceMs: 5_000,
      heartbeatIntervalMs: 0,
      createSocket: createNodeWsAdapter,
    });
    link2.onClose((_code, reason) => closedReasons.push(`sleep:${reason}`));
    serverSocket!.send(
      JSON.stringify({ v: 1, kind: 'presence', payload: { peerId: 'host-1', online: false, reason: 'host_sleeping' } }),
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(closedReasons, ['grace:host_offline', 'sleep:host_sleeping']);
  } finally {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('AC-M02-6: zombie socket heartbeat timeout tears down silent relay and LAN links without false positives', async () => {
  // 1. Silent relay server (never replies to RELAY_PING_FRAME) triggers zombie close on both host & mobile.
  const server = createServer();
  const wss = new WebSocketServer({ server });
  let connectionCount = 0;
  const respondToPings = false;
  wss.on('connection', (ws) => {
    connectionCount++;
    ws.send(
      JSON.stringify({
        v: 1,
        kind: 'registered',
        payload: { peerId: 'dev-1', hostId: 'host-1', role: 'device', protocolVersion: 1, hostOnline: true },
      }),
    );
    ws.on('message', (raw) => {
      if (respondToPings && raw.toString('utf8') === RELAY_PING_FRAME) {
        ws.send(RELAY_PONG_FRAME);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    // Mobile client detects missing pong after 2 heartbeat ticks.
    const mobileClosed: string[] = [];
    const link = await createRelayTransportLink({
      relayUrl: `http://127.0.0.1:${port}`,
      relayToken: 'tok-z',
      hostId: 'host-1',
      heartbeatIntervalMs: 40,
      pongMissLimit: 2,
      createSocket: createNodeWsAdapter,
    });
    link.onClose((_code, reason) => mobileClosed.push(reason));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(mobileClosed[0], 'heartbeat_timeout');

    // Host client detects missing pong, tears down zombie socket, and reconnects.
    const fixture = await setupPairedHostFixture();
    const prevConnCount = connectionCount;
    const hostClient = createHostRelayClient({
      relayHttpUrl: `http://127.0.0.1:${port}`,
      relayWsUrl: `ws://127.0.0.1:${port}/v1/ws`,
      hostToken: 'host-secret-token-never-logged',
      getIdentity: () => fixture.identitySvc.ensure(),
      devices: fixture.devices,
      gateway: fixture.gateway,
      pingIntervalMs: 40,
      pongMissLimit: 2,
      stableResetMs: 10,
    });
    hostClient.start();
    await hostClient.waitOnline(2_000);
    // 2 missed 40ms ticks (~120ms) + fast first-hop reconnect (~300ms + jitter <= 360ms).
    await new Promise((r) => setTimeout(r, 650));
    assert.ok(
      connectionCount >= prevConnCount + 2,
      `host must terminate zombie socket and reconnect (got ${connectionCount - prevConnCount})`,
    );
    hostClient.close();
  } finally {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // 2. LAN server answers LAN_PING_FRAME with LAN_PONG_FRAME, and silent peer triggers lan_heartbeat_timeout only after pong support is confirmed.
  const fixture = await setupPairedHostFixture();
  const lanServer = await startHostLanServer({
    host: '127.0.0.1',
    port: 0,
    advertiseMdns: false,
    getIdentity: () => fixture.identitySvc.ensure(),
    devices: fixture.devices,
    gateway: fixture.gateway,
    onLanPairSubmitted: async () => {},
  });
  try {
    const rawWs = new WebSocket(lanServer.wsUrl);
    const pongReceived = await new Promise<string>((resolve, reject) => {
      rawWs.once('open', () => rawWs.send(LAN_PING_FRAME));
      rawWs.once('message', (data) => resolve(data.toString('utf8')));
      rawWs.once('error', reject);
    });
    assert.equal(pongReceived, LAN_PONG_FRAME);
    rawWs.close();
  } finally {
    await lanServer.close();
  }

  // Legacy LAN server that ignores LAN_PING_FRAME must NOT be closed as zombie.
  const legacyServer = createServer();
  const legacyWss = new WebSocketServer({ server: legacyServer });
  let replyOnce = false;
  legacyWss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      if (replyOnce && raw.toString('utf8') === LAN_PING_FRAME) {
        replyOnce = false;
        ws.send(LAN_PONG_FRAME);
      }
    });
  });
  await new Promise<void>((resolve) => legacyServer.listen(0, '127.0.0.1', resolve));
  const legacyPort = (legacyServer.address() as AddressInfo).port;
  try {
    let legacyClosed = false;
    const legacyLink = await createLanTransportLink({
      lanHint: `127.0.0.1:${legacyPort}`,
      heartbeatIntervalMs: 30,
      pongMissLimit: 2,
      createSocket: createNodeWsAdapter,
    });
    legacyLink.onClose(() => {
      legacyClosed = true;
    });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(legacyClosed, false, 'legacy LAN host without pong support must never be disconnected');
    legacyLink.close();

    // Modern LAN host that answered pong once and then goes black MUST time out.
    replyOnce = true;
    const blackholedReasons: string[] = [];
    const modernLink = await createLanTransportLink({
      lanHint: `127.0.0.1:${legacyPort}`,
      heartbeatIntervalMs: 30,
      pongMissLimit: 2,
      createSocket: createNodeWsAdapter,
    });
    modernLink.onClose((_code, reason) => blackholedReasons.push(reason));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(blackholedReasons[0], 'lan_heartbeat_timeout');
  } finally {
    for (const client of legacyWss.clients) client.terminate();
    await new Promise<void>((resolve) => legacyWss.close(() => resolve()));
    legacyServer.closeAllConnections?.();
    await new Promise<void>((resolve) => legacyServer.close(() => resolve()));
  }
});

test('AC-M02-7: host relay client emits redacted structured logs and retries failed admit-batch syncs', async () => {
  const prevLogger = getGlobalDiagnosticsLogger();
  const diagLogger = new DiagnosticsLogger({ level: 'debug' });
  setGlobalDiagnosticsLogger(diagLogger);

  let admitAttempts = 0;
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/peers/admit-batch') {
      admitAttempts++;
      if (admitAttempts === 1) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'INTERNAL_ERROR' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ admitted: 1, updated: 1 }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws) => {
    ws.send(JSON.stringify({ v: 1, kind: 'registered', payload: { peerId: 'host', hostOnline: true } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  const secretToken = 'th_h1.super_secret_token_do_not_leak';
  const fixture = await setupPairedHostFixture();
  const hostClient = createHostRelayClient({
    relayHttpUrl: `http://127.0.0.1:${port}`,
    relayWsUrl: `ws://127.0.0.1:${port}/v1/ws`,
    hostToken: secretToken,
    getIdentity: () => fixture.identitySvc.ensure(),
    devices: fixture.devices,
    gateway: fixture.gateway,
    admitRetryBaseMs: 40,
    pingIntervalMs: 0,
  });

  try {
    hostClient.start();
    await hostClient.waitOnline(2_000);
    // Wait for initial 500 + automatic retry 200.
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(admitAttempts, 2, 'admit-batch must automatically retry after transient 500');

    hostClient.close();
    const records = diagLogger.tail({ scope: 'remote:relay', limit: 50 }).records;
    assert.ok(records.length >= 3, 'expected structured remote:relay log entries');
    assert.ok(records.some((r) => r.msg.includes('Relay WebSocket connected')));
    assert.ok(records.some((r) => r.msg.includes('Failed to sync active relay peers batch')));
    assert.ok(records.some((r) => r.msg.includes('Relay WebSocket closed')));

    const serialized = JSON.stringify(records);
    assert.equal(serialized.includes(secretToken), false, 'hostToken must never appear in logs');
  } finally {
    setGlobalDiagnosticsLogger(prevLogger);
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('AC-M15-10: host session runner emits redacted remote:session warnings on handshake, unexpected handshake, decrypt, and unauthenticated frame failures', async () => {
  const prevLogger = getGlobalDiagnosticsLogger();
  const diagLogger = new DiagnosticsLogger({ level: 'debug' });
  setGlobalDiagnosticsLogger(diagLogger);

  const fixture = await setupPairedHostFixture();
  const lanServer = await startHostLanServer({
    host: '127.0.0.1',
    port: 0,
    advertiseMdns: false,
    getIdentity: () => fixture.identitySvc.ensure(),
    devices: fixture.devices,
    gateway: fixture.gateway,
    onLanPairSubmitted: async () => {},
  });

  try {
    // 1. Valid E2EE session followed by tampered ciphertext logs E2EE_DECRYPT_FAILED without leaking ciphertext.
    const tamperedCiphertext = 'tampered_ciphertext_never_leak_99999';
    const validSession = await connectPairedHost({
      crypto: nodeCryptoProvider,
      cred: {
        ...fixture.cred,
        relayUrl: '',
        lanHint: `127.0.0.1:${lanServer.port}`,
        pairedAt: Date.now(),
      },
      networkKind: 'wifi',
      forceLanOnly: true,
      lanTimeoutMs: 2_000,
      handshakeTimeoutMs: 2_000,
      createSocket: createNodeWsAdapter,
    });
    const decryptClosed = new Promise<void>((resolve) => {
      validSession.link.onClose(() => resolve());
    });
    validSession.link.send(
      'control',
      JSON.stringify({
        kind: 'frame',
        frame: {
          v: 1,
          sessionId: 'sess-tampered',
          lane: 'control',
          seq: 99,
          nonce: 'AAAAAAAAAAAAAAAA',
          ct: tamperedCiphertext,
        },
      }),
    );
    await decryptClosed;
    validSession.close();

    // 2. Revoked device attempting E2EE handshake logs DEVICE_REVOKED without leaking secrets.
    fixture.devices.revokeDevice(fixture.cred.deviceId);
    await assert.rejects(
      connectPairedHost({
        crypto: nodeCryptoProvider,
        cred: {
          ...fixture.cred,
          relayUrl: '',
          lanHint: `127.0.0.1:${lanServer.port}`,
          pairedAt: Date.now(),
        },
        networkKind: 'wifi',
        forceLanOnly: true,
        lanTimeoutMs: 2_000,
        handshakeTimeoutMs: 2_000,
        createSocket: createNodeWsAdapter,
      }),
    );

    // 3. Unexpected handshake packet (e2ee.client.confirm without init) logs unexpected_handshake.
    const unexpectedWs = new WebSocket(lanServer.wsUrl);
    await new Promise<void>((resolve, reject) => {
      unexpectedWs.once('open', () => {
        unexpectedWs.send(
          JSON.stringify({
            kind: 'handshake',
            message: {
              kind: 'e2ee.client.confirm',
              v: 1,
              sessionId: 'sess-unexpected',
              sigC: 'dummy',
            },
          }),
        );
      });
      unexpectedWs.once('close', () => resolve());
      unexpectedWs.once('error', reject);
    });

    // 4. Oversized / malformed deviceId in e2ee.client.init must be rejected from logs so structured fields stay intact.
    const maliciousDeviceId = 'bad\n"device_id_injection_'.repeat(250);
    const malformedWs = new WebSocket(lanServer.wsUrl);
    await new Promise<void>((resolve, reject) => {
      malformedWs.once('open', () => {
        malformedWs.send(
          JSON.stringify({
            kind: 'handshake',
            message: {
              kind: 'e2ee.client.init',
              v: 1,
              sessionId: 'sess-malformed-id',
              deviceId: maliciousDeviceId,
              ts: Date.now(),
              ephPubC: 'invalid',
              nonceC: 'invalid',
              cert: fixture.cred.cert,
            },
          }),
        );
      });
      malformedWs.once('close', () => resolve());
      malformedWs.once('error', reject);
    });

    // 5. Two rapid unauthenticated frames log once (cooldown suppresses duplicate flood) without leaking ciphertext.
    const secretCiphertext = 'ciphertext_should_never_leak_12345';
    for (let i = 0; i < 2; i++) {
      const rawWs = new WebSocket(lanServer.wsUrl);
      await new Promise<void>((resolve, reject) => {
        rawWs.once('open', () => {
          rawWs.send(
            JSON.stringify({
              kind: 'frame',
              frame: {
                v: 1,
                sessionId: `sess-unauth-${i}`,
                lane: 'control',
                seq: 1,
                nonce: 'abc',
                ct: secretCiphertext,
              },
            }),
          );
        });
        rawWs.once('close', () => resolve());
        rawWs.once('error', reject);
      });
    }

    await new Promise((r) => setTimeout(r, 40));
    const records = diagLogger.tail({ scope: 'remote:session', limit: 30 }).records;

    const decryptWarn = records.find(
      (r) =>
        r.level === 'warn' &&
        r.msg.includes('Remote session frame decryption failed') &&
        r.data?.code === 'E2EE_DECRYPT_FAILED' &&
        r.data?.closeCode === 1008 &&
        r.data?.mode === 'lan' &&
        r.data?.deviceId === fixture.cred.deviceId,
    );
    assert.ok(decryptWarn, 'expected structured E2EE_DECRYPT_FAILED warning from remote:session');

    const handshakeWarn = records.find(
      (r) =>
        r.level === 'warn' &&
        r.msg.includes('Remote session handshake failed') &&
        r.data?.code === 'DEVICE_REVOKED' &&
        r.data?.closeCode === 4410 &&
        r.data?.mode === 'lan' &&
        r.data?.deviceId === fixture.cred.deviceId,
    );
    assert.ok(handshakeWarn, 'expected structured DEVICE_REVOKED warning from remote:session');

    const unexpectedWarn = records.find(
      (r) =>
        r.level === 'warn' &&
        r.msg.includes('Remote session rejected unexpected handshake packet') &&
        r.data?.code === 'unexpected_handshake' &&
        r.data?.closeCode === 1008 &&
        r.data?.mode === 'lan',
    );
    assert.ok(unexpectedWarn, 'expected structured unexpected_handshake warning from remote:session');

    const malformedIdWarn = records.find(
      (r) =>
        r.level === 'warn' &&
        r.msg.includes('Remote session handshake failed') &&
        r.data?.mode === 'lan' &&
        r.data?.deviceId === undefined &&
        typeof r.data?.code === 'string' &&
        typeof r.data?.closeCode === 'number',
    );
    assert.ok(malformedIdWarn, 'oversized/malformed deviceId must not truncate structured mode/code/closeCode fields');

    const unauthWarns = records.filter(
      (r) =>
        r.level === 'warn' &&
        r.msg.includes('Remote session rejected unauthenticated frame') &&
        r.data?.code === 'unauthenticated_frame' &&
        r.data?.closeCode === 4401 &&
        r.data?.mode === 'lan',
    );
    assert.equal(unauthWarns.length, 1, 'rapid duplicate unauthenticated_frame warnings must be coalesced by cooldown');

    const serialized = JSON.stringify(records);
    assert.equal(serialized.includes(fixture.cred.deviceSeedB64u), false, 'deviceSeed must never appear in logs');
    assert.equal(serialized.includes(fixture.cred.cert.sig), false, 'cert signature must never appear in logs');
    assert.equal(serialized.includes(secretCiphertext), false, 'unauth ciphertext must never appear in logs');
    assert.equal(serialized.includes(tamperedCiphertext), false, 'tampered ciphertext must never appear in logs');
    assert.equal(serialized.includes('device_id_injection_'), false, 'malformed deviceId must never appear in logs');
  } finally {
    setGlobalDiagnosticsLogger(prevLogger);
    await lanServer.close();
  }
});

test('AC-RTR-5: Relay handshake failure emits session.reset so connectPairedHost fails fast without triggering DEVICE_REVOKED from unauthenticated reset', async () => {
  const relay = await startRelayServer({ host: '127.0.0.1', port: 0, requireRegisterSignature: true });
  const fixture = await setupPairedHostFixture();
  try {
    const identity = await fixture.identitySvc.ensure();
    const seed = await identity.getSeed();
    const proof = signHostRegistration(nodeCryptoProvider, seed, {
      hostId: identity.hostId,
      hostPubKey: identity.hostPubKeyB64u,
      ts: Date.now(),
    });
    seed.fill(0);
    const regRes = await fetch(new URL('/v1/hosts/register', relay.httpUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostId: identity.hostId, ...proof }),
    });
    assert.equal(regRes.status, 201);
    const { hostToken } = (await regRes.json()) as { hostToken: string };

    const hostClient = createHostRelayClient({
      relayHttpUrl: relay.httpUrl,
      relayWsUrl: relay.wsUrl,
      hostToken,
      getIdentity: () => fixture.identitySvc.ensure(),
      devices: fixture.devices,
      gateway: fixture.gateway,
    });
    hostClient.start();
    await hostClient.waitOnline(2_000);
    await hostClient.admitPeer(
      fixture.cred.deviceId,
      createHash('sha256').update(fixture.cred.relayToken!, 'utf8').digest('hex'),
    );

    // Disable device on host: handshake over Relay must fail fast via session.reset (<< 8s handshake timeout).
    fixture.devices.setDeviceEnabled(fixture.cred.deviceId, false);
    const startedDisabled = Date.now();
    await assert.rejects(
      connectPairedHost({
        crypto: nodeCryptoProvider,
        cred: { ...fixture.cred, relayUrl: relay.httpUrl, lanHint: undefined },
        networkKind: 'cellular',
        handshakeTimeoutMs: 6_000,
        createSocket: createNodeWsAdapter,
      }),
      (err: unknown) => (err as { code?: string })?.code === 'DEVICE_DISABLED',
    );
    assert.ok(Date.now() - startedDisabled < 3_000, 'disabled device must fail fast via session.reset');

    // Revoke device on host only (without revoking on relay yet): unauthenticated session.reset must fail fast
    // as E2EE_HANDSHAKE_FAILED and NEVER wipe credentials via DEVICE_REVOKED.
    fixture.devices.revokeDevice(fixture.cred.deviceId);
    const startedRevoked = Date.now();
    await assert.rejects(
      connectPairedHost({
        crypto: nodeCryptoProvider,
        cred: { ...fixture.cred, relayUrl: relay.httpUrl, lanHint: undefined },
        networkKind: 'cellular',
        handshakeTimeoutMs: 6_000,
        createSocket: createNodeWsAdapter,
      }),
      (err: unknown) => (err as { code?: string })?.code === 'E2EE_HANDSHAKE_FAILED',
    );
    assert.ok(
      Date.now() - startedRevoked < 3_000,
      'revoked handshake over relay must fail fast without credential wipe',
    );

    hostClient.close();
  } finally {
    await relay.close();
  }
});

test('AC-RTR-4: desktop remote service recovers automatically after losing local relay hostToken and surfaces RELAY_REGISTRATION_REJECTED on 403', async () => {
  const relay = await startRelayServer({ host: '127.0.0.1', port: 0, requireRegisterSignature: true });
  const store = createMemoryStore();
  const vaultMap = new Map<string, string>();
  const secrets = {
    async get(id: string) {
      return vaultMap.get(id);
    },
    async set(id: string, value: string) {
      vaultMap.set(id, value);
    },
  };
  const identitySvc = createHostIdentityService(store, secrets);
  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.9',
    getHostIdentity: async () => {
      const id = await identitySvc.ensure();
      return { hostId: id.hostId, hostName: 'Recovery Mac' };
    },
    isEnabled: () => true,
    invokeHostAction: async () => ({ ok: true, value: {} }),
  });

  // 1. Register host, persist token, then simulate losing the persisted hostToken (e.g. first-register timeout / vault loss).
  const svc1 = createRemoteService({
    store,
    secrets,
    getIdentity: () => identitySvc.ensure(),
    gateway,
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseMdns: false,
    defaultRelayUrl: relay.httpUrl,
  });
  try {
    await svc1.handlers['remote.setEnabled']({ enabled: true });
    await svc1.relayClient!.waitOnline(4_000);
    const tokenKey = [...vaultMap.keys()].find((k) => k.startsWith('remote-relay-host-token-'));
    assert.ok(tokenKey, 'expected persisted relay host token key');
    const firstToken = vaultMap.get(tokenKey);
    await svc1.close();

    // Delete only the relay host token while preserving host identity seed & hostId.
    vaultMap.delete(tokenKey);

    let clockMs = Date.now() + 2_000;
    const svc2 = createRemoteService({
      store,
      secrets,
      getIdentity: () => identitySvc.ensure(),
      gateway,
      lanHost: '127.0.0.1',
      lanPort: 0,
      advertiseMdns: false,
      defaultRelayUrl: relay.httpUrl,
      now: () => clockMs,
    });
    try {
      // Concurrently start listeners and resolve push delivery target: in-flight deduplication must
      // prevent duplicate token rotations that would kick the newly started relayClient with 4409.
      const [, pushTarget] = await Promise.all([svc2.startIfEnabled(), svc2.resolvePushDeliveryTarget()]);
      await svc2.relayClient!.waitOnline(4_000);
      assert.equal(svc2.relayClient!.status, 'online');
      const recoveredToken = vaultMap.get(tokenKey);
      assert.ok(recoveredToken && recoveredToken !== firstToken, 'must persist rotated hostToken after recovery');
      assert.equal(pushTarget.mode, 'relay');
      if (pushTarget.mode === 'relay') {
        assert.equal(pushTarget.hostToken, recoveredToken);
      }
    } finally {
      await svc2.close();
    }

    // 1b. Secret vault write failure logs redacted warning without leaking hostToken while still coming online.
    const prevLogger = getGlobalDiagnosticsLogger();
    const diagLogger = new DiagnosticsLogger({ level: 'debug' });
    setGlobalDiagnosticsLogger(diagLogger);
    vaultMap.delete(tokenKey);
    clockMs += 2_000;
    const svcVaultFail = createRemoteService({
      store,
      secrets: {
        async get(id: string) {
          return id === tokenKey ? undefined : vaultMap.get(id);
        },
        async set(id: string, value: string) {
          if (id === tokenKey) {
            throw new Error('KEYCHAIN_UNAVAILABLE');
          }
          vaultMap.set(id, value);
        },
      },
      getIdentity: () => identitySvc.ensure(),
      gateway,
      lanHost: '127.0.0.1',
      lanPort: 0,
      advertiseMdns: false,
      defaultRelayUrl: relay.httpUrl,
      now: () => clockMs,
    });
    try {
      await svcVaultFail.startIfEnabled();
      await svcVaultFail.relayClient!.waitOnline(4_000);
      assert.equal(svcVaultFail.relayClient!.status, 'online');
      const pushAuth = await svcVaultFail.resolvePushDeliveryTarget();
      assert.equal(pushAuth.mode, 'relay');
      const secretToken = pushAuth.mode === 'relay' ? pushAuth.hostToken : undefined;
      assert.ok(secretToken, 'memory cache must still retain hostToken when vault persistence fails');
      const warnRecords = diagLogger.tail({ scope: 'remote:service', limit: 20 }).records;
      const persistWarn = warnRecords.find(
        (r) => r.level === 'warn' && r.msg.includes('Failed to persist relay host token in secret vault'),
      );
      assert.ok(persistWarn, 'expected redacted warning when secret vault write fails');
      assert.equal(JSON.stringify(warnRecords).includes(secretToken!), false, 'hostToken must never leak in logs');
    } finally {
      await svcVaultFail.close();
      setGlobalDiagnosticsLogger(prevLogger);
    }
  } finally {
    await relay.close();
  }

  // 2. When a relay rejects registration with HTTP 403, desktop reports RELAY_REGISTRATION_REJECTED.
  const rejectServer = createServer((req, res) => {
    if (req.url === '/v1/hosts/register') {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'FORBIDDEN' } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => rejectServer.listen(0, '127.0.0.1', resolve));
  const rejectPort = (rejectServer.address() as AddressInfo).port;
  const svcReject = createRemoteService({
    store: createMemoryStore(),
    secrets: {
      async get() {
        return undefined;
      },
      async set() {},
    },
    getIdentity: () => identitySvc.ensure(),
    gateway,
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseMdns: false,
    defaultRelayUrl: `http://127.0.0.1:${rejectPort}`,
  });
  try {
    await svcReject.handlers['remote.setEnabled']({ enabled: true });
    const state = (await svcReject.handlers['remote.getState']({})) as { relay: { errorCode?: string } };
    assert.equal(state.relay.errorCode, 'RELAY_REGISTRATION_REJECTED');
  } finally {
    await svcReject.close();
    rejectServer.closeAllConnections?.();
    await new Promise<void>((resolve) => rejectServer.close(() => resolve()));
    gateway.close();
  }
});

test('AC-3/AC-6: host logs redacted peer lifecycle and probeOrReconnect rapidly recycles stale sockets while keeping live sockets intact', async () => {
  const prevLogger = getGlobalDiagnosticsLogger();
  const diagLogger = new DiagnosticsLogger({ level: 'info' });
  setGlobalDiagnosticsLogger(diagLogger);

  // 1. Live relay session logs Remote peer authenticated & disconnected with route + deviceId.
  const relay = await startRelayServer({ host: '127.0.0.1', port: 0 });
  const fixture = await setupPairedHostFixture();
  const reg = relay.registerHost(fixture.identity.hostId);
  const hostClient = createHostRelayClient({
    relayHttpUrl: relay.httpUrl,
    relayWsUrl: relay.wsUrl,
    hostToken: reg.hostToken,
    getIdentity: () => fixture.identitySvc.ensure(),
    devices: fixture.devices,
    gateway: fixture.gateway,
    pingIntervalMs: 60_000,
  });

  try {
    hostClient.start();
    await hostClient.waitOnline(4_000);
    await hostClient.admitPeer(
      fixture.cred.deviceId,
      createHash('sha256').update(fixture.cred.relayToken, 'utf8').digest('hex'),
    );

    const connected = await connectPairedHost({
      crypto: nodeCryptoProvider,
      cred: {
        ...fixture.cred,
        relayUrl: relay.httpUrl,
      },
      networkKind: 'cellular',
      createSocket: (url) => new WebSocket(url) as unknown as WebSocketLike,
    });

    // Live probeOrReconnect must keep healthy socket online without dropping active peer.
    hostClient.probeOrReconnect('network_resume', 2_000);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(hostClient.status, 'online');

    connected.close(1000, 'done');
    await new Promise((r) => setTimeout(r, 80));

    const sessionRecords = diagLogger.tail({ scope: 'remote:session', limit: 30 }).records;
    assert.ok(
      sessionRecords.some(
        (r) =>
          r.msg === 'Remote peer authenticated' &&
          r.data?.mode === 'relay' &&
          r.data?.deviceId === fixture.cred.deviceId &&
          typeof r.data?.handshakeMs === 'number',
      ),
      'expected info log on remote peer authentication',
    );
    assert.ok(
      sessionRecords.some(
        (r) =>
          r.msg === 'Remote peer disconnected' &&
          r.data?.mode === 'relay' &&
          r.data?.deviceId === fixture.cred.deviceId,
      ),
      'expected info log on remote peer disconnect',
    );
  } finally {
    hostClient.close();
    fixture.gateway.close();
    await relay.close();
  }

  // 2. Stale/blackhole relay socket must be terminated within probeTimeoutMs on probeOrReconnect().
  let serverConnCount = 0;
  const blackholeMode = true;
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', resolve));
  const wsPort = (wss.address() as AddressInfo).port;
  wss.on('connection', (sock) => {
    serverConnCount++;
    sock.on('message', (raw) => {
      if (!blackholeMode && raw.toString('utf8') === RELAY_PING_FRAME) {
        sock.send(RELAY_PONG_FRAME);
      }
    });
  });

  const fixture2 = await setupPairedHostFixture();
  const staleClient = createHostRelayClient({
    relayHttpUrl: `http://127.0.0.1:${wsPort}`,
    relayWsUrl: `ws://127.0.0.1:${wsPort}/v1/ws`,
    hostToken: 'test-host-token',
    getIdentity: () => fixture2.identitySvc.ensure(),
    devices: fixture2.devices,
    gateway: fixture2.gateway,
    pingIntervalMs: 60_000,
  });
  try {
    staleClient.start();
    await staleClient.waitOnline(2_000);
    assert.equal(serverConnCount, 1);

    // Silence server replies -> probeOrReconnect(120ms) must terminate zombie socket and reconnect.
    staleClient.probeOrReconnect('network_resume', 120);
    const deadline = Date.now() + 2_000;
    while (serverConnCount < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(serverConnCount >= 2, `expected stale socket termination and reconnect, saw ${serverConnCount} conns`);
    const relayRecords = diagLogger.tail({ scope: 'remote:relay', limit: 30 }).records;
    assert.ok(
      relayRecords.some((r) => r.msg === 'Relay resume liveness probe timed out; terminating stale socket'),
      'expected resume liveness probe timeout warning',
    );
  } finally {
    staleClient.close();
    fixture2.gateway.close();
    for (const c of wss.clients) c.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    setGlobalDiagnosticsLogger(prevLogger);
  }
});

test('AC-4/AC-5: performRelayHttpRequest enforces timeout + CONNECT proxy tunneling and LAN pairing delegates failed admission to schedulePeerSync', async () => {
  // 1. Direct timeout enforcement on stalled HTTP server.
  const hangServer = createServer((_req, _res) => {
    // Intentionally never respond.
  });
  await new Promise<void>((resolve) => hangServer.listen(0, '127.0.0.1', resolve));
  const hangPort = (hangServer.address() as AddressInfo).port;
  try {
    await assert.rejects(
      performRelayHttpRequest({
        url: `http://127.0.0.1:${hangPort}/v1/peers/admit`,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        timeoutMs: 80,
      }),
    );
  } finally {
    hangServer.closeAllConnections?.();
    await new Promise<void>((resolve) => hangServer.close(() => resolve()));
  }

  // 2. HTTP CONNECT proxy tunneling for control-plane requests.
  const targetServer = createServer((req, res) => {
    if (req.url === '/v1/peers/admit' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ admitted: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
  const targetPort = (targetServer.address() as AddressInfo).port;

  let connectRequests = 0;
  const proxyServer = createServer();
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
    clientSocket.on('error', () => upstream.destroy());
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const proxyPort = (proxyServer.address() as AddressInfo).port;

  try {
    const proxiedRes = await performRelayHttpRequest({
      url: `http://127.0.0.1:${targetPort}/v1/peers/admit`,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: 'mob-1', tokenHash: 'a'.repeat(64) }),
      proxyUrl: `http://127.0.0.1:${proxyPort}`,
      timeoutMs: 3_000,
    });
    assert.equal(proxiedRes.ok, true);
    assert.equal(proxiedRes.status, 200);
    assert.deepEqual(await proxiedRes.json(), { admitted: true });
    assert.equal(connectRequests, 1);
  } finally {
    proxyServer.closeAllConnections?.();
    targetServer.closeAllConnections?.();
    await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    await new Promise<void>((resolve) => targetServer.close(() => resolve()));
  }

  // 3. AC-5: LAN pairing admission failure delegates to relayClient.schedulePeerSync().
  let peerSyncScheduled = 0;
  let lanDecided = false;
  const warnings: string[] = [];
  const fakeRelay = {
    status: 'online' as const,
    admitPeer: async () => {
      throw new Error('RELAY_HTTP_503');
    },
    schedulePeerSync: () => {
      peerSyncScheduled++;
    },
  };
  const backend = createRemotePairingBackend({
    getLanServer: () =>
      ({
        decideLanPairing: () => {
          lanDecided = true;
        },
      }) as never,
    getRelayClient: () => fakeRelay as never,
    isActive: () => true,
    onWarn: (msg) => warnings.push(msg),
  });

  await backend.sendDecision(
    'lan',
    'req-1',
    true,
    { hostId: 'host-1', deviceId: 'mob-1', devicePubKey: 'pk', authEpoch: 1, issuedAt: 1, sig: 's' } as never,
    'thdev_host-1_secret',
  );
  assert.equal(lanDecided, true);
  assert.equal(peerSyncScheduled, 1);
  assert.ok(warnings.some((w) => w.includes('scheduling durable peer sync')));
});

test('AC-4/AC-6 CR regressions: proxy CONNECT timeout closes pending TCP socket, direct body stall times out, and probeOrReconnect respects 429 cooldown', async () => {
  // 1. Blackhole proxy CONNECT timeout must destroy pending TCP socket immediately (no FD leak).
  let serverSocketClosed = false;
  const blackholeSockets = new Set<net.Socket>();
  const blackholeProxy = net.createServer((sock) => {
    blackholeSockets.add(sock);
    sock.resume();
    sock.on('close', () => {
      serverSocketClosed = true;
      blackholeSockets.delete(sock);
    });
    // Intentionally never reply to HTTP CONNECT.
  });
  await new Promise<void>((resolve) => blackholeProxy.listen(0, '127.0.0.1', resolve));
  const blackholePort = (blackholeProxy.address() as AddressInfo).port;
  try {
    await assert.rejects(
      performRelayHttpRequest({
        url: 'https://relay.example.invalid/v1/peers/admit',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        proxyUrl: `http://127.0.0.1:${blackholePort}`,
        timeoutMs: 80,
      }),
      /RELAY_HTTP_TIMEOUT/,
    );
    const closeDeadline = Date.now() + 1_000;
    while (!serverSocketClosed && Date.now() < closeDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(serverSocketClosed, true, 'pending proxy CONNECT socket must close immediately on timeout');
  } finally {
    for (const s of blackholeSockets) s.destroy();
    await new Promise<void>((resolve) => blackholeProxy.close(() => resolve()));
  }

  // 2. Direct HTTP response that sends 200 headers + partial body then stalls must still time out.
  const bodyHangServer = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"partial":');
    // Intentionally never call res.end().
  });
  await new Promise<void>((resolve) => bodyHangServer.listen(0, '127.0.0.1', resolve));
  const bodyHangPort = (bodyHangServer.address() as AddressInfo).port;
  try {
    await assert.rejects(
      performRelayHttpRequest({
        url: `http://127.0.0.1:${bodyHangPort}/v1/info`,
        method: 'GET',
        timeoutMs: 90,
      }),
      /RELAY_HTTP_TIMEOUT/,
    );
  } finally {
    bodyHangServer.closeAllConnections?.();
    await new Promise<void>((resolve) => bodyHangServer.close(() => resolve()));
  }

  // 3. probeOrReconnect must respect active 429 Retry-After cooldown instead of bypassing rate limit.
  let rateLimitedRequests = 0;
  const rlServer = createServer((_req, res) => {
    rateLimitedRequests++;
    res.writeHead(429, { 'retry-after': '10' });
    res.end('Too Many Requests');
  });
  await new Promise<void>((resolve) => rlServer.listen(0, '127.0.0.1', resolve));
  const rlPort = (rlServer.address() as AddressInfo).port;
  const fixture = await setupPairedHostFixture();
  const rlClient = createHostRelayClient({
    relayHttpUrl: `http://127.0.0.1:${rlPort}`,
    relayWsUrl: `ws://127.0.0.1:${rlPort}/v1/ws`,
    hostToken: 'test-token',
    getIdentity: () => fixture.identitySvc.ensure(),
    devices: fixture.devices,
    gateway: fixture.gateway,
  });
  try {
    rlClient.start();
    const firstDeadline = Date.now() + 1_500;
    while (rateLimitedRequests < 1 && Date.now() < firstDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(rateLimitedRequests, 1);
    await new Promise((r) => setTimeout(r, 40));

    // Calling probeOrReconnect during 10s 429 cooldown must NOT issue an immediate reconnect.
    rlClient.probeOrReconnect('network_resume', 200);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(rateLimitedRequests, 1, 'probeOrReconnect must not bypass active 429 Retry-After cooldown');
  } finally {
    rlClient.close();
    fixture.gateway.close();
    rlServer.closeAllConnections?.();
    await new Promise<void>((resolve) => rlServer.close(() => resolve()));
  }
});

test('AC-3/AC-6 CR regressions: session-runner avoids re-entrant link.close, sanitizes untrusted reasons, and onNetworkResume respects 429 & dedupes bursts', async () => {
  // 1. sanitizeLogReason strips control characters and caps length at 64 chars.
  assert.equal(sanitizeLogReason('  peer\r\n\tclosed\x00now  '), 'peer   closed now');
  assert.equal(sanitizeLogReason('   \n\t  '), undefined);
  const longReason = sanitizeLogReason('x'.repeat(100));
  assert.equal(longReason, `${'x'.repeat(64)}…`);

  // 2. link.onClose triggering teardown must NOT re-entrantly call link.close().
  const fixture = await setupPairedHostFixture();
  let closeCalls = 0;
  let fireClose: ((code: number, reason: string) => void) | undefined;
  const fakeLink = {
    mode: 'relay' as const,
    bufferedAmount: () => 0,
    send() {},
    close() {
      closeCalls++;
    },
    onOpen: () => () => {},
    onFrame: () => () => {},
    onDrain: () => () => {},
    onClose(fn: (code: number, reason: string) => void) {
      fireClose = fn;
      return () => {};
    },
  };
  const runner = attachHostSessionRunner({
    getIdentity: () => fixture.identitySvc.ensure(),
    devices: fixture.devices,
    gateway: fixture.gateway,
    link: fakeLink,
  });
  fireClose?.(1006, 'remote_drop');
  assert.equal(closeCalls, 0, 'teardown triggered by link.onClose must not re-entrantly call link.close()');
  runner.close();
  fixture.gateway.close();

  // 3. onNetworkResume must coalesce rapid multi-window bursts and preserve active 429 registration cooldown.
  let regHits = 0;
  const reg429Server = createServer((req, res) => {
    if (req.url === '/v1/hosts/register') {
      regHits++;
      res.writeHead(429, { 'retry-after': '15' });
      res.end('rate limited');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => reg429Server.listen(0, '127.0.0.1', resolve));
  const regPort = (reg429Server.address() as AddressInfo).port;
  const svcFixture = await setupPairedHostFixture();
  let clock = 1_700_000_000_000;
  const svc = createRemoteService({
    store: createMemoryStore(),
    secrets: {
      async get() {
        return undefined;
      },
      async set() {},
    },
    getIdentity: () => svcFixture.identitySvc.ensure(),
    gateway: svcFixture.gateway,
    lanHost: '127.0.0.1',
    lanPort: 0,
    advertiseMdns: false,
    defaultRelayUrl: `http://127.0.0.1:${regPort}`,
    now: () => clock,
  });
  try {
    await svc.handlers['remote.setEnabled']({ enabled: true });
    assert.equal(regHits, 1);

    // Rapid burst + even after 1s debounce, active RATE_LIMITED retry timer must not be cleared.
    svc.onNetworkResume();
    svc.onNetworkResume();
    clock += 1_000;
    svc.onNetworkResume();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(regHits, 1, 'onNetworkResume must not bypass active 429 registration cooldown');
  } finally {
    await svc.close();
    svcFixture.gateway.close();
    reg429Server.closeAllConnections?.();
    await new Promise<void>((resolve) => reg429Server.close(() => resolve()));
  }
});
