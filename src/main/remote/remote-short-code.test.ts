import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeShortPairCommit,
  deriveShortPairLookupHash,
  deriveShortPairOfferKey,
  deriveShortPairShardKey,
  encodeBase64Url,
  normalizeShortPairCode,
  RemoteProtocolError,
  sealShortPairOffer,
} from '@tidehand/remote-protocol';
import { nobleCryptoProvider } from '@tidehand/remote-protocol/noble';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import {
  executePairingSubmission,
  executeShortCodePairingSubmission,
  normalizeShortResolveEndpoint,
} from '@tidehand/remote-client';
import { startRelayServer } from '@tidehand/remote-relay';
import type { Item, Store } from '../../shared/host';
import { createRemoteDeviceStore } from './devices';
import type { RemoteGateway } from './gateway';
import { createHostIdentityService } from './identity';
import { startHostLanServer } from './lan-server';
import { createHostPairingCoordinator } from './pairing';
import { createHostRelayClient } from './relay-client';

type HostSecretStore = Parameters<typeof createHostIdentityService>[1];

function createMemorySecrets(): HostSecretStore {
  const map = new Map<string, string>();
  return {
    async get(id: string) {
      return map.get(id);
    },
    async set(id: string, value: string) {
      map.set(id, value);
    },
  };
}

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
    transaction<T>(fn: () => T) {
      return fn();
    },
  };
}

const stubGateway = {} as unknown as RemoteGateway;

describe('short pairing code end-to-end Commit-Reveal SAS flow', () => {
  it('completes short-code pairing over relay with matching 6-digit SAS and host-pinned DeviceCert', async () => {
    const relay = await startRelayServer({ port: 0, host: '127.0.0.1' });
    let pairing: ReturnType<typeof createHostPairingCoordinator> | undefined;
    let relayClient: ReturnType<typeof createHostRelayClient> | undefined;
    try {
      const store = createMemoryStore();
      const secrets = createMemorySecrets();
      const identitySvc = createHostIdentityService(store, secrets);
      const identity = await identitySvc.ensure();
      const devices = createRemoteDeviceStore(store);

      const regRes = await fetch(`${relay.httpUrl}/v1/hosts/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hostId: identity.hostId }),
      });
      assert.equal(regRes.status, 201);
      const { hostToken } = (await regRes.json()) as { hostToken: string };

      relayClient = createHostRelayClient({
        relayHttpUrl: relay.httpUrl,
        relayWsUrl: relay.wsUrl,
        hostToken,
        getIdentity: () => identitySvc.ensure(),
        devices,
        gateway: stubGateway,
        onPairSubmitted: (sub) => pairing!.ingestSubmission(sub, 'relay'),
      });

      pairing = createHostPairingCoordinator({
        getIdentity: () => identitySvc.ensure(),
        devices,
        backend: {
          async registerJoinCode(joinCodeHash, ttlMs, shortCode) {
            await relayClient!.registerJoinCode(joinCodeHash, ttlMs, shortCode);
          },
          async revealHostNonce(_source, requestId, hostNonce) {
            await relayClient!.revealHostNonce(requestId, hostNonce);
          },
          async sendDecision(_source, requestId, approve, cert, relayToken) {
            await relayClient!.decidePairing(requestId, approve, cert, relayToken);
          },
        },
      });

      relayClient.start();
      await relayClient.waitOnline(5_000);

      const started = await pairing.startPairing({ relayUrl: relay.httpUrl });
      assert.match(started.shortCode, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);

      let phoneVerifyCode = '';
      let sawHandshaking = false;
      const pairingPromise = executeShortCodePairingSubmission({
        crypto: nobleCryptoProvider,
        shortCode: started.shortCode.toLowerCase(),
        resolveEndpoints: [relay.httpUrl],
        deviceName: 'Test iPhone 16',
        platform: 'ios',
        pollWaitMs: 500,
        onPhase(phase, info) {
          if (phase === 'handshaking') sawHandshaking = true;
          if (phase === 'awaiting_approval' && info.verifyCode) {
            phoneVerifyCode = info.verifyCode;
          }
        },
      });

      const deadline = Date.now() + 5_000;
      while (pairing.listPending().length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const pending = pairing.listPending();
      assert.equal(pending.length, 1);
      assert.equal(pending[0]!.sourceMethod, 'short_code');

      while (!phoneVerifyCode && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(sawHandshaking, true);
      assert.equal(phoneVerifyCode, pending[0]!.verifyCode);

      await pairing.decidePairing(pending[0]!.requestId, true);
      const result = await pairingPromise;
      assert.equal(result.pairedVia, 'relay');
      assert.equal(result.credential.hostId, identity.hostId);
      assert.equal(result.credential.hostPubKey, identity.hostPubKeyB64u);
      assert.equal(result.verifyCode, pending[0]!.verifyCode);

      await assert.rejects(
        () =>
          executeShortCodePairingSubmission({
            crypto: nobleCryptoProvider,
            shortCode: started.shortCode,
            resolveEndpoints: [relay.httpUrl],
            deviceName: 'Replay Phone',
            platform: 'ios',
          }),
        (err: unknown) => err instanceof RemoteProtocolError && err.code === 'PAIR_CODE_INVALID',
      );
    } finally {
      pairing?.close();
      relayClient?.close();
      await relay.close();
    }
  });

  it('completes pure LAN short-code pairing with zero relay involvement', async () => {
    const store = createMemoryStore();
    const secrets = createMemorySecrets();
    const identitySvc = createHostIdentityService(store, secrets);
    const devices = createRemoteDeviceStore(store);

    let pairing!: ReturnType<typeof createHostPairingCoordinator>;
    const lanServer = await startHostLanServer({
      host: '127.0.0.1',
      port: 0,
      getIdentity: () => identitySvc.ensure(),
      devices,
      gateway: stubGateway,
      onLanPairSubmitted: (sub) => pairing.ingestSubmission(sub, 'lan'),
    });

    pairing = createHostPairingCoordinator({
      getIdentity: () => identitySvc.ensure(),
      devices,
      backend: {
        async registerJoinCode(joinCodeHash, ttlMs, shortCode) {
          lanServer.registerLanJoinCode(
            joinCodeHash,
            ttlMs,
            shortCode ? { lookupHash: shortCode.lookupHash, sealedOffer: shortCode.sealedOffer } : undefined,
          );
        },
        async revealHostNonce(_source, requestId, hostNonce) {
          lanServer.revealLanHostNonce(requestId, hostNonce);
        },
        async sendDecision(_source, requestId, approve, cert, relayToken) {
          lanServer.decideLanPairing(requestId, approve, cert, relayToken);
        },
      },
    });

    try {
      const started = await pairing.startPairing({
        relayUrl: '',
        lanHint: `127.0.0.1:${lanServer.port}`,
      });

      let phoneVerifyCode = '';
      const pairingPromise = executeShortCodePairingSubmission({
        crypto: nobleCryptoProvider,
        shortCode: started.shortCode,
        resolveEndpoints: [`127.0.0.1:${lanServer.port}`],
        deviceName: 'LAN iPhone',
        platform: 'ios',
        pollWaitMs: 500,
        onPhase(phase, info) {
          if (phase === 'awaiting_approval' && info.verifyCode) phoneVerifyCode = info.verifyCode;
        },
      });

      const deadline = Date.now() + 5_000;
      while (pairing.listPending().length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const pending = pairing.listPending();
      assert.equal(pending.length, 1);
      assert.equal(pending[0]!.source, 'lan');
      assert.equal(pending[0]!.sourceMethod, 'short_code');

      while (!phoneVerifyCode && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(phoneVerifyCode, pending[0]!.verifyCode);

      await pairing.decidePairing(pending[0]!.requestId, true);
      const result = await pairingPromise;
      assert.equal(result.pairedVia, 'lan');
      assert.equal(result.credential.relayUrl, '');
    } finally {
      pairing.close();
      await lanServer.close();
    }
  });

  it('aborts with PAIR_HOST_MISMATCH if a malicious relay returns a mismatched hostNonce for commitH', async () => {
    const code = 'K7M9-P4X2';
    const normalized = normalizeShortPairCode(code)!;
    const lookupHash = deriveShortPairLookupHash(nodeCryptoProvider, normalized);
    const offerKey = deriveShortPairOfferKey(nodeCryptoProvider, normalized, lookupHash);
    const hostPubKey = encodeBase64Url(nodeCryptoProvider.ed25519PublicKey(nodeCryptoProvider.randomBytes(32)));
    const realHostNonce = encodeBase64Url(nodeCryptoProvider.randomBytes(32));
    const tamperedHostNonce = encodeBase64Url(nodeCryptoProvider.randomBytes(32));
    const commitH = computeShortPairCommit(nodeCryptoProvider, 'host-mitm-test', hostPubKey, realHostNonce);
    const sealedOffer = sealShortPairOffer(nodeCryptoProvider, offerKey, {
      v: 1,
      hostId: 'host-mitm-test',
      hostPubKey,
      relayUrl: 'https://relay.tidehand.app',
      joinCode: encodeBase64Url(nodeCryptoProvider.randomBytes(32)),
      commitH,
      expiresAt: Date.now() + 300_000,
    });

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/pair/short/resolve')) {
        return new Response(JSON.stringify({ sealedOffer, expiresAt: Date.now() + 300_000 }), { status: 200 });
      }
      if (url.endsWith('/v1/pair/submit')) {
        return new Response(
          JSON.stringify({ requestId: 'req-mitm', pollToken: 'tok-mitm', expiresAt: Date.now() + 300_000 }),
          { status: 202 },
        );
      }
      if (url.includes('/v1/pair/poll/req-mitm')) {
        return new Response(
          JSON.stringify({ status: 'pending', expiresAt: Date.now() + 300_000, hostNonce: tamperedHostNonce }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    };

    let displayedVerifyCode = false;
    await assert.rejects(
      () =>
        executeShortCodePairingSubmission({
          crypto: nobleCryptoProvider,
          shortCode: code,
          resolveEndpoints: ['https://relay.tidehand.app'],
          deviceName: 'Victim iPhone',
          platform: 'ios',
          fetchImpl: fakeFetch,
          onPhase(phase, info) {
            if (phase === 'awaiting_approval' && info.verifyCode) displayedVerifyCode = true;
          },
        }),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'PAIR_HOST_MISMATCH',
    );
    assert.equal(displayedVerifyCode, false);
    assert.equal(deriveShortPairShardKey(normalized), 'K');
  });

  it('validates short-code resolve endpoints and rejects public cleartext or malformed URLs', () => {
    assert.equal(normalizeShortResolveEndpoint('https://relay.example.com/'), 'https://relay.example.com');
    assert.equal(normalizeShortResolveEndpoint('relay.example.com'), 'https://relay.example.com');
    assert.equal(normalizeShortResolveEndpoint('192.168.1.10:49218'), 'http://192.168.1.10:49218');
    assert.equal(normalizeShortResolveEndpoint('http://127.0.0.1:49218'), 'http://127.0.0.1:49218');
    assert.equal(normalizeShortResolveEndpoint('http://100.64.0.1:49218'), 'http://100.64.0.1:49218');
    assert.equal(normalizeShortResolveEndpoint('http://my-mac.ts.net:49218'), 'http://my-mac.ts.net:49218');
    assert.equal(normalizeShortResolveEndpoint('http://my-mac.local:49218'), 'http://my-mac.local:49218');

    for (const invalid of [
      'http://evil.example.com',
      'http://8.8.8.8:49218',
      '8.8.8.8:49218',
      'https://user:pass@relay.example.com',
      'https://relay.example.com/custom-path',
      'https://relay.example.com/?a=1',
      'javascript:alert(1)',
      'not a url',
    ]) {
      assert.throws(
        () => normalizeShortResolveEndpoint(invalid),
        (err: unknown) => err instanceof RemoteProtocolError && err.code === 'INVALID_RELAY_URL',
        `Expected INVALID_RELAY_URL for ${invalid}`,
      );
    }
  });

  it('maps outer AbortSignal cancellation during long-poll to PAIR_CANCELLED', async () => {
    const code = 'K7M9-P4X2';
    const normalized = normalizeShortPairCode(code)!;
    const lookupHash = deriveShortPairLookupHash(nodeCryptoProvider, normalized);
    const offerKey = deriveShortPairOfferKey(nodeCryptoProvider, normalized, lookupHash);
    const hostPubKey = encodeBase64Url(nodeCryptoProvider.ed25519PublicKey(nodeCryptoProvider.randomBytes(32)));
    const hostNonce = encodeBase64Url(nodeCryptoProvider.randomBytes(32));
    const commitH = computeShortPairCommit(nodeCryptoProvider, 'host-cancel-test', hostPubKey, hostNonce);
    const sealedOffer = sealShortPairOffer(nodeCryptoProvider, offerKey, {
      v: 1,
      hostId: 'host-cancel-test',
      hostPubKey,
      relayUrl: 'https://relay.tidehand.app',
      joinCode: encodeBase64Url(nodeCryptoProvider.randomBytes(32)),
      commitH,
      expiresAt: Date.now() + 300_000,
    });

    const abort = new AbortController();
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/pair/short/resolve')) {
        return new Response(JSON.stringify({ sealedOffer, expiresAt: Date.now() + 300_000 }), { status: 200 });
      }
      if (url.endsWith('/v1/pair/submit')) {
        return new Response(
          JSON.stringify({ requestId: 'req-cancel', pollToken: 'tok-cancel', expiresAt: Date.now() + 300_000 }),
          { status: 202 },
        );
      }
      if (url.includes('/v1/pair/poll/req-cancel')) {
        setTimeout(() => abort.abort(), 20);
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
            { once: true },
          );
        });
      }
      return new Response('{}', { status: 404 });
    };

    await assert.rejects(
      () =>
        executeShortCodePairingSubmission({
          crypto: nobleCryptoProvider,
          shortCode: code,
          resolveEndpoints: ['https://relay.tidehand.app'],
          deviceName: 'Cancel iPhone',
          platform: 'ios',
          signal: abort.signal,
          fetchImpl: fakeFetch,
        }),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'PAIR_CANCELLED',
    );
  });

  it('prevents cross-host short-code overwrite and supports /v1/pair/cancel on Node relay', async () => {
    const relay = await startRelayServer({ port: 0, host: '127.0.0.1' });
    try {
      const regA = await fetch(`${relay.httpUrl}/v1/hosts/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hostId: 'host-alpha-1' }),
      });
      const { hostToken: tokenA } = (await regA.json()) as { hostToken: string };
      const regB = await fetch(`${relay.httpUrl}/v1/hosts/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hostId: 'host-beta-2' }),
      });
      const { hostToken: tokenB } = (await regB.json()) as { hostToken: string };

      const lookupHash = deriveShortPairLookupHash(nodeCryptoProvider, 'K7M9P4X2');
      const joinHashA = 'a'.repeat(64);
      const joinHashB = 'b'.repeat(64);

      const createA = await fetch(`${relay.httpUrl}/v1/pair/create`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({
          joinCodeHash: joinHashA,
          ttlMs: 120_000,
          shortCodeLookupHash: lookupHash,
          sealedOffer: 'offer-host-a',
        }),
      });
      assert.equal(createA.status, 200);

      // Host B attempting to overwrite Host A's active short code must be rejected with 409.
      const createB = await fetch(`${relay.httpUrl}/v1/pair/create`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenB}` },
        body: JSON.stringify({
          joinCodeHash: joinHashB,
          ttlMs: 120_000,
          shortCodeLookupHash: lookupHash,
          sealedOffer: 'offer-host-b',
        }),
      });
      assert.equal(createB.status, 409);

      // Host A cancelling its join code removes the short code cleanly.
      const cancelA = await fetch(`${relay.httpUrl}/v1/pair/cancel`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenA}` },
        body: JSON.stringify({ joinCodeHash: joinHashA }),
      });
      assert.equal(cancelA.status, 200);

      const afterCancel = await fetch(`${relay.httpUrl}/v1/pair/short/resolve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ shardKey: 'K', lookupHash }),
      });
      assert.equal(afterCancel.status, 400);
    } finally {
      await relay.close();
    }
  });

  it('uses server-issued approval expiresAt after submit so near-expiry QR/short codes do not falsely expire during Mac approval', async () => {
    const now = Date.now();
    const codeExpiresAt = now + 1_000;
    const approvalExpiresAt = now + 300_000;
    const hostSeed = nodeCryptoProvider.randomBytes(32);
    const hostPubKey = encodeBase64Url(nodeCryptoProvider.ed25519PublicKey(hostSeed));

    // 1. QR / URI pairing: submitting reports QR expiresAt, awaiting_approval switches to submit response expiresAt.
    const qrPhases: Array<{ phase: string; expiresAt?: number }> = [];
    const qrAbort = new AbortController();
    const qrFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/pair/submit')) {
        return new Response(
          JSON.stringify({ requestId: 'req-qr', pollToken: 'tok-qr', expiresAt: approvalExpiresAt }),
          { status: 202 },
        );
      }
      qrAbort.abort();
      return new Response(JSON.stringify({ status: 'pending' }), { status: 200 });
    };
    await assert.rejects(
      () =>
        executePairingSubmission({
          crypto: nobleCryptoProvider,
          payload: {
            v: 1,
            hostId: 'host-ttl-qr',
            hostPubKey,
            relayUrl: 'https://relay.tidehand.app',
            joinCode: encodeBase64Url(nodeCryptoProvider.randomBytes(16)),
            pairSecret: encodeBase64Url(nodeCryptoProvider.randomBytes(32)),
            expiresAt: codeExpiresAt,
          },
          deviceName: 'Test iPhone',
          platform: 'ios',
          signal: qrAbort.signal,
          fetchImpl: qrFetch,
          onPhase(phase, info) {
            qrPhases.push({ phase, expiresAt: info.expiresAt });
          },
        }),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'PAIR_CANCELLED',
    );
    assert.deepEqual(qrPhases, [
      { phase: 'submitting', expiresAt: codeExpiresAt },
      { phase: 'awaiting_approval', expiresAt: approvalExpiresAt },
    ]);

    // 2. Short-code pairing: handshaking and awaiting_approval switch to server approval expiresAt.
    const code = 'K7M9-X2P4';
    const normalized = normalizeShortPairCode(code)!;
    const lookupHash = deriveShortPairLookupHash(nodeCryptoProvider, normalized);
    const offerKey = deriveShortPairOfferKey(nodeCryptoProvider, normalized, lookupHash);
    const hostNonce = encodeBase64Url(nodeCryptoProvider.randomBytes(32));
    const commitH = computeShortPairCommit(nodeCryptoProvider, 'host-ttl-short', hostPubKey, hostNonce);
    const sealedOffer = sealShortPairOffer(nodeCryptoProvider, offerKey, {
      v: 1,
      hostId: 'host-ttl-short',
      hostPubKey,
      relayUrl: 'https://relay.tidehand.app',
      joinCode: encodeBase64Url(nodeCryptoProvider.randomBytes(32)),
      commitH,
      expiresAt: codeExpiresAt,
    });
    const shortPhases: Array<{ phase: string; expiresAt?: number }> = [];
    const shortAbort = new AbortController();
    const shortFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/pair/short/resolve')) {
        return new Response(JSON.stringify({ sealedOffer, expiresAt: codeExpiresAt }), { status: 200 });
      }
      if (url.endsWith('/v1/pair/submit')) {
        return new Response(
          JSON.stringify({ requestId: 'req-short', pollToken: 'tok-short', expiresAt: approvalExpiresAt }),
          { status: 202 },
        );
      }
      if (url.includes('afterReveal=1')) {
        shortAbort.abort();
        return new Response(JSON.stringify({ status: 'pending' }), { status: 200 });
      }
      return new Response(JSON.stringify({ status: 'pending', hostNonce }), { status: 200 });
    };
    await assert.rejects(
      () =>
        executeShortCodePairingSubmission({
          crypto: nobleCryptoProvider,
          shortCode: code,
          resolveEndpoints: ['https://relay.tidehand.app'],
          deviceName: 'Test iPad',
          platform: 'ios',
          signal: shortAbort.signal,
          fetchImpl: shortFetch,
          onPhase(phase, info) {
            shortPhases.push({ phase, expiresAt: info.expiresAt });
          },
        }),
      (err: unknown) => err instanceof RemoteProtocolError && err.code === 'PAIR_CANCELLED',
    );
    assert.deepEqual(shortPhases, [
      { phase: 'resolving', expiresAt: undefined },
      { phase: 'submitting', expiresAt: codeExpiresAt },
      { phase: 'handshaking', expiresAt: approvalExpiresAt },
      { phase: 'awaiting_approval', expiresAt: approvalExpiresAt },
    ]);
  });
});
