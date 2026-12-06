import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeAllowlistHash,
  computePairProof,
  createClientHandshake,
  decodeBase64Url,
  deriveVerifyCode,
  DualLaneScheduler,
  encodeBase64Url,
  parsePairUri,
  selectBestTransport,
  verifyDeviceCert,
  type DeviceCert,
  type EncryptedSession,
  type RelayEnvelope,
  type RemoteLane,
  type RemoteMessage,
  type TransportLink,
  type WirePacket,
} from '@tidehand/remote-protocol';
import { nobleCryptoProvider } from '@tidehand/remote-protocol/noble';
import { startRelayServer } from '@tidehand/remote-relay';
import WebSocket from 'ws';
import type { Data, HostResponse, Item, Store } from '../../shared/host';
import {
  createHostIdentityService,
  createHostPairingCoordinator,
  createHostRelayClient,
  createRemoteDeviceStore,
  createRemoteGateway,
  startHostLanServer,
  wrapWsAsTransportLink,
} from './index';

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

function createMemoryVault() {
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

/** Connects a mobile client over either LAN WS or Relay WS and completes M05 E2EE handshake. */
async function connectMobileSession(params: {
  link: TransportLink;
  hostId: string;
  hostPubKey: Uint8Array;
  deviceId: string;
  deviceSeed: Uint8Array;
  cert: DeviceCert;
  relayWrapTo?: string;
}): Promise<{
  session: EncryptedSession;
  scheduler: DualLaneScheduler;
  invoke(action: string, input?: Data, lane?: RemoteLane): Promise<Extract<RemoteMessage, { kind: 'rpc.result' }>>;
  close(): void;
}> {
  const clientHs = createClientHandshake({
    crypto: nobleCryptoProvider,
    hostId: params.hostId,
    hostPubKey: params.hostPubKey,
    deviceId: params.deviceId,
    deviceSeed: params.deviceSeed,
    cert: params.cert,
  });

  const scheduler = new DualLaneScheduler();
  scheduler.attachLink(params.link);

  const sendWire = (lane: RemoteLane, packet: WirePacket, id: string) => {
    const serialized = JSON.stringify(packet);
    if (params.relayWrapTo) {
      const env: RelayEnvelope = {
        v: 1,
        kind: 'forward',
        to: params.relayWrapTo,
        lane,
        ciphertext: serialized,
      };
      scheduler.enqueue({ id, lane, data: JSON.stringify(env) });
    } else {
      scheduler.enqueue({ id, lane, data: serialized });
    }
  };

  let session: EncryptedSession | undefined;
  const pendingRpc = new Map<string, (msg: Extract<RemoteMessage, { kind: 'rpc.result' }>) => void>();

  const established = new Promise<EncryptedSession>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MOBILE_HANDSHAKE_TIMEOUT')), 4_000);
    params.link.onFrame((raw) => {
      let wireText = raw;
      if (params.relayWrapTo) {
        const env = JSON.parse(raw) as RelayEnvelope;
        if (env.kind !== 'forward' || typeof env.ciphertext !== 'string') return;
        wireText = env.ciphertext;
      }
      const packet = JSON.parse(wireText) as WirePacket;
      if (packet.kind === 'handshake' && packet.message.kind === 'e2ee.host.accept') {
        try {
          const done = clientHs.complete(packet.message);
          session = done.session;
          sendWire('control', { kind: 'handshake', message: done.confirmMessage }, `hs:confirm:${clientHs.sessionId}`);
          clearTimeout(timer);
          resolve(done.session);
        } catch (err) {
          clearTimeout(timer);
          reject(err);
        }
        return;
      }
      if (packet.kind === 'frame' && session) {
        const decrypted = session.decrypt(packet.frame);
        if (decrypted.message.kind === 'rpc.result') {
          const waiter = pendingRpc.get(decrypted.message.id);
          if (waiter) {
            pendingRpc.delete(decrypted.message.id);
            waiter(decrypted.message);
          }
        }
      }
    });
  });

  sendWire('control', { kind: 'handshake', message: clientHs.initMessage }, `hs:init:${clientHs.sessionId}`);
  const activeSession = await established;

  let reqSeq = 0;
  return {
    session: activeSession,
    scheduler,
    invoke(action: string, input: Data = {}, lane: RemoteLane = 'control') {
      const id = `rpc-${++reqSeq}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`RPC_TIMEOUT:${action}`)), 4_000);
        pendingRpc.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        const frame = activeSession.encrypt(lane, { kind: 'rpc.invoke', id, action, input });
        sendWire(lane, { kind: 'frame', frame, msgId: `${lane}:${frame.seq}` }, `rpc:${id}`);
      });
    },
    close() {
      activeSession.close();
      scheduler.detachLink(true);
    },
  };
}

function connectWsLink(url: string, mode: 'lan' | 'relay', token?: string): Promise<TransportLink> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, token ? { headers: { authorization: `Bearer ${token}` } } : undefined);
    ws.once('open', () => resolve(wrapWsAsTransportLink(ws, mode)));
    ws.once('error', reject);
  });
}

test('AC-M04-1 & AC-M04-2 & AC-M04-3 & AC-M02-4: end-to-end QR pairing over relay, MITM rejection, one-shot/expiry, and zero-knowledge relay audit', async () => {
  const auditedFrames: RelayEnvelope[] = [];
  const relay = await startRelayServer({
    host: '127.0.0.1',
    port: 0,
    onForwardAudit: (env) => auditedFrames.push(env),
  });

  const store = createMemoryStore();
  const vault = createMemoryVault();
  const identityService = createHostIdentityService(store, vault);
  const identity = await identityService.ensure();
  const devices = createRemoteDeviceStore(store);
  devices.updateSettings({ enabled: true });

  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.0',
    getHostIdentity: async () => ({ hostId: identity.hostId, hostName: identity.hostName }),
    isEnabled: () => devices.getSettings().enabled,
    invokeHostAction: async (action): Promise<HostResponse> => {
      if (action === 'bots.list') {
        return {
          ok: true,
          value: [{ id: 'bot-secret-1', name: 'TopSecretBot', workspacePath: '/Users/alice/ConfidentialRepo' }],
        };
      }
      return { ok: false, error: { code: 'ACTION_UNAVAILABLE' } };
    },
  });

  const { hostToken } = relay.registerHost(identity.hostId);
  let pairing!: ReturnType<typeof createHostPairingCoordinator>;
  const relayClient = createHostRelayClient({
    relayHttpUrl: relay.httpUrl,
    relayWsUrl: relay.wsUrl,
    hostToken,
    getIdentity: () => identityService.ensure(),
    devices,
    gateway,
    onPairSubmitted: (req) => pairing.ingestSubmission(req, 'relay'),
  });

  pairing = createHostPairingCoordinator({
    getIdentity: () => identityService.ensure(),
    devices,
    backend: {
      registerJoinCode: (hash, ttl) => relayClient.registerJoinCode(hash, ttl),
      sendDecision: async (_src, reqId, approve, cert, relayToken) => {
        await relayClient.decidePairing(reqId, approve, cert, relayToken);
      },
    },
  });

  try {
    relayClient.start();
    await relayClient.waitOnline();

    // 1. AC-M04-1: Full QR pairing flow.
    const started = await pairing.startPairing({ relayUrl: relay.httpUrl });
    const parsedQr = parsePairUri(started.pairUri);
    assert.ok(parsedQr);
    assert.equal(parsedQr.hostId, identity.hostId);

    const mobileSeed = nobleCryptoProvider.randomBytes(32);
    const mobilePubB64 = encodeBase64Url(nobleCryptoProvider.ed25519PublicKey(mobileSeed));
    const pairSecretBytes = decodeBase64Url(parsedQr.pairSecret)!;
    const proof = computePairProof(nobleCryptoProvider, pairSecretBytes, parsedQr.hostId, 'iphone-17', mobilePubB64);
    const mobileVerifyCode = deriveVerifyCode(nobleCryptoProvider, pairSecretBytes, parsedQr.hostPubKey, mobilePubB64);

    const submitRes = await fetch(new URL('/v1/pair/submit', parsedQr.relayUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        hostId: parsedQr.hostId,
        joinCode: parsedQr.joinCode,
        deviceId: 'iphone-17',
        deviceName: 'Demo iPhone 17',
        platform: 'ios',
        devicePubKey: mobilePubB64,
        proof,
      }),
    });
    assert.equal(submitRes.status, 202);
    const submitted = (await submitRes.json()) as { requestId: string; pollToken: string };

    // AC-M04-3: Reusing the same one-shot joinCode is immediately rejected.
    const reuseRes = await fetch(new URL('/v1/pair/submit', parsedQr.relayUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        hostId: parsedQr.hostId,
        joinCode: parsedQr.joinCode,
        deviceId: 'iphone-evil',
        deviceName: 'Evil',
        platform: 'ios',
        devicePubKey: mobilePubB64,
        proof,
      }),
    });
    assert.equal(reuseRes.status, 400);
    const reuseBody = (await reuseRes.json()) as { error: { code: string } };
    assert.equal(reuseBody.error.code, 'PAIR_CODE_INVALID');

    // Wait for host to receive pending pairing and verify identical 6-digit verifyCode.
    const deadline = Date.now() + 2_000;
    while (pairing.listPending().length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const pendingList = pairing.listPending();
    assert.equal(pendingList.length, 1);
    assert.equal(pendingList[0]!.verifyCode, mobileVerifyCode);

    // Host owner approves on Mac -> mobile polls once and verifies host-signed cert.
    const pollPromise = fetch(new URL(`/v1/pair/poll/${submitted.requestId}?waitMs=5000`, parsedQr.relayUrl), {
      headers: { 'x-tidehand-poll-token': submitted.pollToken },
    });
    await pairing.decidePairing(submitted.requestId, true);

    const pollRes = await pollPromise;
    assert.equal(pollRes.status, 200);
    const pollBody = (await pollRes.json()) as { status: string; cert: DeviceCert; relayToken: string };
    assert.equal(pollBody.status, 'approved');
    assert.ok(pollBody.relayToken);

    const hostPubBytes = decodeBase64Url(parsedQr.hostPubKey)!;
    const verifiedCert = verifyDeviceCert(nobleCryptoProvider, hostPubBytes, parsedQr.hostId, pollBody.cert);
    assert.ok(verifiedCert);

    // AC-M04-2 (forged cert check): cert signed by attacker fails verification against QR hostPubKey.
    const attackerSeed = nobleCryptoProvider.randomBytes(32);
    const attackerPub = nobleCryptoProvider.ed25519PublicKey(attackerSeed);
    assert.equal(verifyDeviceCert(nobleCryptoProvider, attackerPub, parsedQr.hostId, pollBody.cert), null);

    // Connect over Relay with full E2EE and invoke bots.list!
    const relayLink = await connectWsLink(relay.wsUrl, 'relay', pollBody.relayToken);
    const mobileClient = await connectMobileSession({
      link: relayLink,
      hostId: parsedQr.hostId,
      hostPubKey: hostPubBytes,
      deviceId: 'iphone-17',
      deviceSeed: mobileSeed,
      cert: verifiedCert,
      relayWrapTo: parsedQr.hostId,
    });

    const rpcRes = await mobileClient.invoke('bots.list');
    assert.equal(rpcRes.ok, true);
    if (rpcRes.ok) {
      const json = JSON.stringify(rpcRes.value);
      assert.equal(json.includes('TopSecretBot'), true);
      assert.equal(json.includes('/Users/'), false);
    }

    // AC-M02-4: Zero-knowledge relay audit — ZERO plaintext leaked across all captured relay frames.
    assert.ok(auditedFrames.length >= 2);
    const allRelayWire = JSON.stringify(auditedFrames);
    assert.equal(allRelayWire.includes('TopSecretBot'), false);
    assert.equal(allRelayWire.includes('bots.list'), false);
    assert.equal(allRelayWire.includes('ConfidentialRepo'), false);

    // AC-M04-2 (MITM tampered devicePubKey on submit): rejected silently without desktop prompt.
    const qr2 = await pairing.startPairing({ relayUrl: relay.httpUrl });
    const parsed2 = parsePairUri(qr2.pairUri)!;
    const tamperedPub = (mobilePubB64[0] === 'A' ? 'B' : 'A') + mobilePubB64.slice(1);
    const mitmSubmit = await fetch(new URL('/v1/pair/submit', parsed2.relayUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        hostId: parsed2.hostId,
        joinCode: parsed2.joinCode,
        deviceId: 'iphone-mitm',
        deviceName: 'MITM',
        platform: 'ios',
        devicePubKey: tamperedPub,
        proof, // proof does NOT match tamperedPub / qr2 pairSecret
      }),
    });
    const mitmData = (await mitmSubmit.json()) as { requestId: string; pollToken: string };
    const mitmPoll = await fetch(new URL(`/v1/pair/poll/${mitmData.requestId}?waitMs=3000`, parsed2.relayUrl), {
      headers: { 'x-tidehand-poll-token': mitmData.pollToken },
    });
    const mitmPollBody = (await mitmPoll.json()) as { status: string };
    assert.equal(mitmPollBody.status, 'rejected');
    assert.equal(pairing.listPending().length, 0);

    mobileClient.close();
  } finally {
    pairing.close();
    relayClient.close();
    gateway.close();
    await relay.close();
  }
});

test('AC-M04-4 & AC-M02-1 & AC-M02-2 & AC-M02-3: offline LAN pairing, LAN-first zero-relay routing, Wi-Fi->5G seamless switch, and dual-lane preemption', async () => {
  const auditedFrames: RelayEnvelope[] = [];
  const relay = await startRelayServer({
    host: '127.0.0.1',
    port: 0,
    onForwardAudit: (env) => auditedFrames.push(env),
  });

  const store = createMemoryStore();
  const vault = createMemoryVault();
  const identityService = createHostIdentityService(store, vault);
  const identity = await identityService.ensure();
  const devices = createRemoteDeviceStore(store);
  devices.updateSettings({ enabled: true });

  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.0',
    getHostIdentity: async () => ({ hostId: identity.hostId, hostName: identity.hostName }),
    isEnabled: () => devices.getSettings().enabled,
    invokeHostAction: async (action): Promise<HostResponse> => {
      if (action === 'attention.list') return { ok: true, value: [{ id: 'att-urgent', status: 'pending' }] };
      if (action === 'bots.list') return { ok: true, value: [{ id: 'bot-lan', name: 'LanBot' }] };
      return { ok: true, value: { ok: true } };
    },
  });

  const { hostToken } = relay.registerHost(identity.hostId);
  let pairing!: ReturnType<typeof createHostPairingCoordinator>;
  const lanServer = await startHostLanServer({
    host: '127.0.0.1',
    port: 0,
    advertiseMdns: false,
    getIdentity: () => identityService.ensure(),
    devices,
    gateway,
    onLanPairSubmitted: (sub) => pairing.ingestSubmission(sub, 'lan'),
  });

  const relayClient = createHostRelayClient({
    relayHttpUrl: relay.httpUrl,
    relayWsUrl: relay.wsUrl,
    hostToken,
    getIdentity: () => identityService.ensure(),
    devices,
    gateway,
    onPairSubmitted: (req) => pairing.ingestSubmission(req, 'relay'),
  });

  pairing = createHostPairingCoordinator({
    getIdentity: () => identityService.ensure(),
    devices,
    backend: {
      registerJoinCode: async (hash, ttl) => {
        lanServer.registerLanJoinCode(hash, ttl);
      },
      sendDecision: async (src, reqId, approve, cert, relayToken) => {
        if (src === 'lan') {
          lanServer.decideLanPairing(reqId, approve, cert, relayToken);
          // Also admit relay peer token for the later Wi-Fi -> 5G switch test.
          if (approve && cert && relayToken) {
            const { sha256Hex } = await import('@tidehand/remote-relay');
            relay.store.upsertPeer({
              peerId: cert.deviceId,
              hostId: cert.hostId,
              role: 'device',
              tokenHash: sha256Hex(relayToken),
              createdAt: Date.now(),
            });
          }
        } else {
          await relayClient.decidePairing(reqId, approve, cert, relayToken);
        }
      },
    },
  });

  try {
    relayClient.start();
    await relayClient.waitOnline();

    // 1. AC-M04-4: Pure LAN offline pairing via lanHint (relay never touched).
    const started = await pairing.startPairing({
      relayUrl: relay.httpUrl,
      lanHint: `127.0.0.1:${lanServer.port}`,
    });
    const parsed = parsePairUri(started.pairUri)!;
    const mobileSeed = nobleCryptoProvider.randomBytes(32);
    const mobilePubB64 = encodeBase64Url(nobleCryptoProvider.ed25519PublicKey(mobileSeed));
    const pairSecretBytes = decodeBase64Url(parsed.pairSecret)!;
    const proof = computePairProof(nobleCryptoProvider, pairSecretBytes, parsed.hostId, 'pixel-9', mobilePubB64);

    const submitRes = await fetch(`http://${parsed.lanHint}/v1/pair/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        hostId: parsed.hostId,
        joinCode: parsed.joinCode,
        deviceId: 'pixel-9',
        deviceName: 'Pixel 9',
        platform: 'android',
        devicePubKey: mobilePubB64,
        proof,
      }),
    });
    assert.equal(submitRes.status, 202);
    const { requestId, pollToken } = (await submitRes.json()) as { requestId: string; pollToken: string };
    const pollPromise = fetch(`http://${parsed.lanHint}/v1/pair/poll/${requestId}?waitMs=3000`, {
      headers: { 'x-tidehand-poll-token': pollToken },
    });
    await pairing.decidePairing(requestId, true);
    const { cert, relayToken } = (await (await pollPromise).json()) as { cert: DeviceCert; relayToken: string };

    // 2. AC-M02-1: RouteSelector prefers LAN within 800ms; relay receives ZERO frames!
    const selectedLan = await selectBestTransport({
      preferLan: true,
      lanTimeoutMs: 800,
      connectLan: () => connectWsLink(lanServer.wsUrl, 'lan'),
      connectRelay: () => connectWsLink(relay.wsUrl, 'relay', relayToken),
    });
    assert.equal(selectedLan.mode, 'lan');

    const hostPubBytes = decodeBase64Url(parsed.hostPubKey)!;
    const lanSession = await connectMobileSession({
      link: selectedLan.link,
      hostId: parsed.hostId,
      hostPubKey: hostPubBytes,
      deviceId: 'pixel-9',
      deviceSeed: mobileSeed,
      cert,
    });
    const lanReply = await lanSession.invoke('bots.list');
    assert.equal(lanReply.ok, true);
    assert.equal(auditedFrames.length, 0, 'LAN direct traffic must not touch relay');

    // 3. AC-M02-2: Simulate Wi-Fi drop -> switch to 5G (preferLan: false) -> E2EE Relay takes over cleanly.
    lanSession.close();
    const selectedRelay = await selectBestTransport({
      preferLan: false,
      connectLan: () => connectWsLink(lanServer.wsUrl, 'lan'),
      connectRelay: () => connectWsLink(relay.wsUrl, 'relay', relayToken),
    });
    assert.equal(selectedRelay.mode, 'relay');

    const relaySession = await connectMobileSession({
      link: selectedRelay.link,
      hostId: parsed.hostId,
      hostPubKey: hostPubBytes,
      deviceId: 'pixel-9',
      deviceSeed: mobileSeed,
      cert,
      relayWrapTo: parsed.hostId,
    });
    const relayReply = await relaySession.invoke('attention.list');
    assert.equal(relayReply.ok, true);
    assert.ok(auditedFrames.length > 0);
    relaySession.close();

    // 4. AC-M02-3: DualLaneScheduler guarantees control lane preempts queued bulk chunks and replays unacked control across handoff.
    const sentOrder: Array<{ lane: RemoteLane; data: string }> = [];
    let simulatedBuffer = 600 * 1024; // above 512 KiB high-water mark
    const mockLink = (mode: 'lan' | 'relay'): TransportLink => ({
      mode,
      send(lane, data) {
        sentOrder.push({ lane, data });
      },
      bufferedAmount: () => simulatedBuffer,
      close() {},
      onOpen: () => () => {},
      onFrame: () => () => {},
      onDrain: () => () => {},
      onClose: () => () => {},
    });

    const sched = new DualLaneScheduler();
    sched.attachLink(mockLink('lan'));
    // Enqueue 40 bulk chunks (~10 MB equivalent) while socket is congested: bulk waits.
    for (let i = 0; i < 40; i++) {
      sched.enqueue({ id: `chunk-${i}`, lane: 'bulk', transferId: 'tr-10mb', data: `B${i}` });
    }
    assert.equal(sentOrder.length, 0);
    // Enqueue urgent approval on control lane: MUST preempt immediately!
    sched.enqueue({ id: 'approval-1', lane: 'control', reliable: true, data: 'APPROVE_NOW' });
    assert.equal(sentOrder.length, 1);
    assert.equal(sentOrder[0]!.lane, 'control');
    assert.equal(sentOrder[0]!.data, 'APPROVE_NOW');

    // Hot-swap to relay link while approval-1 is still unacked: replays approval-1 before any bulk!
    simulatedBuffer = 0;
    sched.attachLink(mockLink('relay'));
    assert.equal(sentOrder[1]!.lane, 'control');
    assert.equal(sentOrder[1]!.data, 'APPROVE_NOW');
    // Inbound dedup prevents duplicate execution when the replayed frame arrives.
    assert.equal(sched.acceptInboundId('approval-1'), true);
    assert.equal(sched.acceptInboundId('approval-1'), false);
    assert.equal(computeAllowlistHash().length, 8);
  } finally {
    pairing.close();
    relayClient.close();
    await lanServer.close();
    gateway.close();
    await relay.close();
  }
});
