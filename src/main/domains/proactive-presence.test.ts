import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  computeNextRhythmWakeMs,
  isInQuietHours,
  type ProactiveAuditLogPublic,
  type ProactiveConfigPublic,
  type QuietHoursConfig,
} from '@tidehand/remote-protocol';
import type { Data, Item, Models, Run } from '../../shared/host';
import { createRuntime } from '../runtime/runs';
import { createScheduler } from '../schedules';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import type { DomainSecrets } from './mcp';

function createMemorySecrets(): DomainSecrets {
  const map = new Map<string, string>();
  return {
    async get(key: string) {
      return map.get(key);
    },
    async set(key: string, value: string) {
      map.set(key, value);
    },
    async remove(key: string) {
      map.delete(key);
    },
  };
}

type ModelHandler = (
  run: Run,
  callTool: (name: string, input: Data) => Promise<Data>,
) => Promise<string | { text: string; usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number } }>;

function setupHarness(options?: { quietHours?: QuietHoursConfig; now?: () => number }) {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-proactive-presence-'));
  const dataRoot = join(root, 'data');
  const workspaceDir = join(root, 'work');
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  const store = openWorkspace(dataRoot);
  const secrets = createMemorySecrets();
  let currentQuietHours: QuietHoursConfig = options?.quietHours ?? {
    enabled: false,
    start: '22:30',
    end: '08:00',
    timeZone: 'UTC',
    allowUrgent: true,
  };

  const executedRuns: Run[] = [];
  let nextModelHandler: ModelHandler | undefined;

  const runtime = createRuntime(store, options?.now);
  const domains = createDomains(store, runtime.runs, secrets, undefined, { root: dataRoot, now: options?.now });
  domains.bindRuntimePorts?.({ getGlobalQuietHours: () => currentQuietHours });

  const models: Models = {
    handlers: {},
    async execute(execution) {
      executedRuns.push(execution.run);
      const attemptId = execution.attempt({ kind: 'fake' });
      execution.phase(attemptId, 'accepted');
      let callSeq = 0;
      const callTool = async (name: string, input: Data) =>
        (await execution.callTool(attemptId, `call-${++callSeq}`, name, input)) as Data;
      const out = nextModelHandler
        ? await nextModelHandler(execution.run, callTool)
        : { text: 'Done.', usage: { inputTokens: 80, outputTokens: 40, totalTokens: 120 } };
      const text = typeof out === 'string' ? out : out.text;
      if (text) execution.delta(text);
      return {
        text,
        usage:
          typeof out === 'string'
            ? { inputTokens: 80, outputTokens: 40, totalTokens: 120 }
            : (out.usage ?? { inputTokens: 80, outputTokens: 40, totalTokens: 120 }),
      };
    },
  };

  runtime.configure(domains, models);
  runtime.resume();
  const scheduler = createScheduler(store, runtime, domains, options?.now);

  const bot = domains.handlers['bots.save']({
    name: 'Adou Steward',
    role: 'Chief steward tracking team schedules, Notion inbox, and ongoing user commitments.',
    workspacePath: workspaceDir,
    permissionPolicy: 'workspace_auto',
    selection: { kind: 'direct', connectionId: 'conn-1', modelId: 'model-1' },
  }) as { id: string; version: number };

  const session = domains.handlers['conversations.create']({
    botId: bot.id,
    title: 'Main chat',
  }) as { id: string };

  const waitForLatestRun = async (predicate: (run: Run) => boolean) => {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const match = [...executedRuns].reverse().find(predicate);
      if (match) {
        await runtime.runs.wait(match.id);
        return match;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error('Timed out waiting for expected run');
  };

  const cleanup = async () => {
    scheduler.pause();
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  };

  return {
    store,
    runtime,
    domains,
    bot,
    session,
    executedRuns,
    setModelHandler(handler: ModelHandler) {
      nextModelHandler = handler;
    },
    setQuietHours(qh: QuietHoursConfig) {
      currentQuietHours = qh;
    },
    waitForLatestRun,
    cleanup,
  };
}

test('computeNextRhythmWakeMs respects Quiet Hours and pulls forward for due open loops', () => {
  const quietHours: QuietHoursConfig = {
    enabled: true,
    start: '22:30',
    end: '08:00',
    timeZone: 'UTC',
    allowUrgent: true,
  };
  const nightMs = Date.parse('2026-12-08T23:00:00Z');
  const nextWake = computeNextRhythmWakeMs({
    nowMs: nightMs,
    rhythm: 'balanced',
    quietHours,
    jitterSeed: 42,
  });
  assert.equal(isInQuietHours(nextWake, quietHours), false, 'Scheduled wake must never land inside Quiet Hours');
  assert.ok(nextWake > Date.parse('2026-12-09T07:59:00Z'));

  const morningMs = Date.parse('2026-12-08T09:00:00Z');
  const soonLoopMs = Date.parse('2026-12-08T10:30:00Z');
  const pulledWake = computeNextRhythmWakeMs({
    nowMs: morningMs,
    rhythm: 'balanced',
    quietHours,
    earliestLoopRevisitAt: soonLoopMs,
    jitterSeed: 7,
  });
  assert.equal(
    pulledWake,
    soonLoopMs,
    'An open loop revisitAt earlier than the next rhythm window should pull wake forward',
  );
});

test('Warm Bootstrap auto-generates enabled suggested focus items & audit log on first enable, and zero-spins when empty', async () => {
  let fakeNow = Date.parse('2026-12-08T10:00:00Z');
  const h = setupHarness({ now: () => fakeNow });
  try {
    let writeBlocked: string | undefined;
    h.setModelHandler(async (_run, callTool) => {
      try {
        await callTool('write_file', { path: 'x.txt', content: 'blocked' });
      } catch (err) {
        writeBlocked = err instanceof Error ? err.message : String(err);
      }
      return JSON.stringify({
        focusItems: [
          { text: 'Check whether any scheduled BOT tasks failed in the last 12 hours' },
          { text: 'Watch for overdue items piling up in Notion inbox' },
        ],
        openLoops: [
          {
            title: 'Confirm release checklist before Thursday',
            context: 'User asked to finalize it this week',
            revisitHours: 6,
          },
        ],
        summary: 'Set up 2 steward focus items and 1 open loop.',
      });
    });

    // Enable Initiative with an empty checklist -> triggers warm bootstrap immediately!
    const initial = h.domains.handlers['proactive.getConfig']({ botId: h.bot.id }) as ProactiveConfigPublic;
    assert.equal(initial.readinessState, 'off');

    const enabled = h.domains.handlers['proactive.saveConfig']({
      botId: h.bot.id,
      expectedVersion: initial.version,
      enabled: true,
      rhythm: 'balanced',
    }) as ProactiveConfigPublic;
    assert.equal(enabled.bootstrapTriggered, true);

    await h.waitForLatestRun((r) => r.request.origin?.kind === 'heartbeat_bootstrap');
    assert.ok(writeBlocked, 'Bootstrap run must strictly enforce read-only guard');

    // No robotic greeting message should be dumped into chat on bootstrap
    const assistantMsgs = h.store
      .list<Item & { sessionId?: string; role?: string }>('messages')
      .filter((m) => m.sessionId === h.session.id && m.role === 'assistant');
    assert.equal(assistantMsgs.length, 0);

    const afterBoot = h.domains.handlers['proactive.getConfig']({ botId: h.bot.id }) as ProactiveConfigPublic;
    assert.equal(afterBoot.bootstrapStatus, 'ready');
    assert.equal(afterBoot.readinessState, 'active');
    assert.equal(afterBoot.checklistItems.length, 2);
    assert.equal(afterBoot.checklistItems[0]?.origin, 'bootstrap');
    assert.equal(afterBoot.checklistItems[0]?.enabled, true);
    assert.equal(afterBoot.openLoops?.filter((l) => l.status === 'open').length, 1);
    assert.ok(afterBoot.nextCheckAt && afterBoot.nextCheckAt > fakeNow);

    const audits = h.domains.handlers['proactive.listAuditLogs']({ botId: h.bot.id }) as ProactiveAuditLogPublic[];
    assert.equal(audits.length, 1);
    assert.equal(audits[0]?.outcome, 'bootstrapped');
    assert.equal(audits[0]?.innerNote, 'Set up 2 steward focus items and 1 open loop.');

    // Clear all focus items & open loops -> readinessState becomes waiting_for_focus and tick() stops spinning!
    const cleared = h.domains.handlers['proactive.saveConfig']({
      botId: h.bot.id,
      expectedVersion: afterBoot.version,
      checklistItems: [],
      openLoops: [],
    }) as ProactiveConfigPublic;
    assert.equal(cleared.readinessState, 'waiting_for_focus');
    assert.equal(cleared.nextCheckAt, undefined);

    const runsBeforeTick = h.executedRuns.length;
    fakeNow += 24 * 60 * 60_000;
    h.domains.tick?.(fakeNow);
    assert.equal(h.executedRuns.length, runsBeforeTick, 'Empty ledger must never spin on tick()');

    // Calling runCheckNow on an empty ledger gracefully triggers bootstrap instead of throwing EMPTY_CHECKLIST
    const manualBoot = h.domains.handlers['proactive.runCheckNow']({ botId: h.bot.id }) as {
      started: boolean;
      runId: string;
    };
    assert.equal(manualBoot.started, true);
    await h.runtime.runs.wait(manualBoot.runId);
    const rehydrated = h.domains.handlers['proactive.getConfig']({ botId: h.bot.id }) as ProactiveConfigPublic;
    assert.equal(rehydrated.checklistItems.length, 2);
  } finally {
    await h.cleanup();
  }
});

test('Memory-aware heartbeat injects recent 48h chat, supports proactive_queue_briefing & loopUpdates, and enforces chat cooldown & Unread Cap = 1', async () => {
  let fakeNow = Date.parse('2026-12-08T10:00:00Z');
  const h = setupHarness({ now: () => fakeNow });
  try {
    // Seed a recent interactive chat turn
    h.setModelHandler(async () => 'Got it, I will track the v0.2 release note draft.');
    const chatTurn = h.domains.handlers['conversations.send']({
      botId: h.bot.id,
      sessionId: h.session.id,
      requestId: 'chat-1',
      text: 'Remember we still need to verify the v0.2 release note draft today.',
    }) as { runId: string };
    await h.runtime.runs.wait(chatTurn.runId);

    // Enable Initiative with an explicit focus item and an open loop
    const cfg0 = h.domains.handlers['proactive.getConfig']({ botId: h.bot.id }) as ProactiveConfigPublic;
    h.domains.handlers['proactive.saveConfig']({
      botId: h.bot.id,
      expectedVersion: cfg0.version,
      enabled: true,
      rhythm: 'frequent',
      checklistItems: [
        { id: 'f-1', text: 'Track release readiness', enabled: true, origin: 'user', updatedAt: fakeNow },
      ],
      openLoops: [
        {
          id: 'loop-1',
          title: 'Verify v0.2 release note draft',
          context: 'User asked to verify today',
          origin: 'conversation',
          revisitAt: fakeNow + 10 * 60_000,
          expiresAt: fakeNow + 3 * 24 * 60 * 60_000,
          status: 'open',
          createdAt: fakeNow,
          updatedAt: fakeNow,
        },
      ],
    });

    // 1. Chat cooldown gate: 15 minutes after user's message (< 45m cooldown) -> tick() must defer, not run
    fakeNow += 15 * 60_000;
    const countBeforeCooldown = h.executedRuns.length;
    h.domains.tick?.(fakeNow);
    assert.equal(
      h.executedRuns.filter((r) => r.request.origin?.kind === 'heartbeat').length,
      0,
      'Routine heartbeat must respect 45-minute chat cooldown',
    );
    assert.equal(h.executedRuns.length, countBeforeCooldown);

    // 2. Past cooldown: run manual heartbeat that inspects context (recent 48h chat + open loop) and queues a briefing + resolves loop-1
    fakeNow += 60 * 60_000;
    let capturedInstruction = '';
    h.setModelHandler(async (run, callTool) => {
      capturedInstruction = String(run.request.input?.instruction ?? '');
      await callTool('proactive_queue_briefing', {
        title: 'Release note draft looks ready',
        summary: 'Draft verified in workspace; bundling for your next calm briefing.',
        reason: 'Low urgency; good for next briefing',
        dataSources: ['Recent chat', 'Workspace'],
        innerJournal: 'Verified v0.2 draft and queued briefing.',
        loopUpdates: [{ id: 'loop-1', status: 'resolved', reason: 'Verified complete' }],
      });
      return 'Queued.';
    });

    const queuedRun = h.domains.handlers['proactive.runCheckNow']({ botId: h.bot.id }) as { runId: string };
    await h.runtime.runs.wait(queuedRun.runId);
    assert.ok(
      capturedInstruction.includes('v0.2 release note draft'),
      'Heartbeat must include recent 48h chat context',
    );
    assert.ok(capturedInstruction.includes('[id:loop-1]'), 'Heartbeat must include active open loops');

    const afterBriefing = h.domains.handlers['proactive.getConfig']({ botId: h.bot.id }) as ProactiveConfigPublic;
    assert.equal(afterBriefing.innerJournal, 'Verified v0.2 draft and queued briefing.');
    assert.equal(afterBriefing.openLoops?.filter((l) => l.status === 'open').length, 0);

    const briefings = h.domains.handlers['proactive.listBriefings']({ botId: h.bot.id }) as Array<{ title: string }>;
    assert.equal(briefings.length, 1);
    assert.equal(briefings[0]?.title, 'Release note draft looks ready');

    // 3. Unread Cap = 1: first proactive reach-out delivers into chat; second non-urgent heartbeat while first is unread must downgrade to briefing!
    h.setModelHandler(async (_run, callTool) => {
      await callTool('proactive_emit_feedback', {
        title: 'First reach-out',
        summary: 'Hey, one build job needs a quick look.',
        intent: 'follow_up',
        reason: 'First timely reach-out',
        dataSources: ['Workspace'],
      });
      return 'Hey, one build job needs a quick look.';
    });
    const firstReach = h.domains.handlers['proactive.runCheckNow']({ botId: h.bot.id }) as { runId: string };
    await h.runtime.runs.wait(firstReach.runId);

    const proactiveMsgsBefore = h.store
      .list<Item & { sessionId?: string; role?: string; trigger?: { kind?: string } }>('messages')
      .filter((m) => m.sessionId === h.session.id && m.role === 'assistant');

    // Advance past cooldown and trigger an automatic (non-manual) heartbeat via tick() while first message is still unread
    fakeNow += 3 * 60 * 60_000;
    h.setModelHandler(async (_run, callTool) => {
      await callTool('proactive_emit_feedback', {
        title: 'Second non-urgent ping',
        summary: 'Another minor note while you have not read the first one yet.',
        intent: 'insight',
        reason: 'Minor insight',
        dataSources: ['Workspace'],
      });
      return 'Should be downgraded to briefing.';
    });
    // Force nextCheckAt to due and tick
    const cfgBeforeSecond = h.domains.handlers['proactive.getConfig']({ botId: h.bot.id }) as ProactiveConfigPublic;
    h.store.put('proactive_configs', { ...cfgBeforeSecond, nextCheckAt: fakeNow - 1000 });
    h.domains.tick?.(fakeNow);
    await h.waitForLatestRun((r) => r.request.origin?.kind === 'heartbeat' && r.request.origin?.manual === false);

    const proactiveMsgsAfter = h.store
      .list<Item & { sessionId?: string; role?: string }>('messages')
      .filter((m) => m.sessionId === h.session.id && m.role === 'assistant');
    assert.equal(
      proactiveMsgsAfter.length,
      proactiveMsgsBefore.length,
      'Unread Cap = 1 must prevent sending a second unread non-urgent proactive message',
    );
    const logs = h.domains.handlers['proactive.listAuditLogs']({ botId: h.bot.id }) as ProactiveAuditLogPublic[];
    assert.equal(logs[0]?.outcome, 'queued_briefing');
  } finally {
    await h.cleanup();
  }
});

test('Idle open-loop capture extracts loops after conversation settles and manageLoop promotes/dismisses them', async () => {
  let fakeNow = Date.parse('2026-12-08T10:00:00Z');
  const h = setupHarness({ now: () => fakeNow });
  try {
    // Enable Initiative with an existing focus item (so bootstrap doesn't trigger)
    const cfg0 = h.domains.handlers['proactive.getConfig']({ botId: h.bot.id }) as ProactiveConfigPublic;
    h.domains.handlers['proactive.saveConfig']({
      botId: h.bot.id,
      expectedVersion: cfg0.version,
      enabled: true,
      autoCaptureLoops: true,
      checklistItems: [{ id: 'f-1', text: 'Watch team schedules', enabled: true, origin: 'user', updatedAt: fakeNow }],
    });

    // Have a real 1:1 interactive conversation turn
    h.setModelHandler(async () => 'Sure, let us check back on the domain renewal tomorrow morning.');
    const turn = h.domains.handlers['conversations.send']({
      botId: h.bot.id,
      sessionId: h.session.id,
      requestId: 'chat-loop-1',
      text: 'I still need to renew example.com before Friday.',
    }) as { runId: string };
    await h.runtime.runs.wait(turn.runId);

    // Advance 12 minutes (> 10m idle threshold) and tick -> loop_capture runs silently
    fakeNow += 12 * 60_000;
    h.setModelHandler(async () =>
      JSON.stringify({
        add: [
          {
            title: 'Renew example.com before Friday',
            context: 'User mentioned renewing example.com this week',
            revisitHours: 18,
            ttlDays: 5,
          },
        ],
        resolve: [],
        summary: 'Captured 1 open loop about domain renewal.',
      }),
    );
    h.domains.tick?.(fakeNow);
    await h.waitForLatestRun((r) => r.request.origin?.kind === 'loop_capture');

    const afterCapture = h.domains.handlers['proactive.getConfig']({ botId: h.bot.id }) as ProactiveConfigPublic;
    const openLoops = (afterCapture.openLoops ?? []).filter((l) => l.status === 'open');
    assert.equal(openLoops.length, 1);
    assert.equal(openLoops[0]?.title, 'Renew example.com before Friday');
    assert.equal(openLoops[0]?.origin, 'conversation');

    // Promote that open loop into a pinned focus item
    const promoted = h.domains.handlers['proactive.manageLoop']({
      botId: h.bot.id,
      loopId: openLoops[0]!.id,
      action: 'promote',
    }) as ProactiveConfigPublic;
    assert.equal((promoted.openLoops ?? []).filter((l) => l.status === 'open').length, 0);
    assert.ok(
      promoted.checklistItems.some(
        (item) => item.text === 'Renew example.com before Friday' && item.origin === 'promoted',
      ),
    );
  } finally {
    await h.cleanup();
  }
});
