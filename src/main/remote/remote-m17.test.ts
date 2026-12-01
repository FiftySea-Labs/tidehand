import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import {
  encodeBase64Url,
  evaluateRelayInfoCompatibility,
  formatPairUri,
  openPushNotification,
  parsePairUri,
  signBlindPushDispatch,
  validateRelayBaseUrl,
  verifyBlindPushDispatch,
  type BlindPushDispatchRequest,
  type SealedPushEnvelope,
} from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import { startRelayServer } from '@tidehand/remote-relay';
import { buildRelayWsUrl } from '../../../apps/mobile/src/transport/relayLink';
import type { Item, Store } from '../../shared/host';
import { createRemoteGateway } from './gateway';
import { createHostIdentityService, type SecretVault } from './identity';
import { createRemotePushService } from './push';
import { createRemoteService } from './service';

function makeMemoryStore(): Store {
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
    get<T extends Item = Item>(t: string, id: string) {
      const row = table(t).get(id);
      return row ? (structuredClone(row) as T) : undefined;
    },
    list<T extends Item = Item>(t: string) {
      return [...table(t).values()].map((item) => structuredClone(item) as T);
    },
    put<T extends Item>(t: string, item: T) {
      table(t).set(item.id, structuredClone(item));
      return structuredClone(item);
    },
    remove(t: string, id: string) {
      table(t).delete(id);
    },
    transaction<T>(write: () => T) {
      return write();
    },
  };
}

function makeMemoryVault(): SecretVault {
  const data = new Map<string, string>();
  return {
    async get(key) {
      return data.get(key);
    },
    async set(key, value) {
      data.set(key, value);
    },
  };
}

async function startMockJsonServer(
  handler: (req: IncomingMessage, bodyText: string, res: ServerResponse) => void | Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      void handler(req, Buffer.concat(chunks).toString('utf8'), res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('AC-M17-1: Ed25519 blind push proof round-trips and rejects tampering, plaintext, and clock skew', () => {
  const seed = nodeCryptoProvider.randomBytes(32);
  const hostPubKey = encodeBase64Url(nodeCryptoProvider.ed25519PublicKey(seed));
  const now = 1_760_000_000_000;
  const sealedPayload: SealedPushEnvelope = {
    v: 1,
    salt: 'AAAAAAAAAAAAAAAAAAAAAA',
    iv: 'BBBBBBBBBBBBBBBB',
    ct: 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC',
  };

  const signed = signBlindPushDispatch(nodeCryptoProvider, seed, {
    hostId: 'host-m17-01',
    hostPubKey,
    ts: now,
    deviceId: 'mob-1',
    platform: 'ios',
    pushToken: 'deadbeef'.repeat(8),
    apnsEnvironment: 'production',
    collapseId: 'th:host-m17-01:att:1',
    sealedPayload,
  });

  const verified = verifyBlindPushDispatch(nodeCryptoProvider, signed, now + 10_000);
  assert.equal(verified.ok, true);

  // Tampering ciphertext invalidates signature.
  const tampered = verifyBlindPushDispatch(
    nodeCryptoProvider,
    { ...signed, sealedPayload: { ...sealedPayload, ct: 'DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD' } },
    now + 10_000,
  );
  assert.deepEqual(tampered, { ok: false, code: 'INVALID_SIGNATURE' });

  // Plaintext field rejected before delivery.
  const plaintext = verifyBlindPushDispatch(
    nodeCryptoProvider,
    { ...signed, title: 'should be blocked' },
    now + 10_000,
  );
  assert.deepEqual(plaintext, { ok: false, code: 'PLAINTEXT_PUSH_REJECTED' });

  // Skew > 5 minutes rejected.
  const skewed = verifyBlindPushDispatch(nodeCryptoProvider, signed, now + 6 * 60 * 1000);
  assert.deepEqual(skewed, { ok: false, code: 'CLOCK_SKEW' });
});

test('AC-M17-2: custom relay with blind push disabled and lan_only mode make zero official requests', async () => {
  const store = makeMemoryStore();
  const secrets = makeMemoryVault();
  const identity = createHostIdentityService(store, secrets);
  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.0',
    getHostIdentity: async () => {
      const id = await identity.ensure();
      return { hostId: id.hostId, hostName: id.hostName };
    },
    isEnabled: () => true,
    invokeHostAction: async () => ({ ok: true, value: {} }),
  });

  let officialRelayHits = 0;
  let officialPushHits = 0;
  const fakeOfficialRelay = await startMockJsonServer((_req, _body, res) => {
    officialRelayHits++;
    res.writeHead(500).end();
  });
  const fakeOfficialPush = await startMockJsonServer((_req, _body, res) => {
    officialPushHits++;
    res.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify({ accepted: true, forwarded: true }));
  });
  const customRelay = await startRelayServer({ host: '127.0.0.1', port: 0 });

  const service = createRemoteService({
    store,
    secrets,
    getIdentity: () => identity.ensure(),
    gateway,
    advertiseMdns: false,
    lanHost: '127.0.0.1',
    lanPort: 0,
    officialRelayUrls: { production: fakeOfficialRelay.url, staging: fakeOfficialRelay.url },
    officialPushProxyUrls: { production: fakeOfficialPush.url, staging: fakeOfficialPush.url },
  });

  try {
    await service.handlers['remote.setEnabled']!({ enabled: true });
    await service.handlers['remote.setRelayMode']!({
      relayMode: 'custom',
      customRelayUrl: customRelay.httpUrl,
    });
    await service.handlers['remote.setPushDeliveryMode']!({ pushDeliveryMode: 'disabled' });

    const targetCustomDisabled = await service.resolvePushDeliveryTarget();
    assert.deepEqual(targetCustomDisabled, { mode: 'disabled' });

    // Verify QR code in custom mode points strictly to custom relay.
    const pairCustom = (await service.handlers['remote.startPairing']!({})) as { pairUri: string };
    const parsedCustom = parsePairUri(pairCustom.pairUri);
    assert.ok(parsedCustom);
    assert.equal(parsedCustom.relayUrl, customRelay.httpUrl);

    // Switch to lan_only -> zero relay requests, QR omits official relay URL, push disabled.
    await service.handlers['remote.setRelayMode']!({ relayMode: 'lan_only' });
    await service.handlers['remote.setPushDeliveryMode']!({ pushDeliveryMode: 'auto' });
    assert.deepEqual(await service.resolvePushDeliveryTarget(), { mode: 'disabled' });

    const pairLanOnly = (await service.handlers['remote.startPairing']!({})) as { pairUri: string };
    const parsedLanOnly = parsePairUri(pairLanOnly.pairUri);
    assert.ok(parsedLanOnly);
    assert.equal(parsedLanOnly.relayUrl, '');
    assert.ok(parsedLanOnly.lanHint);

    assert.equal(officialRelayHits, 0);
    assert.equal(officialPushHits, 0);
  } finally {
    await service.close();
    await customRelay.close();
    await fakeOfficialRelay.close();
    await fakeOfficialPush.close();
  }
});

test('AC-M17-3: custom relay + blind push enabled signs ciphertext via blind proxy and prunes unregistered tokens', async () => {
  const store = makeMemoryStore();
  const secrets = makeMemoryVault();
  const identity = createHostIdentityService(store, secrets);
  const customRelay = await startRelayServer({ host: '127.0.0.1', port: 0 });

  const receivedBlindBodies: BlindPushDispatchRequest[] = [];
  let dispatchAttempt = 0;
  const mockBlindProxy = await startMockJsonServer((req, bodyText, res) => {
    assert.equal(req.url, '/v1/push/blind-dispatch');
    const parsed = JSON.parse(bodyText) as BlindPushDispatchRequest;
    const verified = verifyBlindPushDispatch(nodeCryptoProvider, parsed);
    assert.equal(verified.ok, true, 'Blind push proxy must verify Ed25519 signature');
    receivedBlindBodies.push(parsed);
    dispatchAttempt++;
    const responseBody =
      dispatchAttempt === 1
        ? { accepted: true, forwarded: true, outcome: 'sent' }
        : { accepted: true, forwarded: false, unregistered: true, outcome: 'gone' };
    res.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify(responseBody));
  });

  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.0',
    getHostIdentity: async () => {
      const id = await identity.ensure();
      return { hostId: id.hostId, hostName: id.hostName };
    },
    isEnabled: () => true,
    invokeHostAction: async () => ({ ok: true, value: {} }),
  });

  const service = createRemoteService({
    store,
    secrets,
    getIdentity: () => identity.ensure(),
    gateway,
    advertiseMdns: false,
    lanHost: '127.0.0.1',
    lanPort: 0,
    officialPushProxyUrls: { production: mockBlindProxy.url, staging: mockBlindProxy.url },
  });

  const pushService = createRemotePushService({
    store,
    secrets,
    getHostIdentity: async () => {
      const id = await identity.ensure();
      return { hostId: id.hostId, hostName: id.hostName };
    },
    deliverToGateway: async (payload) => {
      const target = await service.resolvePushDeliveryTarget();
      assert.equal(target.mode, 'blind_proxy');
      const id = await identity.ensure();
      const seed = await id.getSeed();
      let signed: BlindPushDispatchRequest;
      try {
        signed = signBlindPushDispatch(nodeCryptoProvider, seed, {
          hostId: id.hostId,
          hostPubKey: id.hostPubKeyB64u,
          ts: Date.now(),
          deviceId: payload.deviceId,
          platform: payload.platform,
          pushToken: payload.pushToken,
          ...(payload.apnsEnvironment ? { apnsEnvironment: payload.apnsEnvironment } : {}),
          collapseId: payload.collapseId,
          sealedPayload: payload.sealedPayload,
        });
      } finally {
        seed.fill(0);
      }
      const res = await fetch(target.endpointUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(signed),
      });
      const json = (await res.json()) as { unregistered?: boolean };
      return json.unregistered ? { unregistered: true } : undefined;
    },
  });

  try {
    await service.handlers['remote.setEnabled']!({ enabled: true });
    await service.handlers['remote.setRelayMode']!({
      relayMode: 'custom',
      customRelayUrl: customRelay.httpUrl,
    });

    const pushSecret = nodeCryptoProvider.randomBytes(32);
    await pushService.register('mob-family-1', {
      platform: 'ios',
      pushToken: 'ab'.repeat(32),
      apnsEnvironment: 'production',
      pushSealSecret: encodeBase64Url(pushSecret),
    });

    // First push succeeds and decrypts cleanly on mobile side with zero plaintext in transit.
    await pushService.onRunSettled({
      runId: 'run-1',
      entityName: 'Family Chef BOT',
      status: 'succeeded',
      summary: 'Dinner recipe ready',
    });
    assert.equal(receivedBlindBodies.length, 1);
    assert.equal('title' in receivedBlindBodies[0]!, false);
    assert.equal('body' in receivedBlindBodies[0]!, false);
    const opened = openPushNotification(nodeCryptoProvider, pushSecret, receivedBlindBodies[0]!.sealedPayload);
    assert.equal(opened.title, 'Family Chef BOT finished');
    assert.equal(opened.body, 'Dinner recipe ready');

    // Second push gets unregistered: true -> registration pruned automatically.
    await pushService.onRunSettled({
      runId: 'run-2',
      entityName: 'Family Chef BOT',
      status: 'succeeded',
      summary: 'Second update',
    });
    assert.equal(store.get('remote_push_registrations', 'mob-family-1'), undefined);
  } finally {
    pushService.close();
    await service.close();
    await customRelay.close();
    await mockBlindProxy.close();
  }
});

test('AC-M17-4: rejects cleartext public relay URLs and flags older self-hosted relays for upgrade without breaking compatibility', async () => {
  // Public cleartext http:// and ws:// rejected across protocol, desktop, and mobile.
  assert.throws(() => validateRelayBaseUrl('http://relay.example.com'), /INVALID_RELAY_URL/);
  assert.throws(() => validateRelayBaseUrl('ws://relay.example.com/v1/ws'), /INVALID_RELAY_URL/);
  assert.throws(() => validateRelayBaseUrl('https://user:pass@relay.example.com'), /INVALID_RELAY_URL/);
  assert.throws(() => buildRelayWsUrl('http://relay.example.com', 'tok-1', 'host-1'), /INVALID_RELAY_URL/);
  assert.equal(validateRelayBaseUrl('wss://relay.example.com/v1/ws'), 'https://relay.example.com');
  assert.equal(validateRelayBaseUrl('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  assert.equal(
    buildRelayWsUrl('https://relay.example.com', 'tok-1', 'host-1'),
    'wss://relay.example.com/v1/ws?token=tok-1&hostId=host-1',
  );

  // Pair URI rejects public cleartext http:// relay URL.
  const hostPub = encodeBase64Url(nodeCryptoProvider.randomBytes(32));
  const secret = encodeBase64Url(nodeCryptoProvider.randomBytes(32));
  const cleartextPairUri = formatPairUri({
    v: 1,
    hostId: 'host-abc-123',
    hostPubKey: hostPub,
    relayUrl: 'http://relay.example.com',
    joinCode: encodeBase64Url(nodeCryptoProvider.randomBytes(32)),
    pairSecret: secret,
  });
  assert.equal(parsePairUri(cleartextPairUri), null);

  // Older self-hosted relay missing `admit-batch-v1` remains compatible but flags upgradeRecommended.
  const compatLegacy = evaluateRelayInfoCompatibility({
    ok: true,
    product: 'TideHand-Relay',
    protocolVersion: 1,
    capabilities: ['static-ping-v1'],
  });
  assert.equal(compatLegacy.compatible, true);
  if (compatLegacy.compatible) {
    assert.equal(compatLegacy.upgradeRecommended, true);
    assert.deepEqual(compatLegacy.missingRecommendedCapabilities, ['admit-batch-v1', 'register-proof-v1']);
  }

  // Probe older relay over HTTP via remote.probeRelay.
  const legacyRelay = await startMockJsonServer((req, _body, res) => {
    if (req.url === '/v1/info') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          ok: true,
          product: 'TideHand-Relay',
          protocolVersion: 1,
          capabilities: ['static-ping-v1'],
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });

  const store = makeMemoryStore();
  const secrets = makeMemoryVault();
  const identity = createHostIdentityService(store, secrets);
  const gateway = createRemoteGateway({
    store,
    hostVersion: '0.1.0',
    getHostIdentity: async () => {
      const id = await identity.ensure();
      return { hostId: id.hostId, hostName: id.hostName };
    },
    isEnabled: () => true,
    invokeHostAction: async () => ({ ok: true, value: {} }),
  });
  const service = createRemoteService({
    store,
    secrets,
    getIdentity: () => identity.ensure(),
    gateway,
    advertiseMdns: false,
    lanHost: '127.0.0.1',
    lanPort: 0,
  });

  try {
    await assert.rejects(
      async () => {
        await service.handlers['remote.setRelayMode']!({ relayMode: 'custom', customRelayUrl: 'http://relay.example.com' });
      },
      /INVALID_RELAY_URL/,
    );
    const probe = (await service.handlers['remote.probeRelay']!({ url: legacyRelay.url })) as {
      ok: boolean;
      upgradeRecommended: boolean;
      missingRecommendedCapabilities: string[];
    };
    assert.equal(probe.ok, true);
    assert.equal(probe.upgradeRecommended, true);
    assert.deepEqual(probe.missingRecommendedCapabilities, ['admit-batch-v1', 'register-proof-v1']);
  } finally {
    await service.close();
    await legacyRelay.close();
  }
});
