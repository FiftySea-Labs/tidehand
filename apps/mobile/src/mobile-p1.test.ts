import assert from 'node:assert/strict';
import test from 'node:test';
import { WorkspaceFrameCache } from '@tidehand/remote-protocol';
import { createMobileHostManager } from './features/security/hostManager';
import { consumePendingHostSwitchId, interceptIncomingDeepLink } from './transport/pairIntentStore';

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
  assert.equal(attRoute, '/inbox?attentionId=att-99');
  assert.equal(consumePendingHostSwitchId(), 'mac-office');
  assert.equal(consumePendingHostSwitchId(), null);

  assert.equal(interceptIncomingDeepLink('tidehand://inbox'), '/inbox');
  assert.equal(interceptIncomingDeepLink('tidehand://projects'), '/(tabs)/projects');
  assert.equal(interceptIncomingDeepLink('tidehand://projects/proj-1'), '/projects/proj-1');

  const botSessionRoute = interceptIncomingDeepLink('tidehand://host/mac-home/bots/bot-1/sessions/sess-7');
  assert.equal(botSessionRoute, '/bots/bot-1?sessionId=sess-7');
  assert.equal(consumePendingHostSwitchId(), 'mac-home');

  const runRoute = interceptIncomingDeepLink('tidehand://host/mac-home/runs/run-42');
  assert.equal(runRoute, '/runs/run-42');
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

test('M14 P1 regression: bare host test push, notification settings, host-less sessions/groups, and unknown tidehand:// links never hit Unmatched Route', () => {
  const hostId = '00000000-0000-4000-8000-000000000001';

  // Legacy / bare host test push URLs (with or without trailing slash, query, or triple slash).
  assert.equal(interceptIncomingDeepLink(`tidehand://host/${hostId}`), '/(tabs)/bots');
  assert.equal(consumePendingHostSwitchId(), hostId);

  assert.equal(interceptIncomingDeepLink(`tidehand://host/${hostId}/`), '/(tabs)/bots');
  assert.equal(consumePendingHostSwitchId(), hostId);

  assert.equal(interceptIncomingDeepLink(`tidehand:///host/${hostId}`), '/(tabs)/bots');
  assert.equal(consumePendingHostSwitchId(), hostId);

  // Updated test push target routes straight to Notification Settings after host switch.
  assert.equal(
    interceptIncomingDeepLink(`tidehand://host/${hostId}/settings/notifications`),
    '/settings/notifications',
  );
  assert.equal(consumePendingHostSwitchId(), hostId);

  // Android lock-screen quick action query, MCP extra query, unknown settings subroute, and #fragment stripping.
  assert.equal(
    interceptIncomingDeepLink(`tidehand://host/${hostId}/attention/att-1?quickAction=allow_once`),
    '/inbox?attentionId=att-1&quickAction=allow_once',
  );
  assert.equal(consumePendingHostSwitchId(), hostId);
  assert.equal(
    interceptIncomingDeepLink(`tidehand://host/${hostId}/settings/mcp?foo=1`),
    '/settings/capabilities?tab=mcp&foo=1',
  );
  assert.equal(consumePendingHostSwitchId(), hostId);
  assert.equal(interceptIncomingDeepLink(`tidehand://host/${hostId}/settings/unknown`), '/(tabs)/settings');
  assert.equal(consumePendingHostSwitchId(), hostId);
  assert.equal(
    interceptIncomingDeepLink(`tidehand://host/${hostId}/settings/notifications?from=push#section`),
    '/settings/notifications?from=push',
  );
  assert.equal(consumePendingHostSwitchId(), hostId);

  // Host-less Live Activity / fallback links resolve groups, bot sessions, flow runs, and schedules cleanly.
  assert.equal(interceptIncomingDeepLink('tidehand://groups/grp-1/sess-2'), '/groups/grp-1?sessionId=sess-2');
  assert.equal(interceptIncomingDeepLink('tidehand://groups/grp-1/sessions/sess-2'), '/groups/grp-1?sessionId=sess-2');
  assert.equal(interceptIncomingDeepLink('tidehand://groups/grp-1/sessions'), '/groups/grp-1');
  assert.equal(interceptIncomingDeepLink(`tidehand://host/${hostId}/groups/grp-1/sessions`), '/groups/grp-1');
  assert.equal(consumePendingHostSwitchId(), hostId);
  assert.equal(interceptIncomingDeepLink('tidehand://groups/grp-1'), '/groups/grp-1');
  assert.equal(interceptIncomingDeepLink('tidehand://bots/bot-9/sessions/sess-3'), '/bots/bot-9?sessionId=sess-3');
  assert.equal(interceptIncomingDeepLink('tidehand://bots/bot-9/sessions'), '/bots/bot-9');
  assert.equal(interceptIncomingDeepLink('tidehand://flows/flow-9/runs/run-7'), '/flows/flow-9/runs/run-7');
  assert.equal(interceptIncomingDeepLink('tidehand://schedules/sch-1'), '/schedules/sch-1');

  // Triple-slash pair & share links align with triple-slash host links.
  assert.equal(interceptIncomingDeepLink('tidehand:///pair?v=1'), '/pair');
  assert.equal(interceptIncomingDeepLink('tidehand:///share?text=hello'), '/incoming-share');

  // Dot / path traversal segments are rejected safely.
  assert.equal(interceptIncomingDeepLink(`tidehand://host/${hostId}/bots/..`), '/(tabs)/bots');
  assert.equal(consumePendingHostSwitchId(), hostId);
  assert.equal(interceptIncomingDeepLink('tidehand://bots/..'), '/');
  assert.equal(interceptIncomingDeepLink('tidehand://host/../bots/b1'), '/');
  assert.equal(consumePendingHostSwitchId(), null);

  // Bare scheme root and unknown tidehand:// links fall back safely to EntryIndex (`/`), never raw `tidehand://...`.
  assert.equal(interceptIncomingDeepLink('tidehand:///'), '/');
  assert.equal(interceptIncomingDeepLink('tidehand://'), '/');
  assert.equal(interceptIncomingDeepLink('tidehand://host'), '/');
  assert.equal(interceptIncomingDeepLink('tidehand://unknown-future-surface/abc'), '/');

  // Malformed percent-encoding never throws.
  assert.equal(interceptIncomingDeepLink('tidehand://host/bad%ZZ/bots/b%ZZ'), '/bots/b%25ZZ');
  assert.equal(consumePendingHostSwitchId(), 'bad%ZZ');

  // Internal Expo Router paths remain untouched.
  assert.equal(interceptIncomingDeepLink('/(tabs)/bots'), '/(tabs)/bots');
  assert.equal(interceptIncomingDeepLink('/bots/bot-1'), '/bots/bot-1');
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
