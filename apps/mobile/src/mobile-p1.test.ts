import assert from 'node:assert/strict';
import test from 'node:test';
import { WorkspaceFrameCache } from '@tidehand/remote-protocol';
import { createMobileHostManager } from './features/security/hostManager';
import {
  consumePendingHostSwitchId,
  interceptIncomingDeepLink,
} from './transport/pairIntentStore';

function createMemorySecrets() {
  const map = new Map<string, string>();
  return {
    getItemAsync: async (k: string) => map.get(k) ?? null,
    setItemAsync: async (k: string, v: string) => {
      map.set(k, v);
    },
    deleteItemAsync: async (k: string) => {
      map.delete(k);
    },
  };
}

function createMemoryKv() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

test('M14 P1: interceptIncomingDeepLink parses multi-host push deep links and sets one-shot pending host switch', () => {
  const attRoute = interceptIncomingDeepLink('tidehand://host/mac-office/attention/att-99');
  assert.equal(attRoute, '/(tabs)/inbox?attentionId=att-99');
  assert.equal(consumePendingHostSwitchId(), 'mac-office');
  assert.equal(consumePendingHostSwitchId(), null);

  const botSessionRoute = interceptIncomingDeepLink('tidehand://host/mac-home/bots/bot-1/sessions/sess-7');
  assert.equal(botSessionRoute, '/bots/bot-1?sessionId=sess-7');
  assert.equal(consumePendingHostSwitchId(), 'mac-home');

  const runRoute = interceptIncomingDeepLink('tidehand://host/mac-home/runs/run-42');
  assert.equal(runRoute, '/(tabs)/flows?runId=run-42');
  assert.equal(consumePendingHostSwitchId(), 'mac-home');

  assert.equal(interceptIncomingDeepLink('tidehand://flows/flow-1'), '/flows/flow-1');
  assert.equal(interceptIncomingDeepLink('tidehand://flow/flow-1'), '/flows/flow-1');
  assert.equal(interceptIncomingDeepLink('tidehand://tasks/flow-1'), '/flows/flow-1');
  assert.equal(interceptIncomingDeepLink('tidehand://task/flow-1'), '/flows/flow-1');

  assert.equal(interceptIncomingDeepLink('tidehand://host/mac-home/flows/flow-2?runId=r1'), '/flows/flow-2?runId=r1');
  assert.equal(consumePendingHostSwitchId(), 'mac-home');
  assert.equal(interceptIncomingDeepLink('tidehand://host/mac-home/tasks/flow-2'), '/flows/flow-2');
  assert.equal(consumePendingHostSwitchId(), 'mac-home');
  assert.equal(interceptIncomingDeepLink('tidehand://host/mac-home/task/flow-2'), '/flows/flow-2');
  assert.equal(consumePendingHostSwitchId(), 'mac-home');
});

test('M08 P1: hostManager supports renaming host alias and isolated single-host removal', async () => {
  const secrets = createMemorySecrets();
  const cache = new WorkspaceFrameCache(createMemoryKv());
  const manager = createMobileHostManager({ secrets, workspaceCache: cache });

  const base = {
    hostPubKey: 'pk-1',
    relayUrl: 'https://relay.tidehand.app',
    deviceId: 'dev-1',
    deviceSeedB64u: 'seed-1',
    cert: {
      v: 1 as const,
      hostId: 'host-a',
      deviceId: 'dev-1',
      devicePubKey: 'dpk-1',
      authEpoch: 1,
      issuedAt: 1,
      sig: 'sig-1',
    },
    relayToken: 'rt-1',
    pairedAt: 100,
  };

  await manager.registerPairedHost({ ...base, hostId: 'host-a', hostName: 'Office Mac' });
  await manager.registerPairedHost({
    ...base,
    hostId: 'host-b',
    hostName: 'Home mini',
    cert: { ...base.cert, hostId: 'host-b' },
    pairedAt: 200,
  });

  const renamed = await manager.renameHost('host-a', 'Studio MBP');
  assert.equal(renamed?.hostName, 'Studio MBP');

  await manager.wipeRevokedHost('host-b');
  const remaining = await manager.listHosts();
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0]!.hostId, 'host-a');
  assert.equal(remaining[0]!.hostName, 'Studio MBP');
});
