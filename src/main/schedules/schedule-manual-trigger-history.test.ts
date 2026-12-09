import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type HostResponse, type Item, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createDomains } from '../domains';
import { createRemoteAclStore } from '../remote/acl';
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
  const scheduler = createScheduler(store, runtime, domains, () => clock);
  const handlers: Record<string, (input: Data) => unknown> = {
    ...domains.handlers,
    ...scheduler.handlers,
  };
  const gateway = createRemoteGateway({
    store,
    aclStore,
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
    runtime,
    domains,
    scheduler,
    gateway,
    ws,
    setNow(ts: number) {
      clock = ts;
    },
    cleanup() {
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
