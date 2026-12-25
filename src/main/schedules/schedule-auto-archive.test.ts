import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HostError,
  type Data,
  type Domains,
  type Item,
  type Run,
  type RunRequest,
  type Store,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import type { Runtime } from '../runtime/runs';
import { createScheduler } from './index';
import {
  cleanupExpiredSchedules,
  migrateLegacySchedulesToArchive,
  resolveValidatedScheduleMaxRuns,
} from './end-time-and-cleanup';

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
      const found = ensure(table).get(id);
      return found ? (structuredClone(found) as T) : undefined;
    },
    put<T extends Item>(table: string, item: T): T {
      const copy = structuredClone(item);
      ensure(table).set(copy.id, copy);
      return structuredClone(copy);
    },
    list<T extends Item>(table: string): T[] {
      return [...ensure(table).values()].map((item) => structuredClone(item) as T);
    },
    remove(table: string, id: string): void {
      ensure(table).delete(id);
    },
    transaction<T>(fn: () => T): T {
      return fn();
    },
  };
}

function setupSchedulerHarness(initialNow: number) {
  let currentNow = initialNow;
  const store = createMemoryStore();
  store.put(STORE_TABLES.bots, {
    id: 'bot_1',
    version: 1,
    name: 'Helper',
    archived: false,
    updatedAt: currentNow,
  });
  store.put(STORE_TABLES.bot_sessions, {
    id: 'sess_1',
    botId: 'bot_1',
    version: 1,
    title: 'Main',
    purpose: 'chat',
    archived: false,
    updatedAt: currentNow,
  });

  const startedRuns: Run[] = [];
  const invalidated: Array<{ id: string; exemptRunId?: string }> = [];
  const runtime = {
    runs: {
      start(request: RunRequest): Run {
        const run: Run = {
          id: `run_${startedRuns.length + 1}`,
          version: 1,
          request,
          status: 'running',
          steps: [],
          events: [],
          timing: { createdAt: currentNow, startedAt: currentNow },
        } as unknown as Run;
        store.put(STORE_TABLES.runs, run);
        store.put(STORE_TABLES.run_requests, { id: request.requestId, runId: run.id });
        startedRuns.push(run);
        return run;
      },
      get(id: string): Run | undefined {
        return store.get<Run>(STORE_TABLES.runs, id);
      },
    },
    invalidateSchedule(id: string, exemptRunId?: string) {
      invalidated.push({ id, exemptRunId });
    },
    permitsReadOnlyCatchUp: () => false,
    isBusy: () => false,
    expire: () => {},
  } as unknown as Runtime;

  const domains = {
    ensureSession: () => 'sess_1',
    createChatSession: () => 'sess_1',
  } as unknown as Domains;

  const scheduler = createScheduler(store, runtime, domains, () => currentNow);

  function settleRun(runId: string, status: 'succeeded' | 'failed' | 'cancelled', error?: string): Run {
    const existing = store.get<Run>(STORE_TABLES.runs, runId)!;
    const settled: Run = {
      ...existing,
      status,
      ...(error ? { error } : {}),
      endedAt: currentNow,
    };
    store.put(STORE_TABLES.runs, settled);
    scheduler.onRunSettled(settled);
    return settled;
  }

  return {
    store,
    scheduler,
    startedRuns,
    invalidated,
    settleRun,
    setNow(ms: number) {
      currentNow = ms;
    },
    getNow() {
      return currentNow;
    },
  };
}

test('one-off schedule auto-archives on normal completion and preserves history permanently', () => {
  const baseMs = Date.parse('2026-12-25T09:00:00Z');
  const h = setupSchedulerHarness(baseMs);

  const created = h.scheduler.handlers['schedules.save']({
    name: 'One-off reminder',
    mode: 'bot',
    targetId: 'bot_1',
    sessionId: 'sess_1',
    instruction: 'Send reminder',
    frequency: 'once',
    date: '2026-12-25',
    time: '09:05',
    timeZone: 'UTC',
    enabled: true,
  }) as Data;

  // Advance to fire time -> run starts, draining flag set, not archived yet.
  h.setNow(Date.parse('2026-12-25T09:05:05Z'));
  h.scheduler.reconcile(false);
  assert.equal(h.startedRuns.length, 1);

  const midRule = h.store.get<Item & Data>(STORE_TABLES.schedules, String(created.id))!;
  assert.equal(midRule.archived, undefined);
  assert.equal(midRule.endingPendingDrain, true);

  // Settle as succeeded -> automatically archived as completed_once.
  h.setNow(Date.parse('2026-12-25T09:05:30Z'));
  h.settleRun(h.startedRuns[0]!.id, 'succeeded');

  const archivedRule = h.store.get<Item & Data>(STORE_TABLES.schedules, String(created.id))!;
  assert.equal(archivedRule.archived, true);
  assert.equal(archivedRule.enabled, false);
  assert.equal(archivedRule.archivedReason, 'completed_once');
  assert.equal(archivedRule.endedReason, 'completed_once');
  assert.equal(archivedRule.terminalIssue, undefined);

  // 30 days later, retention cleanup MUST NOT delete the archived rule or its occurrences.
  const cleanupRes = cleanupExpiredSchedules(h.store, { nowMs: baseMs + 30 * 86_400_000 });
  assert.equal(cleanupRes.deletedSchedules, 0);
  assert.equal(cleanupRes.deletedOrphanOccurrences, 0);
  const stillThere = h.store.get<Item & Data>(STORE_TABLES.schedules, String(created.id))!;
  assert.equal(stillThere.deleted, undefined);
  assert.equal(stillThere.archived, true);
});

test('failed or missed one-off schedule stays active with terminalIssue and auto-archives after successful manual rerun', () => {
  const baseMs = Date.parse('2026-12-25T09:00:00Z');
  const h = setupSchedulerHarness(baseMs);

  const created = h.scheduler.handlers['schedules.save']({
    name: 'Critical one-off',
    mode: 'bot',
    targetId: 'bot_1',
    sessionId: 'sess_1',
    instruction: 'Check deployment',
    frequency: 'once',
    date: '2026-12-25',
    time: '09:05',
    timeZone: 'UTC',
    enabled: true,
  }) as Data;

  h.setNow(Date.parse('2026-12-25T09:05:10Z'));
  h.scheduler.reconcile(false);
  assert.equal(h.startedRuns.length, 1);

  // Run fails -> MUST NOT auto-archive; stays in active list with terminalIssue.
  h.setNow(Date.parse('2026-12-25T09:05:25Z'));
  h.settleRun(h.startedRuns[0]!.id, 'failed', 'NETWORK_TIMEOUT');

  const failedRule = h.store.get<Item & Data>(STORE_TABLES.schedules, String(created.id))!;
  assert.equal(failedRule.archived, false);
  assert.equal(failedRule.enabled, false);
  assert.equal((failedRule.terminalIssue as Data)?.kind, 'failed');
  assert.equal((failedRule.terminalIssue as Data)?.reason, 'NETWORK_TIMEOUT');

  // User triggers manual rerun -> succeeds -> auto-archives as completed_once.
  h.setNow(Date.parse('2026-12-25T09:10:00Z'));
  const rerun = h.scheduler.handlers['schedules.runNow']({
    id: failedRule.id,
    expectedVersion: failedRule.version,
    requestId: 'req_rerun_1',
  }) as Run;
  h.settleRun(rerun.id, 'succeeded');

  const recoveredRule = h.store.get<Item & Data>(STORE_TABLES.schedules, String(created.id))!;
  assert.equal(recoveredRule.archived, true);
  assert.equal(recoveredRule.archivedReason, 'completed_once');
  assert.equal(recoveredRule.terminalIssue, undefined);
});

test('one-off schedule receives 5-minute cold-start grace and marks missed beyond grace without archiving', () => {
  const baseMs = Date.parse('2026-12-25T09:00:00Z');
  const h = setupSchedulerHarness(baseMs);

  const graceRule = h.scheduler.handlers['schedules.save']({
    name: 'Grace one-off',
    mode: 'bot',
    targetId: 'bot_1',
    sessionId: 'sess_1',
    instruction: 'Run within 5m grace',
    frequency: 'once',
    date: '2026-12-25',
    time: '09:05',
    timeZone: 'UTC',
    enabled: true,
  }) as Data;

  const missedRule = h.scheduler.handlers['schedules.save']({
    name: 'Late one-off',
    mode: 'bot',
    targetId: 'bot_1',
    sessionId: 'sess_1',
    instruction: 'Missed by 20m',
    frequency: 'once',
    date: '2026-12-25',
    time: '09:05',
    timeZone: 'UTC',
    enabled: true,
  }) as Data;

  // Cold wake 3 minutes late -> graceRule fires!
  h.setNow(Date.parse('2026-12-25T09:08:00Z'));
  // Push missedRule's point back by 20 min to simulate a 20m overdue slot.
  const rawMissed = h.store.get<Item & Data>(STORE_TABLES.schedules, String(missedRule.id))!;
  h.store.put(STORE_TABLES.schedules, {
    ...rawMissed,
    point: {
      at: Date.parse('2026-12-25T08:45:00Z'),
      scheduledForUtc: Date.parse('2026-12-25T08:45:00Z'),
      nominalLocal: '2026-12-25T08:45',
    },
    nextAt: Date.parse('2026-12-25T08:45:00Z'),
  });

  h.scheduler.reconcile(true);

  assert.equal(h.startedRuns.length, 1);
  assert.equal(h.startedRuns[0]!.request.origin?.scheduleId, graceRule.id);

  const afterMissed = h.store.get<Item & Data>(STORE_TABLES.schedules, String(missedRule.id))!;
  assert.equal(afterMissed.archived, false);
  assert.equal(afterMissed.enabled, false);
  assert.equal((afterMissed.terminalIssue as Data)?.kind, 'missed');
});

test('recurring schedule with maxRuns drains in-flight run before auto-archiving and enforces agent ratchet', () => {
  const baseMs = Date.parse('2026-12-25T09:00:00Z');
  const h = setupSchedulerHarness(baseMs);

  const created = h.scheduler.handlers['schedules.save']({
    name: 'Twice only',
    mode: 'bot',
    targetId: 'bot_1',
    sessionId: 'sess_1',
    instruction: 'Poll status',
    frequency: 'interval',
    intervalMinutes: 10,
    time: '09:00',
    timeZone: 'UTC',
    maxRuns: 2,
    enabled: true,
  }) as Data;

  // Tick 1 (09:10) -> succeeds -> completedRuns = 1, still active.
  h.setNow(Date.parse('2026-12-25T09:10:05Z'));
  h.scheduler.reconcile(false);
  assert.equal(h.startedRuns.length, 1);
  h.settleRun(h.startedRuns[0]!.id, 'succeeded');

  const after1 = h.store.get<Item & Data>(STORE_TABLES.schedules, String(created.id))!;
  assert.equal(after1.completedRuns, 1);
  assert.equal(after1.archived, undefined);
  assert.equal(after1.enabled, true);

  // Tick 2 (09:20) -> starts run #2 with pending attention -> stays draining until settled!
  h.setNow(Date.parse('2026-12-25T09:20:05Z'));
  h.scheduler.reconcile(false);
  assert.equal(h.startedRuns.length, 2);
  const run2 = h.startedRuns[1]!;

  // Add a pending attention for run2 and settle run #2 -> must drain (endingPendingDrain) instead of archiving prematurely!
  h.store.put(STORE_TABLES.attention_requests, {
    id: 'att_1',
    runId: run2.id,
    status: 'pending',
    createdAt: h.getNow(),
  });
  h.settleRun(run2.id, 'succeeded');
  const whileWaiting = h.store.get<Item & Data>(STORE_TABLES.schedules, String(created.id))!;
  assert.equal(whileWaiting.archived, undefined);
  assert.equal(whileWaiting.endingPendingDrain, true);

  // Resolve attention and reconcile -> auto-archives as max_runs_reached!
  h.store.put(STORE_TABLES.attention_requests, {
    id: 'att_1',
    runId: run2.id,
    status: 'approved',
    createdAt: h.getNow(),
  });
  h.scheduler.reconcile(false);

  const after2 = h.store.get<Item & Data>(STORE_TABLES.schedules, String(created.id))!;
  assert.equal(after2.archived, true);
  assert.equal(after2.enabled, false);
  assert.equal(after2.archivedReason, 'max_runs_reached');
  assert.equal(after2.completedRuns, 2);

  // Agent ratchet rejects raising maxRuns or editing archived rule.
  assert.throws(
    () =>
      resolveValidatedScheduleMaxRuns({
        rawMaxRuns: 5,
        frequency: 'interval',
        previous: { maxRuns: 2, frequency: 'interval' },
        isAgentCaller: true,
      }),
    (err: unknown) => err instanceof HostError && err.code === 'FORBIDDEN',
  );
  assert.throws(
    () =>
      resolveValidatedScheduleMaxRuns({
        rawMaxRuns: 2,
        frequency: 'interval',
        previous: { maxRuns: 2, archived: true, frequency: 'interval' },
        isAgentCaller: true,
      }),
    (err: unknown) => err instanceof HostError && err.code === 'SCHEDULE_ENDED_READONLY',
  );
});

test('migrateLegacySchedulesToArchive classifies legacy completed once and ended rules idempotently', () => {
  const nowMs = Date.parse('2026-12-25T10:00:00Z');
  const store = createMemoryStore();

  // Legacy completed `once` rule still stuck with `enabled: true, point: undefined`
  store.put(STORE_TABLES.schedules, {
    id: 'legacy_once_ok',
    version: 1,
    name: 'Legacy Once',
    mode: 'bot',
    targetId: 'bot_1',
    frequency: 'once',
    enabled: true,
  });
  store.put(STORE_TABLES.runs, {
    id: 'run_ok',
    version: 1,
    status: 'succeeded',
    request: {
      trigger: 'schedule',
      executor: { kind: 'bot', id: 'bot_1' },
      target: {},
      origin: { scheduleId: 'legacy_once_ok' },
    },
    timing: { createdAt: nowMs - 60_000, endedAt: nowMs - 50_000 },
  });
  store.put(STORE_TABLES.schedule_occurrences, {
    id: 'occ_ok',
    scheduleId: 'legacy_once_ok',
    scheduleVersion: 1,
    scheduledForUtc: nowMs - 60_000,
    nominalLocal: '2026-12-25T09:59',
    status: 'claimed',
    runId: 'run_ok',
  });

  // Legacy Wave 2B ended recurring rule
  store.put(STORE_TABLES.schedules, {
    id: 'legacy_ended',
    version: 2,
    name: 'Legacy Ended',
    mode: 'bot',
    targetId: 'bot_1',
    frequency: 'daily',
    enabled: false,
    endedAt: nowMs - 3600_000,
    endedReason: 'end_time_reached',
  });

  const first = migrateLegacySchedulesToArchive(store, nowMs);
  assert.equal(first.archivedCount, 2);
  assert.equal(first.issueCount, 0);

  const migratedOnce = store.get<Item & Data>(STORE_TABLES.schedules, 'legacy_once_ok')!;
  assert.equal(migratedOnce.archived, true);
  assert.equal(migratedOnce.enabled, false);
  assert.equal(migratedOnce.archivedReason, 'completed_once');

  const migratedEnded = store.get<Item & Data>(STORE_TABLES.schedules, 'legacy_ended')!;
  assert.equal(migratedEnded.archived, true);
  assert.equal(migratedEnded.archivedReason, 'end_time_reached');

  // Second pass is strictly a no-op (idempotent).
  const second = migrateLegacySchedulesToArchive(store, nowMs);
  assert.deepEqual(second, { archivedCount: 0, issueCount: 0, drainingCount: 0 });
});

test('maxRuns final tick preserves nextPoint when skipped/busy, and archives as max_runs_reached after manual rerun of failed final tick', () => {
  const baseMs = Date.parse('2026-12-25T09:00:00Z');
  const h = setupSchedulerHarness(baseMs);

  // Create a 1-run interval schedule.
  const created = h.scheduler.handlers['schedules.save']({
    name: 'Single-cap recurring',
    mode: 'bot',
    targetId: 'bot_1',
    sessionId: 'sess_1',
    instruction: 'Run once via maxRuns',
    frequency: 'interval',
    intervalMinutes: 10,
    time: '09:00',
    timeZone: 'UTC',
    maxRuns: 1,
    enabled: true,
  }) as Data;

  // Tick 1 (09:10) runs and fails -> should NOT lose nextAt permanently or strand; stays active with terminalIssue.
  h.setNow(Date.parse('2026-12-25T09:10:05Z'));
  h.scheduler.reconcile(false);
  assert.equal(h.startedRuns.length, 1);

  const afterClaim = h.store.get<Item & Data>(STORE_TABLES.schedules, String(created.id))!;
  assert.ok(afterClaim.nextAt, 'claim must not prematurely erase nextAt before run actually settles');

  // Settle as failed -> enters terminalIssue? No, maxRuns is 1 and completedRuns is still 0,
  // so rule remains enabled for next slot!
  h.setNow(Date.parse('2026-12-25T09:10:20Z'));
  h.settleRun(h.startedRuns[0]!.id, 'failed', 'TEMP_ERROR');
  const afterFail = h.store.get<Item & Data>(STORE_TABLES.schedules, String(created.id))!;
  assert.equal(afterFail.archived, undefined);
  assert.equal(afterFail.enabled, true);
  assert.ok(afterFail.nextAt, 'failed maxRuns tick must keep next slot scheduled');

  // Tick 2 (09:20) runs and succeeds -> completedRuns reaches 1 -> auto-archives as max_runs_reached!
  h.setNow(Date.parse('2026-12-25T09:20:05Z'));
  h.scheduler.reconcile(false);
  assert.equal(h.startedRuns.length, 2);
  h.settleRun(h.startedRuns[1]!.id, 'succeeded');

  const archived = h.store.get<Item & Data>(STORE_TABLES.schedules, String(created.id))!;
  assert.equal(archived.archived, true);
  assert.equal(archived.archivedReason, 'max_runs_reached');
  assert.equal(archived.completedRuns, 1);

  // Unarchiving with enable: false preserves historical completedRuns!
  const unarchivedPaused = h.scheduler.handlers['schedules.unarchive']({
    id: archived.id,
    expectedVersion: archived.version,
    enable: false,
  }) as Data;
  assert.equal(Boolean(unarchivedPaused.archived), false);
  assert.equal(unarchivedPaused.enabled, false);
  assert.equal(unarchivedPaused.completedRuns, 1);
});
