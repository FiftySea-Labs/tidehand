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
      await waitFor(async () => (await service.getState()).relay.status === 'online');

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

  it('CR regressions (P0-1, P1-1/4/5/6, AC-RMIG-1/5): preserves new-relay eventBus across 60ms old-relay teardown, keeps LAN session zero-disconnect, handles no-op, clamps ack revision, clears pin block, and stops bridge manually', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'th-rmig-cr-'));
    const relayA = await startRelayServer({ host: '127.0.0.1', port: 0, dataDir: join(dir, 'relay-a') });
    const relayB = await startRelayServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(dir, 'relay-b'),
      autoTls: true,
    });

    const store = makeMemoryStore();
    const vault = createMemoryVault();
    const identity = await createHostIdentityService(store, vault).ensure();
    const gateway = createRemoteGateway({
      store,
      hostVersion: '0.1.12',
      getHostIdentity: async () => ({ hostId: identity.hostId, hostName: 'CR Mac' }),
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
      return (await pairPromise).credential;
    }

    try {
      await service.handlers['remote.setEnabled']!({ enabled: true });
      await waitFor(async () => (await service.getState()).relay.status === 'online');

      let credHop = await pairDevice('Fast Hop Phone');
      let credLan = await pairDevice('LAN Laptop');
      const credLegacy = await pairDevice('Legacy Phone');
      const credBlocked = await pairDevice('Old Native Phone');
      const stateInit = await service.getState();

      // 1. Connect Fast Hop Phone on Relay A, LAN Laptop on LAN, Legacy Phone without relay-migrate-v1, Old Native Phone on Relay A.
      let hopOldClosed = false;
      const sessHopA = await connectPairedHost({
        crypto: nodeCryptoProvider,
        cred: { ...credHop, lanHint: undefined },
        networkKind: 'cellular',
        capabilities: [RELAY_MIGRATE_CAPABILITY],
        createSocket: wsFactory,
        onClosed: () => {
          hopOldClosed = true;
        },
      });
      activeSessions.push(sessHopA);

      let lanDropped = false;
      const sessLan = await connectPairedHost({
        crypto: nodeCryptoProvider,
        cred: { ...credLan, lanHint: stateInit.lan.lanHint },
        networkKind: 'wifi',
        forceLanOnly: true,
        capabilities: [RELAY_MIGRATE_CAPABILITY],
        createSocket: wsFactory,
        onClosed: () => {
          lanDropped = true;
        },
      });
      activeSessions.push(sessLan);
      assert.equal(sessLan.route, 'lan');

      const sessLegacy = await connectPairedHost({
        crypto: nodeCryptoProvider,
        cred: { ...credLegacy, lanHint: undefined },
        networkKind: 'cellular',
        capabilities: [],
        createSocket: wsFactory,
      });
      activeSessions.push(sessLegacy);

      const sessBlocked = await connectPairedHost({
        crypto: nodeCryptoProvider,
        cred: { ...credBlocked, lanHint: undefined },
        networkKind: 'cellular',
        capabilities: [RELAY_MIGRATE_CAPABILITY],
        createSocket: wsFactory,
      });
      activeSessions.push(sessBlocked);

      // P1-1: No-op setRelayMode MUST NOT disconnect live sessions or bump revision.
      await service.handlers['remote.setRelayMode']!({ relayMode: 'default' });
      assert.equal(hopOldClosed, false);
      assert.ok(await sessHopA.rpc.invoke('remote.hostSummary', {}));

      // P0-1: As soon as Fast Hop Phone ACKs migration on Relay A, it IMMEDIATELY connects to Relay B
      // (racing the host's 60ms deferred old-relay teardown!).
      let sessHopB: ConnectedHostSession | undefined;
      const hopBTopicEvents: string[] = [];
      sessHopA.rpc.onTopicEvent((ev) => {
        const parsed = parseRelayEndpointTopicEvent(ev);
        if (!parsed) return;
        const evalRes = evaluateIncomingRelayEndpoint(credHop, parsed.relayEndpoint, {
          supportsPinnedTransport: true,
          currentRoute: 'relay',
          cutoverImminent: parsed.cutoverImminent,
        });
        if (evalRes.decision === 'apply') {
          credHop = evalRes.nextCred;
          // P1-6: Deliberately report an inflated revision (999_999) to verify Host clamps it!
          void sessHopA.rpc
            .invoke('remote.ackRelayMigration', { revision: 999_999, status: 'applied' })
            .then(async () => {
              const nextSess = await connectPairedHost({
                crypto: nodeCryptoProvider,
                cred: { ...credHop, lanHint: undefined },
                networkKind: 'cellular',
                capabilities: [RELAY_MIGRATE_CAPABILITY],
                createSocket: wsFactory,
              });
              activeSessions.push(nextSess);
              await nextSess.rpc.subscribe(['host:status']);
              nextSess.rpc.onTopicEvent((liveEv) => hopBTopicEvents.push(liveEv.type));
              sessHopB = nextSess;
            })
            .catch(() => {});
        }
      });

      // AC-RMIG-5: LAN session silently persists new endpoint without reconnecting.
      sessLan.rpc.onTopicEvent((ev) => {
        const parsed = parseRelayEndpointTopicEvent(ev);
        if (!parsed) return;
        const evalRes = evaluateIncomingRelayEndpoint(credLan, parsed.relayEndpoint, {
          supportsPinnedTransport: true,
          currentRoute: 'lan',
          cutoverImminent: parsed.cutoverImminent,
        });
        assert.equal(evalRes.decision, 'apply');
        if (evalRes.decision === 'apply') {
          assert.equal(evalRes.shouldReconnectRelay, false);
          credLan = evalRes.nextCred;
          void sessLan.rpc
            .invoke('remote.ackRelayMigration', evalRes.ack as unknown as Record<string, unknown>)
            .catch(() => {});
        }
      });

      // AC-RMIG-8 / P1-4: Old native mobile reports PINNED_TRANSPORT_UNAVAILABLE without mutating cred.
      sessBlocked.rpc.onTopicEvent((ev) => {
        const parsed = parseRelayEndpointTopicEvent(ev);
        if (!parsed) return;
        const evalRes = evaluateIncomingRelayEndpoint(credBlocked, parsed.relayEndpoint, {
          supportsPinnedTransport: false,
          currentRoute: 'relay',
          cutoverImminent: parsed.cutoverImminent,
        });
        assert.equal(evalRes.decision, 'blocked');
        if (evalRes.decision === 'blocked') {
          void sessBlocked.rpc
            .invoke('remote.ackRelayMigration', evalRes.ack as unknown as Record<string, unknown>)
            .catch(() => {});
        }
      });

      const uriB = formatRelayConnectUri({ baseUrl: relayB.httpUrl, spkiPin: relayB.spkiPin! });
      const afterB = (await service.handlers['remote.setRelayMode']!({
        relayMode: 'custom',
        customRelayUrl: uriB,
      })) as Awaited<ReturnType<typeof service.getState>>;

      // Wait for Fast Hop Phone to finish connecting on Relay B; also close its old Relay A socket
      // so both host-side cutover teardown and peer-side old-relay close have completed.
      await waitFor(() => Boolean(sessHopB), 5_000);
      sessHopA.close(1000, 'migrated_to_relay_b');
      await waitFor(() => hopOldClosed, 3_000);

      // P0-1 assertion: Emit a live `acl.updated` event via `gateway.notifyAclChanged()`;
      // Fast Hop Phone on Relay B MUST still receive it over its intact `eventBus` sink!
      gateway.notifyAclChanged();
      await waitFor(() => hopBTopicEvents.includes('acl.updated'), 3_000);

      // AC-RMIG-5 assertion: LAN session NEVER dropped and stored new Relay B endpoint!
      assert.equal(lanDropped, false);
      assert.equal(credLan.relayUrl, relayB.httpUrl);
      assert.equal(credLan.relayPin, relayB.spkiPin);
      assert.ok(await sessLan.rpc.invoke('remote.hostSummary', {}));

      // AC-RMIG-1 & AC-RMIG-8 assertions: Legacy & old-native statuses reported cleanly.
      const legacyView = afterB.devices.find((d) => d.id === credLegacy.deviceId);
      const blockedView = afterB.devices.find((d) => d.id === credBlocked.deviceId);
      assert.equal(legacyView?.relaySyncStatus, 'legacy_repair_needed');
      assert.equal(blockedView?.relaySyncStatus, 'needs_client_update');

      // P1-4 & P1-5 & P1-6: Switch back to unpinned Relay A while Fast Hop & Blocked are offline.
      // 1) Because P1-6 clamped Fast Hop's inflated 999_999 revision, Fast Hop is now `pending` again (not permanently synced!).
      // 2) Because P1-4 cleared `PINNED_TRANSPORT_UNAVAILABLE` on switch to unpinned Relay A, Blocked is now `pending` (eligible for bridge!).
      // 3) Manual `remote.stopRelayMigrationBridge` tears down the active bridge immediately!
      sessHopB?.close(1000, 'go_offline');
      const afterBackToA = (await service.handlers['remote.setRelayMode']!({
        relayMode: 'default',
      })) as Awaited<ReturnType<typeof service.getState>>;
      const hopAfterA = afterBackToA.devices.find((d) => d.id === credHop.deviceId);
      const blockedAfterA = afterBackToA.devices.find((d) => d.id === credBlocked.deviceId);
      assert.equal(hopAfterA?.relaySyncStatus, 'pending');
      assert.equal(blockedAfterA?.relaySyncStatus, 'pending');
      assert.ok(afterBackToA.relay.migrationBridge?.active);

      const afterManualStop = (await service.handlers['remote.stopRelayMigrationBridge']!({})) as Awaited<
        ReturnType<typeof service.getState>
      >;
      assert.equal(afterManualStop.relay.migrationBridge, undefined);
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
