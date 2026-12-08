import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Data, type HostResponse, type Item, type Run } from '../../shared/host';
import { createDomains } from '../domains';
import { createRemoteAclStore } from '../remote/acl';
import { createRemoteGateway } from '../remote/gateway';
import { ENTITY_MUTATION_HANDLERS } from '../remote/gateway-handlers/entity-mutations';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createScheduler } from './index';

function createScheduleHarness(nowFn: () => number = Date.now) {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-sched-auto-session-'));
  const dataDir = join(dir, 'data');
  const ws = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(ws, { recursive: true });
  const store = openWorkspace(dataDir);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir, aclStore });
  const scheduler = createScheduler(store, runtime, domains, nowFn);
  return {
    dir,
    ws,
    store,
    aclStore,
    runtime,
    domains,
    scheduler,
    async cleanup() {
      scheduler.pause();
      await domains.close();
      await runtime.shutdown();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('schedules.save atomically creates a visible chat conversation when autoCreateSession is true and rolls back on validation failure', async () => {
  const h = createScheduleHarness();
  try {
    const bot = h.domains.handlers['bots.save']!({
      name: 'Reading Bot',
      role: 'Classic reading assistant',
      workspacePath: h.ws,
    }) as Item & { id: string };

    // 1. Validation failures must NOT leave orphan conversations behind.
    assert.throws(
      () =>
        h.scheduler.handlers['schedules.save']!({
          name: 'Past Once Schedule',
          mode: 'bot',
          targetId: bot.id,
          instruction: 'Read a passage',
          autoCreateSession: true,
          frequency: 'once',
          date: '2020-01-01',
          time: '09:00',
          timeZone: 'UTC',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'SCHEDULE_DATE_PASSED',
    );
    assert.throws(
      () =>
        h.scheduler.handlers['schedules.save']!({
          name: 'Empty Instruction Schedule',
          mode: 'bot',
          targetId: bot.id,
          instruction: '   ',
          autoCreateSession: true,
          frequency: 'daily',
          time: '09:00',
          timeZone: 'UTC',
        }),
      (err: unknown) => err instanceof HostError && err.code === 'MISSING_SCHEDULE_INSTRUCTION',
    );
    assert.equal(h.store.list('bot_sessions').length, 0, 'No orphan sessions should exist after failed saves');

    // 2. Successful create with autoCreateSession creates a normal visible chat session titled after the schedule.
    const createdRule = h.scheduler.handlers['schedules.save']!({
      name: 'Morning Reading',
      mode: 'bot',
      targetId: bot.id,
      instruction: 'Share one short essay.',
      autoCreateSession: true,
      frequency: 'daily',
      time: '09:00',
      timeZone: 'UTC',
    }) as Item & { id: string; version: number; sessionId?: string };

    assert.ok(createdRule.sessionId, 'Saved schedule must be bound to the auto-created sessionId');
    const createdSession = h.store.get<Item & { botId: string; title: string; purpose?: string; archived?: boolean }>(
      'bot_sessions',
      createdRule.sessionId!,
    );
    assert.equal(createdSession?.botId, bot.id);
    assert.equal(createdSession?.title, 'Morning Reading');
    assert.equal(createdSession?.purpose, 'chat');
    assert.equal(createdSession?.archived, false);

    // 3. Explicit sessionId wins over autoCreateSession without creating a duplicate conversation.
    const countBeforeExplicit = h.store.list('bot_sessions').length;
    const editedWithExplicit = h.scheduler.handlers['schedules.save']!({
      id: createdRule.id,
      expectedVersion: createdRule.version,
      name: 'Morning Reading Updated',
      mode: 'bot',
      targetId: bot.id,
      sessionId: createdRule.sessionId,
      autoCreateSession: true,
      instruction: 'Share one short essay with notes.',
      frequency: 'daily',
      time: '09:30',
      timeZone: 'UTC',
    }) as Item & { id: string; version: number; sessionId?: string };
    assert.equal(editedWithExplicit.sessionId, createdRule.sessionId);
    assert.equal(h.store.list('bot_sessions').length, countBeforeExplicit);

    // 4. Editing an existing background rule to conversation delivery with autoCreateSession creates and binds a new chat.
    const bgRule = h.scheduler.handlers['schedules.save']!({
      name: 'Evening Reading',
      mode: 'bot',
      targetId: bot.id,
      instruction: 'Share evening passage.',
      frequency: 'daily',
      time: '21:00',
      timeZone: 'UTC',
    }) as Item & { id: string; version: number; sessionId?: string };
    assert.equal(bgRule.sessionId, undefined);

    const switchedRule = h.scheduler.handlers['schedules.save']!({
      id: bgRule.id,
      expectedVersion: bgRule.version,
      name: 'Evening Reading',
      mode: 'bot',
      targetId: bot.id,
      autoCreateSession: true,
      instruction: 'Share evening passage.',
      frequency: 'daily',
      time: '21:00',
      timeZone: 'UTC',
    }) as Item & { id: string; version: number; sessionId?: string };
    assert.ok(switchedRule.sessionId);
    assert.notEqual(switchedRule.sessionId, createdRule.sessionId);
    const eveningSession = h.store.get<Item & { title: string; purpose?: string }>(
      'bot_sessions',
      switchedRule.sessionId!,
    );
    assert.equal(eveningSession?.title, 'Evening Reading');
    assert.equal(eveningSession?.purpose, 'chat');

    // 5. Flow schedules ignore autoCreateSession and never create bot_sessions.
    const flow = h.domains.handlers['flows.save']!({
      name: 'Daily Sync Flow',
      goal: 'Sync notes',
      steps: [{ id: 's1', instruction: 'Check notes', required: true, kind: 'instruction' }],
      inputFields: [],
      output: 'Markdown',
      completion: 'Done',
    }) as Item & { id: string };
    const countBeforeFlow = h.store.list('bot_sessions').length;
    const flowRule = h.scheduler.handlers['schedules.save']!({
      name: 'Daily Flow Trigger',
      mode: 'flow',
      targetId: flow.id,
      autoCreateSession: true,
      frequency: 'daily',
      time: '08:00',
      timeZone: 'UTC',
    }) as Item & { id: string; sessionId?: string };
    assert.equal(flowRule.sessionId, undefined);
    assert.equal(h.store.list('bot_sessions').length, countBeforeFlow);
  } finally {
    await h.cleanup();
  }
});

test('scheduled triggers and owner runNow self-heal deleted or archived bound conversations and reuse the new binding without breaking ACL', async () => {
  let fakeNow = Date.UTC(2026, 11, 8, 8, 59, 0);
  const h = createScheduleHarness(() => fakeNow);
  try {
    const bot = h.domains.handlers['bots.save']!({
      name: 'Self-Heal Bot',
      role: 'Helper',
      workspacePath: h.ws,
    }) as Item & { id: string };

    const rule = h.scheduler.handlers['schedules.save']!({
      name: 'Nine AM Digest',
      mode: 'bot',
      targetId: bot.id,
      instruction: 'Generate morning digest.',
      autoCreateSession: true,
      frequency: 'daily',
      time: '09:00',
      timeZone: 'UTC',
    }) as Item & { id: string; version: number; sessionId: string };
    const originalSessionId = rule.sessionId;
    assert.ok(originalSessionId);

    // Archive the originally bound conversation to simulate user cleanup after schedule creation.
    const origSess = h.store.get<Item & { version: number }>('bot_sessions', originalSessionId)!;
    h.domains.handlers['conversations.archive']!({
      botId: bot.id,
      sessionId: originalSessionId,
      expectedVersion: origSess.version,
    });

    // 1. Automated timer fire (reconcile -> claim) heals by creating a new chat session and persisting rule.sessionId.
    fakeNow = Date.UTC(2026, 11, 8, 9, 0, 5);
    h.scheduler.reconcile(false);

    const occurrences = h.scheduler.handlers['schedules.occurrences']!({ scheduleId: rule.id }) as Array<{
      status: string;
      reason?: string;
      runId?: string;
    }>;
    assert.equal(occurrences.length, 1);
    assert.equal(occurrences[0]?.status, 'claimed');
    assert.ok(occurrences[0]?.runId);

    const claimedRun = h.runtime.runs.get(occurrences[0]!.runId!)!;
    const healedSessionId = String(claimedRun.request.target.sessionId);
    assert.ok(healedSessionId && healedSessionId !== originalSessionId);

    const healedSession = h.store.get<Item & { purpose?: string; title?: string; archived?: boolean }>(
      'bot_sessions',
      healedSessionId,
    );
    assert.equal(healedSession?.purpose, 'chat');
    assert.equal(healedSession?.archived, false);
    assert.equal(healedSession?.title, 'Nine AM Digest');

    const updatedRule = h.store.get<Item & { sessionId?: string; version: number }>('schedules', rule.id)!;
    assert.equal(updatedRule.sessionId, healedSessionId);
    assert.equal(updatedRule.version, rule.version + 1, 'Self-healing bumps rule.version when rebinding sessionId');

    // Mark the claimed run succeeded so subsequent runNow is not blocked by busy state.
    h.store.put<Run>('runs', { ...claimedRun, status: 'succeeded', endedAt: fakeNow });

    // 2. Subsequent owner runNow reuses the healed session (no duplicate chat created).
    const sessionCountAfterHeal = h.store.list('bot_sessions').length;
    const trialRun = h.scheduler.handlers['schedules.runNow']!({
      id: rule.id,
      expectedVersion: updatedRule.version,
      requestId: 'req-trial-reuse-1',
    }) as Run;
    assert.equal(trialRun.request.target.sessionId, healedSessionId);
    assert.equal(h.store.list('bot_sessions').length, sessionCountAfterHeal);

    // 3. Delete the healed session and verify owner runNow heals again and setEnabled still succeeds with current version.
    h.store.put<Run>('runs', { ...trialRun, status: 'succeeded', endedAt: fakeNow });
    const healedRow = h.store.get<Item & { version: number }>('bot_sessions', healedSessionId)!;
    h.domains.handlers['conversations.delete']!({
      botId: bot.id,
      sessionId: healedSessionId,
      expectedVersion: healedRow.version,
      confirmed: true,
    });

    const trialRunAfterDelete = h.scheduler.handlers['schedules.runNow']!({
      id: rule.id,
      expectedVersion: updatedRule.version,
      requestId: 'req-trial-heal-2',
    }) as Run;
    const secondHealedId = String(trialRunAfterDelete.request.target.sessionId);
    assert.ok(secondHealedId && secondHealedId !== healedSessionId);

    const afterSecondHeal = h.store.get<Item & { sessionId?: string; version: number }>('schedules', rule.id)!;
    assert.equal(afterSecondHeal.version, updatedRule.version + 1);
    const paused = h.scheduler.handlers['schedules.setEnabled']!({
      id: rule.id,
      expectedVersion: afterSecondHeal.version,
      enabled: false,
    }) as Item & { enabled: boolean; sessionId?: string };
    assert.equal(paused.enabled, false);
    assert.equal(paused.sessionId, secondHealedId);

    // 4. Non-owner caller attempting schedules.runNow on a rule whose bound session was deleted must NEVER auto-heal.
    h.store.put<Run>('runs', { ...trialRunAfterDelete, status: 'succeeded', endedAt: fakeNow });
    const secondRow = h.store.get<Item & { version: number }>('bot_sessions', secondHealedId)!;
    h.domains.handlers['conversations.delete']!({
      botId: bot.id,
      sessionId: secondHealedId,
      expectedVersion: secondRow.version,
      confirmed: true,
    });
    const sessionCountBeforeNonOwner = h.store.list('bot_sessions').length;
    const member = h.aclStore.savePrincipal({
      displayName: 'Shared Member',
      preset: 'family',
      bots: { grants: { [bot.id]: 'chat_shared' } },
      flows: { canToggleSchedules: true },
    });
    const handlers: Record<string, (input: Data) => unknown> = {
      ...h.domains.handlers,
      ...h.scheduler.handlers,
    };
    const gateway = createRemoteGateway({
      store: h.store,
      aclStore: h.aclStore,
      hostVersion: '0.1.7',
      isEnabled: () => true,
      getHostIdentity: async () => ({ hostId: 'host-heal-acl', hostName: 'Host' }),
      invokeHostAction: async (action: string, input?: Data): Promise<HostResponse> => {
        const fn = handlers[action];
        if (!fn) return { ok: false, error: { code: 'UNKNOWN_ACTION' } };
        try {
          return { ok: true, value: await fn(input ?? {}) };
        } catch (err) {
          if (err instanceof HostError) return { ok: false, error: { code: err.code, details: err.details } };
          throw err;
        }
      },
    });
    const latestRule = h.store.get<Item & { version: number }>('schedules', rule.id)!;
    const nonOwnerRes = await gateway.dispatchInvoke(
      {
        deviceId: 'dev-member',
        deviceName: 'Member Phone',
        platform: 'ios',
        principalId: member.id,
        capabilities: new Set(['remote-acl-v1']),
      },
      'schedules.runNow',
      {
        id: rule.id,
        expectedVersion: latestRule.version,
        requestId: 'req-non-owner-deleted-session',
      },
    );
    assert.equal(nonOwnerRes.ok, false);
    assert.equal((nonOwnerRes as { ok: false; error: { code: string } }).error.code, 'ACL_FORBIDDEN');
    assert.equal(h.store.list('bot_sessions').length, sessionCountBeforeNonOwner);

    // 5. Direct scheduler guard: non-owner caller invoking schedules.runNow on a rule whose
    //    shared conversation was archived MUST throw SCHEDULE_SESSION_UNAVAILABLE without
    //    auto-creating any session or mutating rule.sessionId.
    const sharedSession = h.domains.handlers['conversations.create']!({
      botId: bot.id,
      title: 'Shared Team Chat',
      visibility: 'shared',
    }) as Item & { id: string; version: number };
    const sharedRule = h.scheduler.handlers['schedules.save']!({
      name: 'Team Standup',
      mode: 'bot',
      targetId: bot.id,
      sessionId: sharedSession.id,
      instruction: 'Post standup summary.',
      frequency: 'daily',
      time: '10:00',
      timeZone: 'UTC',
    }) as Item & { id: string; version: number; sessionId: string };
    h.domains.handlers['conversations.archive']!({
      botId: bot.id,
      sessionId: sharedSession.id,
      expectedVersion: sharedSession.version,
    });
    const sessionCountBeforeDirectNonOwner = h.store.list('bot_sessions').length;
    assert.throws(
      () =>
        h.scheduler.handlers['schedules.runNow']!({
          id: sharedRule.id,
          expectedVersion: sharedRule.version,
          requestId: 'req-direct-non-owner-archived-shared',
          origin: { principalId: member.id },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'SCHEDULE_SESSION_UNAVAILABLE',
    );
    assert.equal(h.store.list('bot_sessions').length, sessionCountBeforeDirectNonOwner);
    const untouchedSharedRule = h.store.get<Item & { sessionId?: string }>('schedules', sharedRule.id);
    assert.equal(untouchedSharedRule?.sessionId, sharedSession.id);

    // 6. Remote gateway remote.scheduleSave with autoCreateSession broadcasts both schedule.changed and bot sessions change.
    const flowsOverviewEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const botSessionEvents: Array<{ botId: string; sessionId?: string }> = [];
    const scheduleSaveHandler = ENTITY_MUTATION_HANDLERS['remote.scheduleSave']!;
    const gwSaveRes = await scheduleSaveHandler(
      {
        invokeHostAction: async (action: string, input?: Data): Promise<HostResponse> => {
          const fn = handlers[action];
          if (!fn) return { ok: false, error: { code: 'UNKNOWN_ACTION' } };
          return { ok: true, value: await fn(input ?? {}) };
        },
        eventBus: {
          emitFlowsOverview: (type: 'flow.run.changed' | 'schedule.changed', payload: Record<string, unknown>) => {
            flowsOverviewEvents.push({ type, payload });
          },
          emitBotSessionsChanged: (targetBotId: string, sessionId?: string) => {
            botSessionEvents.push({ botId: targetBotId, sessionId });
          },
        },
      } as unknown as Parameters<typeof scheduleSaveHandler>[0],
      {
        name: 'Gateway Auto Session',
        mode: 'bot',
        targetId: bot.id,
        autoCreateSession: true,
        instruction: 'Check daily updates.',
        frequency: 'daily',
        time: '11:00',
        timeZone: 'UTC',
      },
      { deviceId: 'dev-owner', deviceName: 'Owner Phone', platform: 'ios', principalId: 'owner' } as Parameters<
        typeof scheduleSaveHandler
      >[2],
      undefined as unknown as Parameters<typeof scheduleSaveHandler>[3],
      'remote.scheduleSave',
    );
    assert.equal(gwSaveRes?.ok, true);
    const gwRule = (gwSaveRes as { ok: true; value: { id?: string; sessionId?: string } }).value;
    assert.ok(gwRule.sessionId);
    assert.deepEqual(flowsOverviewEvents, [{ type: 'schedule.changed', payload: { scheduleId: gwRule.id } }]);
    assert.deepEqual(botSessionEvents, [{ botId: bot.id, sessionId: gwRule.sessionId }]);
  } finally {
    await h.cleanup();
  }
});
