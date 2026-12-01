import assert from 'node:assert/strict';
import test from 'node:test';
import { computeAllowlistHash, type RemoteMessage } from '@tidehand/remote-protocol';
import { createRemoteGateway } from './gateway';

test('P2-2 & P2-3: gateway supports sync-v1 revision short-circuiting, write-triggered invalidation, and read-only host health summary', async () => {
  const items = new Map<string, Record<string, unknown>>();
  const store = {
    get: <T>(collection: string, id: string) => items.get(`${collection}:${id}`) as T | undefined,
    put: (collection: string, value: { id: string } & Record<string, unknown>) => {
      items.set(`${collection}:${value.id}`, value);
    },
    delete: (collection: string, id: string) => {
      items.delete(`${collection}:${id}`);
    },
    list: <T>(collection: string) =>
      [...items.entries()]
        .filter(([k]) => k.startsWith(`${collection}:`))
        .map(([, v]) => v as T),
  };

  store.put('bots', { id: 'bot-1', name: 'Researcher', workspacePath: '/Users/secret/private-repo', version: 1 });
  store.put('flows', { id: 'task-1', name: 'Daily Digest', version: 1 });

  let fakeNow = 1_700_000_000_000;
  const gateway = createRemoteGateway({
    store: store as never,
    hostVersion: '0.1.0',
    getHostIdentity: async () => ({ hostId: 'host-sync-1', hostName: 'Mac Studio' }),
    isEnabled: () => true,
    now: () => fakeNow,
    invokeHostAction: async (action) => {
      if (action === 'bots.list') return { ok: true, value: store.list('bots') };
      if (action === 'flows.list') return { ok: true, value: store.list('flows') };
      if (action === 'schedules.list') return { ok: true, value: [] };
      if (action === 'attention.list') return { ok: true, value: [] };
      if (action === 'conversations.create') return { ok: true, value: { id: 'sess-1', botId: 'bot-1', title: 'New' } };
      return { ok: true, value: {} };
    },
  });

  const device = {
    deviceId: 'dev-ipad-1',
    deviceName: 'iPad Pro',
    platform: 'ios',
    clientKind: 'mobile' as const,
  };

  const caps = ['diff-v1', 'sync-v1'];
  const replies: RemoteMessage[] = [];
  await gateway.handleMessage(
    device,
    {
      kind: 'session.hello',
      protocolVersion: 1,
      appVersion: '0.1.0',
      allowlistHash: computeAllowlistHash(new Set(caps)),
      capabilities: caps,
    },
    (m) => replies.push(m),
  );
  const ready = replies.find((m) => m.kind === 'session.ready');
  assert.ok(ready && ready.kind === 'session.ready');
  assert.ok(ready.capabilities.includes('sync-v1'));

  fakeNow += 125_000;

  // Initial sync (sinceRevision: 0) returns full projected snapshot & health metrics without leaking host path.
  const first = await gateway.dispatchInvoke(device, 'remote.syncSnapshot', { sinceRevision: 0 });
  assert.equal(first.ok, true);
  const firstVal = (first as { ok: true; value: Record<string, unknown> }).value;
  assert.equal(firstVal.unchanged, false);
  const rev1 = firstVal.revision as number;
  const aclVer = firstVal.aclVersion as number;
  assert.ok(rev1 >= 1);
  const summary = firstVal.hostSummary as Record<string, unknown>;
  assert.equal(summary.hostVersion, '0.1.0');
  assert.equal(summary.uptimeSec, 125);
  assert.equal(summary.onlineDeviceCount, 1);
  assert.equal(JSON.stringify(firstVal).includes('/Users/secret/private-repo'), false);

  // Second sync with same revision & aclVersion short-circuits cleanly.
  const second = await gateway.dispatchInvoke(device, 'remote.syncSnapshot', {
    sinceRevision: rev1,
    sinceAclVersion: aclVer,
  });
  assert.equal(second.ok, true);
  assert.deepEqual((second as { ok: true; value: unknown }).value, {
    unchanged: true,
    revision: rev1,
    aclVersion: aclVer,
  });

  // Any successful write action bumps syncRevision so next sync fetches updated data.
  const createRes = await gateway.dispatchInvoke(device, 'conversations.create', { botId: 'bot-1' });
  assert.equal(createRes.ok, true);

  const third = await gateway.dispatchInvoke(device, 'remote.syncSnapshot', {
    sinceRevision: rev1,
    sinceAclVersion: aclVer,
  });
  assert.equal(third.ok, true);
  const thirdVal = (third as { ok: true; value: Record<string, unknown> }).value;
  assert.equal(thirdVal.unchanged, false);
  assert.equal(thirdVal.revision, rev1 + 1);

  gateway.close();
});
