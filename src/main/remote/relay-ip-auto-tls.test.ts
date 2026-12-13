import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  encodeRelaySpkiPin,
  formatRelayConnectUri,
  parsePairUri,
  RemoteProtocolError,
} from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import { connectPairedHost, executePairingSubmission } from '@tidehand/remote-client';
import { startRelayServer } from '@tidehand/remote-relay';
import type { Item, Store } from '../../shared/host';
import { createRemoteGateway } from './gateway';
import { createHostIdentityService, type SecretVault } from './identity';
import { createNodeWebSocketFactory } from '../remote-client/pool';
import { inspectRelayTlsPin } from './pinned-tls-agent';
import { performRelayHttpRequest } from './proxy-agent';
import { createRelayHostTokenResolver, relayRegisterSecretVaultKey } from './relay-host-token';
import { probeRelayServer } from './relay-probe';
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
    transaction<T>(fn: () => T): T {
      return fn();
    },
  };
}

function createMemoryVault(): SecretVault & { dump: () => Record<string, string> } {
  const map = new Map<string, string>();
  return {
    async get(key: string) {
      return map.get(key);
    },
    async set(key: string, value: string) {
      if (!value) map.delete(key);
      else map.set(key, value);
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

function createPinnedFetch(spkiPin: string): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const reqUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    if (init?.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          headers[k] = v;
        });
      } else if (Array.isArray(init.headers)) {
        for (const [k, v] of init.headers) headers[k] = v;
      } else {
        Object.assign(headers, init.headers);
      }
    }
    const res = await performRelayHttpRequest({
      url: reqUrl,
      method: (init?.method ?? 'GET').toUpperCase() as 'GET' | 'POST' | 'PUT' | 'DELETE',
      headers,
      body: typeof init?.body === 'string' ? init.body : undefined,
      spkiPin,
      signal: init?.signal ?? undefined,
    });
    const text = await res.text();
    return new Response(text, { status: res.status });
  }) as typeof fetch;
}

describe('Desktop + self-hosted --auto-tls SPKI pinning & optional access secret E2E', () => {
  it('supports zero-credential TOFU probe, secret-vault registration, QR rp= pairing, pinned WS E2EE, and multi-host isolation (AC-IP-4..7)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'th-ip-e2e-'));
    const relayDir = join(dir, 'relay');
    const relay = await startRelayServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: relayDir,
      autoTls: true,
      registerSecret: 'team-access-2026',
    });

    const storeA = makeMemoryStore();
    const storeB = makeMemoryStore();
    const vaultA = createMemoryVault();
    const vaultB = createMemoryVault();

    const identitySvcA = createHostIdentityService(storeA, vaultA);
    const identitySvcB = createHostIdentityService(storeB, vaultB);
    const identityA = await identitySvcA.ensure();
    const identityB = await identitySvcB.ensure();

    const gatewayA = createRemoteGateway({
      store: storeA,
      hostVersion: '0.1.0',
      getHostIdentity: async () => ({ hostId: identityA.hostId, hostName: 'Host Alpha' }),
      isEnabled: () => true,
      invokeHostAction: async (action) =>
        action === 'remote.hostSummary' ? { ok: true, value: { hostName: 'Host Alpha' } } : { ok: true, value: {} },
    });
    const gatewayB = createRemoteGateway({
      store: storeB,
      hostVersion: '0.1.0',
      getHostIdentity: async () => ({ hostId: identityB.hostId, hostName: 'Host Beta' }),
      isEnabled: () => true,
      invokeHostAction: async (action) =>
        action === 'remote.hostSummary' ? { ok: true, value: { hostName: 'Host Beta' } } : { ok: true, value: {} },
    });

    const serviceA = createRemoteService({
      store: storeA,
      secrets: vaultA,
      getIdentity: async () => identityA,
      gateway: gatewayA,
      advertiseMdns: false,
      lanPort: 0,
    });
    const serviceB = createRemoteService({
      store: storeB,
      secrets: vaultB,
      getIdentity: async () => identityB,
      gateway: gatewayB,
      advertiseMdns: false,
      lanPort: 0,
    });

    let sessionA: Awaited<ReturnType<typeof connectPairedHost>> | undefined;
    let sessionB: Awaited<ReturnType<typeof connectPairedHost>> | undefined;

    try {
      assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
      assert.ok(relay.spkiPin);

      // 1. Zero-credential TOFU probe discovers SPKI pin and reports registrationSecretRequired.
      const tofu = await probeRelayServer({
        url: `127.0.0.1:${relay.port}`,
        discoverPin: true,
        proxyMode: 'direct',
      });
      assert.equal(tofu.ok, true);
      assert.equal(tofu.needsPinConfirmation, true);
      assert.equal(tofu.discoveredPin?.spkiPin, relay.spkiPin);
      assert.equal(tofu.discoveredPin?.shortFingerprint, relay.shortFingerprint);
      assert.equal(tofu.registrationSecretRequired, true);

      // 2. Wrong SPKI pin fails closed.
      const wrongPin = encodeRelaySpkiPin(Buffer.alloc(32, 0x42));
      await assert.rejects(
        () =>
          probeRelayServer({
            url: relay.httpUrl,
            spkiPin: wrongPin,
            proxyMode: 'direct',
          }),
        (err: unknown) => err instanceof Error && err.message.includes('RELAY_TLS_PIN_MISMATCH'),
      );

      // 3. Configure Host A using one-line `th-relay://` URI with `#pin=...&key=...`.
      const connectUri = formatRelayConnectUri({
        baseUrl: relay.httpUrl,
        spkiPin: relay.spkiPin,
        registerSecret: 'team-access-2026',
      });
      await serviceA.handlers['remote.setRelayMode']!({
        relayMode: 'custom',
        customRelayUrl: connectUri,
      });
      await serviceA.handlers['remote.setEnabled']!({ enabled: true });

      const stateA = await serviceA.getState();
      assert.equal(stateA.settings.customRelayUrl, relay.httpUrl);
      assert.equal(stateA.settings.customRelaySpkiPin, relay.spkiPin);
      assert.equal(stateA.relay.pinShortCode, relay.shortFingerprint);
      assert.equal(stateA.relay.hasRegisterSecret, true);
      // Ensure registerSecret never leaks into SQLite state or serialized getState().
      assert.equal(JSON.stringify(stateA).includes('team-access-2026'), false);
      assert.ok(Object.values(vaultA.dump()).includes('team-access-2026'));

      // Wait until Host A relay socket is online.
      for (let i = 0; i < 40 && !relay.hub.isOnline(identityA.hostId); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(relay.hub.isOnline(identityA.hostId), true);

      // 4. Configure Host B on the SAME shared relay with explicit pin & secret (multi-user sharing).
      await serviceB.handlers['remote.setRelayMode']!({
        relayMode: 'custom',
        customRelayUrl: relay.httpUrl,
        customRelaySpkiPin: relay.spkiPin,
        customRelayRegisterSecret: 'team-access-2026',
      });
      await serviceB.handlers['remote.setEnabled']!({ enabled: true });
      for (let i = 0; i < 40 && !relay.hub.isOnline(identityB.hostId); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(relay.hub.isOnline(identityB.hostId), true);

      // 5. Pair Device A with Host A strictly over the pinned self-signed relay (strip lanHint to force relay).
      const startedA = (await serviceA.handlers['remote.startPairing']!({})) as { pairUri: string };
      assert.equal(startedA.pairUri.includes('team-access-2026'), false);
      const parsedQrA = parsePairUri(startedA.pairUri);
      assert.ok(parsedQrA);
      assert.equal(parsedQrA.relayPin, relay.spkiPin);

      const pairPromiseA = executePairingSubmission({
        crypto: nodeCryptoProvider,
        payload: { ...parsedQrA, lanHint: undefined },
        deviceName: 'iPhone Alpha',
        platform: 'ios',
        resolveFetchForEndpoint: (_base, pin) => (pin ? createPinnedFetch(pin) : fetch),
        pollWaitMs: 1_000,
      });

      let pendingA: Array<{ requestId: string }> = [];
      for (let i = 0; i < 40; i++) {
        pendingA = (await serviceA.getState()).pendingPairings;
        if (pendingA.length > 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(pendingA.length, 1);
      await serviceA.handlers['remote.decidePairing']!({ requestId: pendingA[0]!.requestId, approve: true });
      const pairedA = await pairPromiseA;
      assert.equal(pairedA.pairedVia, 'relay');
      assert.equal(pairedA.credential.relayPin, relay.spkiPin);

      // Pair Device B with Host B on the SAME relay.
      const startedB = (await serviceB.handlers['remote.startPairing']!({})) as { pairUri: string };
      const parsedQrB = parsePairUri(startedB.pairUri)!;
      const pairPromiseB = executePairingSubmission({
        crypto: nodeCryptoProvider,
        payload: { ...parsedQrB, lanHint: undefined },
        deviceName: 'iPhone Beta',
        platform: 'ios',
        resolveFetchForEndpoint: (_base, pin) => (pin ? createPinnedFetch(pin) : fetch),
        pollWaitMs: 1_000,
      });
      let pendingB: Array<{ requestId: string }> = [];
      for (let i = 0; i < 40; i++) {
        pendingB = (await serviceB.getState()).pendingPairings;
        if (pendingB.length > 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(pendingB.length, 1);
      await serviceB.handlers['remote.decidePairing']!({ requestId: pendingB[0]!.requestId, approve: true });
      const pairedB = await pairPromiseB;

      // 6. Both Device A and Device B connect over pinned WSS and verify strict isolation.
      const wsFactory = createNodeWebSocketFactory({ getProxyMode: () => 'direct' });
      sessionA = await connectPairedHost({
        crypto: nodeCryptoProvider,
        cred: { ...pairedA.credential, lanHint: undefined },
        networkKind: 'cellular',
        createSocket: wsFactory,
      });
      sessionB = await connectPairedHost({
        crypto: nodeCryptoProvider,
        cred: { ...pairedB.credential, lanHint: undefined },
        networkKind: 'cellular',
        createSocket: wsFactory,
      });
      assert.equal(sessionA.route, 'relay');
      assert.equal(sessionB.route, 'relay');
      assert.equal(sessionA.ready.hostName, 'Host Alpha');
      assert.equal(sessionB.ready.hostName, 'Host Beta');
      assert.equal(sessionA.ready.hostId, identityA.hostId);
      assert.equal(sessionB.ready.hostId, identityB.hostId);
      const sumA = await sessionA.rpc.invoke('remote.hostSummary', {});
      const sumB = await sessionB.rpc.invoke('remote.hostSummary', {});
      assert.ok(sumA);
      assert.ok(sumB);

      // 7. Tampering with credential.relayPin fails closed on WS connect.
      const tamperedPin = encodeRelaySpkiPin(Buffer.alloc(32, 0x43));
      await assert.rejects(
        () =>
          connectPairedHost({
            crypto: nodeCryptoProvider,
            cred: { ...pairedA.credential, lanHint: undefined, relayPin: tamperedPin },
            networkKind: 'cellular',
            createSocket: wsFactory,
            relayConnectTimeoutMs: 3_000,
            overallTimeoutMs: 4_000,
          }),
        (err: unknown) => err instanceof RemoteProtocolError || err instanceof Error,
      );

      assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
    } finally {
      sessionA?.close();
      sessionB?.close();
      await serviceA.close();
      await serviceB.close();
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('CR regressions: preserves RELAY_TLS_PIN_MISMATCH in token resolver, supports HTTP CONNECT proxy TOFU/pinning, and keeps SecretVault atomic on VERSION_CONFLICT', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'th-relay-cr-reg-'));
    const relay = await startRelayServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(dir, 'relay-data'),
      autoTls: true,
      registerSecret: 'cr-secret-1',
    });

    // Minimal local HTTP CONNECT proxy server.
    const proxySockets = new Set<{ destroy(): void }>();
    const proxyServer = http.createServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    let connectCount = 0;
    proxyServer.on('connect', (req, clientSocket, head) => {
      connectCount += 1;
      proxySockets.add(clientSocket);
      const [host, portStr] = (req.url ?? '').split(':');
      const upstream = net.connect(Number(portStr), host, () => {
        proxySockets.add(upstream);
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      const cleanupPair = () => {
        proxySockets.delete(clientSocket);
        proxySockets.delete(upstream);
        upstream.destroy();
        clientSocket.destroy();
      };
      upstream.on('error', cleanupPair);
      upstream.on('close', cleanupPair);
      clientSocket.on('error', cleanupPair);
      clientSocket.on('close', cleanupPair);
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', () => resolve()));
    const proxyAddr = proxyServer.address() as net.AddressInfo;
    const proxyUrl = `http://127.0.0.1:${proxyAddr.port}`;

    const vault = createMemoryVault();
    const store = makeMemoryStore();
    const identity = await createHostIdentityService(store, vault).ensure();
    const service = createRemoteService({
      store,
      secrets: vault,
      getIdentity: async () => identity,
      gateway: createRemoteGateway({
        store,
        hostVersion: '0.1.0',
        getHostIdentity: async () => ({ hostId: identity.hostId, hostName: 'CR Host' }),
        isEnabled: () => true,
        invokeHostAction: async () => ({ ok: true, value: {} }),
      }),
      advertiseMdns: false,
      lanPort: 0,
    });

    try {
      const wrongPin = encodeRelaySpkiPin(Buffer.alloc(32, 0x55));

      // 1. CR P0-3b: relay-host-token preserves RELAY_TLS_PIN_MISMATCH on outer catch.
      const resolver = createRelayHostTokenResolver({
        getIdentity: async () => identity,
        getLocalRelay: () => undefined,
        secrets: vault,
        getProxyMode: () => 'direct',
        getRelaySpkiPin: () => wrongPin,
        onRateLimited: () => {},
        now: Date.now,
      });
      await assert.rejects(
        () => resolver.resolve(relay.httpUrl),
        (err: unknown) => err instanceof RemoteProtocolError && err.code === 'RELAY_TLS_PIN_MISMATCH',
      );
      assert.equal(resolver.lastErrorCode, 'RELAY_TLS_PIN_MISMATCH');

      // 2. CR P1-3: inspectRelayTlsPin & performRelayHttpRequest work cleanly through HTTP CONNECT proxy.
      const inspectedViaProxy = await inspectRelayTlsPin({
        url: relay.httpUrl,
        proxyUrl,
        timeoutMs: 5_000,
      });
      assert.equal(inspectedViaProxy.spkiPin, relay.spkiPin);
      assert.ok(connectCount >= 1);

      const okProxyRes = await performRelayHttpRequest({
        url: `${relay.httpUrl}/v1/info`,
        method: 'GET',
        proxyUrl,
        spkiPin: relay.spkiPin!,
        timeoutMs: 5_000,
      });
      assert.equal(okProxyRes.status, 200);

      await assert.rejects(
        () =>
          performRelayHttpRequest({
            url: `${relay.httpUrl}/v1/info`,
            method: 'GET',
            proxyUrl,
            spkiPin: wrongPin,
            timeoutMs: 5_000,
          }),
        (err: unknown) => err instanceof RemoteProtocolError && err.code === 'RELAY_TLS_PIN_MISMATCH',
      );

      // 3. CR P1-4: remote.setRelayMode with stale expectedVersion throws VERSION_CONFLICT without mutating SecretVault.
      const secretKey = relayRegisterSecretVaultKey(relay.httpUrl);
      await vault.set(secretKey, 'original-secret');
      await assert.rejects(
        async () =>
          service.handlers['remote.setRelayMode']!({
            relayMode: 'custom',
            customRelayUrl: relay.httpUrl,
            customRelaySpkiPin: relay.spkiPin,
            customRelayRegisterSecret: 'overwritten-secret',
            expectedVersion: 9999,
          }),
        (err: unknown) => err instanceof Error && err.message.includes('VERSION_CONFLICT'),
      );
      assert.equal(await vault.get(secretKey), 'original-secret');
    } finally {
      await service.close();
      for (const s of proxySockets) s.destroy();
      proxyServer.closeAllConnections?.();
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
