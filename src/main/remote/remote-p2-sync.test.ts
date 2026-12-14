import assert from 'node:assert/strict';
import test from 'node:test';
import { computeAllowlistHash, type RemoteMessage } from '@tidehand/remote-protocol';
import { createScheduler } from '../schedules';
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
      [...items.entries()].filter(([k]) => k.startsWith(`${collection}:`)).map(([, v]) => v as T),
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

  // Initial sync (sinceRevision: 0) returns full projected snapshot, syncEpoch, & health metrics without leaking host path.
  const first = await gateway.dispatchInvoke(device, 'remote.syncSnapshot', { sinceRevision: 0 });
  assert.equal(first.ok, true);
  const firstVal = (first as { ok: true; value: Record<string, unknown> }).value;
  assert.equal(firstVal.unchanged, false);
  const rev1 = firstVal.revision as number;
  const aclVer = firstVal.aclVersion as number;
  const epoch1 = firstVal.syncEpoch as string;
  assert.ok(rev1 >= 1);
  assert.equal(typeof epoch1, 'string');
  assert.ok(epoch1.length > 0);
  const summary = firstVal.hostSummary as Record<string, unknown>;
  assert.equal(summary.hostVersion, '0.1.0');
  assert.equal(summary.uptimeSec, 125);
  assert.equal(summary.onlineDeviceCount, 1);
  assert.equal(JSON.stringify(firstVal).includes('/Users/secret/private-repo'), false);

  // Omitting or mismatching sinceEpoch (e.g. after host restart) must NOT return a false 304.
  const missingEpoch = await gateway.dispatchInvoke(device, 'remote.syncSnapshot', {
    sinceRevision: rev1,
    sinceAclVersion: aclVer,
  });
  assert.equal(missingEpoch.ok, true);
  assert.equal((missingEpoch as { ok: true; value: Record<string, unknown> }).value.unchanged, false);

  const staleEpoch = await gateway.dispatchInvoke(device, 'remote.syncSnapshot', {
    sinceRevision: rev1,
    sinceAclVersion: aclVer,
    sinceEpoch: 'stale-previous-host-epoch',
  });
  assert.equal(staleEpoch.ok, true);
  assert.equal((staleEpoch as { ok: true; value: Record<string, unknown> }).value.unchanged, false);

  // Seed an active run in store so we verify the 304 fast path still carries live activeEntityRuns and attentions.
  store.put('runs', {
    id: 'run-live-1',
    status: 'running',
    createdAt: fakeNow,
    request: {
      executor: { kind: 'bot', id: 'bot-1' },
      target: { kind: 'bot', botId: 'bot-1', sessionId: 'sess-live' },
    },
  });

  // Second sync with matching epoch, revision & aclVersion short-circuits cleanly while carrying attentions & activeEntityRuns.
  const second = await gateway.dispatchInvoke(device, 'remote.syncSnapshot', {
    sinceRevision: rev1,
    sinceAclVersion: aclVer,
    sinceEpoch: epoch1,
  });
  assert.equal(second.ok, true);
  const secondVal = (second as { ok: true; value: Record<string, unknown> }).value;
  assert.equal(secondVal.unchanged, true);
  assert.equal(secondVal.revision, rev1);
  assert.equal(secondVal.aclVersion, aclVer);
  assert.equal(secondVal.syncEpoch, epoch1);
  assert.deepEqual(secondVal.attentions, []);
  assert.ok(Array.isArray(secondVal.activeEntityRuns));
  assert.equal((secondVal.activeEntityRuns as Array<{ runId: string }>)[0]?.runId, 'run-live-1');

  // Any successful write action bumps syncRevision so next sync fetches updated data.
  const createRes = await gateway.dispatchInvoke(device, 'conversations.create', { botId: 'bot-1' });
  assert.equal(createRes.ok, true);

  const third = await gateway.dispatchInvoke(device, 'remote.syncSnapshot', {
    sinceRevision: rev1,
    sinceAclVersion: aclVer,
    sinceEpoch: epoch1,
  });
  assert.equal(third.ok, true);
  const thirdVal = (third as { ok: true; value: Record<string, unknown> }).value;
  assert.equal(thirdVal.unchanged, false);
  assert.equal(thirdVal.revision, rev1 + 1);
  assert.equal(thirdVal.syncEpoch, epoch1);

  gateway.close();
});

test('remote.syncSnapshot enriches schedule rules with latest occurrence summary and lastOutcome', async () => {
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
      [...items.entries()].filter(([k]) => k.startsWith(`${collection}:`)).map(([, v]) => v as T),
  };

  store.put('bots', { id: 'bot-1', name: 'Researcher', version: 1 });
  store.put('flows', { id: 'flow-1', name: 'Daily Digest', version: 1 });

  const gateway = createRemoteGateway({
    store: store as never,
    hostVersion: '0.1.0',
    getHostIdentity: async () => ({ hostId: 'host-sync-2', hostName: 'Mac Studio' }),
    isEnabled: () => true,
    invokeHostAction: async (action) => {
      if (action === 'bots.list') return { ok: true, value: store.list('bots') };
      if (action === 'flows.list') return { ok: true, value: store.list('flows') };
      if (action === 'schedules.list') {
        return {
          ok: true,
          value: {
            rules: [
              {
                id: 'sch-bot',
                version: 1,
                name: 'Brief',
                owner: { kind: 'bot', id: 'bot-1' },
                mode: 'bot',
                targetId: 'bot-1',
                enabled: true,
                frequency: 'daily',
              },
              {
                id: 'sch-flow',
                version: 1,
                name: 'Digest',
                owner: { kind: 'flow', id: 'flow-1' },
                mode: 'flow',
                targetId: 'flow-1',
                enabled: true,
                frequency: 'daily',
              },
            ],
            occurrences: [
              {
                id: 'o1',
                scheduleId: 'sch-bot',
                status: 'claimed',
                runStatus: 'completed',
                actualStartedAt: 1000,
                nominalLocal: '2026-12-05T08:00',
              },
              {
                id: 'o2',
                scheduleId: 'sch-bot',
                status: 'claimed',
                runStatus: 'failed',
                actualStartedAt: 2000,
                nominalLocal: '2026-12-05T09:00',
                runId: 'run-err',
              },
              {
                id: 'o3',
                scheduleId: 'sch-flow',
                status: 'claimed',
                runStatus: 'completed',
                nominalLocal: '2026-12-05T08:30',
                runId: 'run-ok',
              },
              {
                id: 'o4',
                scheduleId: 'sch-flow',
                status: 'skipped',
                nominalLocal: '2026-12-04T08:30',
                reason: 'DST_GAP',
              },
            ],
          },
        };
      }
      if (action === 'attention.list') return { ok: true, value: [] };
      return { ok: true, value: {} };
    },
  });

  const device = {
    deviceId: 'dev-iphone-1',
    deviceName: 'iPhone',
    platform: 'ios',
    clientKind: 'mobile' as const,
  };
  const caps = ['sync-v1'];
  await gateway.handleMessage(
    device,
    {
      kind: 'session.hello',
      protocolVersion: 1,
      appVersion: '0.1.0',
      allowlistHash: computeAllowlistHash(new Set(caps)),
      capabilities: caps,
    },
    () => {},
  );

  const res = await gateway.dispatchInvoke(device, 'remote.syncSnapshot', { sinceRevision: 0 });
  assert.equal(res.ok, true);
  const val = (res as { ok: true; value: { schedules: Array<Record<string, unknown>> } }).value;
  assert.equal(val.schedules.length, 2);

  const botRule = val.schedules.find((s) => s.id === 'sch-bot')!;
  assert.equal(botRule.lastOutcome, 'failed');
  assert.deepEqual(botRule.lastOccurrence, {
    status: 'claimed',
    runStatus: 'failed',
    nominalLocal: '2026-12-05T09:00',
    actualStartedAt: 2000,
    runId: 'run-err',
  });

  // Equal/missing timestamps must break ties by nominalLocal descending (newer completed must not be overwritten by older DST_GAP skipped)
  const flowRule = val.schedules.find((s) => s.id === 'sch-flow')!;
  assert.equal(flowRule.lastOutcome, 'succeeded');
  assert.deepEqual(flowRule.lastOccurrence, {
    status: 'claimed',
    runStatus: 'completed',
    nominalLocal: '2026-12-05T08:30',
    runId: 'run-ok',
  });

  gateway.close();
});

test('schedules.runNow enforces expectedVersion and returns request.target.sessionId for background BOT schedules', () => {
  const items = new Map<string, Record<string, unknown>>();
  const store = {
    get: <T>(collection: string, id: string) => items.get(`${collection}:${id}`) as T | undefined,
    put: <T extends { id: string }>(collection: string, value: T) => {
      items.set(`${collection}:${value.id}`, value as unknown as Record<string, unknown>);
      return value;
    },
    delete: (collection: string, id: string) => {
      items.delete(`${collection}:${id}`);
    },
    list: <T>(collection: string) =>
      [...items.entries()].filter(([k]) => k.startsWith(`${collection}:`)).map(([, v]) => v as T),
    transaction: <T>(fn: () => T) => fn(),
  };

  store.put('bots', { id: 'bot-1', name: 'Researcher', archived: false });
  store.put('schedules', {
    id: 'sch-bot-bg',
    version: 3,
    owner: { kind: 'bot', id: 'bot-1' },
    name: 'Daily Digest',
    mode: 'bot',
    targetId: 'bot-1',
    instruction: 'Summarize updates',
    frequency: 'daily',
    time: '09:00',
    timeZone: 'Asia/Shanghai',
    enabled: true,
  });

  const runtime = {
    runs: {
      start: (req: Record<string, unknown>) => ({
        id: 'run-trial-1',
        status: 'running',
        request: req,
      }),
    },
    invalidateSchedule: () => {},
  };

  const domains = {
    ensureSession: (botId: string) => {
      const sid = 'sess-bg-1';
      store.put('bot_sessions', { id: sid, botId, archived: false, deleted: false });
      return sid;
    },
  };

  const scheduler = createScheduler(store as never, runtime as never, domains as never);

  // Missing expectedVersion must reject with VERSION_CONFLICT
  assert.throws(
    () => scheduler.handlers['schedules.runNow']({ id: 'sch-bot-bg', requestId: 'req-1' }),
    (err: unknown) => (err as { code?: string })?.code === 'VERSION_CONFLICT',
  );

  // Matching expectedVersion succeeds and exposes request.target.sessionId
  const run = scheduler.handlers['schedules.runNow']({
    id: 'sch-bot-bg',
    expectedVersion: 3,
    requestId: 'req-2',
  }) as { id: string; request?: { target?: { sessionId?: string } } };

  assert.equal(run.id, 'run-trial-1');
  assert.equal(run.request?.target?.sessionId, 'sess-bg-1');
});
