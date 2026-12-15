import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Domains, Run, RunRequest } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createDesktopWakeCoordinator, createWakeCoordinator } from '../desktop/wake-coordinator';
import { createUnifiedInbox } from '../domains/inbox';
import { openWorkspace } from '../storage/sqlite';
import { collapseOfflineMissedSlots, createScheduler } from './index';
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

test('B3: macOS Dark Wake gate detects initial locked state, resets on wall-clock jump while monotonic freezes, and splits resumeNetwork/resumeScheduler', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    // 1. Initial locked state via isScreenLocked() (without lock-screen event) + wall-clock jump while monotonic stays steady
    let locked = true;
    let nowMs = 1_000_000;
    let monoMs = 1_000_000;
    let networkResumed = 0;
    let schedulerResumed = 0;

    const coord = createWakeCoordinator({
      onPause: () => {},
      onResume: () => {},
      onNetworkResume: () => {
        networkResumed += 1;
      },
      onSchedulerResume: () => {
        schedulerResumed += 1;
      },
      isOnline: () => true,
      platform: 'darwin',
      isScreenLocked: () => locked,
      getSystemIdleTimeSec: () => 300,
      pollMs: 100,
      requiredOnlineReads: 1,
      lostResumeMs: 600_000,
      now: () => nowMs,
      monotonicNow: () => monoMs,
    });

    // App started while already locked: lostResumeTimer must NOT wake schedules
    coord.suspend();
    nowMs += 15 * 60_000;
    monoMs += 15 * 60_000;
    t.mock.timers.tick(15 * 60_000);
    assert.equal(
      schedulerResumed,
      0,
      'isScreenLocked() === true must gate lostResumeTimer even without lock-screen event',
    );

    // Dark Wake resume: network resumes, scheduler stays held
    coord.resume();
    assert.equal(networkResumed, 1);
    assert.equal(schedulerResumed, 0);

    // Advance 60s smoothly
    for (let i = 0; i < 60; i += 1) {
      nowMs += 1_000;
      monoMs += 1_000;
      t.mock.timers.tick(1_000);
    }
    assert.equal(schedulerResumed, 0);

    // Simulate macOS sleep-back: performance.now() freezes (+1s), Date.now() jumps (+60s)
    nowMs += 60_000;
    monoMs += 1_000;
    t.mock.timers.tick(1_000);

    // Advance another 80s (total 140s elapsed, but only 80s since wall-clock jump) -> MUST still be held!
    for (let i = 0; i < 80; i += 1) {
      nowMs += 1_000;
      monoMs += 1_000;
      t.mock.timers.tick(1_000);
    }
    assert.equal(
      schedulerResumed,
      0,
      'wall-clock jump > 3s while monotonic clock froze must reset 120s stability timer',
    );

    // Screen unlocks via probe -> next tick releases scheduler immediately
    locked = false;
    nowMs += 1_000;
    monoMs += 1_000;
    t.mock.timers.tick(1_000);
    assert.equal(schedulerResumed, 1, 'clearing isScreenLocked() must release scheduler');
    coord.dispose();

    // 2. createDesktopWakeCoordinator invokes host.resumeNetwork() during Dark Wake and host.resumeScheduler() on unlock
    const calls: string[] = [];
    const desktopCoord = createDesktopWakeCoordinator({
      getHost: () => ({
        diagnostics: {
          markSuspended: () => calls.push('diag:suspend'),
          markResumed: () => calls.push('diag:resume'),
        },
        pause: () => calls.push('host:pause'),
        resume: () => calls.push('host:resume'),
        resumeNetwork: () => calls.push('host:resumeNetwork'),
        resumeScheduler: () => calls.push('host:resumeScheduler'),
        onChannelsSystemResume: () => calls.push('host:channels'),
        onNetworkOnlineResume: () => calls.push('host:networkOnline'),
        updates: { onSystemResume: () => calls.push('updates:resume') },
      }),
      getRemoteClients: () => ({
        onSystemSuspend: async () => {
          calls.push('remote:suspend');
        },
        onSystemResume: async () => {
          calls.push('remote:resume');
        },
      }),
      resetModelProxyCache: () => {},
      syncTrayState: () => {},
      isOnline: () => true,
      getSystemIdleTimeSec: () => 500,
      isScreenLocked: () => true,
      platform: 'darwin',
    });

    desktopCoord.suspend();
    calls.length = 0;
    desktopCoord.resume();
    t.mock.timers.tick(2_500);
    assert.ok(calls.includes('host:resumeNetwork'), 'Dark Wake must invoke host.resumeNetwork()');
    assert.equal(calls.includes('host:resumeScheduler'), false, 'Dark Wake must NOT invoke host.resumeScheduler()');
    assert.equal(calls.includes('host:resume'), false, 'Dark Wake must NOT invoke full host.resume()');

    desktopCoord.unlockScreen();
    assert.ok(calls.includes('host:resumeScheduler'), 'unlockScreen must invoke host.resumeScheduler()');
    desktopCoord.dispose();
  } finally {
    t.mock.timers.reset();
  }
});

test('B4: collapseOfflineMissedSlots preserves calendar wall-clock times across America/New_York spring & fall DST transitions', () => {
  // 1. Fall-back DST (2026-11-01, 25h day: EDT -4 -> EST -5)
  // Daily 09:00 America/New_York: 2026-10-31 09:00 EDT = 13:00Z; 2026-11-01 09:00 EST = 14:00Z.
  // Wake at 2026-11-01 08:30 EST (13:30Z) — BEFORE the 09:00 EST slot!
  {
    const rule = {
      frequency: 'daily' as const,
      time: '09:00',
      timeZone: 'America/New_York',
    };
    const oct31Utc = Date.UTC(2026, 9, 31, 13, 0, 0);
    const firstPoint = { at: oct31Utc, scheduledForUtc: oct31Utc, nominalLocal: '2026-10-31T09:00' };
    const wakeAt = Date.UTC(2026, 10, 1, 13, 30, 0); // 08:30 EST
    const res = collapseOfflineMissedSlots(rule, firstPoint, wakeAt, false);
    assert.equal(res.missedCount, 1, 'must not fabricate a ghost 08:00 EST slot on fall-back day');
    assert.equal(res.lastMissedPoint.nominalLocal, '2026-10-31T09:00');
    assert.equal(res.nextValidPoint?.nominalLocal, '2026-11-01T09:00');
    assert.equal(res.nextValidPoint?.scheduledForUtc, Date.UTC(2026, 10, 1, 14, 0, 0));
    assert.ok((res.nextValidPoint?.at ?? 0) >= wakeAt - 90_000, 'nextValidPoint.at must be >= missBefore');
  }

  // 2. Spring-forward DST (2026-03-08, 23h day: EST -5 -> EDT -4)
  // Daily 09:00 America/New_York: 2026-03-07 09:00 EST = 14:00Z; 2026-03-08 09:00 EDT = 13:00Z.
  // Wake at 2026-03-08 09:30 EDT (13:30Z) — AFTER the 09:00 EDT slot!
  {
    const rule = {
      frequency: 'daily' as const,
      time: '09:00',
      timeZone: 'America/New_York',
    };
    const mar7Utc = Date.UTC(2026, 2, 7, 14, 0, 0);
    const firstPoint = { at: mar7Utc, scheduledForUtc: mar7Utc, nominalLocal: '2026-03-07T09:00' };
    const wakeAt = Date.UTC(2026, 2, 8, 13, 30, 0); // 09:30 EDT
    const res = collapseOfflineMissedSlots(rule, firstPoint, wakeAt, false);
    assert.equal(res.missedCount, 2, 'must count both Mar 7 09:00 EST and Mar 8 09:00 EDT across 23h spring-forward');
    assert.equal(res.lastMissedPoint.nominalLocal, '2026-03-08T09:00');
    assert.equal(res.lastMissedPoint.scheduledForUtc, Date.UTC(2026, 2, 8, 13, 0, 0));
    assert.equal(res.nextValidPoint?.nominalLocal, '2026-03-09T09:00');
    assert.ok((res.nextValidPoint?.at ?? 0) >= wakeAt - 90_000, 'nextValidPoint.at must be >= missBefore');
  }

  // 3. Weekly across Spring-forward DST: 2026-03-01 09:00 EST (Sun) -> 2026-03-08 09:00 EDT (Sun) -> wake 09:30 EDT
  {
    const rule = {
      frequency: 'weekly' as const,
      weekday: 0,
      time: '09:00',
      timeZone: 'America/New_York',
    };
    const mar1Utc = Date.UTC(2026, 2, 1, 14, 0, 0);
    const firstPoint = { at: mar1Utc, scheduledForUtc: mar1Utc, nominalLocal: '2026-03-01T09:00' };
    const wakeAt = Date.UTC(2026, 2, 8, 13, 30, 0);
    const res = collapseOfflineMissedSlots(rule, firstPoint, wakeAt, false);
    assert.equal(res.missedCount, 2);
    assert.equal(res.lastMissedPoint.nominalLocal, '2026-03-08T09:00');
    assert.equal(res.nextValidPoint?.nominalLocal, '2026-03-15T09:00');
    assert.ok((res.nextValidPoint?.at ?? 0) >= wakeAt - 90_000);
  }
});

test('M3: Auto-paused schedule surfaces a Needs a fix item in Unified Inbox and clears when manually re-enabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-autopause-inbox-'));
  const store = openWorkspace(dir);
  try {
    store.put(STORE_TABLES.bots, { id: 'bot-inbox-1', name: 'Ops Monitor' });
    const now = Date.UTC(2026, 11, 14, 15, 0, 0);
    const { runtime } = makeMinimalRuntime(store);
    const domains = makeMinimalDomains(store);
    const scheduler = createScheduler(
      store,
      runtime as unknown as Parameters<typeof createScheduler>[1],
      domains,
      () => now,
    );
    const inbox = createUnifiedInbox({ store, now: () => now });

    const saved = (await scheduler.handlers['schedules.save']!({
      name: 'Hourly Health Check',
      owner: { kind: 'bot', id: 'bot-inbox-1' },
      mode: 'bot',
      targetId: 'bot-inbox-1',
      instruction: 'Check services',
      timeZone: 'UTC',
      frequency: 'hourly',
      minute: 0,
    })) as { id: string; version: number };

    const makeBlockedRun = (runId: string): Run => ({
      id: runId,
      status: 'failed',
      lastSeq: 1,
      createdAt: now,
      endedAt: now + 500,
      text: '',
      error: 'UNATTENDED_APPROVAL_REQUIRED',
      request: {
        requestId: `req-${runId}`,
        trigger: 'schedule',
        executor: { kind: 'bot', id: 'bot-inbox-1' },
        target: { sessionId: 'sess-1' },
        origin: { scheduleId: saved.id, scheduleVersion: saved.version },
        input: {},
      },
    });

    scheduler.onRunSettled(makeBlockedRun('run-ap-1'));
    assert.equal(
      inbox.collectSnapshot().items.some((item) => item.payload.kind === 'schedule_auto_paused'),
      false,
      'single unattended block must not yet produce auto-paused Inbox item',
    );

    scheduler.onRunSettled(makeBlockedRun('run-ap-2'));
    const snapAfterPause = inbox.collectSnapshot();
    const pauseItem = snapAfterPause.items.find((item) => item.payload.kind === 'schedule_auto_paused');
    assert.ok(pauseItem, 'auto-paused schedule must surface in Unified Inbox');
    assert.equal(pauseItem.kind, 'schedule_or_watcher_paused');
    assert.equal(pauseItem.group, 'fix', 'auto-paused schedule must appear under Needs a fix');
    assert.equal(pauseItem.payload.scheduleId, saved.id);
    assert.match(pauseItem.summary, /UNATTENDED_APPROVAL_REQUIRED/);

    // Manually re-enabling clears the Inbox item automatically
    const updated = store.get<{ id: string; version: number }>(STORE_TABLES.schedules, saved.id)!;
    await scheduler.handlers['schedules.setEnabled']!({
      id: saved.id,
      expectedVersion: updated.version,
      enabled: true,
    });
    const snapAfterResume = inbox.collectSnapshot();
    assert.equal(
      snapAfterResume.items.some((item) => item.payload.kind === 'schedule_auto_paused'),
      false,
      're-enabling schedule must clear auto-paused Inbox item',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
