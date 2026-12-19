import assert from 'node:assert/strict';
import test from 'node:test';
import type { PairedHostCredential, SecretStorageAdapter } from '../../transport/secureStore';
import { createMobileHostManager } from './hostManager';

function createDelayedMemoryStorage(delayMs = 2): SecretStorageAdapter {
  const map = new Map<string, string>();
  return {
    async getItemAsync(key: string) {
      await new Promise((r) => setTimeout(r, delayMs));
      return map.get(key) ?? null;
    },
    async setItemAsync(key: string, value: string) {
      await new Promise((r) => setTimeout(r, delayMs));
      map.set(key, value);
    },
    async deleteItemAsync(key: string) {
      map.delete(key);
    },
  };
}

function makeCred(hostId: string, relayUrl: string): PairedHostCredential {
  return {
    hostId,
    hostName: `Mac ${hostId}`,
    hostPubKey: 'A'.repeat(43),
    relayUrl,
    lanHint: '192.168.1.10:49218',
    deviceId: `dev-${hostId}`,
    deviceSeedB64u: 'B'.repeat(43),
    cert: {
      v: 1,
      hostId,
      deviceId: `dev-${hostId}`,
      devicePubKey: 'C'.repeat(43),
      authEpoch: 1,
      issuedAt: 1_760_000_000_000,
      sig: 'D'.repeat(86),
    },
    relayToken: 'tok_test',
    pairedAt: 1_760_000_000_000,
  };
}

test('CR regressions (P0-5 & P1-3): serializes concurrent credential writes without rollback and preserves active host on background updates', async () => {
  const storage = createDelayedMemoryStorage(2);
  const manager = createMobileHostManager({
    secrets: storage,
    workspaceCache: {
      wipeHost: async () => {},
    } as never,
  });

  await manager.registerPairedHost(makeCred('host-a', 'https://relay-a.example.com'));
  await manager.registerPairedHost(makeCred('host-b', 'https://relay-b.example.com'));
  await manager.switchActiveHost('host-a');

  // Fire concurrent session.ready metadata updates on background host-b!
  await Promise.all([
    manager.updateHostLanHint('host-b', '192.168.1.99:49218'),
    manager.updateHostOverlayHints('host-b', ['100.64.0.9:49218']),
    manager.updateHostRelayEndpoint('host-b', {
      relayUrl: 'https://203.0.113.55:8443',
      relayPin: 'E'.repeat(43),
      relayConfigRevision: 3,
    }),
    manager.renameHost('host-b', 'Studio Mac B'),
  ]);

  // P0-5: ZERO lost updates — every concurrent field persisted cleanly!
  const updatedB = (await manager.listHosts()).find((h) => h.hostId === 'host-b');
  assert.ok(updatedB);
  assert.equal(updatedB.lanHint, '192.168.1.99:49218');
  assert.deepEqual(updatedB.overlayHints, ['100.64.0.9:49218']);
  assert.equal(updatedB.relayUrl, 'https://203.0.113.55:8443');
  assert.equal(updatedB.relayPin, 'E'.repeat(43));
  assert.equal(updatedB.relayConfigRevision, 3);
  assert.equal(updatedB.hostName, 'Studio Mac B');

  // P1-3: Active host MUST still be host-a (never hijacked by background host-b updates)!
  const active = await manager.getActiveHost();
  assert.equal(active?.hostId, 'host-a');
});

test('concurrent registerPairedHost with setActive:false preserves hostIndex and never overwrites active host', async () => {
  const storage = createDelayedMemoryStorage(3);
  const manager = createMobileHostManager({
    secrets: storage,
    workspaceCache: {
      wipeHost: async () => {},
    } as never,
  });

  await manager.registerPairedHost(makeCred('host-b', 'https://relay-b.example.com'));
  assert.equal((await manager.getActiveHost())?.hostId, 'host-b');

  // Simulate a stale/aborted pairing A finishing credential persistence concurrently with a new host C.
  await Promise.all([
    manager.registerPairedHost(makeCred('host-a', 'https://relay-a.example.com'), { setActive: false }),
    manager.registerPairedHost(makeCred('host-c', 'https://relay-c.example.com'), { setActive: false }),
  ]);

  const ids = (await manager.listHosts()).map((h) => h.hostId).sort();
  assert.deepEqual(ids, ['host-a', 'host-b', 'host-c']);
  assert.equal((await manager.getActiveHost())?.hostId, 'host-b');
});
