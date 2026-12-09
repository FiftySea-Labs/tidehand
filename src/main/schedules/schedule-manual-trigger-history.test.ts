import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { RemoteMessage } from '@tidehand/remote-protocol';
import { HostError, type Data, type HostResponse, type Item, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createDomains } from '../domains';
import { createRemoteAclStore } from '../remote/acl';
import { createRemoteEventBus } from '../remote/event-bus';
import { createRemoteGateway } from '../remote/gateway';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createScheduler } from './index';
import type { ScheduleOccurrence } from './occurrence-history';

function createHarness(initialNow = Date.UTC(2026, 11, 9, 1, 0, 0)) {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-sched-manual-hist-'));
  const dataDir = join(dir, 'data');
  const ws = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(ws, { recursive: true });
  let clock = initialNow;
  const store = openWorkspace(dataDir);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store, () => clock);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir, aclStore });
  const eventBus = createRemoteEventBus({ store, aclStore });
  const scheduler = createScheduler(store, runtime, domains, () => clock, {
    emitScheduleSelfHealed: eventBus.emitScheduleSelfHealed,
    aclStore,
  });
  const handlers: Record<string, (input: Data) => unknown> = {
    ...domains.handlers,
    ...scheduler.handlers,
  };
  const gateway = createRemoteGateway({
    store,
    aclStore,
    eventBus,
    hostVersion: '0.1.3',
    isEnabled: () => true,
    getHostIdentity: async () => ({ hostId: 'host-manual-hist', hostName: 'Test Host' }),
    invokeHostAction: async (action: string, input?: Data): Promise<HostResponse> => {
      const fn = handlers[action];
      if (!fn) return { ok: false, error: { code: 'UNKNOWN_ACTION', details: { action } } };
      try {
        return { ok: true, value: await fn(input ?? {}) };
      } catch (err) {
        if (err instanceof HostError) {
          return { ok: false, error: { code: err.code, details: err.details } };
        }
        throw err;
      }
    },
  });
  return {
    store,
    aclStore,
    eventBus,
    runtime,
    domains,
    scheduler,
    gateway,
    ws,
    setNow(ts: number) {
      clock = ts;
    },
    cleanup() {
      eventBus.close();
      gateway.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('schedules.runNow persists manual occurrences, merges legacy schedule_trial runs chronologically, and preserves idempotency', () => {
  const h = createHarness(Date.UTC(2026, 11, 9, 1, 0, 0)); // 2026-12-09 09:00 Asia/Shanghai
  try {
    const bot = h.domains.handlers['bots.save']!({
      name: 'Digest Bot',
      role: 'assistant',
      instructions: 'Summarize daily updates.',
      workspacePath: h.ws,
    }) as Item & { id: string };

    const rule = h.scheduler.handlers['schedules.save']!({
      name: 'Morning Digest',
      mode: 'bot',
      targetId: bot.id,
      owner: { kind: 'bot', id: bot.id },
      instruction: 'Generate morning digest.',
      frequency: 'daily',
      time: '09:00',
      timeZone: 'Asia/Shanghai',
      enabled: true,
    }) as Item & { id: string; version: number };

    // 1. Seed an earlier automated scheduled occurrence (failed at 09:00 Asia/Shanghai)
    const autoRunId = 'run-auto-0900';
    h.store.put<Run>(STORE_TABLES.runs, {
      id: autoRunId,
      status: 'failed',
      text: '',
      createdAt: Date.UTC(2026, 11, 9, 1, 0, 0),
      startedAt: Date.UTC(2026, 11, 9, 1, 0, 1),
      endedAt: Date.UTC(2026, 11, 9, 1, 0, 5),
      lastSeq: 1,
      error: 'MODEL_PROVIDER_FAILED',
      request: {
        requestId: 'schedule:auto-1',
        trigger: 'schedule',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: 'sess-auto' },
        origin: { scheduleId: rule.id, scheduleVersion: rule.version },
      },
    });
    h.store.put<ScheduleOccurrence>(STORE_TABLES.schedule_occurrences, {
      id: `${rule.id}:1796778000000`,
      scheduleId: rule.id,
      scheduleVersion: rule.version,
      scheduledForUtc: Date.UTC(2026, 11, 9, 1, 0, 0),
      nominalLocal: '2026-12-09T09:00',
      status: 'claimed',
      runId: autoRunId,
    });

    // 2. Seed a pre-existing legacy schedule_trial run (no row in schedule_occurrences) at 10:38 Asia/Shanghai
    const legacyTrialRunId = 'run-legacy-trial-1038';
    h.store.put<Run>(STORE_TABLES.runs, {
      id: legacyTrialRunId,
      status: 'interrupted',
      text: '',
      createdAt: Date.UTC(2026, 11, 9, 2, 38, 6),
      startedAt: Date.UTC(2026, 11, 9, 2, 38, 7),
      endedAt: Date.UTC(2026, 11, 9, 2, 38, 20),
      lastSeq: 1,
      request: {
        requestId: 'req-legacy-1038',
        trigger: 'schedule_trial',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: 'sess-auto' },
        origin: { scheduleId: rule.id, scheduleVersion: rule.version },
      },
    });

    // 3. Trigger a fresh manual run via schedules.runNow at 15:18 Asia/Shanghai
    h.setNow(Date.UTC(2026, 11, 9, 7, 18, 20));
    const manualRun = h.scheduler.handlers['schedules.runNow']!({
      id: rule.id,
      expectedVersion: rule.version,
      requestId: 'req-manual-1518',
    }) as Run;

    assert.equal(manualRun.request.trigger, 'schedule_trial');
    assert.equal(manualRun.request.origin?.occurrenceId, `${rule.id}:trial:req-manual-1518`);

    // Replay with same requestId must be idempotent and not create a duplicate occurrence
    const replayed = h.scheduler.handlers['schedules.runNow']!({
      id: rule.id,
      expectedVersion: rule.version,
      requestId: 'req-manual-1518',
    }) as Run;
    assert.equal(replayed.id, manualRun.id);

    // Mark the fresh manual run succeeded
    h.store.put<Run>(STORE_TABLES.runs, {
      ...manualRun,
      status: 'succeeded',
      startedAt: Date.UTC(2026, 11, 9, 7, 18, 21),
      endedAt: Date.UTC(2026, 11, 9, 7, 18, 40),
    });

    // 4. schedules.occurrences returns all 3 entries deduplicated and sorted newest-first
    const occurrences = h.scheduler.handlers['schedules.occurrences']!({
      scheduleId: rule.id,
      limit: 10,
    }) as ScheduleOccurrence[];
    assert.equal(occurrences.length, 3);
    assert.equal(occurrences[0]?.runId, manualRun.id);
    assert.equal(occurrences[0]?.trigger, 'schedule_trial');
    assert.equal(occurrences[0]?.nominalLocal, '2026-12-09T15:18');
    assert.equal(occurrences[0]?.runStatus, 'succeeded');

    assert.equal(occurrences[1]?.runId, legacyTrialRunId);
    assert.equal(occurrences[1]?.trigger, 'schedule_trial');
    assert.equal(occurrences[1]?.nominalLocal, '2026-12-09T10:38');
    assert.equal(occurrences[1]?.runStatus, 'interrupted');

    assert.equal(occurrences[2]?.runId, autoRunId);
    assert.equal(occurrences[2]?.trigger, undefined);
    assert.equal(occurrences[2]?.nominalLocal, '2026-12-09T09:00');
    assert.equal(occurrences[2]?.runStatus, 'failed');

    // 5. schedules.list also includes all 3 occurrences in reverse chronological order
    const listed = h.scheduler.handlers['schedules.list']!({}) as {
      rules: Item[];
      occurrences: ScheduleOccurrence[];
    };
    const forRule = listed.occurrences.filter((o) => o.scheduleId === rule.id);
    assert.deepEqual(
      forRule.map((o) => o.runId),
      [manualRun.id, legacyTrialRunId, autoRunId],
    );

    // Persisted table has 2 rows (auto + new manual), no duplicate from replay
    const persistedRows = h.store
      .list<ScheduleOccurrence>(STORE_TABLES.schedule_occurrences)
      .filter((o) => o.scheduleId === rule.id);
    assert.equal(persistedRows.length, 2);
  } finally {
    h.cleanup();
  }
});

test('Remote ACL isolates non-owner manual schedule occurrences across schedules.occurrences and schedules.list', async () => {
  const h = createHarness(Date.UTC(2026, 11, 9, 7, 0, 0));
  try {
    const bot = h.domains.handlers['bots.save']!({
      name: 'Shared Bot',
      role: 'assistant',
      instructions: 'Help members.',
      workspacePath: h.ws,
    }) as Item & { id: string };

    const rule = h.scheduler.handlers['schedules.save']!({
      name: 'Shared Digest',
      mode: 'bot',
      targetId: bot.id,
      owner: { kind: 'bot', id: bot.id },
      instruction: 'Run shared digest.',
      frequency: 'daily',
      time: '09:00',
      timeZone: 'Asia/Shanghai',
      enabled: true,
    }) as Item & { id: string; version: number };

    const memberA = h.aclStore.savePrincipal({
      displayName: 'Member A',
      preset: 'family',
      bots: { grants: { [bot.id]: 'chat_isolated' } },
      flows: { canToggleSchedules: true },
      capabilities: { memoryAccess: 'none', allowHostMcpAndCua: false },
    });
    const memberB = h.aclStore.savePrincipal({
      displayName: 'Member B',
      preset: 'family',
      bots: { grants: { [bot.id]: 'chat_isolated' } },
      flows: { canToggleSchedules: true },
      capabilities: { memoryAccess: 'none', allowHostMcpAndCua: false },
    });

    const devA = { deviceId: 'dev-a', deviceName: 'Phone A', platform: 'ios', principalId: memberA.id };
    const devB = { deviceId: 'dev-b', deviceName: 'Phone B', platform: 'ios', principalId: memberB.id };
    const ownerDev = { deviceId: 'dev-owner', deviceName: 'Owner Phone', platform: 'ios', principalId: 'owner' };

    // Member A triggers a manual run
    const triggerA = await h.gateway.dispatchInvoke(devA, 'schedules.runNow', {
      id: rule.id,
      expectedVersion: rule.version,
      requestId: 'req-member-a-1',
    });
    assert.equal(triggerA.ok, true);
    const runA = triggerA.ok ? (triggerA.value as Run) : undefined;
    assert.ok(runA?.id);

    // Member A sees their own manual occurrence in both schedules.occurrences and schedules.list
    const occA = await h.gateway.dispatchInvoke(devA, 'schedules.occurrences', { scheduleId: rule.id, limit: 10 });
    assert.equal(occA.ok, true);
    const rowsA = occA.ok ? (occA.value as ScheduleOccurrence[]) : [];
    assert.ok(rowsA.some((o) => o.runId === runA!.id && o.trigger === 'schedule_trial'));

    // Member B MUST NOT see Member A's private manual occurrence in schedules.occurrences or schedules.list
    const occB = await h.gateway.dispatchInvoke(devB, 'schedules.occurrences', { scheduleId: rule.id, limit: 10 });
    assert.equal(occB.ok, true);
    const rowsB = occB.ok ? (occB.value as ScheduleOccurrence[]) : [];
    assert.equal(
      rowsB.some((o) => o.runId === runA!.id),
      false,
      'Member B must not see Member A private schedule_trial occurrence',
    );

    const listB = await h.gateway.dispatchInvoke(devB, 'schedules.list', {});
    assert.equal(listB.ok, true);
    const listOccsB = listB.ok ? ((listB.value as { occurrences: ScheduleOccurrence[] }).occurrences ?? []) : [];
    assert.equal(
      listOccsB.some((o) => o.runId === runA!.id),
      false,
      'schedules.list must filter out other non-owner private manual triggers',
    );

    // Owner sees all occurrences on the host
    const occOwner = await h.gateway.dispatchInvoke(ownerDev, 'schedules.occurrences', {
      scheduleId: rule.id,
      limit: 10,
    });
    assert.equal(occOwner.ok, true);
    const rowsOwner = occOwner.ok ? (occOwner.value as ScheduleOccurrence[]) : [];
    assert.ok(rowsOwner.some((o) => o.runId === runA!.id));
  } finally {
    h.cleanup();
  }
});

test('CR regressions: event-bus blocks cross-principal schedule.changed leaks, pre-slice ACL prevents starvation, and pruned runs fail closed', async () => {
  const h = createHarness(Date.UTC(2026, 11, 9, 7, 0, 0));
  try {
    const bot = h.domains.handlers['bots.save']!({
      name: 'Shared Ops Bot',
      role: 'assistant',
      instructions: 'Assist members.',
      workspacePath: h.ws,
    }) as Item & { id: string };

    const ownerPrivateSess = h.domains.handlers['conversations.create']!({
      botId: bot.id,
      title: 'Owner Private Chat',
      visibility: 'private',
    }) as Item & { id: string };

    const sharedRule = h.scheduler.handlers['schedules.save']!({
      name: 'Shared Bot Rule',
      mode: 'bot',
      targetId: bot.id,
      owner: { kind: 'bot', id: bot.id },
      instruction: 'Check updates.',
      frequency: 'daily',
      time: '09:00',
      timeZone: 'Asia/Shanghai',
      enabled: true,
    }) as Item & { id: string; version: number };

    const ownerPrivateRule = h.scheduler.handlers['schedules.save']!({
      name: 'Owner Private Rule',
      mode: 'bot',
      targetId: bot.id,
      owner: { kind: 'bot', id: bot.id },
      sessionId: ownerPrivateSess.id,
      instruction: 'Private summary.',
      frequency: 'daily',
      time: '10:00',
      timeZone: 'Asia/Shanghai',
      enabled: true,
    }) as Item & { id: string; version: number };

    const memberA = h.aclStore.savePrincipal({
      displayName: 'Member A',
      preset: 'family',
      bots: { grants: { [bot.id]: 'chat_isolated' } },
      flows: { canToggleSchedules: true },
      capabilities: { memoryAccess: 'none', allowHostMcpAndCua: false },
    });
    const memberB = h.aclStore.savePrincipal({
      displayName: 'Member B',
      preset: 'family',
      bots: { grants: { [bot.id]: 'chat_isolated' } },
      flows: { canToggleSchedules: true },
      capabilities: { memoryAccess: 'none', allowHostMcpAndCua: false },
    });

    const devA = { deviceId: 'dev-cr-a', deviceName: 'Phone A', platform: 'ios', principalId: memberA.id };
    const devB = { deviceId: 'dev-cr-b', deviceName: 'Phone B', platform: 'ios', principalId: memberB.id };
    const devOwner = { deviceId: 'dev-cr-owner', deviceName: 'Owner Phone', platform: 'ios', principalId: 'owner' };

    const framesByDevice: Record<string, RemoteMessage[]> = {
      [devA.deviceId]: [],
      [devB.deviceId]: [],
      [devOwner.deviceId]: [],
    };
    for (const dev of [devA, devB, devOwner]) {
      h.store.put(STORE_TABLES.remote_devices, {
        id: dev.deviceId,
        deviceId: dev.deviceId,
        deviceName: dev.deviceName,
        platform: dev.platform,
        principalId: dev.principalId,
      });
      h.eventBus.subscribe(
        dev.deviceId,
        (msg) => {
          framesByDevice[dev.deviceId]!.push(msg);
        },
        ['flows:overview'],
      );
    }

    // 1. Pre-slice ACL prevents pagination starvation: Member B runs once, then Member A runs 6 times.
    h.setNow(Date.UTC(2026, 11, 9, 7, 1, 0));
    const trigB = await h.gateway.dispatchInvoke(devB, 'schedules.runNow', {
      id: sharedRule.id,
      expectedVersion: sharedRule.version,
      requestId: 'req-b-first',
    });
    assert.equal(trigB.ok, true);
    const runB = (trigB as { ok: true; value: Run }).value;

    let lastRunA: Run | undefined;
    for (let i = 1; i <= 6; i += 1) {
      h.setNow(Date.UTC(2026, 11, 9, 7, 2 + i, 0));
      const trigA = await h.gateway.dispatchInvoke(devA, 'schedules.runNow', {
        id: sharedRule.id,
        expectedVersion: sharedRule.version,
        requestId: `req-a-burst-${i}`,
      });
      assert.equal(trigA.ok, true);
      lastRunA = (trigA as { ok: true; value: Run }).value;
    }

    const occB = await h.gateway.dispatchInvoke(devB, 'schedules.occurrences', {
      scheduleId: sharedRule.id,
      limit: 5,
    });
    assert.equal(occB.ok, true);
    const rowsB = (occB as { ok: true; value: ScheduleOccurrence[] }).value;
    assert.equal(rowsB.length, 1, 'Member B must still receive their own record even after 6 newer runs by Member A');
    assert.equal(rowsB[0]?.runId, runB.id);
    assert.equal(
      Object.hasOwn(rowsB[0]!, 'principalId'),
      false,
      'Internal principalId must be stripped for non-owners',
    );

    // 2. Event-bus privacy: drain prior coalesce timers from Part 1, verify devB never saw Member A's runs,
    // then emit explicit Member A run event and Owner private-session rule event.
    // real-wait: waiting for 250ms flows:overview coalesce timer in remote event bus
    await new Promise((resolve) => setTimeout(resolve, 320));
    assert.equal(
      framesByDevice[devB.deviceId]!.every(
        (m) => m.kind === 'topic.event' && (m.payload as { runId?: string }).runId === runB.id,
      ),
      true,
      'Member B must only ever receive their own runB frame during Member A burst',
    );
    framesByDevice[devA.deviceId]!.length = 0;
    framesByDevice[devB.deviceId]!.length = 0;
    framesByDevice[devOwner.deviceId]!.length = 0;

    h.eventBus.emitFlowsOverview('schedule.changed', {
      scheduleId: sharedRule.id,
      runId: lastRunA!.id,
      status: 'succeeded',
      principalId: memberA.id,
    });
    // real-wait: waiting for 250ms flows:overview coalesce timer in remote event bus
    await new Promise((resolve) => setTimeout(resolve, 320));

    assert.equal(framesByDevice[devB.deviceId]!.length, 0, 'Member B must NOT receive Member A schedule.changed');
    assert.equal(framesByDevice[devA.deviceId]!.length, 1, 'Member A must receive their own schedule.changed');
    assert.equal(framesByDevice[devOwner.deviceId]!.length, 1, 'Owner must receive schedule.changed');
    const frameA = framesByDevice[devA.deviceId]![0] as Extract<RemoteMessage, { kind: 'topic.event' }>;
    assert.equal(Object.hasOwn(frameA.payload, 'principalId'), false, 'principalId must never leak over wire');

    // Owner triggers rule bound to owner-private session -> Member B must receive nothing.
    framesByDevice[devB.deviceId]!.length = 0;
    framesByDevice[devOwner.deviceId]!.length = 0;
    const ownerPrivRun = h.scheduler.handlers['schedules.runNow']!({
      id: ownerPrivateRule.id,
      expectedVersion: ownerPrivateRule.version,
      requestId: 'req-owner-priv-1',
    }) as Run;
    h.eventBus.emitFlowsOverview('schedule.changed', {
      scheduleId: ownerPrivateRule.id,
      runId: ownerPrivRun.id,
      status: 'running',
    });
    // real-wait: waiting for 250ms flows:overview coalesce timer in remote event bus
    await new Promise((resolve) => setTimeout(resolve, 320));

    assert.equal(framesByDevice[devB.deviceId]!.length, 0, 'Member B must NOT receive owner-private schedule.changed');
    assert.equal(framesByDevice[devOwner.deviceId]!.length, 1, 'Owner must receive owner-private schedule.changed');

    // 3. Pruned runs fail closed: owner manual run on shared chat_isolated BOT must stay hidden after runs row is pruned.
    h.setNow(Date.UTC(2026, 11, 9, 8, 0, 0));
    const ownerSharedRun = h.scheduler.handlers['schedules.runNow']!({
      id: sharedRule.id,
      expectedVersion: sharedRule.version,
      requestId: 'req-owner-shared-1',
    }) as Run;
    // Simulate retention pruner deleting the old run record while schedule_occurrences still references it.
    h.store.remove(STORE_TABLES.runs, ownerSharedRun.id);

    const occBAfterPrune = await h.gateway.dispatchInvoke(devB, 'schedules.occurrences', {
      scheduleId: sharedRule.id,
      limit: 10,
    });
    assert.equal(occBAfterPrune.ok, true);
    const rowsBAfterPrune = (occBAfterPrune as { ok: true; value: ScheduleOccurrence[] }).value;
    assert.equal(
      rowsBAfterPrune.some((o) => o.runId === ownerSharedRun.id),
      false,
      'Pruned owner BOT run must fail closed for chat_isolated member',
    );
  } finally {
    h.cleanup();
  }
});
