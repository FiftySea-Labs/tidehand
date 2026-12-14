import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  formatRelayConnectUri,
  parsePairUri,
  RELAY_MIGRATE_CAPABILITY,
  type RelayEndpointDescriptor,
} from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import {
  connectPairedHost,
  evaluateIncomingRelayEndpoint,
  executePairingSubmission,
  parseRelayEndpointTopicEvent,
  type ConnectedHostSession,
  type PairedHostCredential,
} from '@tidehand/remote-client';
import { startRelayServer } from '@tidehand/remote-relay';
import type { Item, Store } from '../../shared/host';
import { createNodeWebSocketFactory } from '../remote-client/pool';
import { createRemoteGateway } from './gateway';
import { createHostIdentityService, type SecretVault } from './identity';
import { performRelayHttpRequest } from './proxy-agent';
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

function createMemoryVault(): SecretVault {
  const map = new Map<string, string>();
  return {
    async get(key: string) {
      return map.get(key);
    },
    async set(key: string, value: string) {
      if (!value) map.delete(key);
      else map.set(key, value);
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

async function waitFor<T>(fn: () => Promise<T | false> | T | false, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('WAIT_FOR_TIMEOUT');
}

describe('Seamless Relay Migration E2E (AC-RMIG-2/3/4/6/7/9)', () => {
  it('migrates online & offline devices from Relay A to self-hosted --auto-tls Relay B without re-pairing, rolls back on pre-warm failure, auto-closes bridge, and enforces zero-bridge on lan_only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'th-rmig-e2e-'));
    const relayA = await startRelayServer({ host: '127.0.0.1', port: 0, dataDir: join(dir, 'relay-a') });
    const relayB = await startRelayServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(dir, 'relay-b'),
      autoTls: true,
      registerSecret: 'bridge-secret-2026',
    });

    const store = makeMemoryStore();
    const vault = createMemoryVault();
    const identity = await createHostIdentityService(store, vault).ensure();
    const gateway = createRemoteGateway({
      store,
      hostVersion: '0.1.12',
      getHostIdentity: async () => ({ hostId: identity.hostId, hostName: 'Migration Mac' }),
      isEnabled: () => true,
      invokeHostAction: async () => ({ ok: true, value: { ok: true } }),
    });
    const service = createRemoteService({
      store,
      secrets: vault,
      getIdentity: async () => identity,
      gateway,
      defaultRelayUrl: relayA.httpUrl,
      advertiseMdns: false,
      lanPort: 0,
      relayMigrationAckBarrierMs: 1_500,
      relayMigrationBridgeTtlMs: 30_000,
      relayPreWarmTimeoutMs: 5_000,
    });

    const wsFactory = createNodeWebSocketFactory({ getProxyMode: () => 'direct' });
    const activeSessions: ConnectedHostSession[] = [];

    async function pairDevice(deviceName: string): Promise<PairedHostCredential> {
      const started = (await service.handlers['remote.startPairing']!({})) as { pairUri: string };
      const parsed = parsePairUri(started.pairUri)!;
      const pairPromise = executePairingSubmission({
        crypto: nodeCryptoProvider,
        payload: parsed,
        deviceName,
        platform: 'ios',
        resolveFetchForEndpoint: (_base, pin) => (pin ? createPinnedFetch(pin) : fetch),
        pollWaitMs: 1_000,
      });
      const pending = await waitFor(async () => {
        const list = (await service.getState()).pendingPairings;
        return list.length > 0 ? list[0] : false;
      });
      await service.handlers['remote.decidePairing']!({ requestId: pending.requestId, approve: true });
      const res = await pairPromise;
      return res.credential;
    }

    try {
      // Enable host on Relay A and pair Device 1 (online) + Device 2 (offline during cutover).
      await service.handlers['remote.setEnabled']!({ enabled: true });
      await waitFor(async () => ((await service.getState()).relay.status === 'online' ? true : false));

      let credOnline = await pairDevice('Online Phone');
      let credOffline = await pairDevice('Offline iPad');
      assert.equal(credOnline.relayUrl, relayA.httpUrl);
      assert.equal(credOffline.relayUrl, relayA.httpUrl);

      // Connect Device 1 over Relay A (cellular mode, no LAN).
      const sessOnlineA = await connectPairedHost({
        crypto: nodeCryptoProvider,
        cred: { ...credOnline, lanHint: undefined },
        networkKind: 'cellular',
        capabilities: [RELAY_MIGRATE_CAPABILITY],
        createSocket: wsFactory,
      });
      activeSessions.push(sessOnlineA);
      assert.equal(sessOnlineA.route, 'relay');
      assert.equal(sessOnlineA.ready.relayEndpoint?.url, relayA.httpUrl);

      // 1. AC-RMIG-3: Pre-warm failure (wrong access secret) MUST abort switch and keep Relay A session alive!
      const badUri = formatRelayConnectUri({
        baseUrl: relayB.httpUrl,
        spkiPin: relayB.spkiPin!,
        registerSecret: 'wrong-secret',
      });
      await assert.rejects(
        async () =>
          service.handlers['remote.setRelayMode']!({
            relayMode: 'custom',
            customRelayUrl: badUri,
          }),
        (err: unknown) => err instanceof Error && err.message.includes('REGISTER_SECRET_INVALID'),
      );
      const stateAfterFail = await service.getState();
      assert.equal(stateAfterFail.relay.mode, 'default');
      assert.equal(stateAfterFail.relay.status, 'online');
      // Existing Device 1 session on Relay A still answers RPCs cleanly!
      const aliveSummary = await sessOnlineA.rpc.invoke('remote.hostSummary', {});
      assert.ok(aliveSummary);

      // 2. AC-RMIG-2 & AC-RMIG-9: Valid Make-Before-Break switch to self-hosted --auto-tls Relay B!
      let receivedEventPayload: Record<string, unknown> | undefined;
      let migratedEndpoint: RelayEndpointDescriptor | undefined;
      sessOnlineA.rpc.onTopicEvent((ev) => {
        const parsed = parseRelayEndpointTopicEvent(ev);
        if (!parsed) return;
        receivedEventPayload = ev.payload;
        migratedEndpoint = parsed.relayEndpoint;
        const evalRes = evaluateIncomingRelayEndpoint(credOnline, parsed.relayEndpoint, {
          supportsPinnedTransport: true,
          currentRoute: sessOnlineA.route,
          cutoverImminent: parsed.cutoverImminent,
        });
        assert.equal(evalRes.decision, 'apply');
        if (evalRes.decision === 'apply') {
          credOnline = evalRes.nextCred;
          void sessOnlineA.rpc
            .invoke('remote.ackRelayMigration', evalRes.ack as unknown as Record<string, unknown>)
            .catch(() => {});
        }
      });

      const validUri = formatRelayConnectUri({
        baseUrl: relayB.httpUrl,
        spkiPin: relayB.spkiPin!,
        registerSecret: 'bridge-secret-2026',
      });
      const stateAfterSwitch = (await service.handlers['remote.setRelayMode']!({
        relayMode: 'custom',
        customRelayUrl: validUri,
      })) as Awaited<ReturnType<typeof service.getState>>;

      // Zero secret leakage in live migration event!
      assert.ok(migratedEndpoint);
      assert.equal(migratedEndpoint.url, relayB.httpUrl);
      assert.equal(migratedEndpoint.spkiPin, relayB.spkiPin);
      assert.equal(JSON.stringify(receivedEventPayload).includes('bridge-secret-2026'), false);
      assert.equal(credOnline.relayUrl, relayB.httpUrl);
      assert.equal(credOnline.relayPin, relayB.spkiPin);

      // Online Device 1 immediately reconnects to Relay B using its EXISTING relayToken (ZERO re-pair)!
      const sessOnlineB = await connectPairedHost({
        crypto: nodeCryptoProvider,
        cred: { ...credOnline, lanHint: undefined },
        networkKind: 'cellular',
        capabilities: [RELAY_MIGRATE_CAPABILITY],
        createSocket: wsFactory,
      });
      activeSessions.push(sessOnlineB);
      assert.equal(sessOnlineB.route, 'relay');
      assert.ok(await sessOnlineB.rpc.invoke('remote.hostSummary', {}));

      // 3. AC-RMIG-6: Because Device 2 was offline, migration bridge on Relay A stays active until Device 2 wakes up!
      assert.ok(stateAfterSwitch.relay.migrationBridge?.active);
      assert.equal(stateAfterSwitch.relay.migrationBridge.remainingDeviceCount, 1);

      // Offline Device 2 wakes up on cellular and connects to old Relay A bridge -> receives session.ready.relayEndpoint!
      const sessOfflineBridge = await connectPairedHost({
        crypto: nodeCryptoProvider,
        cred: { ...credOffline, lanHint: undefined },
        networkKind: 'cellular',
        capabilities: [RELAY_MIGRATE_CAPABILITY],
        createSocket: wsFactory,
      });
      activeSessions.push(sessOfflineBridge);
      assert.ok(sessOfflineBridge.ready.relayEndpoint);
      assert.equal(sessOfflineBridge.ready.relayEndpoint.url, relayB.httpUrl);
      assert.equal(sessOfflineBridge.ready.relayEndpoint.spkiPin, relayB.spkiPin);

      const evalOffline = evaluateIncomingRelayEndpoint(credOffline, sessOfflineBridge.ready.relayEndpoint, {
        supportsPinnedTransport: true,
        currentRoute: 'relay',
        cutoverImminent: true,
      });
      assert.equal(evalOffline.decision, 'apply');
      if (evalOffline.decision === 'apply') {
        credOffline = evalOffline.nextCred;
        await sessOfflineBridge.rpc.invoke(
          'remote.ackRelayMigration',
          evalOffline.ack as unknown as Record<string, unknown>,
        );
      }

      // Bridge MUST auto-close immediately once the last offline device ACKs!
      const stateAfterAllSynced = await service.getState();
      assert.equal(stateAfterAllSynced.relay.migrationBridge, undefined);
      assert.equal(
        stateAfterAllSynced.devices.every((d) => d.relaySyncStatus === 'synced'),
        true,
      );

      // Device 2 now connects directly to Relay B over pinned WSS without re-pairing!
      const sessOfflineB = await connectPairedHost({
        crypto: nodeCryptoProvider,
        cred: { ...credOffline, lanHint: undefined },
        networkKind: 'cellular',
        capabilities: [RELAY_MIGRATE_CAPABILITY],
        createSocket: wsFactory,
      });
      activeSessions.push(sessOfflineB);
      assert.equal(sessOfflineB.route, 'relay');
      assert.ok(await sessOfflineB.rpc.invoke('remote.hostSummary', {}));

      // 4. AC-RMIG-7 & AC-RMIG-4: Switch to `lan_only` creates ZERO bridge and converges offline device via LAN handshake!
      sessOfflineB.close(1000, 'test_go_offline');
      let lanOnlyEndpointReceived: RelayEndpointDescriptor | undefined;
      sessOnlineB.rpc.onTopicEvent((ev) => {
        const parsed = parseRelayEndpointTopicEvent(ev);
        if (parsed) {
          lanOnlyEndpointReceived = parsed.relayEndpoint;
          const res = evaluateIncomingRelayEndpoint(credOnline, parsed.relayEndpoint, {
            supportsPinnedTransport: true,
            currentRoute: 'relay',
            cutoverImminent: true,
          });
          if (res.decision === 'apply') {
            credOnline = res.nextCred;
            void sessOnlineB.rpc
              .invoke('remote.ackRelayMigration', res.ack as unknown as Record<string, unknown>)
              .catch(() => {});
          }
        }
      });

      const lanOnlyState = (await service.handlers['remote.setRelayMode']!({
        relayMode: 'lan_only',
      })) as Awaited<ReturnType<typeof service.getState>>;
      assert.equal(lanOnlyState.relay.mode, 'lan_only');
      assert.equal(lanOnlyState.relay.migrationBridge, undefined);
      assert.equal(lanOnlyEndpointReceived?.mode, 'lan_only');
      assert.equal(credOnline.relayUrl, '');
      assert.equal(credOnline.relayPin, undefined);

      // Offline Device 2 reconnects over LAN and converges `lan_only` from `session.ready.relayEndpoint`!
      const sessOfflineLan = await connectPairedHost({
        crypto: nodeCryptoProvider,
        cred: { ...credOffline, lanHint: lanOnlyState.lan.lanHint },
        networkKind: 'wifi',
        forceLanOnly: true,
        capabilities: [RELAY_MIGRATE_CAPABILITY],
        createSocket: wsFactory,
      });
      activeSessions.push(sessOfflineLan);
      assert.equal(sessOfflineLan.route, 'lan');
      assert.equal(sessOfflineLan.ready.relayEndpoint?.mode, 'lan_only');
      assert.equal(sessOfflineLan.ready.relayEndpoint?.url, '');
    } finally {
      for (const s of activeSessions) {
        try {
          s.close(1000, 'test_done');
        } catch {
          // Ignore already closed.
        }
      }
      await service.close();
      await relayA.close();
      await relayB.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
