import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { encodeBase64Url, isIosAtsSafeDirectEndpoint, signDeviceCert } from '@tidehand/remote-protocol';
import { nodeCryptoProvider } from '@tidehand/remote-protocol/node';
import { connectPairedHost, type PairedHostCredential } from '@tidehand/remote-client';
import WebSocket from 'ws';
import type { Item, Store } from '../../shared/host';
import {
  buildOverlayDirectEndpoints,
  classifyDirectPeerRoute,
  createHostIdentityService,
  createOverlayDirectDiscovery,
  createRelayProxyDiagnostics,
  createRemoteAclStore,
  createRemoteDeviceStore,
  createRemoteGateway,
  createRemoteService,
  detectLocalProxyOrTun,
  isOwnerPolicy,
  parseTailscaleStatusJson,
  selectOverlayDirectAddresses,
  startHostLanServer,
} from './index';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const ensure = (table: string) => {
    let map = tables.get(table);
    if (!map) {
      map = new Map();
      tables.set(table, map);
    }
    return map;
  };
  return {
    get<T extends Item>(table: string, id: string): T | undefined {
      const row = ensure(table).get(id);
      return row ? (structuredClone(row) as T) : undefined;
    },
    list<T extends Item>(table: string): T[] {
      return [...ensure(table).values()].map((row) => structuredClone(row) as T);
    },
    put<T extends Item>(table: string, item: T): T {
      const copy = structuredClone(item);
      ensure(table).set(item.id, copy);
      return structuredClone(copy);
    },
    remove(table: string, id: string): boolean {
      return ensure(table).delete(id);
    },
    transaction<T>(fn: () => T): T {
      return fn();
    },
  };
}

function createMemorySecrets() {
  const map = new Map<string, string>();
  return {
    async get(key: string) {
      return map.get(key);
    },
    async set(key: string, value: string) {
      map.set(key, value);
    },
    async delete(key: string) {
      map.delete(key);
    },
  };
}

function createNodeSocketFactory() {
  return (url: string) => {
    const ws = new WebSocket(url);
    const wrapper = {
      get readyState() {
        return ws.readyState;
      },
      get bufferedAmount() {
        return ws.bufferedAmount;
      },
      onopen: null as ((ev?: unknown) => void) | null,
      onmessage: null as ((ev: { data: unknown }) => void) | null,
      onerror: null as ((ev?: unknown) => void) | null,
      onclose: null as ((ev: { code?: number; reason?: string }) => void) | null,
      send(data: string) {
        ws.send(data);
      },
      close(code?: number, reason?: string) {
        ws.close(code, reason);
      },
    };
    ws.on('open', () => wrapper.onopen?.());
    ws.on('message', (data) => wrapper.onmessage?.({ data }));
    ws.on('error', () => wrapper.onerror?.());
    ws.on('close', (code, reason) => wrapper.onclose?.({ code, reason: reason.toString('utf8') }));
    return wrapper;
  };
}

describe('overlay-network discovery & classification (M02 §11.3)', () => {
  it('selects Tailscale / WireGuard / ZeroTier addresses while excluding Fake-IP and link-local', () => {
    const addrs = selectOverlayDirectAddresses({
      en0: [
        {
          address: '192.168.1.24',
          netmask: '255.255.255.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:00',
          internal: false,
          cidr: '192.168.1.24/24',
        },
      ],
      utun4: [
        {
          address: '198.18.0.1',
          netmask: '255.254.0.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:00',
          internal: false,
          cidr: '198.18.0.1/15',
        },
        {
          address: '169.254.10.20',
          netmask: '255.255.0.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:00',
          internal: false,
          cidr: '169.254.10.20/16',
        },
      ],
      utun6: [
        {
          address: '100.101.102.103',
          netmask: '255.192.0.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:00',
          internal: false,
          cidr: '100.101.102.103/10',
        },
        {
          address: 'fd7a:115c:a1e0::1234:abcd',
          netmask: 'ffff:ffff:ffff::',
          family: 'IPv6',
          mac: '00:00:00:00:00:00',
          internal: false,
          cidr: 'fd7a:115c:a1e0::1234:abcd/48',
          scopeid: 0,
        },
      ],
      wg0: [
        {
          address: '10.66.66.2',
          netmask: '255.255.255.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:00',
          internal: false,
          cidr: '10.66.66.2/24',
        },
      ],
    });

    assert.deepEqual(addrs, ['100.101.102.103', '10.66.66.2', '[fd7a:115c:a1e0::1234:abcd]']);
    assert.equal(classifyDirectPeerRoute('100.101.102.103'), 'overlay');
    assert.equal(classifyDirectPeerRoute('::ffff:100.64.0.5'), 'overlay');
    assert.equal(classifyDirectPeerRoute('fd7a:115c:a1e0::1234'), 'overlay');
    assert.equal(classifyDirectPeerRoute('192.168.1.24'), 'lan');
  });

  it('parses tailscale status --json and prioritizes custom + MagicDNS endpoints', () => {
    const parsed = parseTailscaleStatusJson(
      JSON.stringify({
        BackendState: 'Running',
        CertDomains: ['macmini.tail1234.ts.net'],
        Self: {
          DNSName: 'MacMini.tail1234.ts.net.',
          TailscaleIPs: ['100.88.1.9', 'fd7a:115c:a1e0::88'],
        },
      }),
    );
    assert.ok(parsed);
    assert.equal(parsed.running, true);
    assert.equal(parsed.dnsName, 'macmini.tail1234.ts.net');
    assert.equal(parsed.httpsEnabled, true);
    assert.deepEqual(parsed.addresses, ['100.88.1.9', '[fd7a:115c:a1e0::88]']);

    const snap = buildOverlayDirectEndpoints({
      port: 49218,
      customEndpoints: ['https://macmini.tail1234.ts.net'],
      tailscale: parsed,
      interfaces: {},
    });
    assert.equal(snap.tailscaleDetected, true);
    assert.equal(snap.tailscaleDnsName, 'macmini.tail1234.ts.net');
    assert.deepEqual(snap.endpoints, [
      'wss://macmini.tail1234.ts.net/v1/lan',
      'macmini.tail1234.ts.net:49218',
      '100.88.1.9:49218',
      '[fd7a:115c:a1e0::88]:49218',
    ]);
  });
});

describe('relay proxy 300s periodic disconnect diagnostics (AC-M02-11)', () => {
  it('flags suspectedProxyCut after two ~300s unexpected drops and detects TUN Fake-IP', () => {
    let clock = 1_700_000_000_000;
    const diag = createRelayProxyDiagnostics({
      now: () => clock,
      detectProxy: () => true,
    });

    assert.equal(diag.getSummary().suspectedProxyCut, false);

    diag.recordUnexpectedDisconnect({ uptimeMs: 300_200, code: 1006, reason: '' });
    assert.equal(diag.getSummary().suspectedProxyCut, false, 'Single isolated drop must not trigger warning');

    clock += 301_000;
    diag.recordUnexpectedDisconnect({ uptimeMs: 299_800, code: 1006, reason: '' });
    const summary = diag.getSummary();
    assert.equal(summary.suspectedProxyCut, true);
    assert.equal(summary.proxyTunDetected, true);
    assert.equal(summary.periodicCutIntervalSec, 300);
    assert.equal(summary.recentUnexpectedDrops, 2);

    assert.equal(
      detectLocalProxyOrTun(
        {},
        {
          utun3: [
            {
              address: '198.18.0.1',
              netmask: '255.254.0.0',
              family: 'IPv4',
              mac: '00:00:00:00:00:00',
              internal: false,
              cidr: '198.18.0.1/15',
            },
          ],
        },
      ),
      true,
    );
  });
});

describe('M18 overlay privacy gate & cellular overlay direct E2EE connection (AC-M02-9 & AC-M02-10)', () => {
  it('advertises overlayHints ONLY to Owner, hides them from Family/Guest, and connects directly on cellular', async () => {
    const store = createMemoryStore();
    const secrets = createMemorySecrets();
    const identitySvc = createHostIdentityService(store, secrets);
    const identity = await identitySvc.ensure();
    const devices = createRemoteDeviceStore(store);
    const aclStore = createRemoteAclStore(store);

    const familyPrincipal = aclStore.savePrincipal({
      id: 'member:family-1',
      displayName: 'Family Member',
      preset: 'family',
    });

    let boundPort = 0;
    const discovery = createOverlayDirectDiscovery({
      probeTailscale: async () => ({
        running: true,
        dnsName: 'macmini.tail1234.ts.net',
        addresses: ['100.101.102.103'],
        httpsEnabled: false,
      }),
      getInterfaces: () => ({}),
    });
    await discovery.refresh(true);

    const gateway = createRemoteGateway({
      store,
      aclStore,
      hostVersion: '0.1.0',
      getHostIdentity: async () => ({ hostId: identity.hostId, hostName: 'Studio Mac' }),
      getLanHints: () => [`127.0.0.1:${boundPort}`],
      getOverlayHints: (policy) =>
        isOwnerPolicy(policy)
          ? [`127.0.0.1:${boundPort}`, `macmini.tail1234.ts.net:${boundPort}`, `100.101.102.103:${boundPort}`]
          : [],
      isEnabled: () => true,
      invokeHostAction: async () => ({ ok: true, value: [] }),
    });

    const lanServer = await startHostLanServer({
      host: '127.0.0.1',
      port: 0,
      advertiseMdns: false,
      getIdentity: () => identitySvc.ensure(),
      devices,
      gateway,
      onLanPairSubmitted: async () => {},
    });
    boundPort = lanServer.port;

    const hostSeed = await identity.getSeed();
    const makeDeviceCred = (deviceId: string, principalId: string): PairedHostCredential => {
      const seed = nodeCryptoProvider.randomBytes(32);
      const publicKey = nodeCryptoProvider.ed25519PublicKey(seed);
      const pubB64 = encodeBase64Url(publicKey);
      const record = devices.admitDevice({
        deviceId,
        name: deviceId,
        platform: 'ios',
        principalId,
        publicKey: pubB64,
      });
      const cert = signDeviceCert(nodeCryptoProvider, hostSeed, {
        hostId: identity.hostId,
        deviceId,
        devicePubKey: pubB64,
        authEpoch: record.authEpoch,
        issuedAt: Date.now(),
      });
      return {
        hostId: identity.hostId,
        hostName: 'Studio Mac',
        hostPubKey: encodeBase64Url(identity.hostPubKey),
        relayUrl: '',
        lanHint: `127.0.0.1:${boundPort}`,
        overlayHints: [`127.0.0.1:${boundPort}`],
        deviceId,
        deviceSeedB64u: encodeBase64Url(seed),
        cert,
        pairedAt: Date.now(),
      };
    };

    try {
      // 1. Owner connects over CELLULAR directly using overlayHints (zero relay configured!)
      const ownerCred = makeDeviceCred('owner-iphone', 'owner');
      const ownerSession = await connectPairedHost({
        crypto: nodeCryptoProvider,
        cred: ownerCred,
        networkKind: 'cellular',
        dynamicOverlayHints: [`127.0.0.1:${boundPort}`],
        filterOverlayHint: isIosAtsSafeDirectEndpoint,
        createSocket: createNodeSocketFactory(),
      });
      assert.equal(ownerSession.route, 'overlay');
      assert.equal(ownerSession.endpoint, `127.0.0.1:${boundPort}`);
      assert.ok(ownerSession.ready.overlayHints?.includes(`macmini.tail1234.ts.net:${boundPort}`));
      ownerSession.close();

      // 2. Non-owner (Family) connects over LAN; MUST NOT receive overlayHints (AC-M02-10).
      const familyCred = makeDeviceCred('family-ipad', familyPrincipal.id);
      const familySession = await connectPairedHost({
        crypto: nodeCryptoProvider,
        cred: familyCred,
        networkKind: 'wifi',
        forceLanOnly: true,
        createSocket: createNodeSocketFactory(),
      });
      assert.equal(familySession.route, 'lan');
      assert.equal(familySession.ready.overlayHints, undefined, 'Non-owner must never receive overlayHints');
      familySession.close();

      // 3. remote.setDirectAccess validates custom endpoints & updates state cleanly.
      const diag = createRelayProxyDiagnostics({ detectProxy: () => true });
      diag.recordUnexpectedDisconnect({ uptimeMs: 300_000, code: 1006 });
      diag.recordUnexpectedDisconnect({ uptimeMs: 300_500, code: 1006 });

      const service = createRemoteService({
        store,
        getIdentity: () => identitySvc.ensure(),
        gateway,
        aclStore,
        overlayDiscovery: discovery,
        relayDiagnostics: diag,
        lanHost: '127.0.0.1',
        lanPort: 0,
        advertiseMdns: false,
      });

      const updated = (await service.handlers['remote.setDirectAccess']!({
        allowOverlayDirect: true,
        customDirectEndpoints: ['https://macmini.tail1234.ts.net', '10.66.66.2:49218'],
      })) as {
        overlay: { enabled: boolean; customEndpoints: string[] };
        relay: { diagnostics: { suspectedProxyCut: boolean; periodicCutIntervalSec?: number } };
      };
      assert.equal(updated.overlay.enabled, true);
      assert.deepEqual(updated.overlay.customEndpoints, ['wss://macmini.tail1234.ts.net/v1/lan', '10.66.66.2:49218']);
      assert.equal(updated.relay.diagnostics.suspectedProxyCut, true);
      assert.equal(updated.relay.diagnostics.periodicCutIntervalSec, 300);

      await assert.rejects(async () => {
        await service.handlers['remote.setDirectAccess']!({
          customDirectEndpoints: ['not a valid endpoint'],
        });
      }, /INVALID_DIRECT_ENDPOINT/);

      await service.close();
    } finally {
      hostSeed.fill(0);
      await lanServer.close();
    }
  });
});
