import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Domains, Run, RunRequest } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createWakeCoordinator } from '../desktop/wake-coordinator';
import { openWorkspace } from '../storage/sqlite';
import { createScheduler } from './index';
import { listUnifiedScheduleOccurrences, type ScheduleOccurrence } from './occurrence-history';

function makeMinimalRuntime(store: ReturnType<typeof openWorkspace>) {
  let seq = 0;
  const started: Run[] = [];
  const runtime = {
    runs: {
      start(req: RunRequest): Run {
        const run: Run = {
          id: `run-${++seq}`,
          status: 'queued',
          lastSeq: 0,
          createdAt: Date.now(),
          text: '',
          request: req,
        };
        store.put(STORE_TABLES.runs, run);
        started.push(run);
        return run;
      },
      get(id: string): Run | undefined {
        return store.get<Run>(STORE_TABLES.runs, id);
      },
    },
    permitsReadOnlyCatchUp: () => true,
    isBusy: () => false,
    invalidateSchedule: () => {},
    expire: () => {},
  };
  return { runtime, started };
}

function makeMinimalDomains(store: ReturnType<typeof openWorkspace>): Domains {
  return {
    ensureSession(botId: string, purpose: string, purposeRef: string, title?: string) {
      const id = `sess:${botId}:${purpose}:${purposeRef}`;
      if (!store.get(STORE_TABLES.bot_sessions, id)) {
        store.put(STORE_TABLES.bot_sessions, { id, botId, purpose, purposeRef, title });
      }
      return id;
    },
  } as unknown as Domains;
}

test('Retention pruner deletes stale skipped/missed schedule_occurrences in batches while preserving latest 50 and latest healthy entry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-occ-prune-'));
  const store = openWorkspace(dir);
  try {
    const now = Date.UTC(2026, 11, 14, 12, 0, 0);
    const twentyDaysAgo = now - 20 * 24 * 60 * 60 * 1000;

    // Seed 1 older healthy claimed occurrence (25 days ago) that MUST be preserved
    store.put(STORE_TABLES.runs, {
      id: 'run-healthy-old',
      status: 'succeeded',
      lastSeq: 1,
      createdAt: twentyDaysAgo - 5 * 86_400_000,
      text: 'ok',
      request: {
        requestId: 'req-healthy',
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        origin: { scheduleId: 'sched-prune-1' },
        input: {},
      },
    });
    store.put(STORE_TABLES.schedule_occurrences, {
      id: 'sched-prune-1:healthy-old',
      scheduleId: 'sched-prune-1',
      scheduleVersion: 1,
      scheduledForUtc: twentyDaysAgo - 5 * 86_400_000,
      nominalLocal: '2026-11-19T12:00',
      status: 'claimed',
      runId: 'run-healthy-old',
    } satisfies ScheduleOccurrence);

    // Seed 600 stale missed/skipped occurrences older than 14 days
    for (let i = 0; i < 600; i += 1) {
      const ts = twentyDaysAgo + i * 60_000;
      store.put(STORE_TABLES.schedule_occurrences, {
        id: `sched-prune-1:${ts}`,
        scheduleId: 'sched-prune-1',
        scheduleVersion: 1,
        scheduledForUtc: ts,
        nominalLocal: new Date(ts).toISOString().slice(0, 16),
        status: i % 2 === 0 ? 'missed' : 'skipped',
        reason: 'APP_UNAVAILABLE',
      } satisfies ScheduleOccurrence);
    }

    const res = store.pruneRetention!({ now });
    assert.ok(
      (res as { prunedScheduleOccurrences?: number }).prunedScheduleOccurrences === 550,
      `expected 550 stale schedule_occurrences pruned (keeping latest 50 + 1 healthy), got ${JSON.stringify(res)}`,
    );

    const remaining = listUnifiedScheduleOccurrences(store, undefined, { scheduleId: 'sched-prune-1' });
    assert.equal(remaining.length, 51, 'must retain latest 50 occurrences plus the oldest healthy claimed entry');
    assert.ok(
      remaining.some((item) => item.id === 'sched-prune-1:healthy-old'),
      'latest healthy occurrence must be preserved even when older than 50th entry',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3-day offline 5-min recurring schedule collapses into 1 missed occurrence with missedCount in 1 reconcile pass', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-missed-collapse-'));
  const store = openWorkspace(dir);
  try {
    store.put(STORE_TABLES.bots, { id: 'bot-1', name: 'Monitor' });
    let clock = Date.UTC(2026, 11, 10, 0, 0, 0);
    const { runtime } = makeMinimalRuntime(store);
    const domains = makeMinimalDomains(store);
    const scheduler = createScheduler(
      store,
      runtime as unknown as Parameters<typeof createScheduler>[1],
      domains,
      () => clock,
    );

    const saved = (await scheduler.handlers['schedules.save']!({
      name: 'Every 5m',
      owner: { kind: 'bot', id: 'bot-1' },
      mode: 'bot',
      targetId: 'bot-1',
      instruction: 'Check health',
      timeZone: 'UTC',
      frequency: 'interval',
      intervalMinutes: 5,
    })) as { id: string; nextAt: number };

    const firstMissedUtc = saved.nextAt;
    // Jump clock forward by 3 days (864 five-minute intervals)
    clock = firstMissedUtc + 3 * 24 * 60 * 60_000 + 2 * 60_000;
    scheduler.reconcile(false);

    const occs = store
      .list<ScheduleOccurrence>(STORE_TABLES.schedule_occurrences)
      .filter((item) => item.scheduleId === saved.id);
    assert.equal(
      occs.length,
      1,
      `3-day offline 5-min schedule must collapse into 1 missed row in 1 reconcile pass (got ${occs.length})`,
    );
    assert.equal(occs[0]?.status, 'missed');
    assert.equal((occs[0] as { missedCount?: number }).missedCount, 865);
    assert.equal((occs[0] as { missedFromUtc?: number }).missedFromUtc, firstMissedUtc);

    const updatedRule = store.get<{ id: string; nextAt?: number }>(STORE_TABLES.schedules, saved.id);
    assert.ok((updatedRule?.nextAt ?? 0) > clock, 'rule.nextAt must advance past current clock in O(1)');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('macOS locked Dark Wake gate holds scheduler until unlock or 120s continuity and resets on sleep-back jump', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let paused = 0;
    let networkResumed = 0;
    let schedulerResumed = 0;
    let nowMs = 1_000_000;
    let monoMs = 1_000_000;
    let idleSec = 600;

    const coord = createWakeCoordinator({
      onPause: () => {
        paused += 1;
      },
      onResume: () => {
        networkResumed += 1;
        schedulerResumed += 1;
      },
      onNetworkResume: () => {
        networkResumed += 1;
      },
      onSchedulerResume: () => {
        schedulerResumed += 1;
      },
      isOnline: () => true,
      platform: 'darwin',
      getSystemIdleTimeSec: () => idleSec,
      pollMs: 100,
      requiredOnlineReads: 1,
      lostResumeMs: 600_000,
      now: () => nowMs,
      monotonicNow: () => monoMs,
    } as Parameters<typeof createWakeCoordinator>[0]);

    // 1. Lock screen & suspend -> lid closed for 15 minutes (> 10m lostResumeMs): must NOT prematurely wake schedules
    (coord as { lockScreen?: () => void }).lockScreen?.();
    coord.suspend();
    assert.equal(paused, 1);
    nowMs += 15 * 60_000;
    monoMs += 15 * 60_000;
    t.mock.timers.tick(15 * 60_000);
    assert.equal(schedulerResumed, 0, 'lostResumeTimer must not wake schedules while screen is locked on macOS');

    // 2. Dark Wake resume while screen still locked -> network may reconnect, scheduler MUST remain held
    coord.resume();
    assert.equal(networkResumed, 1, 'network should reconnect immediately once online');
    assert.equal(schedulerResumed, 0, 'scheduler must stay paused during macOS locked Dark Wake');

    // Simulate 50s of ticking, then a 5s sleep-back jump (> 3s) resetting the stability timer
    for (let i = 0; i < 50; i += 1) {
      monoMs += 1_000;
      nowMs += 1_000;
      t.mock.timers.tick(1_000);
    }
    assert.equal(schedulerResumed, 0);
    monoMs += 5_000;
    nowMs += 5_000;
    t.mock.timers.tick(1_000);
    // Another 80s (total 130s overall, but only 80s since jump) -> still held!
    for (let i = 0; i < 80; i += 1) {
      monoMs += 1_000;
      nowMs += 1_000;
      t.mock.timers.tick(1_000);
    }
    assert.equal(schedulerResumed, 0, 'sleep-back jump > 3s must reset 120s stability timer');

    // 3. Unlock screen -> scheduler releases immediately!
    (coord as { unlockScreen?: () => void }).unlockScreen?.();
    assert.equal(schedulerResumed, 1, 'unlock-screen must release held macOS scheduler immediately');
    coord.dispose();
  } finally {
    t.mock.timers.reset();
  }
});

test('2 consecutive unattended-blocked scheduled runs auto-pause rule and reset counter on manual re-enable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-sched-autopause-'));
  const store = openWorkspace(dir);
  try {
    store.put(STORE_TABLES.bots, { id: 'bot-1', name: 'Ops Bot' });
    const now = Date.UTC(2026, 11, 14, 10, 0, 0);
    const { runtime } = makeMinimalRuntime(store);
    const domains = makeMinimalDomains(store);
    const autoPausedEvents: Array<{ scheduleId: string; reason: string }> = [];
    const scheduler = createScheduler(
      store,
      runtime as unknown as Parameters<typeof createScheduler>[1],
      domains,
      () => now,
      {
        onScheduleAutoPaused: (ev: { scheduleId: string; reason: string }) => autoPausedEvents.push(ev),
      } as Parameters<typeof createScheduler>[4],
    );

    const saved = (await scheduler.handlers['schedules.save']!({
      name: 'Nightly Deploy',
      owner: { kind: 'bot', id: 'bot-1' },
      mode: 'bot',
      targetId: 'bot-1',
      instruction: 'Run deploy script',
      timeZone: 'UTC',
      frequency: 'daily',
      time: '23:00',
    })) as { id: string; version: number; enabled: boolean };
    assert.equal(saved.enabled, true);

    const makeBlockedRun = (runId: string): Run => ({
      id: runId,
      status: 'succeeded',
      lastSeq: 2,
      createdAt: now,
      endedAt: now + 1000,
      text: 'Blocked on approval',
      result: {
        unattendedBlocked: {
          toolName: 'run_shell',
          reason: 'UNATTENDED_APPROVAL_REQUIRED',
        },
      },
      request: {
        requestId: `req-${runId}`,
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
        origin: { scheduleId: saved.id, scheduleVersion: saved.version },
        input: {},
      },
    });

    const onRunSettled = (scheduler as { onRunSettled?: (run: Run) => void }).onRunSettled;
    assert.equal(typeof onRunSettled, 'function', 'scheduler must expose onRunSettled for auto-pause tracking');

    // 1st unattended block -> increments counter to 1, still enabled
    onRunSettled!(makeBlockedRun('run-b1'));
    const afterFirst = store.get<{
      id: string;
      enabled: boolean;
      consecutiveUnattendedBlocks?: number;
    }>(STORE_TABLES.schedules, saved.id)!;
    assert.equal(afterFirst.enabled, true);
    assert.equal(afterFirst.consecutiveUnattendedBlocks, 1);
    assert.equal(autoPausedEvents.length, 0);

    // 2nd consecutive unattended block -> auto-pauses rule atomically
    onRunSettled!(makeBlockedRun('run-b2'));
    const afterSecond = store.get<{
      id: string;
      version: number;
      enabled: boolean;
      nextAt?: number;
      point?: unknown;
      consecutiveUnattendedBlocks?: number;
      autoPausedAt?: number;
      autoPausedReason?: string;
    }>(STORE_TABLES.schedules, saved.id)!;
    assert.equal(afterSecond.enabled, false);
    assert.equal(afterSecond.nextAt, undefined);
    assert.equal(afterSecond.point, undefined);
    assert.equal(afterSecond.version, saved.version + 1);
    assert.equal(typeof afterSecond.autoPausedAt, 'number');
    assert.ok(afterSecond.autoPausedReason && afterSecond.autoPausedReason.length > 0);
    assert.equal(autoPausedEvents.length, 1);

    // Manual re-enable resets consecutiveUnattendedBlocks and clears autoPaused metadata
    const reenabled = (await scheduler.handlers['schedules.setEnabled']!({
      id: saved.id,
      expectedVersion: afterSecond.version,
      enabled: true,
    })) as {
      enabled: boolean;
      consecutiveUnattendedBlocks?: number;
      autoPausedAt?: number;
      autoPausedReason?: string;
    };
    assert.equal(reenabled.enabled, true);
    assert.equal(reenabled.consecutiveUnattendedBlocks, undefined);
    assert.equal(reenabled.autoPausedAt, undefined);
    assert.equal(reenabled.autoPausedReason, undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
